//! The tools coc-server offers a turn when no Node server runs, compared with
//! what Node offers (`fixtures/own_turn_tools.json`, written by coc's
//! `test/server/executors/front-turn-tools-golden.test.ts`), and what becomes of
//! the calls that ask first.

use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use coc_base::store_owner::StoreOwners;
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity::get_or_create;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process::delete_process;
use coc_native_core::store::process_ops::{
    get_process_head_json, insert_process_json, update_process_json,
};
use coc_server::own_answers::OwnAnswers;
use coc_server::rpc::Upstream;
use coc_server::stores::Stores;
use coc_server::turn_writes::{Line, LiveTurn};
use coc_server::without_node::stand_in;
use hyper::header::HeaderValue;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

const CHAT: &str = "queue_task";

struct Setup {
    dir: tempfile::TempDir,
    stores: Stores,
    own: Arc<OwnAnswers>,
}

/// A server with one chat of the repo `ws`, in a folder of its own.
async fn setup(case: &Value) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap().to_owned();
    let workspace = case["request"]["payload"]["workspaceId"].as_str().unwrap_or("ws");
    let repo = dir.path().join("repos").join(workspace);
    std::fs::create_dir_all(&repo).unwrap();
    let config = dir.path().join("config.yaml");
    std::fs::write(&config, case["config"].to_string()).unwrap();
    if case["preferences"].is_object() {
        let file = repo.join("preferences.json");
        std::fs::write(file, case["preferences"].to_string()).unwrap();
    }
    if case["mcp"].is_object() {
        let settings = dir.path().join(".vscode");
        std::fs::create_dir(&settings).unwrap();
        std::fs::write(settings.join("mcp.json"), case["mcp"].to_string()).unwrap();
    }
    let stores = Stores::for_owners(&StoreOwners::from_env(|_| Some("server".to_owned())).unwrap());
    let live = stores.settings.as_ref().unwrap();
    live.open(config.to_str().unwrap(), None).unwrap();
    let chats = stores.chats.as_ref().unwrap();
    chats.open(&data).unwrap();
    let mut chat = json!({
        "id": CHAT, "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "running",
        "startTime": "2026-01-01T00:00:00.000Z", "workingDirectory": data,
        "metadata": { "type": "chat", "mode": "ask", "workspaceId": "ws" },
    });
    if let Some(more) = case["chat"].as_object() {
        chat.as_object_mut().unwrap().extend(more.clone());
    }
    let turns = json!([{
        "role": "user", "content": "Hi", "timestamp": "2026-01-01T00:00:00.000Z",
        "turnIndex": 0, "timeline": [],
    }]);
    let database = chats.get().unwrap();
    insert_process_json(&database, &chat.to_string(), &turns.to_string()).unwrap();
    if case["sandbox"].is_object() {
        let sandboxes = Documents::new(database, "sandboxes").unwrap();
        sandboxes.put("_server", "s1", &case["sandbox"].to_string(), 0).unwrap();
    }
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
    let own = Arc::new(own);
    if case["config"]["canvasExtensions"]["enabled"] == true {
        let addr = stand_in(Arc::clone(&own)).await.unwrap();
        let node = Upstream { addr, secret: HeaderValue::from_static("s") };
        stores.canvas_extensions.as_ref().unwrap().connect(&node);
    }
    own.start_extensions("node".as_ref(), case["archive"] == true).await;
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
            let description = tool.remove("description").unwrap();
            assert!(!description.as_str().unwrap().is_empty(), "{name}");
            assert_eq!(tool.remove("inputSchema").unwrap()["type"], "object", "{name}");
            if let Some(scripts) = tool.get_mut("scripts") {
                assert_eq!(scripts["chat"], CHAT);
                let callable = scripts["tools"].as_array().unwrap();
                let names = |asks: bool| {
                    let tools = callable.iter().filter(|tool| !asks || tool["approval"] == true);
                    tools.map(|tool| tool["name"].as_str().unwrap()).collect::<Vec<_>>().join(" ")
                };
                *scripts = json!({ "callable": names(false), "asks": names(true) });
                if case["mcp"].is_object() {
                    scripts["description"] = description;
                }
                assert_eq!(tool.remove("context").unwrap(), Value::Null);
                continue;
            }
            let context = tool["context"].as_object_mut().unwrap();
            if let Some(key) = context.get("browserKey") {
                let mut key: Value = serde_json::from_str(key.as_str().unwrap()).unwrap();
                key[0] = json!("server");
                context.insert("browserKey".into(), key);
                context.insert("turnId".into(), json!("turn"));
            }
            for (own, node) in [("serverIdentity", "this"), ("serverName", "Lab")] {
                if let Some(value) = context.get_mut(own) {
                    assert!(!value.as_str().unwrap().is_empty(), "{name}");
                    *value = json!(node);
                }
            }
            if context.get("workingDirectory") == Some(&json!(folder)) {
                context.insert("workingDirectory".into(), json!("$DIR"));
            }
        }
        assert_eq!(json!(tools), case["answer"]["tools"], "{name}");
        let names: Vec<&Value> = tools.iter().map(|tool| &tool["name"]).collect();
        assert_eq!(answer["told"]["names"], json!(names), "{name}");
        assert_eq!(answer["overrides"], case["answer"]["overrides"], "{name}");
        assert_eq!(answer["told"]["guidance"], case["answer"]["guidance"], "{name}");
        let browser = &answer["told"]["browserGuidance"];
        assert_eq!(browser, &case["answer"]["browserGuidance"], "{name}");
        let extensions = &answer["told"]["canvasExtensions"];
        assert_eq!(extensions, &case["answer"]["canvasExtensions"], "{name}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn scripts_run_without_a_node_only_in_a_server_archive() {
    for archive in [false, true] {
        let server = setup(&json!({ "config": {}, "archive": archive })).await;
        let answer = server.open("t", &request(json!({}))).await;
        let mut tools = answer["tools"].as_array().unwrap().iter();
        let script = tools.find(|tool| tool["name"] == "run_tool_script").unwrap();
        assert_eq!(script["scripts"]["node"].is_null(), archive, "{script}");
        let description = script["description"].as_str().unwrap();
        assert_eq!(description.contains("Intl"), archive, "{description}");
        assert!(!description.contains('{') || description.contains("{ server }"), "{description}");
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

    async fn answer(&self, batch: &Value, answer: Value) -> Option<Value> {
        let args = json!({ "batch": batch, "answers": [answer] });
        let body = json!({ "chatId": CHAT, "act": "answer", "args": args });
        self.own.answer("chat-act", &body).await.map(Result::unwrap)
    }

    /// The status of an answer that no open card takes.
    async fn refused(&self, batch: &Value, answer: Value) -> Value {
        self.answer(batch, answer).await.unwrap()["refused"]["status"].clone()
    }

    /// The next card on the live turn.
    async fn card(&self, lines: &mut mpsc::UnboundedReceiver<Line>) -> Value {
        let limit = std::time::Duration::from_secs(20);
        let next = async {
            loop {
                let line = lines.recv().await.expect("the events end before a card is shown");
                let Line::Event { event, .. } = line else { continue };
                if event.prop("type").js_string() == "ask-user" {
                    return serde_json::from_str(&event.prop("askUser").stringify().unwrap())
                        .unwrap();
                }
            }
        };
        tokio::time::timeout(limit, next).await.expect("a card is shown")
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
            assert_eq!(server.refused(&card["batchId"], other).await, 404);
            let answer = json!({ "questionId": id, "answer": said });
            assert_eq!(server.refused(&json!("other"), answer.clone()).await, 404);
            assert!(server.answer(&card["batchId"], answer.clone()).await.is_some());
            assert_eq!(server.refused(&card["batchId"], answer).await, 404);
        };
        let ask = server.ask("turn-approval", json!({ "turn": "t", "request": request }));
        assert_eq!(tokio::join!(ask, user).0, said);
    }
    let unknown = json!({ "chatId": CHAT, "act": "no such act", "args": {} });
    assert!(server.own.answer("chat-act", &unknown).await.is_none());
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
            assert_eq!(server.refused(&first["batchId"], late).await, 404);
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

/// A turn of a chat of the project `group-app`.
fn of_project(first: bool, carries: bool) -> Value {
    let mut request = request(json!({ "workspaceId": "group-app", "relayRequestId": "r" }));
    request["first"] = json!(first);
    request["sessionCarriesHistory"] = json!(carries);
    request
}

/// The project `group-app` with its own chat and three threads: a chat in its
/// folder, one in a sandbox here, and one on a server that is not known.
async fn project() -> Setup {
    let head = json!({ "type": "chat", "workspaceId": "group-app", "orchestrator": true });
    let server = setup(&json!({
        "config": {
            "models": { "providers": { "codex": { "effortTiers": {
                "high": { "model": "gpt-5-codex", "reasoningEffort": "high" },
            } } } },
        },
        "request": of_project(true, false),
        "chat": { "metadata": head },
    }))
    .await;
    let data = server.dir.path();
    let file = json!({
        "name": "App", "members": [], "orchestratorProcessId": CHAT,
        "models": { "threads": { "provider": "codex" } }, "runOn": { "serverId": "far" },
    });
    std::fs::write(data.join("repos/group-app/group.json"), file.to_string()).unwrap();
    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    let now = chrono::Utc::now().to_rfc3339();
    for (id, workspace, title) in
        [("plain", "group-app", "Plain"), ("boxed", "sandbox-s1", "Boxed")]
    {
        let chat = json!({
            "id": id, "type": "chat", "promptPreview": title, "title": title, "startTime": now,
            "status": "running", "metadata": { "type": "chat", "workspaceId": workspace },
        });
        insert_process_json(&database, &chat.to_string(), "[]").unwrap();
    }
    let identity = get_or_create(data.to_str().unwrap()).unwrap();
    let sandbox = json!({
        "id": "s1", "workspaceId": "sandbox-s1", "status": "ready", "local": true, "repos": [],
        "origin": { "server": identity, "project": "group-app" }, "createdAt": now,
    });
    let put = |collection: &'static str, scope: &str, id: &str, value: &Value| {
        let documents = Documents::new(database.clone(), collection).unwrap();
        documents.put(scope, id, &value.to_string(), 0).unwrap();
    };
    put("sandboxes", "_server", "s1", &sandbox);
    for (id, on, sandbox, chat) in [("here", "local", "s1", "boxed"), ("away", "far", "s2", "gone")]
    {
        let link = json!({
            "id": id, "projectId": "group-app", "serverId": on, "sandboxId": sandbox,
            "workspaceId": format!("sandbox-{sandbox}"), "title": id, "state": "started",
            "processId": chat, "parentProcessId": CHAT, "report": { "state": "watching" },
            "createdAt": now, "updatedAt": now,
        });
        put("remote-project-chats", "group-app", id, &link);
    }
    server
}

#[tokio::test(flavor = "multi_thread")]
async fn a_projects_chat_starts_with_its_threads() {
    let server = project().await;
    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    let digest = async |request: &Value| {
        let answer = server.open("t", request).await;
        answer["told"]["threadsDigest"].as_str().unwrap_or_else(|| panic!("{answer}")).to_owned()
    };
    let all = digest(&of_project(true, false)).await;
    assert!(all.starts_with("[Project threads right now"), "{all}");
    for thread in ["\"Plain\" (thread: plain; running", "(thread: boxed; ", "(thread: gone; "] {
        assert!(all.contains(thread), "{thread} in {all}");
    }
    assert!(!all.contains(CHAT), "{all}");
    // The session has the list already.
    assert_eq!(digest(&of_project(false, true)).await, "");
    let done = json!({ "status": "completed", "title": "Plain and done" }).to_string();
    update_process_json(&database, "plain", &done, &["status".into(), "title".into()]).unwrap();
    let changed = digest(&of_project(false, true)).await;
    assert!(changed.starts_with("[Project threads that changed"), "{changed}");
    assert!(changed.contains("Plain and done") && !changed.contains("boxed"), "{changed}");
    assert_eq!(digest(&of_project(false, true)).await, "");
    // A session without the earlier turns gets it whole.
    assert!(digest(&of_project(false, false)).await.contains("boxed"));
    // What else the chat's record holds is still there.
    let head = get_process_head_json(&database, CHAT, true).unwrap().unwrap();
    let head: Value = serde_json::from_str(&head).unwrap();
    assert_eq!(head["metadata"]["orchestrator"], true, "{head}");
    assert_eq!(head["metadata"]["projectThreadsDigest"]["entries"].as_array().unwrap().len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn looks_up_what_the_tools_of_projects_ask() {
    let server = project().await;
    server.open("t", &of_project(true, false)).await;
    let away = json!({ "serverId": "far", "workspaceId": "sandbox-s2", "processId": "gone" });
    let mut reports = away.clone();
    reports["parentProcessId"] = json!(CHAT);
    let known = [
        ("projects.threadModel", json!(["group-app"]), json!({ "provider": "codex" })),
        ("projects.runOn", json!(["group-app"]), json!("far")),
        ("servers.projectDefault", json!([]), json!("far")),
        ("threads.remote", json!(["gone"]), away.clone()),
        ("threads.remote", json!(["group-app", { "processId": "gone" }]), away),
        ("threads.reporting", json!(["group-app", reports]), json!("away")),
        ("providers.autoRouting", json!([]), json!(false)),
        ("chats.autoCompactTokens", json!([]), json!(500_000)),
    ];
    for (op, args, expected) in known {
        assert_eq!(server.operation("t", op, args).await, json!({ "ok": expected }), "{op}");
    }
    let none = [
        ("projects.threadModel", json!(["group-other"])),
        ("projects.orchestrator", json!(["group-app"])),
        // This one is here, and nobody knows the other.
        ("threads.remote", json!(["boxed"])),
        ("threads.remote", json!(["group-app", { "processId": "gone", "serverId": "near" }])),
        ("threads.reporting", json!(["group-app", { "processId": "gone" }])),
        ("threads.projectChat", json!([])),
        ("providers.tier", json!(["codex", "none"])),
        ("messaging.origin", json!([])),
        ("jobs.track", json!([{ "processId": "gone", "workspaceId": "group-app" }])),
        ("dashboard.workspaces", json!([])),
    ];
    for (op, args) in none {
        assert_eq!(server.operation("t", op, args).await, json!({}), "{op}");
    }
    let threads = server.operation("t", "threads.sandboxLinks", json!([])).await;
    assert_eq!(threads["ok"].as_array().unwrap().len(), 2, "{threads}");
    let threads = server.operation("t", "threads.list", json!(["group-app"])).await;
    assert!(
        threads["ok"].as_array().unwrap().iter().any(|row| {
            row["title"] == "away" && row["serverId"] == "far" && row["processId"] == "gone"
        }),
        "{threads}"
    );
    let tier = server.operation("t", "providers.tier", json!(["codex", "high"])).await;
    assert_eq!(tier["ok"]["model"], "gpt-5-codex", "{tier}");
    let off = server.operation("t", "providers.validate", json!(["codex"])).await;
    assert!(off["error"]["message"].as_str().unwrap().contains("odex"), "{off}");
    // Its repos and projects, for the prompt.
    let entries = server.ask("repo-directory", json!({})).await;
    assert!(entries["entries"].is_array(), "{entries}");
}

#[tokio::test(flavor = "multi_thread")]
async fn stops_a_chat() {
    let server = project().await;
    server.open("t", &of_project(true, false)).await;
    let failed = json!({ "ok": {
        "failed": { "message": "Conversation not found", "code": "NOT_FOUND" },
    } });
    for args in [json!(["nobody", null]), json!(["plain", "group-other"])] {
        assert_eq!(server.operation("t", "chats.cancel", args).await, failed);
    }
    let answer = |cancelled: bool| {
        json!({ "ok": {
            "processId": "plain", "workspaceId": "group-app", "cancelled": cancelled,
            "status": "cancelled",
        } })
    };
    let args = json!(["plain", "group-app"]);
    assert_eq!(server.operation("t", "chats.cancel", args.clone()).await, answer(true));
    assert_eq!(server.operation("t", "chats.cancel", args).await, answer(false));
    // By the name its first task would give it.
    let by_task = server.operation("t", "chats.cancel", json!(["queue_plain"])).await;
    assert_eq!(by_task, answer(false));
}

#[tokio::test(flavor = "multi_thread")]
async fn asks_for_a_repo_of_the_project_on_a_card() {
    let server = project().await;
    server.open("t", &of_project(true, false)).await;
    let live = server.live();
    let (_, mut lines) = live.follow();
    let approval = json!({
        "kind": "project-access", "item": "repo", "name": "lib", "projectName": "App",
        "location": "https://github.com/acme/lib", "readOnly": true,
    });
    let posted = server.operation("t", "projects.askAccess", json!([approval])).await;
    let card = server.card(&mut lines).await;
    assert_eq!(posted["ok"]["batchId"], card["batchId"], "{posted}");
    assert_eq!(posted["ok"]["questionIds"], json!([card["questionId"]]));
    let options = json!([
        { "value": "allow", "label": "Allow" }, { "value": "deny", "label": "Don't Allow" },
    ]);
    assert_eq!((&card["type"], &card["options"]), (&json!("select"), &options));
    assert!(card["question"].as_str().unwrap().starts_with("Add the repository lib to App?"));
    let mut kept = card.clone();
    kept["detached"] = json!(true);
    assert_eq!(open_questions(&server), [kept]);
    assert_eq!(card["approval"], approval);
}

/// The `canvas-updated` events that reached the chat's page so far.
fn canvas_updates(lines: &mut mpsc::UnboundedReceiver<Line>) -> Vec<Value> {
    let mut updates = Vec::new();
    while let Ok(line) = lines.try_recv() {
        let Line::Event { event, .. } = line else { continue };
        if event.prop("type").js_string() == "canvas-updated" {
            updates.push(serde_json::from_str(&event.stringify().unwrap()).unwrap());
        }
    }
    updates
}

#[tokio::test(flavor = "multi_thread")]
async fn an_artifact_saved_without_node_is_a_success_that_the_chat_hears_of_once() {
    let server = setup(&json!({ "config": {} })).await;
    let addr = stand_in(Arc::clone(&server.own)).await.unwrap();
    let tools = server.stores.agent_tools.clone().unwrap();
    tools.connect(&Upstream { addr, secret: HeaderValue::from_static("s") });
    let opened = server.open("t", &request(json!({}))).await;
    let names = ["write_artifact", "save_artifact_file"];
    let offered: Vec<Value> = (opened["tools"].as_array().unwrap().iter())
        .filter(|tool| names.contains(&tool["name"].as_str().unwrap()))
        .cloned()
        .collect();
    assert_eq!(offered.len(), names.len(), "{opened}");
    let made = tools.register("c", "t", serde_json::from_value(json!(offered)).unwrap()).unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let call = |name: &'static str, arguments: Value| {
        let sent = client
            .post(format!("{}/call", made.endpoint))
            .bearer_auth(&made.token)
            .body(json!({ "name": name, "arguments": arguments }).to_string());
        async move {
            let answer: Value =
                serde_json::from_str(&sent.send().await.unwrap().text().await.unwrap()).unwrap();
            let text = answer["content"][0]["text"].as_str().unwrap();
            serde_json::from_str::<Value>(text).unwrap()
        }
    };
    let live = server.live();
    let (_, mut lines) = live.follow();

    let written = call("write_artifact", json!({ "title": "Plan", "content": "One" })).await;
    assert_eq!(written["success"], true, "{written}");
    let id = written["artifactId"].clone();
    let edit = json!({ "artifactId": id, "edits": [{ "oldText": "One", "newText": "Two" }] });
    let edited = call("write_artifact", edit).await;
    assert_eq!(edited["success"], true, "{edited}");
    let file = server.dir.path().join("page.html");
    std::fs::write(&file, "<p>Hi</p>").unwrap();
    let saved = call("save_artifact_file", json!({ "sourcePath": file })).await;
    assert_eq!(saved["success"], true, "{saved}");

    let updates = canvas_updates(&mut lines);
    let heard: Vec<(&Value, &Value, &Value)> = (updates.iter())
        .map(|event| {
            let update = &event["canvasUpdate"];
            assert_eq!(update["editor"], "ai", "{event}");
            (&update["canvasId"], &update["revision"], &update["canvasType"])
        })
        .collect();
    let html = json!("html");
    let markdown = json!("markdown");
    assert_eq!(
        heard,
        [
            (&id, &written["revision"], &markdown),
            (&id, &edited["revision"], &markdown),
            (&saved["artifactId"], &saved["revision"], &html),
        ],
        "{updates:?}"
    );
}

// ask_user's secret questions, with made-up values only.

#[cfg(unix)]
const VALUE: &str = "made-up-cookie-1";

struct Via<'a>(&'a Setup, &'a str);

impl coc_native_core::llm_tools::Host for Via<'_> {
    fn call<'a>(
        &'a self,
        op: &'a str,
        args: Vec<Js>,
    ) -> coc_native_core::llm_tools::HostFuture<'a> {
        Box::pin(async move {
            let text = |arg: &Js| arg.stringify().unwrap_or_else(|| "null".into());
            let args: Vec<Value> =
                args.iter().map(|arg| serde_json::from_str(&text(arg)).unwrap()).collect();
            let said = self.0.operation(self.1, op, Value::Array(args)).await;
            coc_native_core::llm_tools::host_answer(&said.to_string())
        })
    }
}

fn secret_question() -> Value {
    json!({
        "question": "Cookie?", "type": "sensitive-input", "sink": "browser.cookies",
        "sinkArgs": { "domain": "example.com" },
    })
}

fn color_question() -> Value {
    json!({ "question": "Color?", "type": "text" })
}

fn sensitive_on() -> Value {
    json!({ "config": { "features": { "sensitiveInput": true } } })
}

fn switch(server: &Setup, on: bool) {
    let change = [("features.sensitiveInput".to_owned(), Js::Bool(on))];
    server.stores.settings.as_ref().unwrap().update(&change, &[]).unwrap();
}

impl Setup {
    /// What the `ask_user` tool gives the agent, or the refusal it gives.
    async fn tool(&self, turn: &str, questions: &Value) -> Result<Value, String> {
        let args = Js::parse(&json!({ "questions": questions }).to_string()).unwrap();
        let context = Js::obj(vec![]);
        let host = Via(self, turn);
        let done = coc_native_core::llm_tools::run("ask_user", &args, &context, &host);
        match done.await {
            Err(error) => Err(error.message),
            Ok(said) => match serde_json::from_str::<Value>(&said.stringify().unwrap()).unwrap() {
                Value::Object(only) if only.len() == 1 && only["error"].is_string() => {
                    Err(only["error"].as_str().unwrap().to_owned())
                }
                said => Ok(said),
            },
        }
    }

    /// A tool call whose cards the user answers with each of `replies(cards)`
    /// in turn: the tool's result, what each answer got, and the events the
    /// pages got.
    async fn with_user(
        &self,
        questions: &Value,
        replies: impl Fn(&[Value]) -> Vec<Value>,
    ) -> (Result<Value, String>, Vec<Value>, String) {
        let count = questions.as_array().unwrap().len();
        let live = self.live();
        let (_, mut lines) = live.follow();
        let user = async {
            let mut cards = Vec::new();
            for _ in 0..count {
                cards.push(self.card(&mut lines).await);
            }
            let mut acts = Vec::new();
            for answers in replies(&cards) {
                let args = json!({ "batch": cards[0]["batchId"], "answers": answers });
                let body = json!({ "chatId": CHAT, "act": "answer", "args": args });
                acts.push(self.own.answer("chat-act", &body).await.unwrap().unwrap());
            }
            let mut events = String::new();
            while let Ok(Line::Event { event, .. }) = lines.try_recv() {
                events += &event.stringify().unwrap_or_default();
            }
            (acts, events)
        };
        let both = async { tokio::join!(self.tool("t", questions), user) };
        let limit = std::time::Duration::from_secs(20);
        let (said, (acts, events)) =
            tokio::time::timeout(limit, both).await.expect("the call ends");
        (said, acts, events)
    }
}

fn of(cards: &[Value], kind: &str) -> Value {
    cards.iter().find(|card| card["type"] == kind).unwrap().clone()
}

fn secret_answers(card: &Value, answer: Value) -> Value {
    let mut answer = answer;
    answer["questionId"] = card["questionId"].clone();
    json!([answer])
}

#[tokio::test(flavor = "multi_thread")]
async fn every_end_of_a_secret_question_answers_the_call_once() {
    let server = setup(&sensitive_on()).await;
    server.open("t", &request(json!({}))).await;
    let ask = json!([secret_question()]);
    let cases = [
        (json!({ "receipt": { "ok": true, "count": 2 } }), "receipt"),
        (json!({ "receipt": { "ok": false, "reason": "import-failed" } }), "refused import"),
        (json!({ "skipped": true }), "skipped"),
        (json!({ "skipped": true, "reason": "unavailable" }), "unavailable"),
        (json!({ "deferred": true }), "deferred"),
        (
            json!({ "deferred": true, "reason": "needs-context", "note": "made-up note 1" }),
            "deferred with a note",
        ),
    ];
    for (answer, name) in cases {
        let (said, acts, _) =
            server.with_user(&ask, |cards| vec![secret_answers(&cards[0], answer.clone())]).await;
        assert_eq!(acts, [json!({ "done": null })], "{name}");
        let said = &said.unwrap()[0];
        match name {
            "receipt" => {
                let sunk = json!({ "ok": true, "sink": "browser.cookies", "domain": "example.com", "count": 2 });
                assert_eq!((&said["answer"], &said["skipped"]), (&sunk, &json!(false)));
            }
            "refused import" => {
                assert_eq!(said["answer"]["ok"], false);
                assert_eq!(said["answer"]["reason"], "import-failed");
            }
            "skipped" => assert_eq!(
                (&said["skipped"], &said["reason"]),
                (&json!(true), &json!("user-skipped"))
            ),
            "unavailable" => {
                assert_eq!(said["reason"], "unavailable");
                assert!(said["guidance"].as_str().unwrap().contains("CoC desktop"), "{said}");
            }
            _ => {
                assert_eq!(
                    (&said["deferred"], &said["reason"]),
                    (&json!(true), &json!("needs-context"))
                );
                // The note is for the agent, as with Node.
                let note = (name == "deferred with a note").then(|| json!("made-up note 1"));
                assert_eq!(said.get("note").cloned(), note, "{said}");
            }
        }
        assert!(open_questions(&server).is_empty(), "{name}");
    }

    // The turn ends or is steered, while the card waits: the call is answered
    // as cancelled and no card stays.
    let live = server.live();
    let (_, mut lines) = live.follow();
    let user = async {
        let card = server.card(&mut lines).await;
        assert_eq!(open_questions(&server).len(), 1);
        assert!(server.own.hear("turn-tools-ended", &json!({ "turn": "t" })).await);
        card
    };
    let (said, card) = tokio::join!(server.tool("t", &ask), user);
    assert_eq!(said.unwrap()[0]["reason"], "cancelled");
    assert!(open_questions(&server).is_empty());
    // A second answer to the card is refused as before.
    let late = json!({ "receipt": { "ok": true, "count": 1 }, "questionId": card["questionId"] });
    assert_eq!(server.refused(&card["batchId"], late).await, 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_answer_to_a_settled_secret_card_is_refused() {
    let server = setup(&sensitive_on()).await;
    server.open("t", &request(json!({}))).await;
    let ask = json!([secret_question()]);
    let receipt = |cards: &[Value]| {
        secret_answers(&cards[0], json!({ "receipt": { "ok": true, "count": 1 } }))
    };
    let (said, acts, _) =
        server.with_user(&ask, |cards| vec![receipt(cards), receipt(cards)]).await;
    said.unwrap();
    assert_eq!(acts[0], json!({ "done": null }));
    assert_eq!(acts[1]["refused"]["status"], 404, "{acts:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn nobody_is_asked_for_a_secret_in_a_turn_that_a_timer_started() {
    let server = setup(&sensitive_on()).await;
    let mut cron = request(json!({ "context": { "source": "cron", "cronId": "c" } }));
    cron["first"] = json!(false);
    server.open("cron", &cron).await;
    let ask = json!([secret_question(), color_question()]);
    let limit = std::time::Duration::from_secs(10);
    let said = tokio::time::timeout(limit, server.tool("cron", &ask)).await.unwrap().unwrap();
    let said = said.as_array().unwrap();
    assert_eq!(said.len(), 2);
    for one in said {
        assert_eq!(
            (&one["skipped"], &one["reason"]),
            (&json!(true), &json!("unavailable")),
            "{one}"
        );
    }
    assert!(said[0]["guidance"].as_str().unwrap().contains("CoC desktop"));
    assert!(open_questions(&server).is_empty());
    // The server answers a wait of that turn the same, as the tool is not the only way in.
    let wait =
        json!([[{ "questionId": "s", "type": "sensitive-input", "sink": "browser.cookies" }]]);
    let waited = server.operation("cron", "askUser.wait", wait).await;
    assert_eq!(waited["ok"][0]["reason"], "unavailable", "{waited}");
    assert!(open_questions(&server).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_setting_decides_while_the_server_runs() {
    let server = setup(&json!({ "config": {} })).await;
    let refusal = "ask_user question type \"sensitive-input\" is not enabled on this server";
    let described = |tools: &Value| {
        let tool =
            tools["tools"].as_array().unwrap().iter().find(|tool| tool["name"] == "ask_user");
        tool.unwrap()["description"].as_str().unwrap().contains("sensitive-input")
    };
    let sensitive = |turn: &str| {
        let turn = turn.to_owned();
        let server = &server;
        async move {
            server.operation(&turn, "askUser.turn", json!([])).await["ok"]["sensitive"].clone()
        }
    };
    let ask = json!([secret_question()]);
    for (round, on) in [false, true, false, true].into_iter().enumerate() {
        switch(&server, on);
        let turn = format!("t{round}");
        let tools = server.open(&turn, &request(json!({}))).await;
        assert_eq!(described(&tools), on, "round {round}");
        assert_eq!(sensitive(&turn).await, json!(on), "round {round}");
        if on {
            let said = Via(&server, &turn);
            let args = Js::parse(&json!({ "questions": ask }).to_string()).unwrap();
            let live = server.live();
            let (_, mut lines) = live.follow();
            let user = async {
                let card = server.card(&mut lines).await;
                let answer = secret_answers(&card, json!({ "skipped": true }));
                let args = json!({ "batch": card["batchId"], "answers": answer });
                let body = json!({ "chatId": CHAT, "act": "answer", "args": args });
                server.own.answer("chat-act", &body).await.unwrap().unwrap();
            };
            let context = Js::obj(vec![]);
            let run = coc_native_core::llm_tools::run("ask_user", &args, &context, &said);
            let limit = std::time::Duration::from_secs(20);
            let both = async { tokio::join!(run, user) };
            let (said, ()) = tokio::time::timeout(limit, both).await.expect("the call ends");
            assert!(said.is_ok(), "round {round}");
        } else {
            let said = server.tool(&turn, &ask).await;
            assert_eq!(said.unwrap_err(), refusal, "round {round}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_secret_and_a_question_asked_together_are_answered_together() {
    let server = setup(&sensitive_on()).await;
    server.open("t", &request(json!({}))).await;
    let ask = json!([secret_question(), color_question()]);
    let both = |cards: &[Value]| {
        let (secret, color) = (of(cards, "sensitive-input"), of(cards, "text"));
        json!([
            { "questionId": color["questionId"], "answer": "made-up-color-1" },
            { "questionId": secret["questionId"], "receipt": { "ok": true, "count": 1 } },
        ])
    };
    let only_color = |cards: &[Value]| json!([{ "questionId": of(cards, "text")["questionId"], "answer": "made-up-color-1" }]);
    // A part of the batch is no answer: the cards stay.
    let (said, acts, _) =
        server.with_user(&ask, |cards| vec![only_color(cards), both(cards)]).await;
    assert_eq!(acts[0]["refused"]["status"], 400, "{acts:?}");
    assert_eq!(acts[1], json!({ "done": null }));
    let said = said.unwrap();
    // In the order asked, the secret first.
    assert_eq!(said[0]["answer"]["ok"], true, "{said}");
    assert_eq!(said[1]["answer"], "made-up-color-1", "{said}");
    assert!(open_questions(&server).is_empty());

    // The secret is skipped, the question answered.
    let skip = |cards: &[Value]| {
        json!([
            { "questionId": of(cards, "text")["questionId"], "answer": "made-up-color-2" },
            { "questionId": of(cards, "sensitive-input")["questionId"], "skipped": true },
        ])
    };
    let (said, _, _) = server.with_user(&ask, |cards| vec![skip(cards)]).await;
    let said = said.unwrap();
    assert_eq!(said[0]["reason"], "user-skipped", "{said}");
    assert_eq!(said[1]["answer"], "made-up-color-2", "{said}");
}

#[cfg(unix)]
struct Output {
    file: std::fs::File,
    saved: [i32; 2],
}

#[cfg(unix)]
impl Output {
    /// Everything the process writes to its output and error from now on.
    fn capture() -> Output {
        use std::os::fd::AsRawFd;
        let file = tempfile::tempfile().unwrap();
        let saved = unsafe { [libc::dup(1), libc::dup(2)] };
        unsafe {
            libc::dup2(file.as_raw_fd(), 1);
            libc::dup2(file.as_raw_fd(), 2);
        }
        Output { file, saved }
    }

    fn restore(&self) {
        unsafe {
            libc::dup2(self.saved[0], 1);
            libc::dup2(self.saved[1], 2);
        }
    }

    fn text(&mut self) -> String {
        use std::io::{Read, Seek};
        self.restore();
        let mut text = Vec::new();
        self.file.rewind().unwrap();
        self.file.read_to_end(&mut text).unwrap();
        String::from_utf8_lossy(&text).into_owned()
    }
}

#[cfg(unix)]
impl Drop for Output {
    fn drop(&mut self) {
        self.restore();
        unsafe {
            libc::close(self.saved[0]);
            libc::close(self.saved[1]);
        }
    }
}

/// Every row of every table of the chat database, as text.
#[cfg(unix)]
fn stored(server: &Setup) -> String {
    use coc_native_core::sqlite::{Parameters, Value as Cell};
    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    let all = |sql: &str| database.prepare(sql).all(&Parameters::None).unwrap();
    let mut text = String::new();
    for table in all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name") {
        let Cell::Text(name) = &table["name"] else { panic!("a table without a name") };
        for row in all(&format!("SELECT * FROM \"{name}\"")) {
            for (column, cell) in row {
                text += &match cell {
                    Cell::Text(cell) => format!("{name}.{column}={cell}\n"),
                    Cell::Blob(cell) => {
                        format!("{name}.{column}={}\n", String::from_utf8_lossy(&cell))
                    }
                    cell => format!("{name}.{column}={cell:?}\n"),
                };
            }
        }
    }
    text
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_value_sent_for_a_secret_is_refused_and_kept_nowhere() {
    let server = setup(&sensitive_on()).await;
    server.open("t", &request(json!({}))).await;
    let mut output = Output::capture();
    let ask = json!([secret_question()]);
    let wrong = |cards: &[Value]| {
        let id = &cards[0]["questionId"];
        let receipt = json!({ "ok": true, "count": 1 });
        [
            json!({ "questionId": id, "answer": VALUE }),
            json!({ "questionId": id, "text": VALUE, "receipt": receipt }),
            json!({ "questionId": id, "options": [VALUE], "receipt": receipt }),
            json!({ "questionId": id, "note": VALUE, "receipt": receipt }),
            json!({ "questionId": id, "receipt": { "ok": false, "reason": VALUE } }),
            json!({ "questionId": id, "skipped": true, "note": VALUE }),
            json!({ "questionId": id, "note": VALUE }),
            json!({ "questionId": id, "deferred": true, "note": VALUE, "receipt": receipt }),
            json!({ "questionId": id, "deferred": true, "skipped": true, "note": VALUE }),
            json!({ "questionId": id, "deferred": true, "answer": VALUE, "note": VALUE }),
            json!({ "questionId": id, "answers": [VALUE], "receipt": receipt }),
        ]
        .into_iter()
        .map(|answer| json!([answer]))
        .chain([secret_answers(&cards[0], json!({ "receipt": receipt }))])
        .collect()
    };
    let (said, acts, events) = server.with_user(&ask, wrong).await;
    let said = said.unwrap();
    // The card stayed open after each refusal, and the receipt ended the call.
    let (refusals, done) = acts.split_at(acts.len() - 1);
    assert_eq!(done, [json!({ "done": null })]);
    let fixed = refusals[0]["refused"]["message"].as_str().unwrap();
    for refusal in refusals {
        assert_eq!(refusal["refused"]["status"], 400, "{refusal}");
        assert_eq!(refusal["refused"]["message"], fixed);
    }
    assert_eq!(said[0]["answer"]["ok"], true);

    let out = output.text();
    let places = [
        ("the refusals", json!(refusals).to_string()),
        ("the result", said.to_string()),
        ("the stored chat", stored(&server)),
        ("the events", events),
        ("the output", out),
    ];
    for (place, text) in places {
        assert!(!text.contains(VALUE), "{place} has the value");
    }
    assert!(open_questions(&server).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_the_server_settles_a_pending_secret_and_no_card_survives() {
    let mut case = sensitive_on();
    case["preferences"] = json!({ "approvalRequiredLlmTools": ["get_conversation"] });
    let server = setup(&case).await;
    server.open("t", &request(json!({}))).await;
    let ask = json!([secret_question(), color_question()]);
    let live = server.live();
    let (_, mut lines) = live.follow();
    let user = async {
        let mut cards = Vec::new();
        for _ in 0..3 {
            cards.push(server.card(&mut lines).await);
        }
        assert_eq!(open_questions(&server).len(), 3);
        // The path a stop signal takes.
        Arc::clone(&server.own).stop(None).await;
        let (approval, asked): (Vec<_>, Vec<_>) =
            cards.into_iter().partition(|card| card["approval"].is_object());
        // An approval that waits is not answered by the stop.
        assert_eq!(open_questions(&server), approval);
        let yes = json!({ "answer": "approve-once", "questionId": approval[0]["questionId"] });
        let done = server.answer(&approval[0]["batchId"], yes).await;
        assert!(done.is_some());
        (asked[0].clone(), approval)
    };
    let limit = std::time::Duration::from_secs(20);
    let all =
        async { tokio::join!(server.tool("t", &ask), server.call("t", "get_conversation"), user) };
    let (said, approved, (first, _)) =
        tokio::time::timeout(limit, all).await.expect("the calls end");
    let said = said.unwrap();
    for one in said.as_array().unwrap() {
        assert_eq!(one["reason"], "cancelled", "{one}");
    }
    assert_eq!(approved, json!({ "allowed": true }));
    assert!(open_questions(&server).is_empty());

    // A late answer is refused, and a new question is cancelled with no card.
    let late = json!({ "receipt": { "ok": true, "count": 1 }, "questionId": first["questionId"] });
    assert_eq!(server.refused(&first["batchId"], late).await, 404);
    let once_more = json!([secret_question()]);
    let again = tokio::time::timeout(limit, server.tool("t", &once_more));
    assert_eq!(again.await.unwrap().unwrap()[0]["reason"], "cancelled");
    assert!(open_questions(&server).is_empty());

    // A run that was cut off without a stop leaves its card behind: the next
    // start takes it away.
    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    let stale = json!([{ "batchId": "b", "questionId": "q", "type": "sensitive-input" }]);
    let kept = json!({ "pendingAskUser": stale }).to_string();
    update_process_json(&database, CHAT, &kept, &["pendingAskUser".into()]).unwrap();
    assert_eq!(open_questions(&server).len(), 1);
    server.own.restore().unwrap();
    assert!(open_questions(&server).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_takes_a_stale_secret_card_from_a_chat_that_is_not_running() {
    let server = setup(&sensitive_on()).await;
    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    let card = |id: &str, kind: &str| json!({ "batchId": "b", "questionId": id, "type": kind });
    let stale = json!([card("plain", "text"), card("secret", "sensitive-input")]);
    let kept = json!({ "pendingAskUser": stale, "status": "completed" }).to_string();
    let keys = ["pendingAskUser".into(), "status".into()];
    update_process_json(&database, CHAT, &kept, &keys).unwrap();
    assert_eq!(open_questions(&server).len(), 2);
    server.own.restore().unwrap();
    let left = open_questions(&server);
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(left[0]["questionId"], "plain");
}
