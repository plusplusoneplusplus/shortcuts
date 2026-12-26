//! Whole Codex chat turns through the chat runner (`chat_runner.rs`): Node's
//! `run-task` stream hands the turn over, the runner resolves its settings,
//! tools and prompt, `CodexProvider` runs it on the core's fake `codex
//! app-server` (run with `node`; skipped when `node` is missing), and
//! `turn_end` stores it. Node is a fake that answers the runner's queries.

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderValue, Uri};
use axum::response::{IntoResponse, Response};
use axum::Router;
use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::{
    append_turn, edit_pending_messages, get_process_head_json, get_turns_json, insert_process_json,
    register_workspace_json, PendingMessageEdit,
};
use coc_server::agent_tools::AgentTools;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_runner::ChatTurns;
use coc_server::chat_turns::Provider;
use coc_server::codex_provider::{CodexLaunch, CodexProvider, END_TURN};
use coc_server::internal::Registry;
use coc_server::rpc::Upstream;
use coc_server::turn_prompt::TurnPrompt;
use coc_server::turns::{Outcome, Turn};
use coc_server::wsl_agent::WslAgents;
use http_body_util::channel::{Channel, Sender};
use serde_json::{json, Value};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

const WAIT: Duration = Duration::from_secs(30);

fn node() -> Option<String> {
    let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    Command::new(&node).arg("--version").output().ok().filter(|o| o.status.success()).map(|_| node)
}

/// What the fake Node was sent, by query name.
type Seen = Arc<Mutex<Vec<(String, Value)>>>;

/// The fake Node's state.
struct Node {
    seen: Seen,
    /// The `turn` line of `run-task`.
    begun: Mutex<Value>,
    /// The answer to `turn-approval`.
    decision: &'static str,
    context: Value,
    ended: Notify,
}

impl Node {
    fn answer(&self, name: &str, body: &Value) -> Value {
        match name {
            "turn-context" => self.context.clone(),
            "turn-model" => json!({ "model": null }),
            "settings-context" => json!({
                "dataDir": self.context["dataDir"], "revision": 1, "address": null,
                "configPath": format!("{}/config.yaml", self.context["dataDir"].as_str().unwrap()),
                "repoRoot": self.context["folder"], "trustedDirs": [],
            }),
            "turn-tools" => json!({
                "tools": [{ "name": "react", "description": "Reacts", "inputSchema": { "type": "object" } }],
                "overrides": [],
                "told": { "names": ["react"], "guidance": "", "canvasExtensions": null, "threadsDigest": "" },
            }),
            "turn-approval" => json!(self.decision),
            "skill-context" => {
                let (data, root) = (&self.context["dataDir"], &self.context["folder"]);
                let data_dir = data.as_str().unwrap();
                json!({
                    "dataDir": data, "cwd": root, "home": self.context["home"],
                    "bundledDir": format!("{data_dir}/none"),
                    "configFile": format!("{data_dir}/config.yaml"), "pluginsEnabled": false,
                    "globalExtraFolders": [], "autoDetectDefaultFolders": false,
                    "repo": {
                        "id": "r", "rootPath": root, "disabledSkills": [], "configured": [],
                        "extraFolders": [], "enDevVisible": false, "members": [],
                        "projectSkillsOff": [], "workspaces": [],
                    },
                })
            }
            "repo-directory" => json!({ "entries": [] }),
            "turn-ended" => {
                self.ended.notify_one();
                Value::Null
            }
            _ => {
                let _ = body;
                Value::Null
            }
        }
    }
}

async fn serve(State(node): State<Arc<Node>>, uri: Uri, body: Bytes) -> Response {
    let path = uri.path();
    let body: Value = serde_json::from_slice(&body).unwrap_or_default();
    let name = path.rsplit('/').next().unwrap_or_default().to_owned();
    node.seen.lock().unwrap().push((name.clone(), body.clone()));
    if path.contains("/stream/run-task") {
        let (mut send, answer): (Sender<Bytes, Infallible>, _) = Channel::new(4);
        let node = Arc::clone(&node);
        tokio::spawn(async move {
            let turn = json!({ "turn": node.begun.lock().unwrap().clone() }).to_string() + "\n";
            send.send_data(Bytes::from(turn)).await.unwrap();
            node.ended.notified().await;
            let ended = json!({ "outcome": "done", "result": null }).to_string() + "\n";
            let _ = send.send_data(Bytes::from(ended)).await;
            // Node keeps the stream until the front lets go.
            tokio::time::sleep(WAIT).await;
        });
        return Body::new(answer).into_response();
    }
    json!({ "result": node.answer(&name, &body) }).to_string().into_response()
}

async fn fake_node(node: Arc<Node>) -> SocketAddr {
    common::serve(Router::new().fallback(serve).with_state(node)).await
}

/// Node's `ChatPayload` for the chat's message `prompt`.
fn payload(prompt: &str) -> Value {
    json!({
        "kind": "chat", "prompt": prompt, "mode": "ask", "workspaceId": "r",
        "provider": "codex", "processId": "chat",
    })
}

struct Setup {
    dir: tempfile::TempDir,
    program: String,
    decision: &'static str,
    chats: ChatDatabase,
    node: Arc<Node>,
    turns: ChatTurns,
    provider: Arc<dyn Provider>,
    registry: Registry,
    upstream: Upstream,
}

impl Setup {
    async fn new(node_program: String, prompt: &str, decision: &'static str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let root = dir.path().join("repo");
        let home = dir.path().join("home");
        for folder in [&data, &root, &home] {
            std::fs::create_dir_all(folder).unwrap();
        }
        std::fs::create_dir_all(data.join("repos/r")).unwrap();
        let chats = ChatDatabase::default();
        chats.open(data.to_str().unwrap()).unwrap();
        let database = chats.get().unwrap();
        let workspace = json!({ "id": "r", "name": "R", "rootPath": root });
        register_workspace_json(&database, &workspace.to_string()).unwrap();
        let chat = json!({
            "id": "chat", "type": "chat", "promptPreview": prompt, "fullPrompt": prompt,
            "status": "running", "startTime": "2026-01-01T00:00:00.000Z", "workingDirectory": root,
            "metadata": { "workspaceId": "r", "provider": "codex", "mode": "ask" },
        });
        let turns = json!([{
            "role": "user", "content": prompt, "timestamp": "2026-01-01T00:00:01.000Z",
            "turnIndex": 0, "timeline": [],
        }]);
        insert_process_json(&database, &chat.to_string(), &turns.to_string()).unwrap();
        Self::start(dir, chats, node_program, prompt, decision).await
    }

    /// This test's server, on the chats and folders in `dir`.
    async fn start(
        dir: tempfile::TempDir,
        chats: ChatDatabase,
        node_program: String,
        prompt: &str,
        decision: &'static str,
    ) -> Self {
        let data = dir.path().join("data");
        let root = dir.path().join("repo");
        let home = dir.path().join("home");
        let context = json!({
            "dataDir": data, "home": home, "provider": "codex", "folder": root,
            "timeoutMs": 60_000, "idleTimeoutMs": 60_000, "guardCommands": true,
            "pluginsEnabled": false, "cloneFailures": [], "models": null,
            "codexBackgroundCompaction": false, "orchestratorAutoCompactTokens": 50_000,
        });
        let node = Arc::new(Node {
            seen: Seen::default(),
            begun: Mutex::new(json!({
                "processId": "chat", "metadata": null, "signIns": false,
                "payload": payload(prompt).to_string(), "config": "{}",
            })),
            decision,
            context,
            ended: Notify::new(),
        });
        let upstream = Upstream {
            addr: fake_node(Arc::clone(&node)).await,
            secret: HeaderValue::from_static("s"),
        };

        let script = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../core/tests/fixtures/codex_client/fake-app-server.mjs");
        let mut env: HashMap<String, String> = ["PATH", "SystemRoot"]
            .into_iter()
            .filter_map(|name| Some((name.to_owned(), std::env::var(name).ok()?)))
            .collect();
        env.insert("FAKE_CODEX_LOG".into(), dir.path().join("codex.log").to_string_lossy().into());
        env.insert("FAKE_LOG_PARAMS".into(), "1".into());
        // What the user wrote, below what CoC adds, picks what Codex does.
        env.insert("FAKE_CODEX_LAST_LINE".into(), "1".into());
        env.insert("COC_CODEX_SESSIONS_DIR".into(), home.join("sessions").to_string_lossy().into());
        let launch = CodexLaunch {
            start_dir: dir.path().to_owned(),
            program: Some((node_program.clone(), vec![script.to_string_lossy().into_owned()])),
            home: home.clone(),
            env,
        };
        let provider: Arc<dyn Provider> =
            Arc::new(CodexProvider::new(launch, chats.clone(), WslAgents::for_process().unwrap()));
        let agent_tools = AgentTools::new(
            chats.clone(),
            Default::default(),
            None,
            Default::default(),
            Default::default(),
        );
        agent_tools.connect(&upstream);
        let prompt = TurnPrompt::new(chats.clone(), None);
        prompt.connect(&upstream);
        let turns = ChatTurns::new(chats.clone(), agent_tools, prompt, Default::default());
        let mut registry = Registry::default();
        turns.register(&mut registry);
        let program = node_program;
        Self { dir, program, decision, chats, node, turns, provider, registry, upstream }
    }

    /// A new server on the same chats and folders: nothing the last one held
    /// in memory is left.
    async fn restarted(self) -> Self {
        let Self { dir, program, decision, chats, node, turns, provider, registry, upstream } =
            self;
        drop((chats, node, turns, provider, registry, upstream));
        let chats = ChatDatabase::default();
        chats.open(dir.path().join("data").to_str().unwrap()).unwrap();
        Self::start(dir, chats, program, "", decision).await
    }

    /// Store the person's next message, which the next run answers.
    fn send(&self, prompt: &str) {
        let now = "2026-01-01T00:01:00.000Z";
        let turn = json!({ "role": "user", "content": prompt, "timestamp": now, "timeline": [] });
        assert!(
            append_turn(&self.chats.get().unwrap(), "chat", Js::from_value(&turn), now).unwrap()
        );
        self.node.begun.lock().unwrap()["payload"] = json!(payload(prompt).to_string());
    }

    /// The text of each message the chat's Codex thread got, in order.
    fn sent(&self) -> Vec<String> {
        let log = self.log();
        let mut sent = Vec::new();
        for line in log.lines() {
            let Some(rest) = line.strip_prefix("turn/start ") else { continue };
            let params: Value =
                serde_json::from_str(rest.strip_prefix("config ").unwrap_or(rest)).unwrap();
            // Not a side thread, such as the one that names the chat.
            if !params["threadId"].as_str().is_some_and(|thread| thread.starts_with("thread-")) {
                continue;
            }
            let parts = params["input"].as_array().map(Vec::as_slice).unwrap_or_default();
            let texts: Vec<&str> = parts.iter().filter_map(|part| part["text"].as_str()).collect();
            sent.push(texts.join(" "));
        }
        sent
    }

    /// Run the chat's turn and stop it as soon as Codex has it.
    async fn stop_it(&self) {
        self.run(|_| async move {
            self.session().await;
            self.call("stop", json!({ "processId": "chat" })).await;
        })
        .await;
        assert_eq!(self.end()["outcome"], "cancelled");
    }

    /// Run the task to its end, with `during` beside it.
    async fn run<F: std::future::Future<Output = ()>>(
        &self,
        during: impl FnOnce(CancellationToken) -> F,
    ) -> Outcome {
        let task = Turn {
            queue: 1,
            task_id: "task".into(),
            attempt: 1,
            process_id: "chat".into(),
            repo_id: "r".into(),
            root_path: self.dir.path().join("repo").to_string_lossy().into(),
            task_type: "chat".into(),
            kind: "chat".into(),
            provider: "codex".into(),
            timeout_ms: None,
            payload: "{}".into(),
            config: "{}".into(),
        };
        let runner =
            self.turns.runner(self.upstream.clone(), vec![("codex", self.provider.clone())]);
        let cancel = CancellationToken::new();
        let run = runner.run(task, cancel.clone());
        let (outcome, ()) = tokio::time::timeout(WAIT, async { tokio::join!(run, during(cancel)) })
            .await
            .expect("the task ends");
        outcome
    }

    async fn call(&self, op: &str, body: Value) -> Value {
        self.registry.get("chat_turns", op).unwrap()(body).await.unwrap()
    }

    /// The `end` Node was told, Node's `ServerTurnEnd`.
    fn end(&self) -> Value {
        self.asked("turn-ended").pop().expect("a turn-ended")["end"].clone()
    }

    fn asked(&self, name: &str) -> Vec<Value> {
        let seen = self.node.seen.lock().unwrap();
        seen.iter().filter(|(query, _)| query == name).map(|(_, body)| body.clone()).collect()
    }

    /// The stored turns.
    fn turns(&self) -> Vec<Value> {
        let turns = get_turns_json(&self.chats.get().unwrap(), "chat").unwrap();
        serde_json::from_str(&turns).unwrap()
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("codex.log")).unwrap_or_default()
    }

    async fn session(&self) {
        while !self.log().contains("turn/start") {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// A thread's result waiting in the chat, as `chat_delivery` stores a
    /// message of the server's own; with `tell`, it says so as it does.
    fn server_message(&self, receipt: &str, tell: bool) {
        let message = json!({
            "id": receipt, "relayRequestId": receipt, "content": format!("Result {receipt}"),
            "createdAt": "2026-01-01T00:02:00.000Z", "mode": "ask",
        });
        let append = PendingMessageEdit::Append(&message.to_string());
        edit_pending_messages(&self.chats.get().unwrap(), "chat", append).unwrap();
        if tell {
            self.chats.tell_server_message("chat");
        }
    }

    /// The ids of the messages that wait in the chat.
    fn waiting(&self) -> Vec<String> {
        let chat = get_process_head_json(&self.chats.get().unwrap(), "chat", true).unwrap();
        let chat: Value = serde_json::from_str(&chat.unwrap()).unwrap();
        let waiting = chat["pendingMessages"].as_array().cloned().unwrap_or_default();
        waiting.iter().map(|message| message["id"].as_str().unwrap().to_owned()).collect()
    }

    /// How many times Codex was steered.
    fn steers(&self) -> usize {
        self.log().lines().filter(|line| line.starts_with("turn/steer")).count()
    }

    /// Until the agent waits in `wait_agent`, as the chat's live turn shows.
    async fn in_wait(&self) {
        loop {
            let live = self.chats.live_turns().get("chat");
            if live.is_some_and(|live| live.live().to_json().contains("read_agent")) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// The turn was told to end, once, and no message of the person shows it.
    /// The fake's reply repeats what steered it.
    fn told_once(&self) {
        let end = self.end();
        assert_eq!(end["outcome"], "done", "{end}");
        assert_eq!(end["response"], format!("steered: {END_TURN}"), "{end}");
        assert_eq!(self.steers(), 1, "{}", self.log());
        let turns = self.turns();
        let reply = turns.last().unwrap();
        assert_eq!(reply["role"], "assistant", "{turns:?}");
        assert!(reply["content"].as_str().unwrap().ends_with(END_TURN), "{reply}");
        let person = turns.iter().filter(|turn| turn["role"] == "user");
        let shown: Vec<&Value> =
            person.filter(|turn| turn.to_string().contains(END_TURN)).collect();
        assert!(shown.is_empty(), "{shown:?}");
    }
}

macro_rules! setup {
    ($prompt:expr) => {
        setup!($prompt, "deny")
    };
    ($prompt:expr, $decision:expr) => {
        match node() {
            Some(node) => Setup::new(node, $prompt, $decision).await,
            None => return eprintln!("skipped: node not found"),
        }
    };
}

#[tokio::test]
async fn a_codex_chat_turn_runs_and_is_stored() {
    let setup = setup!("hello there");
    let outcome = setup.run(|_| async {}).await;
    assert!(matches!(outcome, Outcome::Done(_)), "{outcome:?}");
    let end = setup.end();
    assert_eq!(end["outcome"], "done", "{end}");
    assert_eq!(end["sessionId"], "thread-1");
    assert!(end["response"].as_str().unwrap().ends_with("hello there"), "{end}");
    let turns = setup.turns();
    let reply = turns.last().unwrap();
    assert_eq!(reply["role"], "assistant", "{turns:?}");
    assert!(reply["content"].as_str().unwrap().ends_with("hello there"), "{reply}");
    // CoC's tools went to Codex as its MCP server.
    let log = setup.log();
    assert!(log.contains("coc_llm_tools") && log.contains(r#""enabled_tools":["react"]"#), "{log}");
}

#[tokio::test]
async fn a_codex_turn_with_tool_calls_stores_them() {
    let setup = setup!("write files");
    setup.run(|_| async {}).await;
    let turns = setup.turns();
    let reply = turns.last().unwrap();
    assert!(reply.to_string().contains("a.txt"), "{reply}");
}

#[tokio::test]
async fn a_failed_codex_turn_fails_with_its_message() {
    let setup = setup!("please fail");
    setup.run(|_| async {}).await;
    let end = setup.end();
    assert_eq!(end["outcome"], "failed", "{end}");
    assert!(end["message"].as_str().unwrap().contains("model refused"), "{end}");
}

#[tokio::test]
async fn a_stopped_codex_turn_is_cancelled() {
    let setup = setup!("please wait");
    let setup = &setup;
    setup
        .run(|_| async move {
            setup.session().await;
            setup.call("stop", json!({ "processId": "chat" })).await;
        })
        .await;
    let end = setup.end();
    assert_eq!(end["outcome"], "cancelled", "{end}");
    assert!(setup.log().contains("turn/interrupt"));
}

#[tokio::test]
async fn a_turn_the_end_of_the_server_cuts_off_is_left_running_for_the_next_start() {
    let setup = setup!("please wait");
    let setup = &setup;
    let stop = async {
        setup.session().await;
        setup.turns.stop().await;
        // Its Codex is gone, which without the stop is a failure.
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    tokio::select! {
        outcome = setup.run(|_| async {}) => panic!("the turn ended: {outcome:?}"),
        () = stop => {}
    }
    assert_eq!(setup.asked("turn-ended"), Vec::<Value>::new());
    let chat = get_process_head_json(&setup.chats.get().unwrap(), "chat", true).unwrap().unwrap();
    let chat: Value = serde_json::from_str(&chat).unwrap();
    assert_eq!((&chat["status"], &chat["error"]), (&json!("running"), &Value::Null));
}

#[tokio::test]
async fn a_message_steers_the_running_codex_turn() {
    let setup = setup!("please wait");
    let setup = &setup;
    setup
        .run(|_| async move {
            setup.session().await;
            loop {
                let taken =
                    setup.call("steer", json!({ "processId": "chat", "text": "go left" })).await;
                if taken == true {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
    let end = setup.end();
    assert_eq!(end["outcome"], "done", "{end}");
    assert_eq!(end["response"], "steered: go left");
    let steered = setup.asked("turn-event").iter().any(|body| body["event"]["kind"] == "steered");
    assert!(steered);
}

#[tokio::test]
async fn a_wrapped_dangerous_command_asks_the_user_on_a_card() {
    let setup = setup!("approve this", "deny");
    setup.run(|_| async {}).await;
    assert_eq!(setup.end()["response"], "decision:decline");
    let asked = setup.asked("turn-approval");
    assert_eq!(asked.len(), 1);
    let command = asked[0]["request"]["command"].as_str().unwrap();
    assert!(command.starts_with("/bin/bash -lc"), "{command}");

    let setup = setup!("approve this", "approve-once");
    setup.run(|_| async {}).await;
    assert_eq!(setup.end()["response"], "decision:accept");
}

#[tokio::test]
async fn the_message_after_a_stop_tells_codex_once_what_it_was_writing() {
    let setup = setup!("Please write slowly");
    setup.stop_it().await;
    let stopped = setup.turns().pop().unwrap();
    assert_eq!(stopped["interruptionReason"], "Stopped by user", "{stopped}");

    setup.send("What was it about?");
    setup.run(|_| async {}).await;
    let sent = setup.sent();
    assert_eq!(sent.len(), 2, "{sent:?}");
    let told = &sent[1];
    let at = |text: &str| told.find(text).unwrap_or_else(|| panic!("no {text:?} in {told}"));
    assert!(at("<stopped_reply>") < at("Once upon a time, a fox found a lantern"));
    assert!(at("</stopped_reply>") < at("What was it about?"));
    assert!(!told.contains("were cut"), "{told}");
    // The chat shows the message as the person wrote it.
    let turns = setup.turns();
    assert_eq!(turns[turns.len() - 2]["content"], "What was it about?");
    let answer = turns[turns.len() - 1]["content"].as_str().unwrap();
    assert!(answer.ends_with("echo: What was it about?"), "{answer}");

    setup.send("Make it shorter");
    setup.run(|_| async {}).await;
    let sent = setup.sent();
    assert_eq!(sent.len(), 3, "{sent:?}");
    assert!(!sent[2].contains("stopped_reply"), "{}", sent[2]);
    assert!(sent[2].contains("Make it shorter"), "{}", sent[2]);
}

#[tokio::test]
async fn the_message_after_a_stop_tells_codex_after_a_restart_too() {
    let setup = setup!("Please write slowly");
    setup.stop_it().await;
    let setup = setup.restarted().await;
    setup.send("What was it about?");
    setup.run(|_| async {}).await;
    let sent = setup.sent();
    let told = sent.last().unwrap();
    assert!(told.contains("<stopped_reply>"), "{told}");
    assert!(told.contains("Once upon a time, a fox found a lantern"), "{told}");
}

#[tokio::test]
async fn nothing_is_added_when_the_stopped_reply_was_not_writing() {
    // Stopped before any text, and while a file change ran after a sentence.
    for first in ["please wait", "Please write slowly, then files"] {
        let setup = setup!(first);
        setup.stop_it().await;
        setup.send("What was it about?");
        setup.run(|_| async {}).await;
        let sent = setup.sent();
        assert_eq!(sent.len(), 2, "{sent:?}");
        assert!(!sent[1].contains("stopped_reply"), "{first}: {}", sent[1]);
    }
}

#[tokio::test]
async fn a_result_that_comes_while_codex_only_waits_tells_it_to_end_its_turn() {
    let setup = setup!("please wait_agent");
    let setup = &setup;
    setup
        .run(|_| async move {
            setup.in_wait().await;
            setup.server_message("result-1", true);
        })
        .await;
    setup.told_once();
    // The result itself still waits for its own turn, once.
    assert_eq!(setup.waiting(), ["result-1"]);
}

#[tokio::test]
async fn a_result_that_waits_when_codex_starts_to_wait_tells_it_to_end_its_turn() {
    let setup = setup!("please wait_agent");
    setup.server_message("result-1", false);
    setup.run(|_| async {}).await;
    setup.told_once();
    assert_eq!(setup.waiting(), ["result-1"]);
}

#[tokio::test]
async fn a_wait_for_its_own_running_sub_agent_is_left_alone() {
    let setup = setup!("please subagent then wait_agent");
    let setup = &setup;
    setup
        .run(|_| async move {
            setup.in_wait().await;
            setup.server_message("result-1", true);
            tokio::time::sleep(Duration::from_millis(500)).await;
            setup.call("stop", json!({ "processId": "chat" })).await;
        })
        .await;
    assert_eq!(setup.end()["outcome"], "cancelled");
    assert_eq!(setup.steers(), 0, "{}", setup.log());
    assert_eq!(setup.waiting(), ["result-1"]);
}

#[tokio::test]
async fn two_results_in_one_wait_tell_it_once_and_both_still_wait() {
    let setup = setup!("please wait_agent");
    let setup = &setup;
    setup
        .run(|_| async move {
            setup.in_wait().await;
            setup.server_message("result-1", true);
            setup.server_message("result-2", true);
        })
        .await;
    setup.told_once();
    assert_eq!(setup.waiting(), ["result-1", "result-2"]);
}

#[tokio::test]
async fn a_turn_that_ended_before_it_was_told_ends_as_it_did() {
    let setup = setup!("please wait_agent, then give up");
    setup.server_message("result-1", false);
    setup.run(|_| async {}).await;
    let end = setup.end();
    assert_eq!(end["outcome"], "done", "{end}");
    assert_eq!(end["response"], "gave up", "{end}");
    assert_eq!(setup.waiting(), ["result-1"]);
}
