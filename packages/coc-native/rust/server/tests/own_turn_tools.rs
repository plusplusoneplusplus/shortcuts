//! The tools coc-server offers a turn when no Node server runs, compared with
//! what Node offers (`fixtures/own_turn_tools.json`, written by coc's
//! `test/server/executors/front-turn-tools-golden.test.ts`), and what becomes of
//! the calls that ask first.

use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use coc_base::store_owner::StoreOwners;
use coc_native_core::store::process::delete_process;
use coc_native_core::store::process_ops::{
    get_process_head_json, insert_process_json, update_process_json,
};
use coc_server::own_answers::OwnAnswers;
use coc_server::rpc::Upstream;
use coc_server::stores::Stores;
use coc_server::turn_writes::{Line, LiveTurn};
use hyper::header::HeaderValue;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

const CHAT: &str = "queue_task";
/// The tools of these turns that need Node.
const NODE_ONLY: [&str; 2] = ["run_tool_script", "create_pull_request"];

struct Setup {
    dir: tempfile::TempDir,
    stores: Stores,
    own: OwnAnswers,
}

/// A server with one chat of the repo `ws`, in a folder of its own.
async fn setup(case: &Value) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap().to_owned();
    let repo = dir.path().join("repos").join("ws");
    std::fs::create_dir_all(&repo).unwrap();
    let config = dir.path().join("config.yaml");
    std::fs::write(&config, case["config"].to_string()).unwrap();
    if case["preferences"].is_object() {
        let file = repo.join("preferences.json");
        std::fs::write(file, case["preferences"].to_string()).unwrap();
    }
    let stores = Stores::for_owners(
        &StoreOwners::from_env(|name| {
            // The one that needs all the others.
            (name != "COC_STORE_OWNER_REMOTE_SERVERS").then(|| "server".to_owned())
        })
        .unwrap(),
    );
    let live = stores.settings.as_ref().unwrap();
    live.open(config.to_str().unwrap(), None).unwrap();
    let chats = stores.chats.as_ref().unwrap();
    chats.open(&data).unwrap();
    let chat = json!({
        "id": CHAT, "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "running",
        "startTime": "2026-01-01T00:00:00.000Z", "workingDirectory": data,
        "metadata": { "type": "chat", "mode": "ask", "workspaceId": "ws" },
    });
    let turns = json!([{
        "role": "user", "content": "Hi", "timestamp": "2026-01-01T00:00:00.000Z",
        "turnIndex": 0, "timeline": [],
    }]);
    let database = chats.get().unwrap();
    insert_process_json(&database, &chat.to_string(), &turns.to_string()).unwrap();
    if case["browser"] == true {
        let pages = stores.page_sockets.clone().unwrap();
        pages.connect(&allowing_browsers().await);
        while pages.enabled() != Some(true) {
            tokio::task::yield_now().await;
        }
    }
    let place = (data, config.to_str().unwrap().to_owned());
    let host = "127.0.0.1".to_owned();
    let own = OwnAnswers::new(
        stores.clone(),
        Arc::default(),
        place,
        host,
        dir.path(),
        Default::default(),
    )
    .unwrap();
    Setup { own, dir, stores }
}

/// A server that says agents may use the browser, and then keeps quiet.
async fn allowing_browsers() -> Upstream {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        // An answer before the question would be an error.
        let _ = stream.read(&mut [0; 4096]).await.unwrap();
        let line = json!({ "policy": { "enabled": true, "approval": true } }).to_string() + "\n";
        let head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked";
        let answer = format!("{head}\r\n\r\n{:x}\r\n{line}\r\n", line.len());
        stream.write_all(answer.as_bytes()).await.unwrap();
        // Until the client goes.
        let _ = stream.read_to_end(&mut Vec::new()).await;
    });
    Upstream { addr, secret: HeaderValue::from_static("s") }
}

impl Setup {
    async fn ask(&self, name: &str, body: Value) -> Value {
        self.own.answer(name, &body).await.unwrap().unwrap()
    }

    async fn open(&self, turn: &str, request: &Value) -> Value {
        let folder = self.dir.path().to_str().unwrap();
        let mut request = request.clone();
        request["workingDirectory"] = json!(folder);
        self.ask("turn-tools", json!({ "turn": turn, "request": request })).await
    }

    async fn call(&self, turn: &str, tool: &str) -> Value {
        let call = json!({ "turn": turn, "name": tool, "arguments": { "a": [1], "b": {} } });
        self.ask("agent-tool-approval", call).await
    }

    async fn operation(&self, turn: &str, op: &str, args: Value) -> Value {
        let request = json!({ "op": op, "args": args }).to_string();
        let call = json!({ "turn": turn, "tool": "ask_user", "request": request });
        let answer = self.ask("agent-tool-op", call).await;
        serde_json::from_str(answer.as_str().unwrap()).unwrap()
    }
}

fn request(payload: Value) -> Value {
    let mut all = json!({ "kind": "chat", "mode": "ask", "prompt": "Hi", "workspaceId": "ws" });
    all.as_object_mut().unwrap().extend(payload.as_object().unwrap().clone());
    json!({ "chatId": CHAT, "first": true, "mode": "ask", "payload": all })
}

fn asks(tools: &[&str]) -> Value {
    json!({ "config": {}, "preferences": { "approvalRequiredLlmTools": tools } })
}

/// What the agent is told when a call was refused.
fn refusal(answer: &Value) -> &str {
    assert_ne!(answer["allowed"], true, "{answer}");
    assert_eq!(answer["isError"], true, "{answer}");
    answer["content"][0]["text"].as_str().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn offers_what_node_offers() {
    let cases = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/own_turn_tools.json"),
    )
    .unwrap();
    let cases: Vec<Value> = serde_json::from_str(&cases).unwrap();
    assert!(cases.len() > 10);
    for case in cases {
        let name = &case["name"];
        let server = setup(&case).await;
        let answer = server.open("t", &case["request"]).await;
        assert!(answer["error"].is_null(), "{name}: {answer}");
        let folder = server.dir.path().to_str().unwrap();
        let mut tools = answer["tools"].as_array().unwrap().clone();
        for tool in &mut tools {
            let tool = tool.as_object_mut().unwrap();
            assert!(!tool.remove("description").unwrap().as_str().unwrap().is_empty(), "{name}");
            assert_eq!(tool.remove("inputSchema").unwrap()["type"], "object", "{name}");
            let context = tool["context"].as_object_mut().unwrap();
            if let Some(key) = context.get("browserKey") {
                let mut key: Value = serde_json::from_str(key.as_str().unwrap()).unwrap();
                key[0] = json!("server");
                context.insert("browserKey".into(), key);
                context.insert("turnId".into(), json!("turn"));
            }
            if context.get("workingDirectory") == Some(&json!(folder)) {
                context.insert("workingDirectory".into(), json!("$DIR"));
            }
        }
        let mut expected = case["answer"]["tools"].as_array().unwrap().clone();
        expected.retain(|tool| !NODE_ONLY.contains(&tool["name"].as_str().unwrap()));
        assert_eq!(json!(tools), json!(expected), "{name}");
        let names: Vec<&Value> = tools.iter().map(|tool| &tool["name"]).collect();
        assert_eq!(answer["told"]["names"], json!(names), "{name}");
        assert_eq!(answer["overrides"], case["answer"]["overrides"], "{name}");
        assert_eq!(answer["told"]["guidance"], case["answer"]["guidance"], "{name}");
        let browser = &answer["told"]["browserGuidance"];
        assert_eq!(browser, &case["answer"]["browserGuidance"], "{name}");
    }
}

/// The open questions in the chat's record.
fn open_questions(server: &Setup) -> Vec<Value> {
    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    let head = get_process_head_json(&database, CHAT, true).unwrap().unwrap();
    let head: Value = serde_json::from_str(&head).unwrap();
    head["pendingAskUser"].as_array().cloned().unwrap_or_default()
}

impl Setup {
    fn live(&self) -> Arc<LiveTurn> {
        self.stores.chats.as_ref().unwrap().live_turns().begin(CHAT)
    }

    /// `None`: no call waits for this card.
    async fn answer(&self, batch: &Value, answer: Value) -> Option<Value> {
        let args = json!({ "batch": batch, "answers": [answer] });
        let body = json!({ "chatId": CHAT, "act": "answer", "args": args });
        self.own.answer("chat-act", &body).await.map(Result::unwrap)
    }

    /// The next card on the live turn.
    async fn card(&self, lines: &mut mpsc::UnboundedReceiver<Line>) -> Value {
        loop {
            let Some(Line::Event { event, .. }) = lines.recv().await else { continue };
            if event.prop("type").js_string() == "ask-user" {
                return serde_json::from_str(&event.prop("askUser").stringify().unwrap()).unwrap();
            }
        }
    }

    /// What becomes of a call that the user answers with `said`.
    async fn answered(&self, tool: &str, said: Value) -> Value {
        let live = self.live();
        let (_, mut lines) = live.follow();
        let user = async {
            let card = self.card(&mut lines).await;
            assert_eq!(open_questions(self), std::slice::from_ref(&card));
            let approval = &card["approval"];
            assert_eq!(
                (&approval["kind"], &approval["toolName"]),
                (&json!("llm-tool"), &json!(tool))
            );
            let shown = "{\n  \"a\": [\n    1\n  ],\n  \"b\": {}\n}";
            assert_eq!(
                (&approval["argsJson"], &approval["argsTruncated"]),
                (&json!(shown), &json!(false))
            );
            let mut answer = said.clone();
            answer["questionId"] = card["questionId"].clone();
            let answered = self.answer(&card["batchId"], answer).await;
            assert_eq!(answered, Some(json!({ "done": null })));
        };
        let (answer, ()) = tokio::join!(self.call("t", tool), user);
        assert!(open_questions(self).is_empty());
        let event = lines.recv().await;
        assert!(matches!(&event, Some(Line::Event { event, .. })
                if event.prop("type").js_string() == "ask-user-cleared"));
        answer
    }
}

const ENDED: &str = "The turn has ended; cannot call tool \"get_conversation\"";
const DENIED: &str = "User denied this tool call.";

async fn guarded() -> Setup {
    let mut case = asks(&["get_conversation"]);
    case["config"] = json!({ "kusto": { "enabled": true } });
    let server = setup(&case).await;
    server.open("t", &request(json!({}))).await;
    server
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_runs_only_after_a_yes() {
    let server = guarded().await;
    let allowed = json!({ "allowed": true });
    for no in [
        json!({ "answer": "deny" }),
        json!({ "answer": "yes" }),
        json!({ "answer": true }),
        json!({ "answer": null }),
        json!({ "answer": ["approve-once"] }),
        json!({ "skipped": true }),
        json!({ "deferred": true, "note": "why?" }),
    ] {
        assert_eq!(refusal(&server.answered("get_conversation", no).await), DENIED);
    }
    let once = json!({ "answer": "approve-once" });
    let session = json!({ "answer": "approve-session" });
    // Each is asked about again, until it is for the session.
    for yes in [&once, &once, &session] {
        assert_eq!(server.answered("get_conversation", yes.clone()).await, allowed);
    }
    assert_eq!(server.call("t", "get_conversation").await, allowed);
    // Every one of these commands is.
    for yes in [&session, &once] {
        assert_eq!(server.answered("execute_kusto_command", yes.clone()).await, allowed);
    }
    // One that nobody marked is a call this module knows nothing of.
    assert!(refusal(&server.call("t", "react").await).contains("cannot call tool"));
    assert_eq!(refusal(&server.call("other", "get_conversation").await), ENDED);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dangerous_command_waits_on_a_card() {
    let server = guarded().await;
    let live = server.live();
    let (_, mut lines) = live.follow();
    let request = json!({
        "kind": "dangerous-command", "command": "rm -rf /", "ruleId": "r", "description": "d",
        "matchedSegment": "rm -rf /",
    });
    for said in ["approve-once", "approve-session", "deny"] {
        let user = async {
            let card = server.card(&mut lines).await;
            assert_eq!(card["approval"], request);
            assert_eq!(card["turnIndex"], 1);
            let id = &card["questionId"];
            // Not an answer to this card, so it still waits.
            let other = json!({ "questionId": "other", "answer": "approve-once" });
            let refused = server.answer(&card["batchId"], other).await.unwrap();
            assert_eq!(refused["refused"]["status"], 404, "{refused}");
            let answer = json!({ "questionId": id, "answer": said });
            assert_eq!(server.answer(&json!("other"), answer.clone()).await, None);
            assert!(server.answer(&card["batchId"], answer.clone()).await.is_some());
            assert_eq!(server.answer(&card["batchId"], answer).await, None);
        };
        let ask = server.ask("turn-approval", json!({ "turn": "t", "request": request }));
        assert_eq!(tokio::join!(ask, user).0, said);
    }
    // An act of a chat that is not an answer is for others.
    let stop = json!({ "chatId": CHAT, "act": "stop", "args": null });
    assert!(server.own.answer("chat-act", &stop).await.is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_end_of_the_turn_refuses_what_waits() {
    let server = guarded().await;
    server.open("next", &request(json!({}))).await;
    let live = server.live();
    let (_, mut lines) = live.follow();
    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    let ids = |questions: &[Value]| -> Vec<Value> {
        questions.iter().map(|question| question["questionId"].clone()).collect()
    };
    let user = async {
        let first = server.card(&mut lines).await;
        let approval = json!({ "turn": "next", "request": { "kind": "dangerous-command" } });
        let meanwhile = async {
            let second = server.card(&mut lines).await;
            let both = [first["questionId"].clone(), second["questionId"].clone()];
            assert_eq!(ids(&open_questions(&server)), both);
            // `ask_user` keeps only the posted cards beside its own.
            let posted = json!([{ "questionId": "p", "batchId": "p", "detached": true }]);
            let kept = json!({ "pendingAskUser": posted }).to_string();
            update_process_json(&database, CHAT, &kept, &["pendingAskUser".into()]).unwrap();
            server.operation("t", "askUser.posted", json!([posted])).await;
            assert_eq!(server.card(&mut lines).await["questionId"], "p");
            let all = [json!("p"), both[0].clone(), both[1].clone()];
            assert_eq!(ids(&open_questions(&server)), all);

            assert!(server.own.hear("turn-tools-ended", &json!({ "turn": "t" })).await);
            assert_eq!(ids(&open_questions(&server)), [json!("p"), both[1].clone()]);
            let late = json!({ "questionId": both[0], "answer": "approve-once" });
            assert_eq!(server.answer(&first["batchId"], late).await, None);
            assert!(server.own.hear("turn-tools-ended", &json!({ "turn": "next" })).await);
        };
        assert_eq!(tokio::join!(server.ask("turn-approval", approval), meanwhile).0, "deny");
    };
    let (answer, ()) = tokio::join!(server.call("t", "get_conversation"), user);
    assert_eq!(refusal(&answer), DENIED);
    assert_eq!(ids(&open_questions(&server)), ["p"]);
    assert_eq!(refusal(&server.call("t", "get_conversation").await), ENDED);
    let late = json!({ "turn": "t", "request": { "kind": "dangerous-command" } });
    assert_eq!(server.ask("turn-approval", late).await, "deny");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_that_cannot_be_kept_refuses() {
    let server = guarded().await;
    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    delete_process(&database, CHAT).unwrap();
    assert_eq!(refusal(&server.call("t", "get_conversation").await), DENIED);
}

#[tokio::test(flavor = "multi_thread")]
async fn nobody_is_asked_in_a_turn_that_a_timer_started() {
    let server = guarded().await;
    let mut cron = request(json!({ "context": { "source": "cron", "cronId": "c" } }));
    cron["first"] = json!(false);
    server.open("cron", &cron).await;
    assert_eq!(server.call("cron", "get_conversation").await, json!({ "allowed": true }));
    let refused = server.call("cron", "execute_kusto_command").await;
    assert!(refusal(&refused).contains("require explicit approval"), "{refused}");
    let command = json!({ "turn": "cron", "request": { "kind": "dangerous-command" } });
    assert_eq!(server.ask("turn-approval", command).await, "deny");
}

#[tokio::test(flavor = "multi_thread")]
async fn questions_are_shown_on_the_turn() {
    let server = setup(&json!({ "config": {} })).await;
    server.open("t", &request(json!({}))).await;
    let turn = json!({ "canClose": true, "sensitive": false, "interactive": true, "turnIndex": 1 });
    assert_eq!(server.operation("t", "askUser.turn", json!([])).await, json!({ "ok": turn }));
    let mut later = request(json!({ "context": { "source": "cron", "cronId": "c" } }));
    later["first"] = json!(false);
    server.open("cron", &later).await;
    let turn = &server.operation("cron", "askUser.turn", json!([])).await["ok"];
    assert_eq!((&turn["interactive"], &turn["turnIndex"]), (&json!(false), &json!(1)));

    let live = server.stores.chats.as_ref().unwrap().live_turns().begin(CHAT);
    let (_, mut lines) = live.follow();
    let question = |id: &str, batch: &str| json!({ "questionId": id, "batchId": batch });
    let all = json!([[question("1", "a"), question("2", "a"), question("3", "b")]]);
    assert_eq!(server.operation("t", "askUser.closed", all).await, json!({ "ok": null }));
    server.operation("t", "askUser.posted", json!([[question("4", "c")]])).await;
    server.operation("t", "askUser.closed", json!([null])).await;
    let mut shown = Vec::new();
    while let Ok(Line::Event { event, .. }) = lines.try_recv() {
        let id = event.prop("askUser").prop("questionId");
        shown.push((event.prop("type").js_string(), id.stringify().unwrap_or_default()));
    }
    // The next open card, a posted one, and none left.
    let shown: Vec<_> = shown.iter().map(|(kind, id)| (kind.as_str(), id.as_str())).collect();
    let expected = [
        ("ask-user", "\"1\""),
        ("ask-user", "\"2\""),
        ("ask-user", "\"4\""),
        ("ask-user-cleared", ""),
    ];
    assert_eq!(shown, expected);

    let waits = server.operation("t", "askUser.wait", json!([[]])).await;
    let message = waits["error"]["message"].as_str().unwrap();
    assert_eq!(message, "this CoC server runs without Node, which askUser.wait of ask_user needs");
    let ended = server.operation("gone", "askUser.turn", json!([])).await;
    assert_eq!(ended["error"]["message"], "The turn has ended");
}

#[tokio::test(flavor = "multi_thread")]
async fn kusto_runs_with_the_live_settings() {
    let kusto = json!({ "kusto": { "enabled": true, "azureCli": { "account": "a" } } });
    for (config, enabled) in [(json!({}), false), (kusto, true)] {
        let server = setup(&json!({ "config": config })).await;
        let settings = server.ask("kusto-settings", json!({})).await;
        assert_eq!(settings["enabled"], enabled, "{settings}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn says_why_a_turn_gets_no_tools() {
    let server = setup(&json!({ "config": {} })).await;
    let mut unknown = request(json!({}));
    unknown["chatId"] = json!("none");
    assert_eq!(server.open("t", &unknown).await, json!({ "error": "Process not found: none" }));
    for repo in ["group-a", "sandbox-1"] {
        let answer = server.open("t", &request(json!({ "workspaceId": repo }))).await;
        let error = answer["error"].as_str().unwrap();
        assert!(error.contains("projects and sandboxes"), "{error}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_commit_chat_knows_the_parent_of_its_commit() {
    let server = setup(&json!({ "config": {} })).await;
    let git = |args: &[&str]| {
        let ran = Command::new("git").arg("-C").arg(server.dir.path()).args(args).output();
        let ran = ran.unwrap();
        assert!(ran.status.success(), "{ran:?}");
        String::from_utf8(ran.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q"]);
    let identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
    let commit = |message: &str| {
        let rest = ["commit", "-q", "--allow-empty", "-m", message];
        git(&[&identity[..], &rest[..]].concat());
        git(&["rev-parse", "HEAD"])
    };
    let (one, two) = (commit("one"), commit("two"));
    let context = json!({ "context": { "commitChat": { "commitHash": two } } });
    let answer = server.open("t", &request(context)).await;
    let tool = &answer["tools"][0];
    assert_eq!(tool["name"], "add_diff_comment");
    assert_eq!(tool["context"]["parentHash"], json!(one));
}
