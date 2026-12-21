//! The ACP wire layer against the TypeScript connection it replaced.
//!
//! `fixtures/acp/golden.json` was recorded by `fixtures/acp/generate-golden.cjs`
//! from the pre-port `AcpConnection` driving `fixtures/acp/fake-agent.cjs`
//! through every `scenarios.json` entry; [`Driver`] replays each one against
//! the native connection the way `replay.cjs` drove the TypeScript, and the
//! transcripts must match. The fake agent runs on `node`; without one on
//! `PATH` the replay is skipped.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use coc_native_core::acp::wire::{self, Inbound, LineSplitter, RpcError};
use coc_native_core::acp::{AcpConnection, AcpError, AcpEvent, AcpSpawnOptions};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp")
}

fn read_json(name: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(fixtures().join(name)).unwrap()).unwrap()
}

fn node_available() -> bool {
    std::process::Command::new("node").arg("--version").output().is_ok_and(|o| o.status.success())
}

/// `replay.cjs`'s `expand`: `{"$repeat": [text, n]}` becomes the repeated
/// text. Over [`Json`], so keys keep the order the scenario wrote them in.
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

/// `replay.cjs`'s `summarize`, plus every number as `f64` so `1` and `1.0`
/// compare equal however each side spelled them.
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

fn closed_error(tag: &str, reason: &str) -> Value {
    json!(["rejected", tag, "AcpConnectionClosedError", null, reason, "<undefined>"])
}

/// One scenario's client: the actions of `replay.cjs`, recording the same
/// transcript.
struct Driver {
    connection: Option<Arc<AcpConnection>>,
    events: Receiver<Vec<AcpEvent>>,
    pending: BTreeMap<u32, String>,
    transcript_events: Vec<Value>,
    settled: Vec<Value>,
    exit: Option<String>,
    closed: Vec<Value>,
    log: std::path::PathBuf,
}

impl Driver {
    fn start(name: &str, scenario: &Value, dir: &Path) -> Self {
        let (sender, events) = mpsc::channel();
        let (command, args) = match scenario["command"].as_str() {
            Some(command) => (command.to_owned(), vec![]),
            None => (
                "node".to_owned(),
                vec![
                    fixtures().join("fake-agent.cjs").to_string_lossy().into_owned(),
                    fixtures().join("scenarios.json").to_string_lossy().into_owned(),
                    name.to_owned(),
                ],
            ),
        };
        let mut env: Vec<(String, String)> = std::env::vars().collect();
        env.push(("ACP_FAKE_LOG".into(), dir.join("received.log").to_string_lossy().into_owned()));
        let options = AcpSpawnOptions {
            command,
            args,
            cwd: Some(dir.to_string_lossy().into_owned()),
            env: Some(env),
        };
        let mut driver = Self {
            connection: None,
            events,
            pending: BTreeMap::new(),
            transcript_events: vec![],
            settled: vec![],
            exit: None,
            closed: vec![],
            log: dir.join("received.log"),
        };
        match AcpConnection::spawn(&options, move |batch| {
            let _ = sender.send(batch);
        }) {
            Ok(connection) => driver.connection = Some(Arc::new(connection)),
            Err(reason) => driver.exit = Some(reason),
        }
        driver
    }

    fn handle(&mut self, event: AcpEvent) {
        match event {
            AcpEvent::Notification { method, params } => {
                self.transcript_events.push(json!(["notification", method, parse(&params)]))
            }
            AcpEvent::Request { id, method, params } => {
                self.transcript_events.push(json!(["request", method, parse(&params)]));
                let connection = Arc::clone(self.connection.as_ref().unwrap());
                match method.as_str() {
                    "client/ok" => {
                        connection.respond(&id, &format!("{{\"echo\":{params}}}")).unwrap()
                    }
                    "client/undefined" => connection.respond(&id, "{}").unwrap(),
                    "client/rpcError" => connection.respond_error(&id, -32001.0, "nope"),
                    "client/throw" => connection.respond_error(&id, -32603.0, "kaboom"),
                    "client/slow" => {
                        thread::spawn(move || {
                            thread::sleep(Duration::from_millis(50));
                            connection.respond(&id, "{\"slow\":true}").unwrap();
                        });
                    }
                    _ => connection.respond_error(
                        &id,
                        -32601.0,
                        &format!("Method not found: {method}"),
                    ),
                }
            }
            AcpEvent::Response { id, outcome } => {
                let tag = self.pending.remove(&id).expect("a response to a pending request");
                self.settled.push(match outcome {
                    Ok(result) => json!(["resolved", tag, parse(&result)]),
                    Err(RpcError { code, message, data }) => json!([
                        "rejected",
                        tag,
                        "AcpRpcError",
                        code,
                        message,
                        data.map_or_else(|| json!("<undefined>"), |d| parse(&d))
                    ]),
                });
            }
            AcpEvent::Closed { reason } => self.close(reason),
        }
    }

    fn close(&mut self, reason: String) {
        if self.exit.is_some() {
            return;
        }
        for tag in std::mem::take(&mut self.pending).into_values() {
            self.settled.push(closed_error(&tag, &reason));
        }
        self.exit = Some(reason);
    }

    fn pump_until(&mut self, what: &str, done: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !done(self) {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            if let Ok(batch) = self.events.recv_timeout(Duration::from_millis(5)) {
                batch.into_iter().for_each(|event| self.handle(event));
            }
        }
    }

    /// `ordered` is the same action as [`Json`], for its params.
    fn run(&mut self, action: &Value, ordered: &Json) {
        let action = action.as_object().unwrap();
        let params = |key: &str| ordered.get(key).map(|p| expand(p).stringify());
        if let Some(method) = action.get("request").and_then(Value::as_str) {
            let tag = action["tag"].as_str().unwrap().to_owned();
            let params = params("params");
            match (&self.exit, &self.connection) {
                (Some(reason), _) => self.settled.push(closed_error(&tag, reason)),
                (None, Some(connection)) => match connection.request(method, params.as_deref()) {
                    Ok(id) => {
                        self.pending.insert(id, tag);
                    }
                    Err(AcpError::Closed(_)) => {
                        // Closed natively; the Closed event fails it.
                        self.pending.insert(u32::MAX, tag);
                    }
                    Err(error) => panic!("{error}"),
                },
                (None, None) => unreachable!(),
            }
        } else if let Some(method) = action.get("notify").and_then(Value::as_str) {
            if let (None, Some(connection)) = (&self.exit, &self.connection) {
                connection.notify(method, params("params").as_deref()).unwrap();
            }
        } else if action.contains_key("settle") {
            self.pump_until("requests to settle", |d| d.pending.is_empty());
        } else if action.contains_key("exit") {
            self.pump_until("the exit", |d| d.exit.is_some());
        } else if action.contains_key("closed") {
            self.closed.push(json!(self.exit.is_some()));
        } else if let Some(ms) = action.get("sleep").and_then(Value::as_u64) {
            let until = Instant::now() + Duration::from_millis(ms);
            self.pump_until("the sleep", |_| Instant::now() >= until);
        } else if action.contains_key("dispose") {
            // The golden saw every outstanding request reach the agent before
            // the dispose; a slow node start must not drop one from `received`.
            let sent = self.pending.len();
            self.pump_until("the agent to log outstanding requests", |d| {
                std::fs::read_to_string(&d.log).map_or(0, |text| text.lines().count()) >= sent
            });
            if let Some(connection) = &self.connection {
                connection.dispose();
            }
            self.close(coc_native_core::acp::connection::DISPOSED_REASON.to_owned());
        }
    }
}

fn replay(name: &str, scenario: &Value, ordered: &Json) -> Value {
    let dir = tempfile::tempdir().unwrap();
    let mut driver = Driver::start(name, scenario, dir.path());
    let ordered = ordered.get("client").and_then(Json::as_array).unwrap();
    for (action, ordered) in scenario["client"].as_array().unwrap().iter().zip(ordered) {
        driver.run(action, ordered);
    }
    let until = Instant::now() + Duration::from_millis(20);
    driver.pump_until("the tail", |_| Instant::now() >= until);
    if let Some(connection) = &driver.connection {
        connection.dispose();
    }
    let received: Vec<Value> = std::fs::read_to_string(dir.path().join("received.log"))
        .unwrap_or_default()
        .lines()
        .map(parse)
        .collect();
    summarize(&json!({
        "events": driver.transcript_events,
        "settled": driver.settled,
        "exit": driver.exit,
        "closed": driver.closed,
        "received": received,
    }))
}

#[test]
fn replays_the_typescript_goldens() {
    if !node_available() {
        eprintln!("skipping: no `node` on PATH for the fake ACP agent");
        return;
    }
    let scenarios = read_json("scenarios.json");
    let text = std::fs::read_to_string(fixtures().join("scenarios.json")).unwrap();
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
    assert!(ran >= 9, "ran {ran} scenarios");
}

// ---- wire, sans IO -----------------------------------------------------------

#[test]
fn splits_lines_across_reads_and_keeps_split_characters() {
    let mut splitter = LineSplitter::new();
    assert!(splitter.push(b"{\"a\":").is_empty());
    let emoji = "🎉".as_bytes();
    assert!(splitter.push(&[b"1}\n  \r\n\"".as_slice(), &emoji[..2]].concat()).len() == 1);
    assert_eq!(
        splitter.push(&[&emoji[2..], b"\"\r\n\xEF\xBB\xBFx\npartial"].concat()),
        vec!["\"🎉\"", "x"]
    );
    assert!(splitter.push(b"").is_empty());
}

#[test]
fn classifies_messages_like_the_typescript() {
    let notification = wire::parse_line(r#"{"method":"m","params":{"b":1,"a":2}}"#);
    assert_eq!(
        notification,
        Some(Inbound::Notification { method: "m".into(), params: r#"{"b":1,"a":2}"#.into() })
    );
    assert_eq!(
        wire::parse_line(r#"{"id":"xA","method":"m"}"#),
        Some(Inbound::Request { id: "\"xA\"".into(), method: "m".into(), params: "{}".into() })
    );
    assert_eq!(
        wire::parse_line(r#"{"id":2e0,"method":"m","params":7}"#),
        Some(Inbound::Request { id: "2".into(), method: "m".into(), params: "{}".into() })
    );
    assert_eq!(
        wire::parse_line(r#"{"id":3,"error":{"code":-5,"message":"no","data":[1, 2]}}"#),
        Some(Inbound::Response {
            id: 3.0,
            outcome: Err(RpcError {
                code: -5.0,
                message: "no".into(),
                data: Some("[1, 2]".into())
            })
        })
    );
    assert_eq!(
        wire::parse_line(r#"{"id":3,"error":"","result":null}"#),
        Some(Inbound::Response { id: 3.0, outcome: Ok("{}".into()) })
    );
    for ignored in ["nope", "[1]", "null", "1", r#"{"id":"1","result":{}}"#, r#"{"result":{}}"#] {
        assert_eq!(wire::parse_line(ignored), None, "{ignored}");
    }
}

#[test]
fn encodes_lines_like_json_stringify() {
    assert_eq!(
        wire::request_line(4, "a\"b\u{1}é", Some("{\"x\":1}")),
        "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"a\\\"b\\u0001é\",\"params\":{\"x\":1}}\n"
    );
    assert_eq!(wire::notification_line("n", None), "{\"jsonrpc\":\"2.0\",\"method\":\"n\"}\n");
    assert_eq!(
        wire::error_line("\"i\"", -32601.0, "x\ny"),
        "{\"jsonrpc\":\"2.0\",\"id\":\"i\",\"error\":{\"code\":-32601,\"message\":\"x\\ny\"}}\n"
    );
    assert_eq!(wire::result_line("0", "[]"), "{\"jsonrpc\":\"2.0\",\"id\":0,\"result\":[]}\n");
    assert_eq!(wire::checked_json(" {\"a\": 1} ").unwrap(), "{\"a\": 1}");
    assert!(wire::checked_json("{").is_err());
}

// ---- process handling --------------------------------------------------------

#[test]
fn reports_a_missing_program_as_node_did() {
    let options = AcpSpawnOptions { command: "acp-no-such-agent-cli".into(), ..Default::default() };
    let error = AcpConnection::spawn(&options, |_| {}).err().unwrap();
    assert_eq!(
        error,
        "failed to start 'acp-no-such-agent-cli': spawn acp-no-such-agent-cli ENOENT"
    );
}

#[test]
fn rejects_invalid_params_and_calls_after_dispose() {
    if !node_available() {
        return;
    }
    let options = AcpSpawnOptions {
        command: "node".into(),
        args: vec!["-e".into(), "setInterval(() => {}, 1000)".into()],
        ..Default::default()
    };
    let connection = AcpConnection::spawn(&options, |_| {}).unwrap();
    assert!(matches!(connection.request("m", Some("{")), Err(AcpError::InvalidJson(_))));
    assert_eq!(connection.request("m", None), Ok(1));
    connection.dispose();
    assert_eq!(connection.closed_reason().as_deref(), Some("connection disposed"));
    assert_eq!(connection.request("m", None), Err(AcpError::Closed("connection disposed".into())));
    assert_eq!(connection.notify("m", None), Ok(()));
}

/// Dispose kills the agent's whole tree, not just the agent.
#[cfg(unix)]
#[test]
fn dispose_kills_the_process_group() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("grandchild.pid");
    let options = AcpSpawnOptions {
        command: "sh".into(),
        args: vec!["-c".into(), format!("sleep 60 & echo $! > '{}'; wait", pid_file.display())],
        ..Default::default()
    };
    let (sender, events) = mpsc::channel();
    let connection = AcpConnection::spawn(&options, move |batch| {
        let _ = sender.send(batch);
    })
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let pid = loop {
        if let Some(pid) =
            std::fs::read_to_string(&pid_file).ok().filter(|text| text.ends_with('\n'))
        {
            break pid.trim().to_owned();
        }
        assert!(Instant::now() < deadline, "grandchild never started");
        thread::sleep(Duration::from_millis(10));
    };
    connection.dispose();
    // A killed grandchild can linger as a zombie when PID 1 doesn't reap (CI
    // containers), and `kill -0` still succeeds on zombies: count those as gone.
    let alive = || {
        std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid]).output().is_ok_and(
            |out| {
                let stat = String::from_utf8_lossy(&out.stdout);
                let stat = stat.trim();
                !stat.is_empty() && !stat.starts_with('Z')
            },
        )
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    while alive() {
        assert!(Instant::now() < deadline, "grandchild {pid} survived dispose");
        thread::sleep(Duration::from_millis(20));
    }
    // Dispose closes without an event.
    thread::sleep(Duration::from_millis(100));
    assert!(events
        .try_iter()
        .all(|batch| !batch.iter().any(|e| matches!(e, AcpEvent::Closed { .. }))));
}

/// A prompt far larger than a pipe buffer never blocks the caller, even
/// while the agent is not reading.
#[test]
fn writes_never_block_the_caller() {
    if !node_available() {
        return;
    }
    let options = AcpSpawnOptions {
        command: "node".into(),
        args: vec!["-e".into(), "setTimeout(() => process.stdin.resume(), 300)".into()],
        ..Default::default()
    };
    let connection = AcpConnection::spawn(&options, |_| {}).unwrap();
    let big = serde_json::to_string(&"z".repeat(1024 * 1024)).unwrap();
    let started = Instant::now();
    for _ in 0..2 {
        connection.notify("big", Some(&format!("{{\"t\":{big}}}"))).unwrap();
    }
    assert!(started.elapsed() < Duration::from_millis(250), "{:?}", started.elapsed());
    connection.dispose();
}
