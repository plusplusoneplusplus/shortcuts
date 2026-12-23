//! Claude Code CLI queries (`claude_turns.rs`) and whole chat turns
//! (`claude_run.rs`) run in coc-server for Node, against scripted CLIs run
//! with `node` (skipped when `node` is missing): the core's
//! `core/tests/fixtures/claude/fake-cli.cjs` for queries, and for turns the
//! one coc's parity test runs with either owner
//! (`packages/coc/test/fixtures/claude-remote/fake-claude.cjs`).

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use bytes::Bytes;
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
        self.stream("open", body).await
    }

    async fn stream(&self, op: &str, body: Value) -> Lines {
        let res = self.send(op, body).await;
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

fn open_body(node: &str, query: &str) -> Value {
    json!({
        "query": query,
        "launch": { "command": node, "args": [fake_cli()] },
        "initialize": "{\"hooks\":{\"PostToolUse\":[]}}",
        "bidirectional": false,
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

#[tokio::test]
async fn a_plain_query_starts_initializes_answers_control_requests_and_ends() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "q1")).await;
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
    let mut lines = channel.open(open_body(&node, "q2")).await;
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
    let mut lines = channel.open(open_body(&node, "q3")).await;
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
    let mut lines = channel.open(open_body(&node, "q4")).await;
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

    let mut body = open_body(&node, "q5");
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
async fn a_node_that_goes_away_kills_the_cli() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.open(open_body(&node, "q7")).await;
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

// ── Whole turns ─────────────────────────────────────────────────────────────

fn turn_cli() -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../coc/test/fixtures/claude-remote/fake-claude.cjs")
        .to_string_lossy()
        .into_owned()
}

fn run_body(node: &str, run: &str, prompt: &str) -> Value {
    json!({
        "run": run,
        "launch": { "command": node, "args": [turn_cli()] },
        "initialize": "{\"hooks\":{\"PostToolUse\":[{\"hookCallbackIds\":[\"hook_0\"]}]}}",
        "bidirectional": true,
        "content": json!(prompt).to_string(),
        "sessionId": "s-new",
        "inventory": false,
        "contextUsageTimeoutMs": 5000,
    })
}

fn live(mut body: Value, key: &str, fingerprint: &str, resume: Option<&str>) -> Value {
    body["live"] = json!({ "key": key, "fingerprint": fingerprint, "resume": resume, "max": 1 });
    body
}

/// The turn's `done` line and the lines before it.
async fn done(lines: &mut Lines) -> (Value, Vec<Value>) {
    let mut all = lines.rest().await;
    let last = all.pop().expect("lines");
    assert_eq!(last["kind"], "done", "{all:?} {last}");
    (last, all)
}

fn kinds(lines: &[Value]) -> Vec<&str> {
    lines.iter().map(|line| line["kind"].as_str().unwrap()).collect()
}

/// Read up to the line that says `text`.
async fn until_chunk(lines: &mut Lines) -> String {
    loop {
        let line = lines.next().await.expect("a chunk");
        if line["kind"] == "chunk" {
            return line["text"].as_str().unwrap().to_owned();
        }
    }
}

#[tokio::test]
async fn a_turn_runs_to_its_result() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.stream("run", run_body(&node, "r1", "stream please")).await;
    let (last, before) = done(&mut lines).await;
    assert_eq!(before[0]["kind"], "started");
    assert_eq!(
        kinds(&before[1..]),
        ["account", "sessionId", "chunk", "chunk", "chunk"],
        "{before:?}"
    );
    assert_eq!(before[1]["info"]["subscriptionType"], "pro");
    let result = &last["result"];
    assert_eq!(result["success"], true);
    assert_eq!(result["response"], "Hello there");
    assert_eq!(result["sessionId"], "sess-fake-1");
    assert!(result["tokenUsage"].as_str().unwrap().contains("\"currentTokens\":42"), "{result}");
    assert!(result["userMessageEventId"].is_string());
    for flag in ["thrown", "retry", "killed", "live"] {
        assert_eq!(last[flag], false, "{flag}");
    }
    assert_eq!(channel.turns.runs().run_count(), 0);
}

#[tokio::test]
async fn node_answers_the_permission_and_inventory_questions() {
    let node = node!();
    let channel = channel().await;
    let mut body = run_body(&node, "r2", "ask first");
    body["permissions"] = json!(true);
    body["inventory"] = json!(true);
    let mut lines = channel.stream("run", body).await;
    let mut asked = Vec::new();
    let result = loop {
        let line = lines.next().await.expect("done");
        match line["kind"].as_str().unwrap() {
            "ask" => {
                let payload: Value =
                    serde_json::from_str(line["payload"].as_str().unwrap()).unwrap();
                let answer = if line["type"] == "permission" {
                    assert_eq!(payload["toolName"], "Bash");
                    assert_eq!(payload["input"], json!({ "command": "rm x" }));
                    json!({ "behavior": "deny", "message": "no" })
                } else {
                    assert!(payload["frame"].as_str().unwrap().contains("\"init\""));
                    Value::Null
                };
                asked.push(line["type"].clone());
                let body = json!({ "run": "r2", "id": line["id"], "result": answer.to_string() });
                assert_eq!(channel.call("answer", body).await, json!({ "result": null }));
            }
            "done" => break line["result"].clone(),
            _ => {}
        }
    };
    assert_eq!(asked, ["inventory", "permission"]);
    let reply: Value = serde_json::from_str(result["response"].as_str().unwrap()).unwrap();
    assert_eq!(reply, json!({ "behavior": "deny", "message": "no", "toolUseID": "toolu_2" }));

    // A handler that fails fails the turn.
    let mut body = run_body(&node, "r3", "hello");
    body["inventory"] = json!(true);
    let mut lines = channel.stream("run", body).await;
    let id = loop {
        let line = lines.next().await.unwrap();
        if line["kind"] == "ask" {
            break line["id"].clone();
        }
    };
    channel.call("answer", json!({ "run": "r3", "id": id, "error": "disk full" })).await;
    let (last, _) = done(&mut lines).await;
    assert_eq!((&last["result"]["error"], &last["thrown"]), (&json!("disk full"), &json!(true)));
}

#[tokio::test]
async fn without_a_permission_handler_the_cli_is_told_so() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.stream("run", run_body(&node, "r4", "ask first")).await;
    let (last, _) = done(&mut lines).await;
    assert_eq!(last["result"]["response"], "\"canUseTool callback is not provided.\"");
}

#[tokio::test]
async fn failures_say_what_kind_they_are() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.stream("run", run_body(&node, "f1", "please fail")).await;
    let (failed, before) = done(&mut lines).await;
    assert_eq!(failed["result"]["success"], false);
    assert_eq!(failed["thrown"], false);
    assert!(kinds(&before).contains(&"resultFailed"));

    let mut lines = channel.stream("run", run_body(&node, "f2", "please crash")).await;
    let (crashed, _) = done(&mut lines).await;
    assert_eq!(crashed["result"]["error"], "Claude Code process exited with code 2\nstderr: boom");
    assert_eq!((&crashed["thrown"], &crashed["retry"]), (&json!(true), &json!(false)));

    let mut lines = channel.stream("run", run_body(&node, "f3", "deaf")).await;
    let (deaf, _) = done(&mut lines).await;
    assert_eq!((&deaf["thrown"], &deaf["retry"]), (&json!(false), &json!(true)));

    let mut body = run_body(&node, "f4", "hi");
    body["launch"]["command"] = json!("/no/such/claude-binary");
    let (missing, _) = done(&mut channel.stream("run", body).await).await;
    let error = missing["result"]["error"].as_str().unwrap();
    assert!(error.starts_with("Failed to spawn Claude Code process:"), "{error}");
    assert_eq!(missing["thrown"], true);

    let mut body = run_body(&node, "f5", "please wait");
    body["idleTimeoutMs"] = json!(300);
    let (idle, _) = done(&mut channel.stream("run", body).await).await;
    assert_eq!(idle["result"]["error"], "Request idle-timed out after 300ms with no activity");
    assert_eq!(idle["killed"], true);
}

#[tokio::test]
async fn a_message_joins_the_running_turn() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.stream("run", run_body(&node, "s1", "please wait")).await;
    loop {
        if lines.next().await.unwrap()["kind"] == "sessionId" {
            break;
        }
    }
    let steer = json!({ "run": "s1", "content": "\"go left\"" });
    assert_eq!(
        channel.call("steer", steer.clone()).await,
        json!({ "result": { "steered": true } })
    );
    let (last, _) = done(&mut lines).await;
    assert_eq!(last["result"]["response"], "steered: go left");
    assert_eq!(channel.call("steer", steer).await, json!({ "result": { "steered": false } }));
}

#[cfg(unix)]
#[tokio::test]
async fn stop_ends_the_clis_children_too() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.stream("run", run_body(&node, "s2", "start a child")).await;
    let child = until_chunk(&mut lines).await;
    let alive = || {
        // A zombie nobody reaped is gone all the same.
        let ps = Command::new("ps").args(["-o", "stat=", "-p", &child]).output().unwrap();
        let state = String::from_utf8_lossy(&ps.stdout).trim().to_owned();
        !state.is_empty() && !state.starts_with('Z')
    };
    assert!(alive());
    assert_eq!(channel.call("stop", json!({ "run": "s2" })).await, json!({ "result": null }));
    let (last, _) = done(&mut lines).await;
    assert_eq!(last["result"]["error"], "Claude Code process aborted by user");
    assert_eq!((&last["thrown"], &last["killed"]), (&json!(true), &json!(true)));
    assert!(!alive(), "the child outlived Stop");
}

#[tokio::test]
async fn background_tasks_hold_the_turn_until_stopped_or_capped() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.stream("run", run_body(&node, "b1", "background")).await;
    until_chunk(&mut lines).await;
    let deadline = tokio::time::Instant::now() + WAIT;
    while channel.call("stopTasks", json!({ "run": "b1" })).await["result"]["stopped"] == false {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let (last, _) = done(&mut lines).await;
    assert_eq!(last["result"]["success"], true, "{last}");
    assert_eq!(last["result"]["response"], "started");

    let mut body = run_body(&node, "b2", "background");
    body["drainCapMs"] = json!(300);
    let (last, before) = done(&mut channel.stream("run", body).await).await;
    assert_eq!(last["result"]["error"], "Claude Code process aborted by user");
    assert!(before.iter().any(|line| line["fields"]["event"] == "claude_background_drain_timeout"));
    // The turn is over, so no task is still its own.
    let tasks = before.iter().rfind(|line| line["kind"] == "backgroundTasks").unwrap();
    assert!(tasks["json"].as_str().unwrap().contains("\"backgroundTotalActive\":0"), "{tasks}");
}

#[tokio::test]
async fn a_live_session_carries_on_until_it_must_not() {
    let node = node!();
    let channel = channel().await;
    let runs = channel.turns.runs().clone();
    let turn = |run: &'static str, prompt: &str, key: &str, print: &str, resume| {
        let body = live(run_body(&node, run, prompt), key, print, resume);
        let channel = &channel;
        async move { done(&mut channel.stream("run", body).await).await }
    };
    let known = Some("sess-fake-1");
    // The CLI reports its account once, when it starts.
    let started = |lines: &[Value]| kinds(lines).contains(&"account");

    let (first, lines) = turn("l1", "first", "chat", "a", None).await;
    assert_eq!((&first["live"], started(&lines)), (&json!(true), true));
    let (second, lines) = turn("l2", "second", "chat", "a", known).await;
    assert_eq!(second["result"]["response"], "echo: second");
    assert_eq!((&second["live"], started(&lines)), (&json!(true), false));
    // Other settings: a new CLI under the same key.
    let (_, lines) = turn("l3", "third", "chat", "b", known).await;
    assert!(started(&lines));
    assert_eq!(runs.live_count(), 1);
    // Another chat takes the only place.
    let (other, _) = turn("l4", "last", "other", "a", None).await;
    assert_eq!(other["closed"], json!(["chat"]));
    // Its CLI exits between turns: the next turn runs on a new one.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (again, lines) = turn("l5", "again", "other", "a", known).await;
    assert_eq!((&again["result"]["response"], started(&lines)), (&json!("echo: again"), true));
    // Background work can't span turns on a live session.
    let mut body = live(run_body(&node, "l6", "background"), "other", "a", known);
    body["drainCapMs"] = json!(200);
    let (background, _) = done(&mut channel.stream("run", body).await).await;
    assert_eq!((&background["live"], runs.live_count()), (&json!(false), 0));

    turn("l7", "hi", "chat", "a", None).await;
    let none = channel.call("closeLive", json!({ "sessionId": "else" })).await;
    assert_eq!(none, json!({ "result": { "closed": [] } }));
    let closed = channel.call("closeLive", json!({ "sessionId": "sess-fake-1" })).await;
    assert_eq!(closed, json!({ "result": { "closed": ["chat"] } }));
    assert_eq!(runs.live_count(), 0);
}

#[tokio::test]
async fn a_live_session_closed_while_in_use_ends_with_its_turn() {
    let node = node!();
    let channel = channel().await;
    let body = live(run_body(&node, "u1", "please wait"), "chat", "a", None);
    let mut lines = channel.stream("run", body).await;
    loop {
        if lines.next().await.unwrap()["kind"] == "sessionId" {
            break;
        }
    }
    let closed = channel.call("closeLive", json!({ "key": "chat" })).await;
    assert_eq!(closed, json!({ "result": { "closed": [] } }));
    channel.call("steer", json!({ "run": "u1", "content": "\"on\"" })).await;
    let (last, _) = done(&mut lines).await;
    assert_eq!(last["result"]["response"], "steered: on");
    assert_eq!((&last["live"], channel.turns.runs().live_count()), (&json!(false), 0));
}

#[tokio::test]
async fn a_node_that_goes_away_stops_its_turn() {
    let node = node!();
    let channel = channel().await;
    let mut lines = channel.stream("run", run_body(&node, "g1", "please wait")).await;
    lines.expect("started").await;
    assert_eq!(channel.turns.runs().run_count(), 1);
    lines._stop.take().unwrap().abort();
    drop(lines);
    wait_until("the turn to stop", || channel.turns.runs().run_count() == 0).await;
}

#[tokio::test]
async fn bad_turns_are_refused() {
    let channel = channel().await;
    for missing in ["run", "launch", "content", "sessionId"] {
        let mut body = run_body("node", "x", "hi");
        body.as_object_mut().unwrap().remove(missing);
        assert_eq!(channel.send("run", body).await.status(), 400, "{missing}");
    }
    assert_eq!(channel.turns.runs().run_count(), 0);
}
