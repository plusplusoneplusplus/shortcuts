//! Claude as a provider of the turns the queue runs here: prepared turns
//! against coc's scripted Claude CLI, with a fake Node that says where it is.
//! The CLI is a script started directly, which Windows can't do.
#![cfg(unix)]

mod common;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use coc_native_core::store::process_ops::insert_process_json;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_turns::{
    Ask, CocTools, CompactError, Compaction, Event, Links, McpTokens, Prepared, Prompt, Provider,
    Reply, Settings, Steer,
};
use coc_server::claude_run::{chat_run, ClaudeProvider};
use coc_server::claude_turns::ClaudeTurns;
use coc_server::internal::Registry;
use coc_server::turn_guard::{Approvals, Approver, Decision, Guard};
use coc_server::turns::Turn;
use common::{node_answering, NodeAnswer};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

const WAIT: Duration = Duration::from_secs(20);

struct NoTokens;

#[async_trait]
impl McpTokens for NoTokens {
    async fn answer(&self, _: &Value) -> Result<Value, String> {
        Err("none".into())
    }
}

/// The user, who says the same to every question.
struct User(Decision, Mutex<Vec<Value>>);

#[async_trait]
impl Approver for User {
    async fn ask(&self, request: &Value) -> Result<Decision, String> {
        self.1.lock().unwrap().push(request.clone());
        Ok(self.0)
    }
}

struct Setup {
    turns: ClaudeTurns,
    chats: ChatDatabase,
    provider: ClaudeProvider,
    folder: tempfile::TempDir,
}

/// The caller's side of a running turn.
struct Outside {
    events: mpsc::UnboundedReceiver<Event>,
    steers: mpsc::UnboundedSender<Steer>,
    cancel: CancellationToken,
}

impl Outside {
    async fn session(&mut self) -> String {
        loop {
            let event = tokio::time::timeout(WAIT, self.events.recv()).await.unwrap().unwrap();
            if let Event::Session(id) = event {
                return id;
            }
        }
    }

    fn rest(&mut self) -> Vec<Event> {
        std::iter::from_fn(|| self.events.try_recv().ok()).collect()
    }
}

async fn setup(cli: Value) -> Setup {
    let folder = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(folder.path().to_str().unwrap()).unwrap();
    let chat = json!({
        "id": "c", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "running",
        "startTime": "2026-01-01T00:00:00.000Z", "metadata": { "workspaceId": "r" },
    });
    insert_process_json(&chats.get().unwrap(), &chat.to_string(), "[]").unwrap();
    let turns = ClaudeTurns::writing_to(Some(chats.clone()));
    let (node, _) = node_answering([("claude-cli", NodeAnswer::from(cli))]).await;
    let provider = turns.provider(node);
    Setup { turns, chats, provider, folder }
}

async fn scripted() -> Setup {
    let cli = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../coc/test/fixtures/claude-remote/fake-claude.cjs");
    setup(json!({ "command": cli, "sdkVersion": "1", "baseUrl": "", "cocHome": "/none" })).await
}

impl Setup {
    fn turn(&self, prompt: &str) -> Prepared {
        let turn = Turn {
            queue: 1,
            task_id: "t".into(),
            attempt: 1,
            process_id: "c".into(),
            repo_id: "r".into(),
            root_path: String::new(),
            task_type: "chat".into(),
            kind: "chat".into(),
            provider: "claude".into(),
            timeout_ms: None,
            payload: "{}".into(),
            config: "{}".into(),
        };
        Prepared {
            ask: Ask::new(turn, json!({})).unwrap(),
            settings: Settings {
                provider: "claude".into(),
                mode: "interactive".into(),
                model: Some("claude-sonnet-4.6".into()),
                working_directory: self.folder.path().to_str().unwrap().into(),
                ..Settings::default()
            },
            prompt: Prompt { prompt: prompt.into(), ..Prompt::default() },
            tools: Some(CocTools {
                url: "http://127.0.0.1:1/mcp".into(),
                token: "secret".into(),
                names: vec!["ask_user".into()],
                overrides: Vec::new(),
            }),
        }
    }

    fn start(
        &self,
        turn: Prepared,
        approver: Option<Arc<dyn Approver>>,
    ) -> (Outside, tokio::task::JoinHandle<Reply>) {
        let (events_in, events) = mpsc::unbounded_channel();
        let (steers, steers_out) = mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let links = Links {
            events: events_in.clone(),
            steers: steers_out,
            cancel: cancel.clone(),
            guard: Guard {
                enabled: turn.settings.guard_commands,
                chat: "c".into(),
                approvals: Approvals::default(),
                approver,
                events: events_in,
            },
            mcp_tokens: Arc::new(NoTokens),
        };
        let provider = self.provider.clone();
        let run = tokio::spawn(async move { provider.run(&turn, links).await });
        (Outside { events, steers, cancel }, run)
    }

    async fn reply(&self, turn: Prepared) -> (Reply, Vec<Event>) {
        let (mut outside, run) = self.start(turn, None);
        let reply = tokio::time::timeout(WAIT, run).await.expect("the turn ends").unwrap();
        (reply, outside.rest())
    }

    /// The reply in the chat's live turn.
    fn live(&self) -> String {
        self.chats.live_turns().get("c").unwrap().live().prop("content").js_string()
    }
}

#[tokio::test]
async fn a_turn_replies_reports_its_session_and_tools_and_writes_the_live_turn() {
    let setup = scripted().await;
    let (reply, events) = setup.reply(setup.turn("stream please")).await;
    assert_eq!((reply.error.as_deref(), reply.text.as_str()), (None, "Hello there"));
    assert_eq!(reply.session_id.as_deref(), Some("sess-fake-1"));
    assert_eq!(reply.model.as_deref(), Some("claude-sonnet-4-6"));
    assert_eq!(reply.usage.unwrap()["outputTokens"], 5);
    assert!(reply.user_message_event_id.is_some());
    assert_eq!(setup.live(), "Hello there");
    let sessions: Vec<_> = events.iter().filter(|e| matches!(e, Event::Session(_))).collect();
    assert_eq!(sessions.len(), 2, "the one it was given, then the CLI's own: {events:?}");
    let Some(Event::Tools(tools)) = events.iter().find(|e| matches!(e, Event::Tools(_))) else {
        panic!("no inventory: {events:?}")
    };
    let coc = tools["tools"].as_array().unwrap().iter().find(|t| t["source"] == "coc");
    assert_eq!(coc.unwrap_or_else(|| panic!("{tools}"))["name"], "ask_user");
    assert_eq!(setup.turns.runs().run_count(), 0);
}

#[tokio::test]
async fn failures_say_why() {
    let scripted = scripted().await;
    let (reply, _) = scripted.reply(scripted.turn("please fail")).await;
    assert_eq!(reply.error.unwrap(), "Claude returned error_during_execution");
    // Sent once more, then it stays an error.
    let (reply, _) = scripted.reply(scripted.turn("deaf")).await;
    assert!(reply.error.is_some());

    let missing = setup(json!({ "error": "Claude Code is not installed." })).await;
    let (reply, events) = missing.reply(missing.turn("hi")).await;
    assert_eq!(reply.error.as_deref(), Some("Claude Code is not installed."));
    assert!(events.is_empty());
    let mut wsl = scripted.turn("hi");
    wsl.settings.working_directory = r"\\wsl.localhost\Ubuntu\home\me".into();
    let (reply, _) = scripted.reply(wsl).await;
    assert!(reply.error.unwrap().contains("COC_TURN_OWNER_CLAUDE=server"));
}

#[tokio::test]
async fn the_guard_decides_a_dangerous_command_and_nothing_else_is_asked() {
    let setup = scripted().await;
    let ask = |prompt: &str| {
        let mut turn = setup.turn(prompt);
        turn.settings.guard_commands = true;
        turn
    };
    // `rm x` matches no rule: allowed without a question.
    let user = Arc::new(User(Decision::Deny, Mutex::default()));
    let (_, run) = setup.start(ask("ask first"), Some(user.clone()));
    assert!(run.await.unwrap().text.contains(r#""behavior":"allow""#));
    assert!(user.1.lock().unwrap().is_empty());
    let (mut outside, run) = setup.start(ask("ask danger"), Some(user.clone()));
    let reply = run.await.unwrap();
    assert!(reply.text.contains(r#""behavior":"deny""#), "{}", reply.text);
    assert_eq!(user.1.lock().unwrap().len(), 1);
    assert!(outside.rest().iter().any(|event| matches!(event, Event::Guarded(_))));
}

#[tokio::test]
async fn a_message_joins_the_turn_and_a_stop_ends_it() {
    let setup = scripted().await;
    let (mut outside, run) = setup.start(setup.turn("please wait"), None);
    outside.session().await;
    outside.session().await;
    let (taken, answer) = oneshot::channel();
    let steer = Steer { text: "go left".into(), attachments: Vec::new(), taken };
    outside.steers.send(steer).unwrap_or_else(|_| panic!("the turn runs"));
    assert_eq!(answer.await, Ok(true));
    assert_eq!(run.await.unwrap().text, "steered: go left");

    let (mut outside, run) = setup.start(setup.turn("hold"), None);
    outside.session().await;
    outside.session().await;
    outside.cancel.cancel();
    let reply = tokio::time::timeout(WAIT, run).await.unwrap().unwrap();
    assert_eq!(reply.error.as_deref(), Some("Claude Code process aborted by user"));
    assert_eq!(setup.turns.runs().run_count(), 0);

    let (outside, run) = setup.start(setup.turn("hold"), None);
    outside.cancel.cancel();
    assert!(run.await.unwrap().error.is_some());
}

#[tokio::test]
async fn background_tasks_are_ended_by_the_chats_run() {
    let setup = scripted().await;
    let mut registry = Registry::default();
    setup.turns.register(&mut registry);
    let (mut outside, run) = setup.start(setup.turn("background"), None);
    let tasks = async {
        loop {
            let event = outside.events.recv().await.unwrap();
            if matches!(event, Event::BackgroundTasks(_)) {
                return;
            }
        }
    };
    tokio::time::timeout(WAIT, tasks).await.unwrap();
    let stop =
        || registry.get("claude_turns", "stopTasks").unwrap()(json!({ "run": chat_run("c") }));
    let mut stopped = false;
    for _ in 0..200 {
        stopped = stop().await.unwrap()["stopped"] == true;
        if stopped {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(stopped);
    let reply = run.await.unwrap();
    assert_eq!((reply.error, reply.text.as_str()), (None, "started"));
}

#[tokio::test]
async fn a_pinned_chat_keeps_its_cli_while_nothing_it_started_with_changes() {
    let setup = scripted().await;
    let pinned = |prompt: &str, session: Option<String>| {
        let mut turn = setup.turn(prompt);
        turn.settings.keep_warm = true;
        turn.settings.pin_warm = true;
        turn.settings.session_id = session;
        turn
    };
    let (first, _) = setup.reply(pinned("first", None)).await;
    assert_eq!(setup.turns.runs().live_count(), 1);
    // On the same CLI no session starts: it reports none.
    let (second, events) = setup.reply(pinned("second", first.session_id)).await;
    assert_eq!(second.text, "echo: second");
    assert!(!events.iter().any(|event| matches!(event, Event::Session(_))), "{events:?}");
    let mut other = pinned("third", second.session_id);
    other.tools.as_mut().unwrap().token = "new".into();
    let (third, events) = setup.reply(other).await;
    assert_eq!(third.text, "echo: third");
    assert!(events.iter().any(|event| matches!(event, Event::Session(_))), "{events:?}");
    assert_eq!(setup.turns.runs().live_count(), 1);
}

#[tokio::test]
async fn a_history_is_shortened_on_a_cli_of_its_own() {
    let setup = scripted().await;
    let mut turn = setup.turn("first");
    turn.settings.keep_warm = true;
    turn.settings.pin_warm = true;
    let (reply, _) = setup.reply(turn).await;
    let compact = |instructions: &str| Compaction {
        chat: "c".into(),
        session_id: reply.session_id.clone().unwrap(),
        working_directory: setup.folder.path().to_str().unwrap().into(),
        instructions: Some(instructions.into()),
    };
    assert_eq!(setup.turns.runs().live_count(), 1);
    let result = setup.provider.compact(&compact(" keep names ")).await.unwrap();
    // The open one would go on with the whole history.
    assert_eq!(setup.turns.runs().live_count(), 0);
    let result: Value = serde_json::from_str(&result.to_json()).unwrap();
    assert_eq!((&result["success"], &result["tokensRemoved"]), (&json!(true), &json!(458)));
    assert_eq!(result["summaryContent"], "They said hello.");
    assert_eq!(result["contextUsage"]["currentTokens"], 42);

    let nothing = setup.provider.compact(&compact("nothing")).await.unwrap();
    assert_eq!(nothing.prop("success").to_json(), "false");
    let failed = setup.provider.compact(&compact("fail")).await.unwrap_err();
    assert!(matches!(failed, CompactError::Failed(ref why) if !why.is_empty()), "{failed:?}");
}
