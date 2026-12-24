//! Codex, Claude and Copilot turns coc-server writes itself (`turn_writes.rs`;
//! `codex_turns.rs`, `claude_run.rs` and `copilot_turns.rs` with
//! `writesTurn`): the reply's row, its live events, the final turn, and the
//! refusals when it cannot write. Runs against the core's fake `codex
//! app-server` and Copilot CLI, and coc's fake Claude CLI (skipped when `node`
//! is missing).

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{get_turns_json, insert_process_json};
use coc_server::chat_database::ChatDatabase;
use coc_server::claude_turns::ClaudeTurns;
use coc_server::codex_turns::CodexTurns;
use coc_server::copilot_turns::CopilotTurns;
use coc_server::internal::Registry;
use coc_server::turn_writes::{Reply, TurnWrites, AREA};
use serde_json::{json, Value};
use tokio::sync::mpsc;

const WAIT: Duration = Duration::from_secs(20);

fn node() -> Option<String> {
    let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    Command::new(&node).arg("--version").output().ok().filter(|o| o.status.success()).map(|_| node)
}

fn spawn(node: &str) -> Value {
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../core/tests/fixtures/codex_client/fake-app-server.mjs");
    json!({ "command": node, "prefixArgs": [script.to_string_lossy()] })
}

struct Setup {
    registry: Registry,
    chats: ChatDatabase,
    _data: tempfile::TempDir,
}

/// The ops of a coc-server that owns the chat database, with chat `c` in it.
async fn setup(open: bool) -> Setup {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    let mut registry = Registry::default();
    chats.register(&mut registry);
    TurnWrites::new(chats.clone()).register(&mut registry);
    CodexTurns::writing_to(Some(chats.clone())).register(&mut registry);
    CopilotTurns::writing_to(Some(chats.clone())).register(&mut registry);
    ClaudeTurns::writing_to(Some(chats.clone())).register(&mut registry);
    if open {
        registry.get("sqlite", "open").unwrap()(json!({ "dataDir": data.path() })).await.unwrap();
        let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
        let chat = json!({
            "id": "c", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "running",
            "startTime": "2026-01-01T00:00:00.000Z", "metadata": { "workspaceId": "w" },
        });
        let turns = json!([{ "role": "user", "content": "Hi", "timestamp": "2026-01-01T00:00:01.000Z", "turnIndex": 0, "timeline": [] }]);
        insert_process_json(&node_side, &chat.to_string(), &turns.to_string()).unwrap();
    }
    Setup { registry, chats, _data: data }
}

impl Setup {
    async fn call(&self, area: &str, op: &str, body: Value) -> Result<Value, String> {
        self.registry.get(area, op).unwrap()(body).await.map_err(|error| error.message)
    }

    async fn stream(
        &self,
        area: &str,
        op: &str,
        body: Value,
    ) -> Result<mpsc::Receiver<Value>, String> {
        self.registry.get_stream(area, op).unwrap()(body).await.map_err(|error| error.message)
    }

    fn turns(&self) -> Vec<Value> {
        serde_json::from_str(&get_turns_json(&self.chats.get().unwrap(), "c").unwrap()).unwrap()
    }
}

async fn next(lines: &mut mpsc::Receiver<Value>) -> Option<Value> {
    tokio::time::timeout(WAIT, lines.recv()).await.expect("a line or the end")
}

fn run_body(node: &str, prompt: &str, writes: bool) -> Value {
    json!({
        "client": "c1", "idleClose": true, "run": format!("r-{prompt}"), "spawn": spawn(node),
        "threadId": null, "options": {}, "inputJson": serde_json::to_string(prompt).unwrap(),
        "processId": "c", "writesTurn": writes,
    })
}

/// Waits until the stored reply of chat `c` is `content`.
async fn stored(setup: &Setup, content: &str) {
    let start = tokio::time::Instant::now();
    while setup.turns().get(1).is_none_or(|turn| turn["content"] != content) {
        assert!(start.elapsed() < WAIT, "{:?}", setup.turns());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The run's lines up to its last, without events and pings.
async fn whole(mut lines: mpsc::Receiver<Value>) -> Vec<Value> {
    let mut out = Vec::new();
    while let Some(line) = next(&mut lines).await {
        if line["kind"] != "event" && line["kind"] != "ping" {
            out.push(line);
        }
    }
    out
}

fn event(line: &Value) -> Value {
    serde_json::from_str(line["event"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn a_written_turn_stores_its_reply_publishes_its_events_and_its_final_turn() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let setup = setup(true).await;
    // Node's server follows the turn before it runs.
    let mut follow =
        setup.stream(AREA, "follow", json!({ "processId": "c", "begin": true })).await.unwrap();
    assert_eq!(next(&mut follow).await.unwrap(), json!({ "live": null }));

    let lines = setup
        .stream("codex_turns", "run", run_body(&node, "write files then stream", true))
        .await
        .unwrap();
    let run = whole(lines).await;
    assert_eq!(run.last().unwrap()["kind"], "done");

    // Every reply event, in the order of the run's own lines, each with its item.
    let mut events = Vec::new();
    while let Ok(line) = follow.try_recv() {
        assert!(line["item"].is_string(), "{line}");
        events.push(event(&line));
    }
    let kinds: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        [
            "tool-start",
            "tool-complete",
            "tool-start",
            "tool-complete",
            "chunk",
            "chunk",
            "chunk",
            "chunk",
            "chunk",
            "chunk"
        ],
        "{events:?}"
    );
    let text: String = events.iter().filter_map(|e| e["content"].as_str()).collect();
    assert_eq!(text, "Hello\n\nWorld!\n\ndone");
    assert_eq!(events.last().unwrap()["content"], "", "the reply ends with an empty chunk");
    // A finished call keeps the arguments it started with.
    assert_eq!(events[1]["parameters"], events[0]["parameters"]);

    // The reply's row was stored on its first chunk; a flush stores it all.
    setup.call(AREA, "flush", json!({ "processId": "c", "streaming": true })).await.unwrap();
    let turns = setup.turns();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[1]["streaming"], true);
    assert_eq!(turns[1]["content"], "Hello\n\nWorld!\n\ndone");
    assert_eq!(turns[1]["timeline"].as_array().unwrap().len(), 5);

    // A reader that comes now gets the reply so far, in one line.
    let mut late = setup.stream(AREA, "follow", json!({ "processId": "c" })).await.unwrap();
    let live: Value =
        serde_json::from_str(next(&mut late).await.unwrap()["live"].as_str().unwrap()).unwrap();
    assert_eq!(live["content"], "Hello\n\nWorld!\n\ndone");

    // Node's events go out in order, then the final turn replaces the row.
    setup.call(AREA, "publish", json!({ "processId": "c", "eventJson": r#"{"type":"suggestions","suggestions":["a"],"turnIndex":1}"# })).await.unwrap();
    let turn = r#"{"role":"assistant","content":"HelloWorld!","timestamp":"2026-01-01T00:00:09.000Z","turnIndex":-1,"timeline":[]}"#;
    let finished = setup
        .call(AREA, "finish", json!({
            "processId": "c", "turnJson": turn, "filterStreaming": true,
            "updatesJson": r#"{"status":"completed","result":"HelloWorld!"}"#, "updateKeys": ["status", "result"],
        }))
        .await
        .unwrap();
    assert_eq!(finished["turnIndex"], 1);
    let turns = setup.turns();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[1]["turnIndex"], 1);
    assert!(turns[1].get("streaming").is_none_or(|s| s == false), "{}", turns[1]);
    assert_eq!(
        serde_json::from_str::<Value>(finished["allTurns"].as_str().unwrap()).unwrap(),
        Value::Array(turns)
    );
    // No flush after the final turn.
    setup.call(AREA, "flush", json!({ "processId": "c", "streaming": true })).await.unwrap();
    assert_eq!(setup.turns().len(), 2);

    setup.call(AREA, "publish", json!({ "processId": "c", "eventJson": r#"{"type":"complete","status":"completed","duration":"5ms"}"# })).await.unwrap();
    let mut rest = Vec::new();
    while let Some(line) = next(&mut late).await {
        rest.push(line);
    }
    assert_eq!(rest.len(), 3, "{rest:?}");
    assert_eq!(event(&rest[0])["type"], "suggestions");
    assert_eq!(rest[1], json!({ "finalized": true }));
    assert_eq!(
        event(&rest[2]),
        json!({ "type": "complete", "status": "completed", "duration": "5ms" })
    );
    assert!(setup.chats.live_turns().get("c").is_none(), "complete ends the live turn");
}

#[tokio::test]
async fn a_stopped_written_turn_fails_its_open_tool_calls() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let setup = setup(true).await;
    let mut follow =
        setup.stream(AREA, "follow", json!({ "processId": "c", "begin": true })).await.unwrap();
    next(&mut follow).await;
    let live = setup.chats.live_turns().get("c").unwrap();
    live.tool(
        &coc_native_core::ralph::json::Js::parse(
            r#"{"type":"tool-start","toolCallId":"t","toolName":"shell"}"#,
        )
        .unwrap(),
    );
    let lines =
        setup.stream("codex_turns", "run", run_body(&node, "please wait", true)).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    setup.call("codex_turns", "cancel", json!({ "run": "r-please wait" })).await.unwrap();
    let run = whole(lines).await;
    assert_eq!(run.last().unwrap(), &json!({ "kind": "error", "message": "Request aborted" }));
    let mut kinds = Vec::new();
    while let Ok(line) = follow.try_recv() {
        kinds.push(event(&line));
    }
    let failed = kinds.last().unwrap();
    assert_eq!(failed["type"], "tool-failed");
    assert_eq!(failed["error"], "Stopped by user");
    assert!(!kinds.iter().any(|e| e["type"] == "chunk"), "a stopped turn gets no closing chunk");
}

#[tokio::test]
async fn a_turn_that_waits_stores_no_reply_until_it_begins() {
    let setup = setup(true).await;
    let begin = json!({ "processId": "c", "begin": true, "waiting": true });
    let mut follow = setup.stream(AREA, "follow", begin).await.unwrap();
    next(&mut follow).await.unwrap();
    let flush = || setup.call(AREA, "flush", json!({ "processId": "c", "streaming": true }));
    flush().await.unwrap();
    assert_eq!(setup.turns().len(), 1);
    setup.chats.live_turns().get("c").unwrap().set_waiting(false);
    flush().await.unwrap();
    assert_eq!(setup.turns().len(), 2);
}

#[tokio::test]
async fn a_turn_that_cannot_be_written_here_fails_naming_the_switch() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    // The chat database was never opened.
    let setup = setup(false).await;
    let error =
        setup.stream("codex_turns", "run", run_body(&node, "hello", true)).await.unwrap_err();
    assert!(error.contains("COC_STORE_OWNER_SQLITE=server"), "{error}");
    // Without a database at all.
    let mut registry = Registry::default();
    CodexTurns::default().register(&mut registry);
    let error = registry.get_stream("codex_turns", "run").unwrap()(run_body(&node, "hello", true))
        .await
        .unwrap_err();
    assert!(error.message.contains("does not own the chat database"), "{error:?}");
    // A run that does not ask writes nothing.
    let lines = setup.stream("codex_turns", "run", run_body(&node, "hello", false)).await.unwrap();
    assert_eq!(whole(lines).await.last().unwrap()["kind"], "done");
    assert!(setup.chats.live_turns().get("c").is_none());
}

#[tokio::test]
async fn the_ops_refuse_a_chat_whose_turn_is_not_written_here() {
    let setup = setup(true).await;
    for op in ["publish", "flush", "finish"] {
        let error = setup
            .call(AREA, op, json!({ "processId": "c", "eventJson": "{}", "turnJson": "{}" }))
            .await
            .unwrap_err();
        assert!(error.contains("COC_STORE_OWNER_SQLITE=server"), "{op}: {error}");
    }
    let mut follow = setup.stream(AREA, "follow", json!({ "processId": "c" })).await.unwrap();
    assert_eq!(next(&mut follow).await.unwrap(), json!({ "live": null }));
    assert!(next(&mut follow).await.is_none(), "no live turn: the stream ends");

    let mut follow =
        setup.stream(AREA, "follow", json!({ "processId": "c", "begin": true })).await.unwrap();
    next(&mut follow).await;
    let user =
        r#"{"role":"user","content":"x","timestamp":"2026-01-01T00:00:00.000Z","turnIndex":0}"#;
    let error = setup
        .call(AREA, "finish", json!({ "processId": "c", "turnJson": user }))
        .await
        .unwrap_err();
    assert!(error.contains("only an assistant turn"), "{error}");
    // A chat that is gone answers null.
    setup
        .chats
        .get()
        .unwrap()
        .prepare("DELETE FROM processes WHERE id = 'c'")
        .run(&Default::default())
        .unwrap();
    let turn = r#"{"role":"assistant","content":"x","timestamp":"2026-01-01T00:00:00.000Z","turnIndex":-1}"#;
    assert_eq!(
        setup.call(AREA, "finish", json!({ "processId": "c", "turnJson": turn })).await.unwrap(),
        Value::Null
    );
    setup.call(AREA, "release", json!({ "processId": "c" })).await.unwrap();
    assert!(next(&mut follow).await.unwrap()["finalized"] == true);
    assert!(next(&mut follow).await.is_none(), "release ends the stream");
}

#[tokio::test]
async fn a_reader_gets_the_reply_once_its_row_is_stored_and_none_once_its_final_turn_is() {
    let setup = setup(true).await;
    let database = setup.chats.get().unwrap();
    let turn = setup.chats.live_turns().begin("c");
    assert_eq!(turn.stored_live(database.clone()).await.unwrap(), Js::Null);
    assert_eq!(setup.turns().len(), 1, "nothing to store before any output");
    // Text that came without a flush: the reader stores the row first.
    turn.chunk("Hel");
    turn.chunk("lo");
    let live = turn.stored_live(database.clone()).await.unwrap();
    assert_eq!(live.prop("content"), Js::str("Hello"));
    let turns = setup.turns();
    assert_eq!((turns.len(), turns[1]["streaming"].clone()), (2, json!(true)));
    let (live, _lines) = turn.stored_follow(database.clone()).await.unwrap();
    assert_eq!(live.prop("content"), Js::str("Hello"));
    let made = r#"{"role":"assistant","content":"Hello","timestamp":"2026-01-01T00:00:02.000Z"}"#;
    let finish = setup.call(
        AREA,
        "finish",
        json!({ "processId": "c", "turnJson": made, "filterStreaming": true }),
    );
    let (finished, live) = tokio::join!(finish, turn.stored_live(database));
    finished.unwrap();
    assert_eq!(live.unwrap(), Js::Null, "the final turn is stored");
    let turns = setup.turns();
    assert_eq!((turns.len(), turns[1]["streaming"].clone()), (2, Value::Null));
}

#[tokio::test]
async fn updates_made_from_a_head_that_changed_are_made_again() {
    let setup = setup(true).await;
    let mut follow =
        setup.stream(AREA, "follow", json!({ "processId": "c", "begin": true })).await.unwrap();
    next(&mut follow).await;
    let turn = r#"{"role":"assistant","content":"x","timestamp":"2026-01-01T00:00:00.000Z"}"#;
    let finish = |head: &str| {
        json!({
            "processId": "c", "turnJson": turn, "filterStreaming": true, "headJson": head,
            "updatesJson": r#"{"status":"completed"}"#, "updateKeys": ["status"],
        })
    };
    // An empty head asks for it; nothing is stored, the reply stays live.
    let answer = setup.call(AREA, "finish", finish("")).await.unwrap();
    let head = answer["head"].as_str().unwrap().to_owned();
    assert!(head.contains(r#""status":"running""#), "{head}");
    assert_eq!(setup.turns().len(), 1);
    assert!(!setup.chats.live_turns().get("c").unwrap().finalized());
    // The chat changed after the head was read: made again from the new one.
    setup
        .chats
        .get()
        .unwrap()
        .prepare("UPDATE processes SET status = 'cancelling' WHERE id = 'c'")
        .run(&Default::default())
        .unwrap();
    let answer = setup.call(AREA, "finish", finish(&head)).await.unwrap();
    let now = answer["head"].as_str().unwrap().to_owned();
    assert!(now.contains(r#""status":"cancelling""#), "{now}");
    let answer = setup.call(AREA, "finish", finish(&now)).await.unwrap();
    assert_eq!(answer["turnIndex"], 1);
    assert_eq!(setup.turns().len(), 2);
    assert!(setup.chats.live_turns().get("c").unwrap().finalized());
    assert_eq!(next(&mut follow).await.unwrap(), json!({ "finalized": true }));
    let error = setup
        .call(AREA, "finish", json!({ "processId": "c", "turnJson": turn, "headJson": 1 }))
        .await
        .unwrap_err();
    assert!(error.contains("`headJson`"), "{error}");
}

#[tokio::test]
async fn an_approval_needs_its_tool_and_outcome() {
    let setup = setup(true).await;
    let mut follow =
        setup.stream(AREA, "follow", json!({ "processId": "c", "begin": true })).await.unwrap();
    next(&mut follow).await;
    let body = json!({ "processId": "c", "toolName": "ask_user", "outcome": "allow" });
    assert_eq!(setup.call(AREA, "approval", body).await.unwrap(), json!({ "stamped": null }));
    for body in [
        json!({ "processId": "c", "outcome": "allow" }),
        json!({ "processId": "c", "toolName": "ask_user" }),
    ] {
        assert!(setup.call(AREA, "approval", body).await.is_err());
    }
    let error = setup
        .call(AREA, "approval", json!({ "processId": "x", "toolName": "t", "outcome": "allow" }))
        .await
        .unwrap_err();
    assert!(error.contains("COC_STORE_OWNER_SQLITE=server"), "{error}");
}

#[tokio::test]
async fn a_scripts_call_goes_under_its_row_and_is_stored() {
    let setup = setup(true).await;
    let nested = |event: Value| json!({ "processId": "c", "eventJson": event.to_string() });
    let call = json!({
        "type": "tool-start", "toolCallId": "n", "toolName": "mcp_call", "parentToolCallId": "bridge",
        "parameters": { "server": "s" },
    });
    let refused = setup.call(AREA, "nested", nested(call.clone())).await.unwrap_err();
    assert!(refused.contains("no turn of chat `c`"), "{refused}");
    let live = setup.chats.live_turns().begin("c");
    live.tool(
        &Js::parse(
            r#"{"type":"tool-start","toolCallId":"s","toolName":"mcp__coc__run_tool_script"}"#,
        )
        .unwrap(),
    );
    setup.call(AREA, "nested", nested(call)).await.unwrap();
    let body = json!({ "processId": "c", "toolName": "mcp_call", "outcome": "approve-once" });
    assert_eq!(setup.call(AREA, "approval", body).await.unwrap(), json!({ "stamped": "n" }));
    let done = json!({
        "type": "tool-complete", "toolCallId": "n", "toolName": "mcp_call", "parentToolCallId": "bridge",
        "result": "ok",
    });
    setup.call(AREA, "nested", nested(done)).await.unwrap();
    setup.call(AREA, "flush", json!({ "processId": "c" })).await.unwrap();
    let turns = setup.turns();
    let row = &turns[1]["timeline"][2]["toolCall"];
    assert_eq!(row["parentToolCallId"], "s");
    assert_eq!(row["args"], json!({ "server": "s" }));
    assert_eq!(row["result"], "ok");
    assert_eq!(row["approvalOutcome"], "approve-once");
}

fn claude_body(node: &str, prompt: &str) -> Value {
    let cli = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../coc/test/fixtures/claude-remote/fake-claude.cjs");
    json!({
        "run": "r", "launch": { "command": node, "args": [cli.to_string_lossy()] },
        "initialize": "{}", "bidirectional": true, "content": json!(prompt).to_string(),
        "sessionId": "s-new", "contextUsageTimeoutMs": 5000,
        "processId": "c", "writesTurn": true,
    })
}

#[tokio::test]
async fn a_written_claude_turn_stores_its_reply_and_publishes_its_events() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let setup = setup(true).await;
    let mut follow =
        setup.stream(AREA, "follow", json!({ "processId": "c", "begin": true })).await.unwrap();
    next(&mut follow).await;
    let lines =
        setup.stream("claude_turns", "run", claude_body(&node, "use a tool")).await.unwrap();
    let run = whole(lines).await;
    assert_eq!(run.last().unwrap()["result"]["success"], true, "{run:?}");
    let mut events = Vec::new();
    while let Ok(line) = follow.try_recv() {
        events.push(event(&line));
    }
    let kinds: Vec<&str> = events.iter().filter_map(|e| e["type"].as_str()).collect();
    assert_eq!(kinds, ["tool-start", "tool-complete", "chunk", "chunk"]);
    assert_eq!(events[2]["content"], "listed");
    assert_eq!(events[3]["content"], "", "a finished reply ends with an empty chunk");
    let turns = setup.turns();
    assert_eq!((turns.len(), turns[1]["streaming"].clone()), (2, json!(true)));
}

#[tokio::test]
async fn a_stopped_written_claude_turn_fails_its_open_tool_call() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let setup = setup(true).await;
    let mut follow =
        setup.stream(AREA, "follow", json!({ "processId": "c", "begin": true })).await.unwrap();
    next(&mut follow).await;
    let lines = setup.stream("claude_turns", "run", claude_body(&node, "hold")).await.unwrap();
    assert_eq!(event(&next(&mut follow).await.unwrap())["type"], "tool-start");
    setup.call("claude_turns", "stop", json!({ "run": "r" })).await.unwrap();
    let run = whole(lines).await;
    assert_eq!(run.last().unwrap()["killed"], true);
    let failed = event(&next(&mut follow).await.unwrap());
    assert_eq!(
        (&failed["type"], &failed["error"]),
        (&json!("tool-failed"), &json!("Stopped by user"))
    );
    assert!(follow.try_recv().is_err(), "a stopped turn gets no closing chunk");
}

#[tokio::test]
async fn a_claude_turn_that_cannot_be_written_fails_naming_the_switch() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let closed = setup(false).await;
    let error =
        closed.stream("claude_turns", "run", claude_body(&node, "hello")).await.unwrap_err();
    assert!(error.contains("COC_STORE_OWNER_SQLITE=server"), "{error}");
}

/// Run `prompt` as a written turn on a fake Copilot CLI of its own.
async fn copilot(setup: &Setup, node: &str, prompt: &str) -> Result<mpsc::Receiver<Value>, String> {
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../core/tests/fixtures/copilot/fake-cli.cjs");
    let env: std::collections::HashMap<String, String> = std::env::vars().collect();
    let open =
        json!({ "conn": prompt, "command": node, "args": [script.to_string_lossy()], "env": env });
    let mut cli = setup.stream("copilot_turns", "open", open).await?;
    assert_eq!(next(&mut cli).await.unwrap()["kind"], "started");
    // The CLI lives as long as its lines are read.
    tokio::spawn(async move { while cli.recv().await.is_some() {} });
    let request = json!({
        "prompt": prompt, "timeoutMs": 20_000, "idleTimeoutMs": 20_000, "cwd": "/", "cocHome": "/coc",
        "tempDir": "/tmp", "deadline": 9e15, "interceptTools": [], "wantsChunks": true,
    });
    let body = json!({
        "conn": prompt, "run": prompt, "request": request.to_string(), "processId": "c", "writesTurn": true,
    });
    setup.stream("copilot_turns", "run", body).await
}

#[tokio::test]
async fn a_written_copilot_turn_stores_and_publishes_its_reply() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let setup = setup(true).await;
    let mut follow =
        setup.stream(AREA, "follow", json!({ "processId": "c", "begin": true })).await.unwrap();
    next(&mut follow).await;
    let run = whole(copilot(&setup, &node, "use a slow tool").await.unwrap()).await;
    assert_eq!(run.last().unwrap()["kind"], "done");
    let mut events = Vec::new();
    while let Ok(line) = follow.try_recv() {
        events.push(event(&line));
    }
    let kinds: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
    assert_eq!(kinds[..3], ["tool-start", "tool-progress", "tool-failed"], "{events:?}");
    assert!(kinds[3..].iter().all(|kind| *kind == "chunk") && kinds.len() > 3, "{events:?}");
    assert_eq!(events[1]["progressMessage"], "half way");

    setup.call(AREA, "flush", json!({ "processId": "c", "streaming": true })).await.unwrap();
    let turns = setup.turns();
    assert_eq!(turns[1]["streaming"], true);
    assert_eq!(turns[1]["content"], "it failed");
}

#[tokio::test]
async fn a_stopped_written_copilot_turn_fails_its_open_tool_calls() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let setup = setup(true).await;
    let mut follow =
        setup.stream(AREA, "follow", json!({ "processId": "c", "begin": true })).await.unwrap();
    next(&mut follow).await;
    let mut lines = copilot(&setup, &node, "please wait").await.unwrap();
    while next(&mut lines).await.unwrap()["kind"] != "running" {}
    let open = r#"{"type":"tool-start","toolCallId":"t","toolName":"bash"}"#;
    let open = coc_native_core::ralph::json::Js::parse(open).unwrap();
    setup.chats.live_turns().get("c").unwrap().tool(&open);
    setup.call("copilot_turns", "cancel", json!({ "run": "please wait" })).await.unwrap();
    whole(lines).await;
    let mut last = Value::Null;
    while let Ok(line) = follow.try_recv() {
        last = event(&line);
    }
    assert_eq!((&last["type"], &last["error"]), (&json!("tool-failed"), &json!("Stopped by user")));
}

#[tokio::test]
async fn a_copilot_turn_that_cannot_be_written_fails_naming_the_switch() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    // The chat database was never opened: refused before anything runs.
    let closed = setup(false).await;
    let error = copilot(&closed, &node, "hello").await.unwrap_err();
    assert!(error.contains("COC_STORE_OWNER_SQLITE=server"), "{error}");
}

/// A database that another process holds for too long, as on a stalled
/// computer, costs no turn: the reply goes on and is stored later, and only
/// the final turn's own write counts.
#[tokio::test]
async fn a_reply_that_cannot_be_stored_for_a_while_goes_on() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let (codex, claude, copilot_chat) = tokio::join!(setup(true), setup(true), setup(true));
    let rename = |from: &str, to: &str| {
        for setup in [&codex, &claude, &copilot_chat] {
            let sql = format!("ALTER TABLE {from} RENAME TO {to}");
            setup.chats.get().unwrap().exec(&sql).unwrap();
        }
    };
    rename("conversation_turns", "away");

    let body = run_body(&node, "write files then stream", true);
    let run = whole(codex.stream("codex_turns", "run", body).await.unwrap()).await;
    assert_eq!(run.last().unwrap()["kind"], "done", "{run:?}");
    let body = claude_body(&node, "stream");
    let run = whole(claude.stream("claude_turns", "run", body).await.unwrap()).await;
    assert_eq!(run.last().unwrap()["result"]["success"], true, "{run:?}");
    let run = whole(copilot(&copilot_chat, &node, "use a tool").await.unwrap()).await;
    let result = run.last().unwrap()["result"].as_str().unwrap();
    assert_eq!(serde_json::from_str::<Value>(result).unwrap()["success"], true, "{result}");
    let turn = json!({ "processId": "c", "turnJson": "{\"role\":\"assistant\",\"content\":\"x\",\"timeline\":[]}" });
    codex.call(AREA, "finish", turn).await.unwrap_err();

    rename("away", "conversation_turns");
    tokio::join!(stored(&claude, "Hello there"), stored(&copilot_chat, "listed: a b"),);
}

/// A crash during a long command or script finds the text before it in the
/// database: nothing more comes from the provider, and nobody reads the chat.
#[tokio::test]
async fn text_that_nothing_follows_is_stored_soon_after() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let (codex, claude, copilot_chat) = tokio::join!(setup(true), setup(true), setup(true));

    let body = run_body(&node, "write files then stream", true);
    whole(codex.stream("codex_turns", "run", body).await.unwrap()).await;
    let body = claude_body(&node, "stream");
    whole(claude.stream("claude_turns", "run", body).await.unwrap()).await;
    whole(copilot(&copilot_chat, &node, "use a tool").await.unwrap()).await;

    tokio::join!(
        stored(&codex, "Hello\n\nWorld!\n\ndone"),
        stored(&claude, "Hello there"),
        stored(&copilot_chat, "listed: a b"),
    );
    for setup in [&codex, &claude, &copilot_chat] {
        assert_eq!(setup.turns()[1]["streaming"], true);
    }
}

#[tokio::test(start_paused = true)]
async fn what_is_left_is_stored_five_seconds_after_the_last_write() {
    let setup = setup(true).await;
    let reply = Reply::of("c", Some(&setup.chats)).unwrap();
    let content = || setup.turns()[1]["content"].as_str().unwrap().to_owned();
    let seconds = |n: u64| tokio::time::sleep(Duration::from_millis(n * 1000 + 100));

    reply.chunk("a").await;
    seconds(1).await;
    // Enough of them for a second write, which puts off the one for later.
    for _ in 0..400 {
        reply.chunk("b").await;
    }
    reply.chunk("c").await;
    seconds(4).await;
    assert!(!content().ends_with('c'));
    seconds(1).await;
    assert!(content().ends_with("bc"));

    // Once the turn's events are over, nothing is written any more.
    reply.chunk("d").await;
    setup.call(AREA, "release", json!({ "processId": "c" })).await.unwrap();
    seconds(6).await;
    assert!(content().ends_with("bc"));
}
