//! ACP turns run in coc-server for Node (`acp_turns.rs`), against the core's
//! mock ACP agent (`core/tests/fixtures/acp_turn/mock-agent.mjs`, run with
//! `node`; skipped when `node` is missing).

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use bytes::Bytes;
use coc_server::acp_turns::AcpTurns;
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
    turns: AcpTurns,
}

async fn channel() -> Channel {
    let turns = AcpTurns::default();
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
    reader: tokio::task::JoinHandle<()>,
}

impl Lines {
    async fn next(&mut self) -> Option<Value> {
        tokio::time::timeout(WAIT, self.rx.recv()).await.expect("a line in time")
    }

    /// The next line of `kind`, skipping others.
    async fn until(&mut self, kind: &str) -> Value {
        loop {
            let line = self.next().await.unwrap_or_else(|| panic!("ended before `{kind}`"));
            if line["kind"] == kind {
                return line;
            }
        }
    }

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
        let req = Request::post(format!("/__coc_internal/v1/store/acp_turns/{op}"))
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
        let reader = tokio::spawn(async move {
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
        Lines { rx, reader }
    }

    async fn prompt(&self, turn: &str, text: &str) -> Value {
        self.call("prompt", json!({ "turn": turn, "text": text, "attachments": [] })).await
    }

    async fn all_gone(&self) {
        let deadline = tokio::time::Instant::now() + WAIT;
        while self.turns.count() > 0 {
            assert!(tokio::time::Instant::now() < deadline, "the turn is still there");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

fn agent(node: &str) -> Value {
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../core/tests/fixtures/acp_turn/mock-agent.mjs");
    json!({ "command": node, "args": [script.to_string_lossy()] })
}

fn open_body(node: &str, turn: &str) -> Value {
    json!({ "turn": turn, "agent": agent(node), "cwd": env!("CARGO_MANIFEST_DIR"), "mcpServers": [] })
}

#[tokio::test]
async fn a_turn_streams_its_outputs_and_ends_once() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "t1")).await;
    assert_eq!(lines.next().await.unwrap(), json!({ "kind": "started" }));
    let opened = lines.next().await.unwrap();
    assert_eq!(opened["kind"], "opened");
    assert!(opened["sessionId"].as_str().unwrap().starts_with("mock-"));
    assert_eq!(channel.prompt("t1", "hi").await, json!({ "result": true }));
    let rest: Vec<Value> =
        lines.rest().await.into_iter().filter(|line| line["kind"] != "activity").collect();
    assert_eq!(
        rest,
        [
            json!({ "kind": "text", "text": "Echo: ", "newBlock": false }),
            json!({ "kind": "text", "text": "hi", "newBlock": false }),
            json!({ "kind": "ended", "stopReason": "end_turn" }),
        ]
    );
    channel.all_gone().await;
    // As on an ended turn in Node: nothing happens.
    assert_eq!(channel.prompt("t1", "x").await, json!({ "result": false }));
    assert_eq!(channel.call("dispose", json!({ "turn": "t1" })).await, json!({ "result": false }));
}

#[tokio::test]
async fn a_permission_waits_for_its_answer() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "t2")).await;
    lines.until("opened").await;
    channel.prompt("t2", "PERMISSION").await;
    let ask = lines.until("permission").await;
    assert_eq!(ask["toolCallId"], "p1");
    let answer = json!({ "turn": "t2", "ask": ask["ask"], "approved": true, "lasting": true, "cancel": false });
    assert_eq!(channel.call("answer", answer).await, json!({ "result": true }));
    let text = lines.until("text").await;
    assert_eq!(text["text"], "permission:always");
}

#[tokio::test]
async fn cancel_dispose_and_a_node_that_goes_away_end_the_turn() {
    let node = node!();
    let channel = channel().await;
    let mut hang = Vec::new();
    for turn in ["cancel", "dispose", "gone"] {
        let mut lines = channel.open(open_body(&node, turn)).await;
        lines.until("opened").await;
        channel.prompt(turn, "HANG").await;
        lines.until("text").await;
        hang.push(lines);
    }
    assert_eq!(channel.turns.count(), 3);
    channel.call("cancel", json!({ "turn": "cancel" })).await;
    assert_eq!(hang[0].until("ended").await["stopReason"], "cancelled");
    channel.call("dispose", json!({ "turn": "dispose" })).await;
    assert_eq!(hang[1].until("error").await["message"], "connection disposed");
    hang[2].reader.abort();
    channel.all_gone().await;
}

#[tokio::test]
async fn an_agent_that_cannot_start_or_resume_says_why() {
    let node = node!();
    let channel = channel().await;
    let mut body = open_body(&node, "t3");
    body["agent"] = json!({ "command": "/no/such/agent", "args": [] });
    let mut lines = channel.open(body).await;
    let error = lines.until("error").await;
    assert!(error["message"].as_str().unwrap().contains("failed to start '/no/such/agent'"));
    assert!(lines.next().await.is_none());

    let mut body = open_body(&node, "t4");
    body["sessionId"] = json!("mock-1");
    body["strictResume"] = json!(true);
    let mut env: serde_json::Map<String, Value> =
        std::env::vars().map(|(key, value)| (key, Value::String(value))).collect();
    env.insert("MOCK_ACP_NO_LOAD".into(), json!("1"));
    body["agent"]["env"] = Value::Object(env);
    let mut lines = channel.open(body).await;
    assert_eq!(lines.until("error").await, json!({ "kind": "error", "noLoadSession": true }));
}

#[tokio::test]
async fn bad_requests_are_refused() {
    let node = node!();
    let channel = channel().await;
    let bad = channel.call("open", json!({ "turn": "t" })).await;
    assert_eq!(bad["error"]["code"], "invalid_argument");
    let mut lines = channel.open(open_body(&node, "twice")).await;
    lines.until("opened").await;
    let again = channel.call("open", open_body(&node, "twice")).await;
    assert_eq!(again["error"]["code"], "invalid_argument");
}

#[tokio::test]
async fn a_probe_answers_whether_the_agent_can_be_used() {
    let node = node!();
    let channel = channel().await;
    let ok = channel.call("probe", json!({ "agent": agent(&node), "timeoutMs": 15_000 })).await;
    assert_eq!(ok, json!({ "result": {} }));
    let missing =
        json!({ "agent": { "command": "/no/such/agent", "args": [] }, "timeoutMs": 1000 });
    let failed = channel.call("probe", missing).await;
    assert!(failed["result"]["error"].as_str().unwrap().contains("failed to start"), "{failed}");
}
