//! The Codex app-server wire layer against the TypeScript connection it
//! replaced, plus the shared JSON-RPC stdio framing it uses.
//!
//! `fixtures/codex/golden.json` was recorded by
//! `fixtures/codex/generate-golden.cjs` from the pre-port
//! `CodexAppServerConnection` driving the scripted server
//! (`fixtures/acp/fake-agent.cjs`) through every `scenarios.json` entry;
//! [`Driver`] replays each one against the native connection the way
//! `replay.cjs` drove the TypeScript (the wrapper's `start()` handshake and
//! request timeouts included), and the transcripts must match. Without `node`
//! on `PATH` the replay is skipped.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use coc_native_core::codex::wire::{self, js_string};
use coc_native_core::codex::{
    CodexAppServerConnection, CodexAppServerEvent, CodexAppServerSpawnOptions, CodexRpcError,
};
use coc_native_core::jsonrpc_stdio::wire::ReadlineSplitter;
use coc_native_core::jsonrpc_stdio::{CallError, Classified};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

const INITIALIZE_PARAMS: &str = r#"{"clientInfo":{"name":"coc","title":"Copilot of Copilot","version":"0.1.0"},"capabilities":null}"#;

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn read_json(name: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(fixtures().join("codex").join(name)).unwrap())
        .unwrap()
}

fn node_available() -> bool {
    std::process::Command::new("node").arg("--version").output().is_ok_and(|o| o.status.success())
}

/// `replay.cjs`'s `expand`, over [`Json`] so keys keep their order.
fn expand(value: &Json) -> Json {
    match value {
        Json::Arr(items) => Json::Arr(items.iter().map(expand).collect()),
        Json::Obj(members) => match value.get("$repeat").and_then(Json::as_array) {
            Some([Json::Str(text), Json::Num(n)]) => Json::Str(text.repeat(*n as usize)),
            _ => Json::Obj(members.iter().map(|(k, v)| (k.clone(), expand(v))).collect()),
        },
        other => other.clone(),
    }
}

/// `replay.cjs`'s `summarize`, plus every number as `f64`.
fn summarize(value: &Value) -> Value {
    match value {
        Value::String(text) => {
            let units: Vec<u16> = text.encode_utf16().collect();
            if units.len() > 256 {
                let head = String::from_utf16_lossy(&units[..16]);
                let tail = String::from_utf16_lossy(&units[units.len() - 16..]);
                json!({ "$long": units.len() as f64, "head": head, "tail": tail })
            } else {
                value.clone()
            }
        }
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(items) => Value::Array(items.iter().map(summarize).collect()),
        Value::Object(map) => {
            Value::Object(map.iter().map(|(k, v)| (k.clone(), summarize(v))).collect())
        }
        Value::Bool(_) | Value::Null => value.clone(),
    }
}

fn parse(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn undefined_or(text: Option<&str>) -> Value {
    text.map_or_else(|| json!("<undefined>"), parse)
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// `start()`'s `initialize`: settles one `await` later than a request.
    Start,
    Request,
}

struct Pending {
    tag: String,
    kind: Kind,
    deadline: Option<(Instant, String)>,
}

/// One scenario's client: the actions of `replay.cjs`, recording the same
/// transcript.
struct Driver {
    connection: Option<CodexAppServerConnection>,
    events: Receiver<Vec<CodexAppServerEvent>>,
    /// Native id (or a negative key for requests that never went out).
    pending: BTreeMap<i64, Pending>,
    unsent: i64,
    /// `start()` outcomes waiting for the next await point.
    deferred: Vec<Value>,
    transcript_events: Vec<Value>,
    settled: Vec<Value>,
    exit: Option<String>,
    /// The spawn failure's Node `code`.
    exit_code: Option<String>,
    /// A failed start, reported at the next await point.
    spawn_failure: Option<String>,
    alive: Vec<Value>,
    logs: Vec<Value>,
}

impl Driver {
    fn new(events: Receiver<Vec<CodexAppServerEvent>>) -> Self {
        Self {
            connection: None,
            events,
            pending: BTreeMap::new(),
            unsent: 0,
            deferred: vec![],
            transcript_events: vec![],
            settled: vec![],
            exit: None,
            exit_code: None,
            spawn_failure: None,
            alive: vec![],
            logs: vec![],
        }
    }

    fn start(
        &mut self,
        options: &CodexAppServerSpawnOptions,
        sender: mpsc::Sender<Vec<CodexAppServerEvent>>,
    ) {
        match CodexAppServerConnection::spawn(&options.to_spawn_options(), move |batch| {
            let _ = sender.send(batch);
        }) {
            Ok(connection) => self.connection = Some(connection),
            Err(reason) => {
                // Reported asynchronously by the wrapper, after the
                // `initialize` request was queued.
                self.exit_code = reason.rsplit(' ').next().map(str::to_owned);
                self.spawn_failure = Some(reason);
            }
        }
    }

    fn rejection(&self, tag: &str, kind: Kind, message: &str, code: Value) -> (Kind, Value) {
        (kind, json!(["rejected", tag, message, code]))
    }

    fn settle(&mut self, (kind, value): (Kind, Value)) {
        match kind {
            Kind::Start => self.deferred.push(value),
            Kind::Request => self.settled.push(value),
        }
    }

    fn flush(&mut self) {
        self.settled.append(&mut self.deferred);
    }

    fn exit_error_code(&self) -> Value {
        self.exit_code.as_ref().map_or_else(|| json!("<undefined>"), |code| json!(code))
    }

    fn close(&mut self, reason: String) {
        if self.exit.is_some() {
            return;
        }
        self.exit = Some(reason.clone());
        let code = self.exit_error_code();
        for pending in std::mem::take(&mut self.pending).into_values() {
            let settled = self.rejection(&pending.tag, pending.kind, &reason, code.clone());
            self.settle(settled);
        }
    }

    fn request(
        &mut self,
        tag: String,
        kind: Kind,
        method: &str,
        params: Option<&str>,
        timeout: Option<u64>,
    ) {
        if let Some(reason) = self.exit.clone() {
            let code = self.exit_error_code();
            let settled = self.rejection(&tag, kind, &reason, code);
            self.settle(settled);
            return;
        }
        let deadline = timeout
            .filter(|ms| *ms > 0)
            .map(|ms| (Instant::now() + Duration::from_millis(ms), method.to_owned()));
        let key = match &self.connection {
            Some(connection) => match connection.request(method, params) {
                Ok(id) => i64::from(id),
                Err(CallError::Closed(_)) => {
                    self.unsent -= 1;
                    self.unsent
                }
                Err(error) => panic!("{error}"),
            },
            None => {
                self.unsent -= 1;
                self.unsent
            }
        };
        self.pending.insert(key, Pending { tag, kind, deadline });
    }

    fn handle(&mut self, event: CodexAppServerEvent) {
        if self.exit.is_some() {
            return;
        }
        match event {
            CodexAppServerEvent::Notification { method, params } => {
                self.transcript_events.push(json!([method, undefined_or(params.as_deref())]))
            }
            CodexAppServerEvent::Request { method, .. } => self
                .logs
                .push(json!([{ "method": parse(&method) }, "Codex app-server request refused"])),
            CodexAppServerEvent::Response { id, outcome } => {
                let Some(pending) = self.pending.remove(&i64::from(id)) else { return };
                let value = match outcome {
                    Ok(result) => match pending.kind {
                        // `start()` resolves `undefined` once `initialized` is sent.
                        Kind::Start => {
                            if let Some(connection) = &self.connection {
                                connection.notify("initialized", Some("{}")).unwrap();
                            }
                            json!(["resolved", pending.tag, "<undefined>"])
                        }
                        Kind::Request => {
                            json!(["resolved", pending.tag, undefined_or(result.as_deref())])
                        }
                    },
                    Err(CodexRpcError { code, message }) => {
                        json!(["rejected", pending.tag, message, undefined_or(code.as_deref())])
                    }
                };
                self.settle((pending.kind, value));
            }
            CodexAppServerEvent::Closed { reason } => self.close(reason),
        }
    }

    fn expire(&mut self) {
        let now = Instant::now();
        let expired: Vec<i64> = self
            .pending
            .iter()
            .filter(|(_, p)| p.deadline.as_ref().is_some_and(|(at, _)| *at <= now))
            .map(|(key, _)| *key)
            .collect();
        for key in expired {
            let pending = self.pending.remove(&key).unwrap();
            let method = pending.deadline.as_ref().unwrap().1.clone();
            let settled = self.rejection(
                &pending.tag,
                pending.kind,
                &format!("Codex app-server {method} timed out"),
                json!("<undefined>"),
            );
            self.settle(settled);
        }
    }

    fn pump_until(&mut self, what: &str, done: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(reason) = self.spawn_failure.take() {
                self.close(reason);
            }
            self.flush();
            if done(self) {
                return;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            if let Ok(batch) = self.events.recv_timeout(Duration::from_millis(5)) {
                batch.into_iter().for_each(|event| self.handle(event));
            }
            self.expire();
        }
    }

    fn outstanding(&self) -> bool {
        !self.pending.is_empty() || !self.deferred.is_empty()
    }

    fn run(&mut self, action: &Value, ordered: &Json) {
        let action = action.as_object().unwrap();
        let params = |key: &str| ordered.get(key).map(|p| expand(p).stringify());
        if action.contains_key("start") {
            let tag = action["tag"].as_str().unwrap().to_owned();
            self.request(tag, Kind::Start, "initialize", Some(INITIALIZE_PARAMS), Some(60_000));
        } else if let Some(method) = action.get("request").and_then(Value::as_str) {
            let tag = action["tag"].as_str().unwrap().to_owned();
            let timeout = action.get("timeoutMs").and_then(Value::as_u64).or(Some(60_000));
            self.request(tag, Kind::Request, method, params("params").as_deref(), timeout);
        } else if let Some(method) = action.get("notify").and_then(Value::as_str) {
            if let (None, Some(connection)) = (&self.exit, &self.connection) {
                connection.notify(method, params("params").as_deref()).unwrap();
            }
        } else if action.contains_key("settle") {
            self.pump_until("requests to settle", |d| !d.outstanding());
        } else if action.contains_key("exit") {
            self.pump_until("the exit", |d| d.exit.is_some());
        } else if action.contains_key("alive") {
            self.alive.push(json!(self.connection.is_some() && self.exit.is_none()));
        } else if let Some(ms) = action.get("sleep").and_then(Value::as_u64) {
            let until = Instant::now() + Duration::from_millis(ms);
            self.pump_until("the sleep", |_| Instant::now() >= until);
        } else if action.contains_key("close") {
            self.dispose();
        }
    }

    fn dispose(&mut self) {
        if let Some(connection) = &self.connection {
            connection.dispose();
        }
        self.close(coc_native_core::codex::connection::DISPOSED_REASON.to_owned());
    }
}

fn replay(name: &str, scenario: &Value, ordered: &Json) -> Value {
    let dir = tempfile::tempdir().unwrap();
    let (sender, events) = mpsc::channel();
    let mut driver = Driver::new(events);
    let (command, prefix_args) = match scenario["command"].as_str() {
        Some(command) => (command.to_owned(), vec![]),
        None => (
            "node".to_owned(),
            vec![
                fixtures().join("acp/fake-agent.cjs").to_string_lossy().into_owned(),
                fixtures().join("codex/scenarios.json").to_string_lossy().into_owned(),
                name.to_owned(),
            ],
        ),
    };
    let mut env: Vec<(String, String)> = std::env::vars().collect();
    env.push((
        "ACP_FAKE_LOG".into(),
        dir.path().join("received.log").to_string_lossy().into_owned(),
    ));
    let options = CodexAppServerSpawnOptions { command, prefix_args, env: Some(env) };
    let ordered = ordered.get("client").and_then(Json::as_array).unwrap();
    for (action, ordered) in scenario["client"].as_array().unwrap().iter().zip(ordered) {
        if action.get("start").is_some() && driver.connection.is_none() && driver.exit.is_none() {
            driver.start(&options, sender.clone());
        }
        driver.run(action, ordered);
    }
    let until = Instant::now() + Duration::from_millis(20);
    driver.pump_until("the tail", |_| Instant::now() >= until);
    driver.dispose();
    driver.flush();
    thread::sleep(Duration::from_millis(20));
    let received: Vec<Value> = std::fs::read_to_string(dir.path().join("received.log"))
        .unwrap_or_default()
        .lines()
        .map(parse)
        .collect();
    summarize(&json!({
        "events": driver.transcript_events,
        "settled": driver.settled,
        "exit": driver.exit,
        "alive": driver.alive,
        "logs": driver.logs,
        "received": received,
    }))
}

#[test]
fn replays_the_typescript_goldens() {
    if !node_available() {
        eprintln!("skipping: no `node` on PATH for the fake app-server");
        return;
    }
    let scenarios = read_json("scenarios.json");
    let text = std::fs::read_to_string(fixtures().join("codex/scenarios.json")).unwrap();
    let ordered = Json::parse(&text).unwrap();
    let golden = read_json("golden.json");
    let mut ran = 0;
    for (name, scenario) in scenarios.as_object().unwrap() {
        let unix_only =
            scenario["platforms"].as_array().is_some_and(|p| p.contains(&json!("unix")));
        if unix_only && !cfg!(unix) {
            continue;
        }
        assert_eq!(
            replay(name, scenario, ordered.get(name).unwrap()),
            summarize(&golden[name]),
            "scenario {name}"
        );
        ran += 1;
    }
    assert!(ran >= 10, "ran {ran} scenarios");
}

// ---- wire, sans IO -----------------------------------------------------------

#[test]
fn frames_lines_like_readline() {
    let mut splitter = ReadlineSplitter::new();
    assert!(splitter.push(b"{\"a\":").is_empty());
    let emoji = "🎉".as_bytes();
    assert_eq!(
        splitter.push(&[b"1}\r\n\r\n \"".as_slice(), &emoji[..2]].concat()),
        vec!["{\"a\":1}"]
    );
    assert_eq!(
        splitter.push(&[&emoji[2..], b"\"\rx\r", b"\n\xEF\xBB\xBFy\npartial"].concat()),
        vec![" \"🎉\"", "x", "\u{feff}y"]
    );
    assert_eq!(splitter.finish(), vec!["partial"]);
    assert!(splitter.finish().is_empty());
}

#[test]
fn classifies_messages_like_the_typescript() {
    assert_eq!(
        wire::classify(r#"{"method":"m","params":{"b":1,"a":2}}"#),
        Some(Classified::Notification {
            method: "m".into(),
            params: Some(r#"{"b":1,"a":2}"#.into())
        })
    );
    assert_eq!(
        wire::classify(r#"{"method":"m"}"#),
        Some(Classified::Notification { method: "m".into(), params: None })
    );
    // A truthy non-string method without an id matched no client case.
    assert_eq!(wire::classify(r#"{"method":5,"params":{}}"#), None);
    assert_eq!(
        wire::classify(r#"{"id":null,"method":["a",null,{}]}"#),
        Some(Classified::Request {
            id: "null".into(),
            method: r#"["a",null,{}]"#.into(),
            params: None,
            refusal: Some((-32601.0, "CoC does not handle a,,[object Object]".into())),
        })
    );
    assert_eq!(
        wire::classify(r#"{"id":1e21,"method":"x","params":[1]}"#),
        Some(Classified::Request {
            id: "1e+21".into(),
            method: "\"x\"".into(),
            params: Some("[1]".into()),
            refusal: Some((-32601.0, "CoC does not handle x".into())),
        })
    );
    assert_eq!(
        wire::classify(r#"{"id":3,"error":{"code":{"k":1},"message":false}}"#),
        Some(Classified::Response {
            id: 3.0,
            outcome: Err(CodexRpcError {
                code: Some(r#"{"k":1}"#.into()),
                message: "false".into()
            })
        })
    );
    assert_eq!(
        wire::classify(r#"{"id":3,"method":0,"error":[]}"#),
        Some(Classified::Response {
            id: 3.0,
            outcome: Err(CodexRpcError { code: None, message: "Codex app-server error".into() })
        })
    );
    assert_eq!(
        wire::classify(r#"{"id":4}"#),
        Some(Classified::Response { id: 4.0, outcome: Ok(None) })
    );
    for ignored in
        ["nope", "[1]", "null", "1", "\u{feff}{}", r#"{"id":"1","result":{}}"#, r#"{"result":{}}"#]
    {
        assert_eq!(wire::classify(ignored), None, "{ignored}");
    }
}

#[test]
fn converts_values_like_javascript_string() {
    let cases = [
        ("null", "null"),
        ("true", "true"),
        ("-0", "0"),
        ("1e21", "1e+21"),
        ("0.000001", "0.000001"),
        ("1e-7", "1e-7"),
        ("\"s\"", "s"),
        ("{}", "[object Object]"),
        ("[1,[2,null],\"x\"]", "1,2,,x"),
    ];
    for (input, expected) in cases {
        assert_eq!(js_string(&Json::parse(input).unwrap()), expected, "{input}");
    }
}

// ---- process handling --------------------------------------------------------

#[test]
fn reports_a_missing_program_as_node_did() {
    let options =
        CodexAppServerSpawnOptions { command: "codex-no-such-cli".into(), ..Default::default() };
    let error = CodexAppServerConnection::spawn(&options.to_spawn_options(), |_| {}).err().unwrap();
    assert_eq!(error, "spawn codex-no-such-cli ENOENT");
}

#[test]
fn appends_the_app_server_arguments() {
    let options = CodexAppServerSpawnOptions {
        command: "node".into(),
        prefix_args: vec!["codex.js".into()],
        env: None,
    };
    assert_eq!(
        options.to_spawn_options().args,
        vec!["codex.js", "app-server", "--listen", "stdio://"]
    );
}

/// Stderr: chunks are kept while under 8,192 UTF-16 units, and the exit
/// message carries the last 500 of the trimmed text.
#[test]
fn exit_message_keeps_the_stderr_head_and_quotes_its_tail() {
    if !node_available() {
        return;
    }
    let script = "process.stderr.write('a'.repeat(600) + ' \\n', () => process.exit(4));";
    let options = CodexAppServerSpawnOptions {
        command: "node".into(),
        prefix_args: vec!["-e".into(), script.into()],
        env: None,
    };
    let (sender, events) = mpsc::channel();
    let connection = CodexAppServerConnection::spawn(&options.to_spawn_options(), move |batch| {
        let _ = sender.send(batch);
    })
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    let reason = loop {
        let batch = events.recv_timeout(Duration::from_millis(50)).unwrap_or_default();
        if let Some(CodexAppServerEvent::Closed { reason }) = batch.into_iter().last() {
            break reason;
        }
        assert!(Instant::now() < deadline, "no exit");
    };
    assert_eq!(reason, format!("Codex app-server exited (exit code 4): {}", "a".repeat(500)));
    assert_eq!(connection.request("m", None), Err(CallError::Closed(reason)));
}

/// A server→client request is refused on the wire before the caller hears
/// of it.
#[test]
fn refuses_server_requests_without_the_caller() {
    if !node_available() {
        return;
    }
    let script = r#"
        process.stdout.write('{"id":"q","method":"item/tool/call"}\n');
        process.stdin.on('data', d => { process.stdout.write(JSON.stringify({ method: 'echo', params: { line: String(d) } }) + '\n'); });
    "#;
    let options = CodexAppServerSpawnOptions {
        command: "node".into(),
        prefix_args: vec!["-e".into(), script.into()],
        env: None,
    };
    let (sender, events) = mpsc::channel();
    let connection = CodexAppServerConnection::spawn(&options.to_spawn_options(), move |batch| {
        let _ = sender.send(batch);
    })
    .unwrap();
    let mut seen = vec![];
    let deadline = Instant::now() + Duration::from_secs(15);
    while seen.len() < 2 {
        assert!(Instant::now() < deadline, "saw only {seen:?}");
        if let Ok(batch) = events.recv_timeout(Duration::from_millis(50)) {
            seen.extend(batch);
        }
    }
    assert_eq!(
        seen[0],
        CodexAppServerEvent::Request {
            id: "\"q\"".into(),
            method: "\"item/tool/call\"".into(),
            params: None
        }
    );
    let line = r#"{"jsonrpc":"2.0","id":"q","error":{"code":-32601,"message":"CoC does not handle item/tool/call"}}"#;
    assert_eq!(
        seen[1],
        CodexAppServerEvent::Notification {
            method: "echo".into(),
            params: Some(format!(
                "{{\"line\":{}}}",
                serde_json::to_string(&format!("{line}\n")).unwrap()
            )),
        }
    );
    connection.dispose();
    assert_eq!(connection.closed_reason().as_deref(), Some("Codex app-server closed"));
}
