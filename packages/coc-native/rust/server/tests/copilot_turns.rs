//! Copilot CLI connections run in coc-server for Node (`copilot_turns.rs`),
//! against the core's fake CLI (`core/tests/fixtures/copilot/fake-cli.cjs`,
//! run with `node`; skipped when `node` is missing). What the channel streams
//! must be what the addon's connection gives Node in-process.

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use bytes::Bytes;
use coc_native_core::copilot::{CopilotConnection, CopilotSpawnOptions, HEADLESS_ARGS};
use coc_native_core::jsonrpc_stdio::Event;
use coc_server::copilot_turns::CopilotTurns;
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

fn script() -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../core/tests/fixtures/copilot/fake-cli.cjs")
        .to_string_lossy()
        .into_owned()
}

/// The CLI's whole environment: only what the test gives it.
fn env() -> serde_json::Map<String, Value> {
    let mut env = serde_json::Map::new();
    if let Ok(path) = std::env::var("PATH") {
        env.insert("PATH".into(), Value::String(path));
    }
    if let Ok(root) = std::env::var("SystemRoot") {
        env.insert("SystemRoot".into(), Value::String(root));
    }
    env.insert("FAKE_SECRET".into(), Value::String("given".into()));
    env
}

fn open_body(node: &str, conn: &str) -> Value {
    json!({ "conn": conn, "command": node, "args": [script(), "--extra"], "env": env() })
}

macro_rules! node {
    () => {
        match node() {
            Some(node) => node,
            None => {
                eprintln!("skipped: node not found");
                return;
            }
        }
    };
}

struct Channel {
    addr: std::net::SocketAddr,
    turns: CopilotTurns,
}

async fn channel() -> Channel {
    let turns = CopilotTurns::default();
    let mut registry = Registry::default();
    turns.register(&mut registry);
    let listener = internal::bind_loopback().await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (listening, _) = watch::channel(None);
    tokio::spawn(internal::serve(listener, Secret::new("s"), registry, listening));
    Channel { addr, turns }
}

/// An open stream, read line by line.
struct Lines {
    body: Incoming,
    buffered: String,
}

impl Lines {
    /// The next line that is not a `ping`, or `None` once the stream ended.
    async fn next(&mut self) -> Option<Value> {
        loop {
            if let Some(end) = self.buffered.find('\n') {
                let line: String = self.buffered.drain(..=end).collect();
                let value: Value = serde_json::from_str(line.trim_end()).unwrap();
                if value["kind"] == "ping" {
                    continue;
                }
                return Some(value);
            }
            let frame = tokio::time::timeout(WAIT, self.body.frame()).await.expect("a line")?;
            if let Ok(data) = frame.unwrap().into_data() {
                self.buffered.push_str(std::str::from_utf8(&data).unwrap());
            }
        }
    }
}

impl Channel {
    async fn send(&self, op: &str, body: Value) -> Response<Incoming> {
        let stream = TcpStream::connect(self.addr).await.unwrap();
        let (mut sender, conn) =
            hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
        tokio::spawn(conn);
        let req = Request::post(format!("/__coc_internal/v1/store/copilot_turns/{op}"))
            .header("host", self.addr.to_string())
            .header("content-type", "application/json")
            .header("x-coc-front", "s")
            .body(Full::new(Bytes::from(body.to_string())))
            .unwrap();
        sender.send_request(req).await.unwrap()
    }

    /// A unary operation's `{"result"}` or `{"error"}`.
    async fn call(&self, op: &str, body: Value) -> Value {
        let res = self.send(op, body).await;
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn open(&self, body: Value) -> Lines {
        let res = self.send("open", body).await;
        assert_eq!(res.status(), 200);
        assert_eq!(res.headers()["content-type"], "application/x-ndjson");
        Lines { body: res.into_body(), buffered: String::new() }
    }

    async fn request(&self, conn: &str, tag: u64, method: &str, params: Value) -> Value {
        let body =
            json!({ "conn": conn, "tag": tag, "method": method, "params": params.to_string() });
        self.call("request", body).await
    }

    async fn wait_for_count(&self, count: usize) {
        let deadline = tokio::time::Instant::now() + WAIT;
        while self.turns.connection_count() != count {
            assert!(tokio::time::Instant::now() < deadline, "connections never reached {count}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// The same request in-process, on the connection the addon gives Node.
fn in_process(
    node: &str,
    method: &str,
    params: Value,
) -> Event<String, Result<String, coc_native_core::jsonrpc_stdio::wire::RpcError>> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut args = vec![script(), "--extra".to_owned()];
    args.extend(HEADLESS_ARGS.iter().map(|a| (*a).to_owned()));
    let env = env().into_iter().map(|(k, v)| (k, v.as_str().unwrap().to_owned())).collect();
    let options = CopilotSpawnOptions { command: node.to_owned(), args, cwd: None, env: Some(env) };
    let connection = CopilotConnection::spawn(&options, move |batch| {
        for event in batch {
            let _ = tx.send(event);
        }
    })
    .unwrap();
    connection.request(method, Some(&params.to_string())).unwrap();
    let event = rx.recv_timeout(WAIT).unwrap();
    connection.dispose();
    event
}

#[tokio::test]
async fn requests_and_responses_match_the_in_process_connection() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "c1")).await;
    let started = lines.next().await.unwrap();
    assert_eq!(started["kind"], "started");
    assert!(started["pid"].as_u64().unwrap() > 0);

    assert_eq!(channel.request("c1", 7, "connect", json!({})).await, json!({ "result": {} }));
    let line = lines.next().await.unwrap();
    assert_eq!(line["kind"], "response");
    assert_eq!(line["tag"], 7);
    // The prefix arguments, then the headless ones.
    let result: Value = serde_json::from_str(line["result"].as_str().unwrap()).unwrap();
    assert_eq!(
        result,
        json!({ "protocolVersion": 3, "argv": ["--extra", "--headless", "--no-auto-update", "--stdio"] })
    );
    let Event::Response { outcome: Ok(expected), .. } = in_process(&node, "connect", json!({}))
    else {
        panic!("a result")
    };
    assert_eq!(line["result"], expected.as_str());

    // An error answer, with its data as JSON text.
    channel.request("c1", 8, "fail", json!({})).await;
    let line = lines.next().await.unwrap();
    assert_eq!(
        line,
        json!({ "kind": "response", "tag": 8, "errorCode": -32001.0, "errorMessage": "nope", "errorData": "{\"why\":1}" })
    );
    let Event::Response { outcome: Err(error), .. } = in_process(&node, "fail", json!({})) else {
        panic!("an error")
    };
    assert_eq!(line["errorMessage"], error.message.as_str());
    assert_eq!(line["errorData"], error.data.unwrap().as_str());

    // Text keeps its characters; tags may be any JSON value.
    let body = json!({ "conn": "c1", "tag": "t-1", "method": "split" });
    assert_eq!(channel.call("request", body).await, json!({ "result": {} }));
    let line = lines.next().await.unwrap();
    assert_eq!(line["tag"], "t-1");
    assert_eq!(line["result"], "{\"text\":\"ünïcode\"}");

    // The CLI sees exactly the environment Node gave it.
    channel.request("c1", 9, "env", json!({ "name": "FAKE_SECRET" })).await;
    assert_eq!(lines.next().await.unwrap()["result"], "{\"value\":\"given\"}");
    channel.request("c1", 10, "env", json!({ "name": "HOME" })).await;
    assert_eq!(lines.next().await.unwrap()["result"], "{\"value\":null}");

    channel.call("dispose", json!({ "conn": "c1" })).await;
    // Disposed: the stream ends with no `closed` line, as the addon sends no event.
    assert_eq!(lines.next().await, None);
    assert_eq!(channel.turns.connection_count(), 0);
    assert_eq!(
        channel.request("c1", 11, "echo", json!({})).await,
        json!({ "result": { "error": "Copilot CLI connection closed" } })
    );
}

#[tokio::test]
async fn notifications_and_cli_requests_keep_their_order_and_get_answers() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "c2")).await;
    assert_eq!(lines.next().await.unwrap()["kind"], "started");

    channel.request("c2", 1, "notify_twice", json!({})).await;
    let first = lines.next().await.unwrap();
    assert_eq!(first["kind"], "notification");
    assert_eq!(first["method"], "session.event");
    let params: Value = serde_json::from_str(first["params"].as_str().unwrap()).unwrap();
    assert_eq!(params, json!({ "sessionId": "s", "event": { "type": "a" } }));
    let second = lines.next().await.unwrap();
    assert!(second["params"].as_str().unwrap().contains("héllo"));
    let third = lines.next().await.unwrap();
    assert_eq!((third["kind"].as_str(), third["tag"].as_u64()), (Some("response"), Some(1)));

    // A CLI request, answered by Node.
    channel.request("c2", 2, "ask", json!({})).await;
    let ask = lines.next().await.unwrap();
    assert_eq!(ask["kind"], "request");
    assert_eq!(ask["method"], "userInput.request");
    let id = ask["requestId"].as_str().unwrap().to_owned();
    let body = json!({ "conn": "c2", "requestId": id, "result": "{\"answer\":\"yes\"}" });
    assert_eq!(channel.call("respond", body).await, json!({ "result": {} }));
    let answered = lines.next().await.unwrap();
    assert_eq!(answered["tag"], 2);
    assert_eq!(answered["result"], "{\"answer\":\"yes\"}");

    // An error answer reaches it the same way.
    channel.request("c2", 3, "ask", json!({})).await;
    let ask = lines.next().await.unwrap();
    let body = json!({ "conn": "c2", "requestId": ask["requestId"], "code": -32603, "message": "no handler" });
    channel.call("respondError", body).await;
    let answered = lines.next().await.unwrap();
    assert!(answered["result"].as_str().unwrap().contains("no handler"), "{answered}");

    // A notification from Node is sent; bad params are refused.
    let body = json!({ "conn": "c2", "method": "ping", "params": "{}" });
    assert_eq!(channel.call("notify", body).await, json!({ "result": {} }));
    let body = json!({ "conn": "c2", "tag": 4, "method": "echo", "params": "{not json" });
    let answer = channel.call("request", body).await;
    assert!(answer["result"]["error"].as_str().unwrap().starts_with("invalid JSON"), "{answer}");
    channel.call("dispose", json!({ "conn": "c2" })).await;
}

#[tokio::test]
async fn an_exit_closes_the_stream_with_the_reason() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "c3")).await;
    assert_eq!(lines.next().await.unwrap()["kind"], "started");
    channel.request("c3", 1, "exit", json!({})).await;
    assert_eq!(
        lines.next().await.unwrap(),
        json!({ "kind": "closed", "reason": "CLI server exited with code 3\nstderr: bye" })
    );
    assert_eq!(lines.next().await, None);
    channel.wait_for_count(0).await;
    // As the addon says it: the request fails with the close reason.
    assert_eq!(
        channel.request("c3", 2, "echo", json!({})).await,
        json!({ "result": { "error": "Copilot CLI connection closed" } })
    );
}

#[tokio::test]
async fn end_input_lets_the_cli_exit_on_its_own() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "c4")).await;
    assert_eq!(lines.next().await.unwrap()["kind"], "started");
    channel.call("endInput", json!({ "conn": "c4" })).await;
    let closed = lines.next().await.unwrap();
    assert_eq!(closed["kind"], "closed");
    assert!(closed["reason"].as_str().unwrap().starts_with("CLI server exited with code 0"));
    channel.wait_for_count(0).await;
}

#[tokio::test]
async fn a_program_that_cannot_start_fails_with_the_addons_message() {
    let channel = channel().await;
    let body = json!({ "conn": "c5", "command": "/no/such/copilot-cli", "args": [], "env": env() });
    let mut lines = channel.open(body).await;
    let failed = lines.next().await.unwrap();
    assert_eq!(failed["kind"], "failed");
    let message = failed["message"].as_str().unwrap();
    assert!(message.starts_with("Failed to start CLI server:"), "{message}");
    let options = CopilotSpawnOptions {
        command: "/no/such/copilot-cli".into(),
        args: Vec::new(),
        cwd: None,
        env: Some(Vec::new()),
    };
    let expected = CopilotConnection::spawn(&options, |_| {}).err().unwrap();
    assert_eq!(message, expected);
    assert_eq!(lines.next().await, None);
    assert_eq!(channel.turns.connection_count(), 0);
}

#[tokio::test]
async fn bad_inputs_are_refused_before_anything_starts() {
    let node = node!();
    let channel = channel().await;
    // No environment: the CLI must never start with coc-server's own.
    let res = channel.send("open", json!({ "conn": "c6", "command": node, "args": [] })).await;
    assert_eq!(res.status(), 400);
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["error"]["code"], "invalid_argument");
    assert!(body["error"]["message"].as_str().unwrap().contains("`env` is required"));
    let res = channel.send("open", json!({ "command": node, "env": {} })).await;
    assert_eq!(res.status(), 400);
    let answer = channel.call("request", json!({ "conn": "c6", "method": "echo" })).await;
    assert_eq!(answer["error"]["message"], "`tag` is required");
    assert_eq!(channel.turns.connection_count(), 0);

    // One id, one connection.
    let mut lines = channel.open(open_body(&node, "c7")).await;
    assert_eq!(lines.next().await.unwrap()["kind"], "started");
    let res = channel.send("open", open_body(&node, "c7")).await;
    assert_eq!(res.status(), 400);
    // Calls on a connection that is not there do nothing.
    for (op, body) in [
        ("notify", json!({ "conn": "none", "method": "x" })),
        ("respond", json!({ "conn": "none", "requestId": "1", "result": "{}" })),
        ("respondError", json!({ "conn": "none", "requestId": "1", "code": 1, "message": "m" })),
        ("endInput", json!({ "conn": "none" })),
        ("dispose", json!({ "conn": "none" })),
    ] {
        assert_eq!(channel.call(op, body).await, json!({ "result": {} }), "{op}");
    }
    channel.call("dispose", json!({ "conn": "c7" })).await;
}

#[tokio::test]
async fn a_node_that_goes_away_kills_the_cli() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "c8")).await;
    let pid = lines.next().await.unwrap()["pid"].as_u64().unwrap();
    assert!(pid > 0);
    assert_eq!(channel.turns.connection_count(), 1);
    drop(lines);
    // The CLI is quiet, so the heartbeat notices; poke it to be quicker.
    channel.request("c8", 1, "echo", json!({})).await;
    channel.wait_for_count(0).await;
}

// ── Whole chat turns (`run`) ────────────────────────────────────────────────

/// A chat turn's fields, as coc's `copilot-server-run.ts` sends them.
fn turn(fields: Value) -> String {
    let mut turn = json!({
        "prompt": "hello", "timeoutMs": 20_000, "idleTimeoutMs": 20_000, "cwd": "/", "cocHome": "/coc",
        "tempDir": "/tmp", "deadline": 9e15, "interceptTools": [], "wantsChunks": true, "wantsUserInput": true,
    });
    for (key, value) in fields.as_object().unwrap() {
        turn[key] = value.clone();
    }
    turn.to_string()
}

impl Channel {
    async fn run(&self, conn: &str, run: &str, fields: Value) -> Lines {
        let res =
            self.send("run", json!({ "conn": conn, "run": run, "request": turn(fields) })).await;
        assert_eq!(res.status(), 200);
        Lines { body: res.into_body(), buffered: String::new() }
    }
}

impl Lines {
    /// The next line of `kind`; whatever comes before it is skipped.
    async fn until(&mut self, kind: &str) -> Value {
        loop {
            let line = self.next().await.expect("a line before the end");
            if line["kind"] == kind {
                return line;
            }
        }
    }

    async fn result(&mut self) -> Value {
        let done = self.until("done").await;
        assert_eq!(self.next().await, None, "`done` is the last line");
        serde_json::from_str(done["result"].as_str().unwrap()).unwrap()
    }
}

#[tokio::test]
async fn a_turn_runs_from_its_session_to_its_result() {
    let node = node!();
    let channel = channel().await;
    let mut cli = channel.open(open_body(&node, "r1")).await;
    assert_eq!(cli.next().await.unwrap()["kind"], "started");

    let mut lines = channel.run("r1", "turn-1", json!({ "sessionId": "chat" })).await;
    let mut seen = Vec::new();
    let mut text = String::new();
    let result: Value = loop {
        let line = lines.next().await.unwrap();
        match line["kind"].as_str().unwrap() {
            "chunk" => text.push_str(line["text"].as_str().unwrap()),
            "log" => {}
            "done" => break serde_json::from_str(line["result"].as_str().unwrap()).unwrap(),
            kind => seen.push(kind.to_owned()),
        }
    };
    assert_eq!(seen, ["started", "session", "running"]);
    assert_eq!(text, "echo: hello");
    assert_eq!(result["success"], true);
    assert_eq!(result["response"], "echo: hello");
    assert_eq!(result["sessionId"], "chat");

    // Over: nothing takes a steer, and the other operations do nothing.
    let steer = json!({ "run": "turn-1", "message": "{\"prompt\":\"x\"}" });
    assert_eq!(channel.call("steer", steer).await, json!({ "result": { "steered": false } }));
    for op in ["abort", "detach", "cancel"] {
        let answer = channel.call(op, json!({ "run": "turn-1" })).await;
        assert_eq!(answer, json!({ "result": {} }));
    }

    // The turn's events went to the turn; Node's own requests still work.
    channel.request("r1", 1, "echo", json!({ "a": 1 })).await;
    assert_eq!(cli.next().await.unwrap()["tag"], 1);
}

#[tokio::test]
async fn a_message_sent_as_soon_as_a_turn_takes_it_comes_after_the_prompt() {
    let node = node!();
    let channel = channel().await;
    let mut cli = channel.open(open_body(&node, "r2")).await;
    assert_eq!(cli.next().await.unwrap()["kind"], "started");
    for turn in 0..20 {
        let run = format!("turn-{turn}");
        let fields = json!({ "sessionId": run, "prompt": "please wait" });
        let mut lines = channel.run("r2", &run, fields).await;
        let steer = json!({ "run": run, "message": "{\"prompt\":\"now\"}" });
        while channel.call("steer", steer.clone()).await["result"]["steered"] == false {}
        assert_eq!(lines.result().await["response"], "steered: now");
    }
}

#[tokio::test]
async fn a_turn_asks_node_and_uses_its_answer_or_its_error() {
    let node = node!();
    let channel = channel().await;
    let mut cli = channel.open(open_body(&node, "r2")).await;
    assert_eq!(cli.next().await.unwrap()["kind"], "started");

    let mut lines = channel.run("r2", "asks", json!({ "prompt": "ask me" })).await;
    let ask = lines.until("ask").await;
    assert_eq!(ask["type"], "userInput");
    let payload: Value = serde_json::from_str(ask["payload"].as_str().unwrap()).unwrap();
    assert_eq!(payload["request"]["question"], "which one?");
    let answer = json!({ "run": "asks", "id": ask["id"], "result": "{\"answer\":\"b\"}" });
    channel.call("answer", answer).await;
    assert_eq!(lines.result().await["response"], "answer: {\"answer\":\"b\"}");

    let mut lines = channel.run("r2", "refuses", json!({ "prompt": "ask permission" })).await;
    let ask = lines.until("ask").await;
    assert_eq!(ask["type"], "permission");
    channel.call("answer", json!({ "run": "refuses", "id": ask["id"], "error": "gone" })).await;
    assert_eq!(lines.result().await["response"], "permission: user-not-available");
}

#[tokio::test]
async fn a_turn_ends_when_its_cli_or_its_node_goes_away() {
    let node = node!();
    let channel = channel().await;
    let mut cli = channel.open(open_body(&node, "r3")).await;
    assert_eq!(cli.next().await.unwrap()["kind"], "started");

    // Node drops the turn's stream: the session is aborted and left.
    let mut dropped = channel.run("r3", "dropped", json!({ "prompt": "please wait" })).await;
    dropped.until("running").await;
    drop(dropped);
    let gone = tokio::time::Instant::now() + WAIT;
    loop {
        let steer = json!({ "run": "dropped", "message": "{\"prompt\":\"x\"}" });
        if channel.call("steer", steer).await["result"]["steered"] == false {
            break;
        }
        assert!(tokio::time::Instant::now() < gone, "the dropped turn never ended");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Node disposes the CLI under a running turn.
    let mut lines = channel.run("r3", "disposed", json!({ "prompt": "please wait" })).await;
    lines.until("running").await;
    channel.call("dispose", json!({ "conn": "r3" })).await;
    let result = lines.result().await;
    assert_eq!(result["success"], false);
    assert!(result["error"].as_str().unwrap().starts_with("Copilot SDK error: Copilot CLI"));

    // No CLI, no turn: refused, never run elsewhere.
    let refused =
        channel.call("run", json!({ "conn": "r3", "run": "late", "request": turn(json!({})) }));
    assert_eq!(refused.await["error"]["code"], "unavailable");
    let refused = channel.call("run", json!({ "conn": "r3", "run": "bad", "request": "{" }));
    assert_eq!(refused.await["error"]["code"], "invalid_argument");
}
