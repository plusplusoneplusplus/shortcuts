//! Claude queries and turns run in coc-server for Node (`claude_turns.rs`),
//! against the core's scripted Claude Code CLI
//! (`core/tests/fixtures/claude/fake-cli.cjs`, run with `node`; skipped when
//! `node` is missing). Translated frames are also run through the same
//! `ClaudeTurn` the addon gives Node, and both must say the same.

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use bytes::Bytes;
use coc_native_core::claude::{ClaudeTurn, ClaudeTurnAction};
use coc_native_core::transcripts::json::Json;
use coc_server::claude_turns::ClaudeTurns;
use coc_server::internal::{self, Registry, Secret};
use http_body_util::{BodyExt, Full};
use hyper::body::{Frame, Incoming};
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};

const WAIT: Duration = Duration::from_secs(20);

fn node() -> Option<String> {
    let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    Command::new(&node).arg("--version").output().ok().filter(|o| o.status.success()).map(|_| node)
}

fn fake_cli() -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../core/tests/fixtures/claude/fake-cli.cjs")
        .to_string_lossy()
        .into_owned()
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
    turns: ClaudeTurns,
}

async fn channel() -> Channel {
    let turns = ClaudeTurns::default();
    let mut registry = Registry::default();
    turns.register(&mut registry);
    let listener = internal::bind_loopback().await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (listening, _) = watch::channel(None);
    tokio::spawn(internal::serve(listener, Secret::new("s"), registry, listening));
    Channel { addr, turns }
}

/// An `open` stream's lines as they come (pings dropped).
struct Lines {
    rx: mpsc::UnboundedReceiver<Value>,
    _stop: Option<tokio::task::JoinHandle<()>>,
}

impl Lines {
    async fn next(&mut self) -> Option<Value> {
        tokio::time::timeout(WAIT, self.rx.recv()).await.expect("a line in time")
    }

    async fn expect(&mut self, kind: &str) -> Value {
        let line = self.next().await.unwrap_or_else(|| panic!("stream ended before `{kind}`"));
        assert_eq!(line["kind"], kind, "{line}");
        line
    }

    /// Every line until the stream ends.
    async fn rest(&mut self) -> Vec<Value> {
        let mut lines = Vec::new();
        while let Some(line) = self.next().await {
            lines.push(line);
        }
        lines
    }
}

impl Channel {
    async fn send(&self, op: &str, body: Value) -> Response<Incoming> {
        let stream = TcpStream::connect(self.addr).await.unwrap();
        let (mut sender, conn) =
            hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
        tokio::spawn(conn);
        let req = Request::post(format!("/__coc_internal/v1/store/claude_turns/{op}"))
            .header("host", self.addr.to_string())
            .header("content-type", "application/json")
            .header("x-coc-front", "s")
            .body(Full::new(Bytes::from(body.to_string())))
            .unwrap();
        sender.send_request(req).await.unwrap()
    }

    async fn call(&self, op: &str, body: Value) -> Value {
        let res = self.send(op, body).await;
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn open(&self, body: Value) -> Lines {
        let res = self.send("open", body).await;
        assert_eq!(res.status(), 200);
        assert_eq!(res.headers()["content-type"], "application/x-ndjson");
        let (tx, rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            let mut body = res.into_body();
            let mut pending = String::new();
            while let Some(Ok(frame)) = body.frame().await {
                let Ok(data) = Frame::into_data(frame) else { continue };
                pending.push_str(&String::from_utf8_lossy(&data));
                while let Some(newline) = pending.find('\n') {
                    let line: Value = serde_json::from_str(&pending[..newline]).unwrap();
                    pending.drain(..=newline);
                    if line["kind"] != "ping" {
                        let _ = tx.send(line);
                    }
                }
            }
        });
        Lines { rx, _stop: Some(task) }
    }
}

fn open_body(node: &str, query: &str, translate: bool) -> Value {
    json!({
        "query": query,
        "launch": { "command": node, "args": [fake_cli()] },
        "initialize": "{\"hooks\":{\"PostToolUse\":[]}}",
        "bidirectional": false,
        "translate": translate,
    })
}

fn user(text: &str) -> String {
    json!({ "type": "user", "message": { "role": "user", "content": text }, "parent_tool_use_id": null })
        .to_string()
}

fn stream_json_args() -> Value {
    json!(["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"])
}

async fn wait_until(what: &str, check: impl Fn() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !check() {
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The addon's `ClaudeTurnOutput`s, as the channel sends them.
fn outputs(actions: Vec<ClaudeTurnAction>) -> Vec<Value> {
    actions
        .into_iter()
        .map(|action| match action {
            ClaudeTurnAction::Chunk(text) => json!({ "kind": "chunk", "text": text }),
            ClaudeTurnAction::SessionId(id) => json!({ "kind": "sessionId", "text": id }),
            ClaudeTurnAction::Inventory(Some(frame)) => {
                json!({ "kind": "inventory", "json": frame })
            }
            ClaudeTurnAction::Inventory(None) => json!({ "kind": "inventory" }),
            ClaudeTurnAction::Settle => json!({ "kind": "settle" }),
            ClaudeTurnAction::Fail(error) => json!({ "kind": "fail", "text": error }),
            other => panic!("unexpected action {other:?}"),
        })
        .collect()
}

#[tokio::test]
async fn a_plain_query_starts_initializes_answers_control_requests_and_ends() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "q1", false)).await;
    let spawned = lines.expect("spawned").await;
    assert!(spawned["pid"].as_u64().unwrap() > 0);
    let init = lines.expect("initialized").await;
    // The script's own path is not in its argv: the stream-json flags come last.
    assert_eq!(
        init["response"],
        json!({ "argv": stream_json_args(), "hooks": { "PostToolUse": [] } })
    );
    assert_eq!(channel.turns.query_count(), 1);

    let echo = channel.call("control", json!({ "query": "q1", "subtype": "echo" })).await;
    assert_eq!(echo, json!({ "result": { "response": {} } }));
    let fail = channel.call("control", json!({ "query": "q1", "subtype": "fail" })).await;
    assert_eq!(fail, json!({ "result": { "error": "nope" } }));

    let sent = channel.call("input", json!({ "query": "q1", "message": user("hi") })).await;
    assert_eq!(sent, json!({ "result": true }));
    let assistant = lines.expect("frame").await;
    let frame: Value = serde_json::from_str(assistant["line"].as_str().unwrap()).unwrap();
    assert_eq!(frame["message"]["content"][0]["text"], "echo: hi");
    assert!(assistant.get("first").is_none(), "untranslated: {assistant}");
    let result = lines.expect("frame").await;
    assert!(result["line"].as_str().unwrap().contains("\"result\""));

    // Not bidirectional: the input ends at once, and the CLI exits 0.
    assert_eq!(channel.call("endInput", json!({ "query": "q1" })).await, json!({ "result": null }));
    let closed = lines.expect("closed").await;
    assert_eq!(closed["reason"], "Claude Code process exited with code 0");
    assert_eq!(closed["exitError"], Value::Null);
    assert!(lines.next().await.is_none());
    wait_until("the query to go", || channel.turns.query_count() == 0).await;
    let gone = channel.call("input", json!({ "query": "q1", "message": user("x") })).await;
    assert_eq!(gone["error"]["code"], "not_found");
}

#[tokio::test]
async fn a_cli_request_goes_to_node_and_its_answer_back() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "q2", false)).await;
    lines.expect("spawned").await;
    lines.expect("initialized").await;
    let asking = {
        let addr = channel.addr;
        let turns = channel.turns.clone();
        tokio::spawn(async move {
            Channel { addr, turns }
                .call("control", json!({ "query": "q2", "subtype": "ask" }))
                .await
        })
    };
    let request = lines.expect("request").await;
    assert_eq!(request["requestId"], "\"cli-1\"");
    assert_eq!(request["subtype"], "can_use_tool");
    assert_eq!(request["request"]["tool_name"], "Bash");
    let answer = channel
        .call(
            "respond",
            json!({ "query": "q2", "requestId": "\"cli-1\"", "result": "{\"behavior\":\"allow\"}" }),
        )
        .await;
    assert_eq!(answer, json!({ "result": null }));
    assert_eq!(asking.await.unwrap(), json!({ "result": { "response": { "behavior": "allow" } } }));
    let bad = channel.call("respond", json!({ "query": "q2", "requestId": "\"x\"" })).await;
    assert_eq!(bad["error"]["code"], "invalid_argument");
    channel.call("kill", json!({ "query": "q2" })).await;
    let closed = lines.expect("closed").await;
    assert_eq!(closed["reason"], "Claude Code process closed");
}

#[tokio::test]
async fn an_exit_with_an_error_ends_with_its_reason() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "q3", false)).await;
    lines.expect("spawned").await;
    lines.expect("initialized").await;
    let answer = channel.call("control", json!({ "query": "q3", "subtype": "exit" })).await;
    assert_eq!(
        answer,
        json!({ "result": { "error": "Claude Code process exited with code 3\nstderr: bye" } })
    );
    let closed = lines.expect("closed").await;
    assert_eq!(closed["reason"], "Claude Code process exited with code 3\nstderr: bye");
    assert_eq!(closed["exitError"], "Claude Code process exited with code 3\nstderr: bye");
    assert!(lines.next().await.is_none());
}

#[tokio::test]
async fn close_lets_the_cli_exit_and_a_spawn_failure_is_a_line() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "q4", false)).await;
    lines.expect("spawned").await;
    lines.expect("initialized").await;
    assert_eq!(channel.call("close", json!({ "query": "q4" })).await, json!({ "result": null }));
    let closed = lines.expect("closed").await;
    assert_eq!(closed["reason"], "Claude Code process exited with code 0");
    // Closing again, or closing what is gone, is fine.
    assert_eq!(channel.call("close", json!({ "query": "q4" })).await, json!({ "result": null }));
    let after = channel.call("input", json!({ "query": "q4", "message": user("x") })).await;
    assert!(
        after == json!({ "result": false }) || after["error"]["code"] == "not_found",
        "{after}"
    );

    let mut body = open_body(&node, "q5", false);
    body["launch"]["command"] = json!("/no/such/claude-binary");
    let mut lines = channel.open(body).await;
    let failed = lines.expect("spawnFailed").await;
    assert!(
        failed["message"].as_str().unwrap().starts_with("Failed to spawn Claude Code process:"),
        "{failed}"
    );
    assert!(lines.next().await.is_none());
    assert_eq!(channel.turns.query_count(), 0);
}

#[tokio::test]
async fn frames_wait_for_their_turn_and_translate_as_in_node() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "q6", true)).await;
    lines.expect("spawned").await;
    lines.expect("initialized").await;
    channel.call("input", json!({ "query": "q6", "message": user("hi") })).await;
    // No turn yet: nothing comes.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(lines.rx.try_recv().is_err());

    let turn = json!({ "query": "q6", "turn": "t1", "promptUuid": "p-1", "sessionId": "s-1", "live": true });
    assert_eq!(channel.call("turn", turn).await, json!({ "result": null }));
    let mut node_turn = ClaudeTurn::new("p-1".into(), "s-1".into(), true);
    for _ in 0..2 {
        let line = lines.expect("frame").await;
        assert_eq!(line["turn"], "t1");
        let frame = Json::parse(line["line"].as_str().unwrap()).unwrap();
        assert_eq!(line["first"], json!(outputs(node_turn.push(frame))));
        assert_eq!(line["second"], json!(outputs(node_turn.process())));
        let states = line["states"].as_array().unwrap();
        assert!(states[0]["seq"].as_u64() < states[1]["seq"].as_u64());
        assert_eq!(states[1]["accepted"], node_turn.accepted());
        assert_eq!(states[1]["sessionId"], "s-1");
    }
    assert_eq!(node_turn.response(), "echo: hi");

    // The live turn settled: the next message's frames wait for the next turn.
    channel.call("input", json!({ "query": "q6", "message": user("again") })).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(lines.rx.try_recv().is_err());
    let turn = json!({ "query": "q6", "turn": "t2", "promptUuid": "p-2", "sessionId": "s-1", "live": true });
    channel.call("turn", turn).await;
    let line = lines.expect("frame").await;
    assert_eq!(line["turn"], "t2");
    assert_eq!(line["second"], json!([{ "kind": "chunk", "text": "echo: again" }]));

    // Turn operations answer their outputs and the state.
    let usage = channel
        .call(
            "turnOp",
            json!({ "turn": "t1", "op": "addContextUsage", "context": "{\"totalTokens\":42,\"maxTokens\":1000}" }),
        )
        .await;
    assert_eq!(usage["result"]["outputs"], json!([]));
    assert!(usage["result"]["state"]["tokenUsage"].as_str().unwrap().contains("42"));
    let stop = channel.call("turnOp", json!({ "turn": "t1", "op": "stopBackgroundTasks" })).await;
    assert_eq!(stop["result"]["outputs"], Value::Null);
    assert_eq!(channel.turns.turn_count(), 2);
    for turn in ["t1", "t2"] {
        let down = channel.call("turnOp", json!({ "turn": turn, "op": "teardown" })).await;
        assert_eq!(down["result"]["outputs"], json!([]));
    }
    assert_eq!(channel.turns.turn_count(), 0);
    let missing = channel.call("turnOp", json!({ "turn": "t1", "op": "teardown" })).await;
    assert_eq!(missing["error"]["code"], "not_found");
    let unknown = channel.call("turnOp", json!({ "turn": "t1", "op": "explode" })).await;
    assert_eq!(unknown["error"]["code"], "invalid_argument");

    // A CLI that exits while no turn reads waits, `closed` included, for one.
    channel.call("endInput", json!({ "query": "q6" })).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let line = lines.expect("frame").await; // the result of `again`, still t2's
    assert_eq!(line["turn"], "t2");
    assert!(lines.rx.try_recv().is_err());
    let turn = json!({ "query": "q6", "turn": "t3", "promptUuid": "p-3", "sessionId": "s-1", "live": false });
    channel.call("turn", turn).await;
    let rest = lines.rest().await;
    assert_eq!(rest.last().unwrap()["kind"], "closed", "{rest:?}");
}

#[tokio::test]
async fn a_node_that_goes_away_kills_the_cli() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "q7", false)).await;
    lines.expect("spawned").await;
    lines.expect("initialized").await;
    lines._stop.take().unwrap().abort();
    drop(lines);
    wait_until("the query to go", || channel.turns.query_count() == 0).await;
}

#[tokio::test]
async fn bad_requests_are_refused() {
    let channel = channel().await;
    let res = channel.send("open", json!({ "launch": { "command": "x" } })).await;
    assert_eq!(res.status(), 400);
    let res = channel.send("open", json!({ "query": "q", "launch": {} })).await;
    assert_eq!(res.status(), 400);
    let res = channel
        .send("open", json!({ "query": "q", "launch": { "command": "x" }, "initialize": "{" }))
        .await;
    assert_eq!(res.status(), 400);
    let missing = channel.call("control", json!({ "query": "nope", "subtype": "interrupt" })).await;
    assert_eq!(missing["error"]["code"], "not_found");
    assert_eq!(channel.call("kill", json!({ "query": "nope" })).await, json!({ "result": null }));
}
