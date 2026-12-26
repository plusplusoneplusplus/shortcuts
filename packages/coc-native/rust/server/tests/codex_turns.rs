//! Codex turns run in coc-server for Node (`codex_turns.rs`), against the
//! core's fake `codex app-server` (`core/tests/fixtures/codex_client/
//! fake-app-server.mjs`, run with `node`; skipped when `node` is missing).
//! Each turn is also run in-process, on the same `CodexClient` and `ExecTurn`
//! the addon gives Node, and both must say the same.

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use bytes::Bytes;
use coc_native_core::codex::client::{CodexClient, ThreadOptions, TurnOutput};
use coc_native_core::codex::exec_turn::{ExecAction, ExecTurn};
use coc_native_core::codex::{rpc, CodexAppServerSpawnOptions};
use coc_native_core::transcripts::json::Json;
use coc_server::codex_turns::CodexTurns;
use coc_server::internal::{self, Registry, Secret};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::watch;

const WAIT: Duration = Duration::from_secs(20);

fn node() -> Option<String> {
    let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    Command::new(&node).arg("--version").output().ok().filter(|o| o.status.success()).map(|_| node)
}

struct Fake {
    node: String,
    script: String,
    log: PathBuf,
    _dir: tempfile::TempDir,
}

impl Fake {
    fn new() -> Option<Self> {
        let node = node()?;
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log.txt");
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../core/tests/fixtures/codex_client/fake-app-server.mjs");
        Some(Self { node, script: script.to_string_lossy().into_owned(), log, _dir: dir })
    }

    fn env(&self) -> Vec<(String, String)> {
        let mut env: Vec<(String, String)> = std::env::vars().collect();
        env.push(("FAKE_CODEX_LOG".into(), self.log.to_string_lossy().into_owned()));
        env
    }

    /// The `spawn` field of a channel call.
    fn spawn(&self) -> Value {
        self.spawn_with(&[])
    }

    /// The `spawn` field with more environment.
    fn spawn_with(&self, more: &[(&str, &str)]) -> Value {
        let mut env: serde_json::Map<String, Value> =
            self.env().into_iter().map(|(k, v)| (k, Value::String(v))).collect();
        for (key, value) in more {
            env.insert((*key).to_owned(), json!(value));
        }
        json!({ "command": self.node, "prefixArgs": [self.script], "env": env })
    }

    fn spawn_options_with(&self, more: &[(&str, &str)]) -> CodexAppServerSpawnOptions {
        let mut options = self.spawn_options();
        let env = options.env.get_or_insert_with(Vec::new);
        env.extend(more.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())));
        options
    }

    fn spawn_options(&self) -> CodexAppServerSpawnOptions {
        CodexAppServerSpawnOptions {
            command: self.node.clone(),
            prefix_args: vec![self.script.clone()],
            env: Some(self.env()),
        }
    }

    fn log(&self) -> Vec<String> {
        std::fs::read_to_string(&self.log)
            .map(|text| text.lines().map(str::to_owned).collect())
            .unwrap_or_default()
    }
}

macro_rules! fake {
    () => {
        match Fake::new() {
            Some(fake) => fake,
            None => {
                eprintln!("skipped: node not found");
                return;
            }
        }
    };
}

struct Channel {
    addr: std::net::SocketAddr,
    turns: CodexTurns,
}

async fn channel() -> Channel {
    let turns = CodexTurns::default();
    let mut registry = Registry::default();
    turns.register(&mut registry);
    let listener = internal::bind_loopback().await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (listening, _) = watch::channel(None);
    tokio::spawn(internal::serve(listener, Secret::new("s"), registry, listening));
    Channel { addr, turns }
}

impl Channel {
    async fn open(&self, op: &str, body: Value) -> Response<Incoming> {
        let stream = TcpStream::connect(self.addr).await.unwrap();
        let (mut sender, conn) =
            hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
        tokio::spawn(conn);
        let req = Request::post(format!("/__coc_internal/v1/store/codex_turns/{op}"))
            .header("host", self.addr.to_string())
            .header("content-type", "application/json")
            .header("x-coc-front", "s")
            .body(Full::new(Bytes::from(body.to_string())))
            .unwrap();
        sender.send_request(req).await.unwrap()
    }

    /// A unary operation's `{"result"}` or `{"error"}`.
    async fn call(&self, op: &str, body: Value) -> Value {
        let res = self.open(op, body).await;
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// A whole `run`: its lines, without `event` and `ping` lines, and how
    /// many `event` lines came.
    async fn run(&self, body: Value) -> (Vec<Value>, usize) {
        let res = self.open("run", body).await;
        assert_eq!(res.status(), 200);
        assert_eq!(res.headers()["content-type"], "application/x-ndjson");
        let bytes = tokio::time::timeout(WAIT, res.into_body().collect())
            .await
            .expect("the turn ends")
            .unwrap()
            .to_bytes();
        split(&bytes)
    }
}

fn split(bytes: &[u8]) -> (Vec<Value>, usize) {
    let text = String::from_utf8_lossy(bytes);
    assert!(text.is_empty() || text.ends_with('\n'), "{text}");
    let lines: Vec<Value> = text.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    let events = lines.iter().filter(|l| l["kind"] == "event").count();
    let rest = lines.into_iter().filter(|l| l["kind"] != "event" && l["kind"] != "ping").collect();
    (rest, events)
}

fn run_body(fake: &Fake, client: &str, run: &str, thread: Option<&str>, prompt: &str) -> Value {
    json!({
        "client": client,
        "idleClose": true,
        "run": run,
        "spawn": fake.spawn(),
        "threadId": thread,
        "options": {},
        "inputJson": serde_json::to_string(prompt).unwrap(),
        "contextWindow": 1000,
    })
}

/// The same turn in-process, as Node's Codex service runs it through the
/// addon: the client's outputs through `ExecTurn`, as channel lines.
fn in_process(spawn: CodexAppServerSpawnOptions, thread: Option<&str>, prompt: &str) -> Vec<Value> {
    let client = CodexClient::new(true);
    let (tx, rx) = std::sync::mpsc::channel();
    client.run_turn(
        spawn,
        thread.map(str::to_owned),
        ThreadOptions::default(),
        serde_json::to_string(prompt).unwrap(),
        Box::new(move |batch| {
            for output in batch {
                let _ = tx.send(output);
            }
        }),
    );
    let mut exec = ExecTurn::new(Some(1000.0));
    let mut lines = Vec::new();
    // Without a working directory Node's file diffs find no repository, so a
    // file change gets its `changes` back and no diff.
    fn apply(
        exec: &mut ExecTurn,
        actions: Vec<ExecAction>,
        lines: &mut Vec<Value>,
    ) -> Result<(), String> {
        for action in actions {
            lines.push(match action {
                ExecAction::SessionId(id) => json!({ "kind": "sessionId", "text": id }),
                ExecAction::Inventory => json!({ "kind": "inventory" }),
                ExecAction::Chunk(text) => json!({ "kind": "chunk", "text": text }),
                ExecAction::Tool(text) => json!({ "kind": "tool", "text": text }),
                ExecAction::Fail(message) => return Err(message),
                ExecAction::Enrich(changes) => {
                    let parameters =
                        Json::Obj(vec![("changes".into(), Json::parse(&changes).unwrap())]);
                    let more = exec.enriched(parameters, 0.0);
                    apply(exec, more, lines)?;
                    continue;
                }
            });
        }
        Ok(())
    }
    let line = |action: ExecAction| match action {
        ExecAction::Inventory => json!({ "kind": "inventory" }),
        other => panic!("not at the end: {other:?}"),
    };
    loop {
        match rx.recv_timeout(WAIT).expect("turn output") {
            TurnOutput::Event(text) => {
                let actions = exec.push(&Json::parse(&text).unwrap(), 0.0);
                if let Err(message) = apply(&mut exec, actions, &mut lines) {
                    lines.push(json!({ "kind": "error", "message": message }));
                    return lines;
                }
            }
            TurnOutput::Approval(_) => panic!("no approvals in these cases"),
            TurnOutput::Done => {
                lines.extend(exec.finish().into_iter().map(line));
                lines.push(json!({
                    "kind": "done",
                    "response": exec.response(),
                    "tokenUsage": exec.token_usage(),
                    "toolCalls": exec.tool_calls(),
                }));
                return lines;
            }
            TurnOutput::Error(message) => {
                lines.push(json!({ "kind": "error", "message": message }));
                return lines;
            }
        }
    }
}

#[tokio::test]
async fn a_turn_streams_its_outputs_and_matches_the_in_process_turn() {
    let fake = fake!();
    let channel = channel().await;
    let (lines, events) = channel.run(run_body(&fake, "c1", "r1", None, "hello")).await;
    assert!(events >= 3, "{events}");
    assert_eq!(
        lines,
        vec![
            json!({ "kind": "sessionId", "text": "thread-1" }),
            json!({ "kind": "inventory" }),
            json!({ "kind": "chunk", "text": "echo: hello" }),
            json!({
                "kind": "done",
                "response": "echo: hello",
                "tokenUsage": r#"{"inputTokens":10,"outputTokens":5,"cacheReadTokens":2,"cacheWriteTokens":0,"totalTokens":15,"turnCount":1,"tokenLimit":1000,"currentTokens":15}"#,
                "toolCalls": "[]",
            }),
        ]
    );
    let expected = tokio::task::spawn_blocking({
        let spawn = fake.spawn_options();
        move || in_process(spawn, None, "hello")
    })
    .await
    .unwrap();
    assert_eq!(lines, expected);
}

/// Lines with tool times and checklist ids, which differ per run, named.
fn stable(lines: &[Value]) -> String {
    let text = serde_json::to_string(lines).unwrap();
    let text = regex::Regex::new(r":todo:[0-9a-f-]{36}").unwrap().replace_all(&text, ":todo:<id>");
    let text = regex::Regex::new(r#"(start|end)Time\\":[0-9.e+]+"#)
        .unwrap()
        .replace_all(&text, "${1}Time\\\":<t>");
    text.into_owned()
}

#[tokio::test]
async fn streamed_text_and_failures_match_the_in_process_turn() {
    let fake = fake!();
    let channel = channel().await;
    for (n, prompt, thread) in [
        (1, "stream please", None),
        (2, "please fail", None),
        (3, "hello again", Some("missing")),
        (4, "resumed", Some("thread-9")),
        (5, "write files", None),
    ] {
        let body = run_body(&fake, &format!("c{n}"), &format!("r{n}"), thread, prompt);
        let (lines, _) = channel.run(body).await;
        let expected = tokio::task::spawn_blocking({
            let spawn = fake.spawn_options();
            let thread = thread.map(str::to_owned);
            move || in_process(spawn, thread.as_deref(), prompt)
        })
        .await
        .unwrap();
        assert_eq!(stable(&lines), stable(&expected), "{prompt}");
        if prompt == "write files" {
            let tools = lines.iter().filter(|l| l["kind"] == "tool").count();
            assert!(tools >= 4, "a file change and a checklist: {lines:?}");
        }
    }
    let (failed, _) = channel.run(run_body(&fake, "c5", "r5", None, "please fail")).await;
    assert_eq!(failed.last().unwrap(), &json!({ "kind": "error", "message": "model refused" }));
    let (missing, _) = channel.run(run_body(&fake, "c6", "r6", Some("missing"), "x")).await;
    assert_eq!(missing.len(), 1, "{missing:?}");
    assert_eq!(missing[0]["kind"], "error");
    let (streamed, _) = channel.run(run_body(&fake, "c7", "r7", None, "stream please")).await;
    let chunks: Vec<&str> = streamed
        .iter()
        .filter(|l| l["kind"] == "chunk")
        .map(|l| l["text"].as_str().unwrap())
        .collect();
    assert_eq!(chunks.concat(), streamed.last().unwrap()["response"].as_str().unwrap());
}

#[tokio::test]
async fn a_spawn_failure_ends_the_turn_with_the_addons_message() {
    let fake = fake!();
    let channel = channel().await;
    let mut body = run_body(&fake, "c1", "r1", None, "hello");
    body["spawn"]["command"] = json!("/no/such/codex-binary");
    let (lines, events) = channel.run(body).await;
    assert_eq!(events, 0);
    let spawn = CodexAppServerSpawnOptions {
        command: "/no/such/codex-binary".into(),
        prefix_args: vec![fake.script.clone()],
        env: None,
    };
    let expected =
        tokio::task::spawn_blocking(move || in_process(spawn, None, "hello")).await.unwrap();
    assert_eq!(lines, expected);
    let message = lines[0]["message"].as_str().unwrap();
    assert!(message.starts_with("spawn /no/such/codex-binary ENOENT"), "{message}");

    let answer = channel
        .call("connect", json!({ "client": "c2", "spawn": { "command": "/no/such/codex-binary" } }))
        .await;
    assert_eq!(answer["result"]["error"], message);
    let answer = channel.call("connect", json!({ "client": "c3", "spawn": fake.spawn() })).await;
    assert_eq!(answer["result"], json!({}));
}

/// Reads a streamed run line by line.
struct Stream {
    body: Incoming,
    buffered: String,
}

impl Stream {
    async fn next(&mut self) -> Option<Value> {
        loop {
            if let Some(newline) = self.buffered.find('\n') {
                let line: String = self.buffered.drain(..=newline).collect();
                return Some(serde_json::from_str(line.trim_end()).unwrap());
            }
            let frame = tokio::time::timeout(WAIT, self.body.frame()).await.expect("a line")?;
            if let Ok(data) = frame.unwrap().into_data() {
                self.buffered.push_str(&String::from_utf8_lossy(&data));
            }
        }
    }

    /// The next line that is not an `event` or `ping`.
    async fn next_output(&mut self) -> Option<Value> {
        loop {
            let line = self.next().await?;
            if line["kind"] != "event" && line["kind"] != "ping" {
                return Some(line);
            }
        }
    }
}

async fn stream(channel: &Channel, body: Value) -> Stream {
    let res = channel.open("run", body).await;
    assert_eq!(res.status(), 200);
    Stream { body: res.into_body(), buffered: String::new() }
}

#[tokio::test]
async fn cancel_stops_the_turn_as_request_aborted() {
    let fake = fake!();
    let channel = channel().await;
    let mut run = stream(&channel, run_body(&fake, "c1", "r1", None, "please wait")).await;
    assert_eq!(run.next_output().await.unwrap()["kind"], "sessionId");
    assert_eq!(run.next_output().await.unwrap()["kind"], "inventory");
    assert_eq!(channel.call("cancel", json!({ "run": "r1" })).await, json!({ "result": null }));
    assert_eq!(
        run.next_output().await.unwrap(),
        json!({ "kind": "error", "message": "Request aborted" })
    );
    assert!(run.next().await.is_none(), "the error is the last line");
    assert!(fake.log().iter().any(|line| line == "turn/interrupt"), "{:?}", fake.log());
    // An unknown or finished run is nothing to cancel.
    assert_eq!(channel.call("cancel", json!({ "run": "r1" })).await, json!({ "result": null }));
}

#[tokio::test]
async fn a_closed_stream_cancels_the_turn() {
    let fake = fake!();
    let channel = channel().await;
    let mut run = stream(&channel, run_body(&fake, "c1", "r1", None, "please wait")).await;
    assert_eq!(run.next_output().await.unwrap()["kind"], "sessionId");
    drop(run);
    let deadline = tokio::time::Instant::now() + WAIT;
    while !fake.log().iter().any(|line| line == "turn/interrupt") {
        assert!(tokio::time::Instant::now() < deadline, "no interrupt: {:?}", fake.log());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn steering_and_approvals_reach_the_running_turn() {
    let fake = fake!();
    let channel = channel().await;
    let mut run = stream(&channel, run_body(&fake, "c1", "r1", None, "please wait")).await;
    assert_eq!(run.next_output().await.unwrap()["text"], "thread-1");
    let input = serde_json::to_string("go left").unwrap();
    let mut steered = json!(false);
    let deadline = tokio::time::Instant::now() + WAIT;
    while steered != json!(true) {
        assert!(tokio::time::Instant::now() < deadline);
        let body = json!({ "client": "c1", "threadId": "thread-1", "inputJson": input });
        steered = channel.call("steer", body).await["result"].clone();
    }
    let mut last = Value::Null;
    while let Some(line) = run.next_output().await {
        last = line;
    }
    assert_eq!(last["response"], "steered: go left");
    let unknown = json!({ "client": "nope", "threadId": "thread-1", "inputJson": input });
    assert_eq!(channel.call("steer", unknown).await, json!({ "result": false }));

    let mut body = run_body(&fake, "c2", "r2", None, "approve this");
    body["options"] = json!({ "approvalPolicy": "untrusted" });
    let mut run = stream(&channel, body).await;
    let approval = loop {
        let line = run.next_output().await.unwrap();
        if line["kind"] == "approval" {
            break line;
        }
    };
    let request: Value = serde_json::from_str(approval["request"].as_str().unwrap()).unwrap();
    assert_eq!(request["cwd"], "/tmp");
    let id = request["approvalId"].clone();
    let answer = json!({ "run": "r2", "approvalId": id, "allow": true });
    assert_eq!(channel.call("approve", answer).await, json!({ "result": null }));
    let mut last = Value::Null;
    while let Some(line) = run.next_output().await {
        last = line;
    }
    assert_eq!(last["response"], "decision:accept");
}

#[tokio::test]
async fn clients_stay_until_closed_and_closing_ends_their_turns() {
    let fake = fake!();
    let channel = channel().await;
    let mut body = run_body(&fake, "warm", "r1", None, "hello");
    body["idleClose"] = json!(false);
    let (first, _) = channel.run(body.clone()).await;
    assert_eq!(first[0]["text"], "thread-1");
    // The same client: one process, the thread still loaded.
    body["run"] = json!("r2");
    body["threadId"] = json!("thread-1");
    let (second, _) = channel.run(body.clone()).await;
    assert_eq!(second.last().unwrap()["response"], "echo: hello");
    assert_eq!(fake.log().iter().filter(|line| *line == "spawn").count(), 1, "{:?}", fake.log());
    assert_eq!(fake.log().iter().filter(|line| *line == "thread/resume").count(), 0);
    assert_eq!(channel.turns.client_count(), 1);

    body["run"] = json!("r3");
    body["inputJson"] = json!(serde_json::to_string("please wait").unwrap());
    let mut run = stream(&channel, body).await;
    // A resumed thread names no new session.
    assert_eq!(run.next_output().await.unwrap()["kind"], "inventory");
    assert_eq!(channel.call("close", json!({ "client": "warm" })).await, json!({ "result": null }));
    assert_eq!(
        run.next_output().await.unwrap(),
        json!({ "kind": "error", "message": "Codex app-server closed" })
    );
    assert_eq!(channel.turns.client_count(), 0);
}

#[tokio::test]
async fn bad_requests_are_refused_before_the_turn() {
    let fake = fake!();
    let channel = channel().await;
    let mut body = run_body(&fake, "c1", "r1", None, "hello");
    body["inputJson"] = json!("");
    let answer = channel.call("run", body).await;
    assert_eq!(
        answer,
        json!({ "error": { "code": "invalid_argument", "message": "`inputJson` is required" } })
    );
    let mut body = run_body(&fake, "c1", "r1", None, "hello");
    body["threadConfig"] = json!({ "not": "text" });
    let answer = channel.call("run", body).await;
    assert_eq!(answer["error"]["message"], "`threadConfig` must be JSON text or null");
    let answer = channel.call("cancel", json!({})).await;
    assert_eq!(answer["error"]["message"], "`run` is required");
    assert_eq!(channel.turns.client_count(), 0, "nothing was made");
}

#[tokio::test]
async fn thread_config_and_skill_roots_reach_the_client() {
    let fake = fake!();
    let channel = channel().await;
    let mut body = run_body(&fake, "c1", "r1", None, "hello");
    body["threadConfig"] = json!(r#"{"mcp_servers":{}}"#);
    let (lines, _) = channel.run(body).await;
    assert_eq!(lines.last().unwrap()["kind"], "done");
    assert!(fake.log().iter().any(|line| line == "thread/start config"), "{:?}", fake.log());
}

#[tokio::test]
async fn rate_limits_answer_as_the_in_process_read() {
    let fake = fake!();
    let channel = channel().await;
    for mode in ["", "error", "exit"] {
        let env: &[(&str, &str)] = if mode.is_empty() { &[] } else { &[("FAKE_RPC", mode)] };
        let answer = channel.call("rateLimits", json!({ "spawn": fake.spawn_with(env) })).await;
        let spawn = fake.spawn_options_with(env);
        let expected = tokio::task::spawn_blocking(move || {
            rpc::read_rate_limits(&spawn, rpc::RATE_LIMITS_TIMEOUT)
        })
        .await
        .unwrap();
        let expected = match expected {
            Ok(json) => json!({ "json": json }),
            Err(message) => json!({ "error": message }),
        };
        assert_eq!(answer["result"], expected, "{mode}");
    }
    let answer = channel.call("rateLimits", json!({ "spawn": fake.spawn() })).await;
    let limits: Value = serde_json::from_str(answer["result"]["json"].as_str().unwrap()).unwrap();
    assert_eq!(limits["rateLimits"]["primary"]["usedPercent"], 42);
    let answer = channel
        .call("rateLimits", json!({ "spawn": fake.spawn_with(&[("FAKE_RPC", "error")]) }))
        .await;
    assert_eq!(answer["result"], json!({ "error": "rate limits unavailable" }));
    let answer = channel
        .call("rateLimits", json!({ "spawn": { "command": "/no/such/codex-binary" } }))
        .await;
    let message = answer["result"]["error"].as_str().unwrap();
    assert!(message.starts_with("spawn /no/such/codex-binary ENOENT"), "{message}");
    let answer = channel.call("rateLimits", json!({})).await;
    assert_eq!(answer["error"]["message"], "`command` is required");
}

#[tokio::test]
async fn compaction_answers_as_the_in_process_compaction() {
    let fake = fake!();
    let channel = channel().await;
    for mode in ["", "item", "unsupported", "compact-error", "exit"] {
        let mut env = vec![("FAKE_RPC", mode)];
        if mode.is_empty() {
            env.clear();
            env.push(("FAKE_RPC", ""));
        }
        let body = json!({ "spawn": fake.spawn_with(&env), "threadId": "thread-3" });
        let answer = channel.call("compact", body).await;
        let spawn = fake.spawn_options_with(&env);
        let expected = tokio::task::spawn_blocking(move || rpc::compact_thread(&spawn, "thread-3"))
            .await
            .unwrap();
        let expected = match expected {
            Ok(done) => json!({
                "unsupported": false,
                "firstTotal": done.first_total,
                "latestTotal": done.latest_total,
            }),
            Err(rpc::CompactError::Unsupported) => json!({ "unsupported": true }),
            Err(rpc::CompactError::Failed(message)) => json!({ "error": message }),
        };
        assert_eq!(answer["result"], expected, "{mode}");
    }
    let body = json!({ "spawn": fake.spawn_with(&[("FAKE_RPC", "")]), "threadId": "thread-3" });
    let answer = channel.call("compact", body).await;
    assert_eq!(
        answer["result"],
        json!({ "unsupported": false, "firstTotal": 5000.0, "latestTotal": 1200.0 })
    );
    let body = json!({ "spawn": fake.spawn_with(&[("FAKE_RPC", "unsupported")]), "threadId": "t" });
    assert_eq!(channel.call("compact", body).await["result"], json!({ "unsupported": true }));
    let answer = channel.call("compact", json!({ "spawn": fake.spawn() })).await;
    assert_eq!(answer["error"]["message"], "`threadId` is required");
}

#[tokio::test]
async fn models_runs_debug_models_as_node_runs_it() {
    let Some(node) = node() else {
        eprintln!("skipped: node not found");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("codex.cjs");
    std::fs::write(
        &script,
        "const a = process.argv.slice(2).join(' ');\n\
         if (process.env.FAIL) { process.stderr.write('not signed in\\n'); process.exit(3); }\n\
         process.stdout.write(JSON.stringify({ args: a, models: [] }));\n",
    )
    .unwrap();
    let script = script.to_string_lossy().into_owned();
    let mut env: serde_json::Map<String, Value> =
        std::env::vars().map(|(k, v)| (k, Value::String(v))).collect();
    let spawn = json!({ "command": node, "prefixArgs": [script], "env": env.clone() });
    let channel = channel().await;
    let answer = channel.call("models", json!({ "spawn": spawn })).await;
    assert_eq!(answer["result"], json!({ "stdout": r#"{"args":"debug models","models":[]}"# }));
    env.insert("FAIL".into(), json!("1"));
    let spawn = json!({ "command": node, "prefixArgs": [script], "env": env });
    let answer = channel.call("models", json!({ "spawn": spawn })).await;
    assert_eq!(
        answer["result"]["error"],
        json!(format!("Command failed: {node} {script} debug models\nnot signed in\n"))
    );
    let answer =
        channel.call("models", json!({ "spawn": { "command": "/no/such/codex-binary" } })).await;
    assert_eq!(answer["result"]["error"], "spawn /no/such/codex-binary ENOENT");
}

#[tokio::test]
async fn a_quiet_turn_ends_at_its_idle_window_or_wall_clock_cap() {
    let fake = fake!();
    let channel = channel().await;
    for (n, field, kind, message) in [
        (1, "idleTimeoutMs", "idle", "Request idle-timed out after 300ms with no activity"),
        (2, "timeoutMs", "wallClock", "Request timed out after 300ms"),
    ] {
        let run = format!("r-{kind}");
        let mut body = run_body(&fake, &format!("c-{kind}"), &run, None, "please wait");
        body[field] = json!(300);
        let (lines, _) = channel.run(body).await;
        assert_eq!(
            lines.last().unwrap(),
            &json!({ "kind": "error", "message": message, "timeout": kind }),
            "{lines:?}"
        );
        let deadline = tokio::time::Instant::now() + WAIT;
        while fake.log().iter().filter(|line| *line == "turn/interrupt").count() < n {
            assert!(tokio::time::Instant::now() < deadline, "no interrupt: {:?}", fake.log());
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    // Off (absent, zero) and a turn that ends first: no timeout.
    let mut body = run_body(&fake, "c-off", "r-off", None, "hello");
    body["idleTimeoutMs"] = json!(0);
    body["timeoutMs"] = json!(60_000);
    let (lines, _) = channel.run(body).await;
    assert_eq!(lines.last().unwrap()["kind"], "done");
    let mut body = run_body(&fake, "c-bad", "r-bad", None, "hello");
    body["idleTimeoutMs"] = json!("soon");
    let answer = channel.call("run", body).await;
    assert_eq!(answer["error"]["message"], "`idleTimeoutMs` must be a number");
}

/// Codex adds a message to a turn that still runs on its thread, so one sent
/// after a timeout would end with the interrupted turn.
#[tokio::test]
async fn the_turn_after_a_timeout_gets_a_process_of_its_own() {
    let running = ("FAKE_INTERRUPT_MS", "400");
    let starting = ("FAKE_TURN_START_MS", "1200");
    for slow in [running, starting] {
        let fake = fake!();
        let channel = channel().await;
        let mut body = run_body(&fake, "c1", "r1", None, "please wait");
        body["spawn"] = fake.spawn_with(&[slow]);
        body["timeoutMs"] = json!(800);
        let (lines, _) = channel.run(body).await;
        assert_eq!(lines.last().unwrap()["timeout"], "wallClock", "{slow:?}: {lines:?}");
        let (lines, _) = channel.run(run_body(&fake, "c1", "r2", Some("thread-1"), "hello")).await;
        assert_eq!(lines.last().unwrap()["response"], "echo: hello", "{slow:?}: {lines:?}");
        assert_eq!(
            fake.log(),
            [
                "spawn",
                "initialize",
                "initialized",
                "thread/start",
                "turn/start",
                "turn/interrupt",
                "spawn",
                "initialize",
                "initialized",
                "thread/resume",
                "turn/start",
            ],
            "{slow:?}"
        );
    }
}

#[tokio::test]
async fn an_unanswered_approval_is_not_idle() {
    // The idle window has to cover what is activity-free but not blocked: the
    // fake's start before its question, and its answer after the decline. A
    // slow runner (Windows CI) takes well over 200ms for those; one second is
    // still far below the wait below.
    const IDLE: Duration = Duration::from_millis(1_000);
    let fake = fake!();
    let channel = channel().await;
    let mut body = run_body(&fake, "c1", "r1", None, "approve this");
    body["options"] = json!({ "approvalPolicy": "untrusted" });
    body["idleTimeoutMs"] = json!(IDLE.as_millis() as u64);
    let mut run = stream(&channel, body).await;
    let approval = loop {
        let line = run.next_output().await.expect("the run asks before it ends");
        assert_ne!(line["kind"], "error", "the run ended before its question: {line}");
        if line["kind"] == "approval" {
            break line;
        }
    };
    // Well past the idle window while the question waits.
    tokio::time::sleep(IDLE * 5 / 2).await;
    let request: Value = serde_json::from_str(approval["request"].as_str().unwrap()).unwrap();
    let answer = json!({ "run": "r1", "approvalId": request["approvalId"], "allow": false });
    assert_eq!(channel.call("approve", answer).await, json!({ "result": null }));
    let mut last = Value::Null;
    while let Some(line) = run.next_output().await {
        last = line;
    }
    assert_eq!(last["kind"], "done", "{last}");
    assert_eq!(last["response"], "decision:decline");
}
