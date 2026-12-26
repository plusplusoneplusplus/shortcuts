//! `@coc` commands in the user's own Teams chats, on messaging-sdk's mock
//! Teams server: nothing here reaches Teams. Node and its queue are made up.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::Notify;

use crate::common::phone::connection;
use crate::common::queue::Queue;
use crate::common::teams::{SignIn, ANN, ME};
use crate::common::{copilot_saying, Answers, Front, NodeAnswer};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{insert_process_json, register_workspace_json};
use coc_server::agent_catalog::AgentCatalog;
use coc_server::chat_database::ChatDatabase;
use coc_server::live_config::LiveConfig;
use coc_server::messaging::{Apps, Messaging};
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use coc_server::teams_chats::channels::StoredGraphTokens;
use coc_server::teams_chats::client::Network;
use coc_server::teams_connection::{Pace, TeamsConnection};
use serde_json::{json, Value};
use teams::http::{HttpRequest, HttpResponse, HttpTransport};
use teams::mock::{MockChatKind, MockController, MockTeamsServer};

const SOMEONE: &str = "00000000-0000-0000-0000-000000000002";
const NOW: &str = "2100-01-01T00:00:00.000Z";
const EYES: &str = "1f440_eyes";
const CROSS: &str = "274c_crossmark";

fn allowed(yes: bool) -> Value {
    json!({ "allow": f64::from(yes), "block": f64::from(!yes) })
}

/// Teams over a line that can hold back a read of one chat's messages.
struct Line {
    mock: MockTeamsServer,
    /// The chat whose next read of messages waits for `go`.
    hold: Mutex<Option<String>>,
    /// That read is under way, with its token.
    held: Notify,
    go: Notify,
}

impl Line {
    fn hold(&self, chat: &str) {
        *self.hold.lock().unwrap() = Some(chat.to_owned());
    }
}

#[async_trait]
impl HttpTransport for Line {
    async fn execute(&self, request: HttpRequest) -> teams::Result<HttpResponse> {
        let path = request.url.path().replace("%3A", ":").replace("%40", "@");
        let held = {
            let mut hold = self.hold.lock().unwrap();
            let reads = |chat: &String| path.ends_with(&format!("/{chat}/messages"));
            hold.take_if(|chat| request.method == "GET" && reads(chat)).is_some()
        };
        if held {
            self.held.notify_one();
            self.go.notified().await;
        }
        self.mock.execute(request).await
    }
}

struct Server {
    teams: MockController,
    http: Arc<Line>,
    sign_in: Arc<SignIn>,
    settings: LiveConfig,
    database: Database,
    queue: Queue,
    front: Front,
    asked: Arc<Mutex<Vec<Value>>>,
    _data: tempfile::TempDir,
}

/// A server that reads the user's chats; `odds` is what the model says about
/// an answer.
async fn start(odds: Value) -> Server {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    let workspace =
        json!({ "id": "w1", "name": "Alpha", "rootPath": data.path(), "lastSeenAt": NOW });
    register_workspace_json(&database, &workspace.to_string()).unwrap();
    let queues = TaskQueues::new(chats.clone());
    let queue = Queue::new(&queues);
    let settings = LiveConfig::default();
    let config = data.path().join("config.yaml");
    let on = "features:\n  teamsIc3OwnCommands: true\nteamsRouting:\n  workspaceId: w1\n";
    std::fs::write(&config, on).unwrap();
    settings.open(config.to_str().unwrap(), None).unwrap();

    let mock = MockTeamsServer::new(ME, "Fixture");
    let teams = mock.controller();
    teams.add_user(ANN, "Ann Lee");
    let sign_in = Arc::new(SignIn(Mutex::new(ME)));
    let http = Arc::new(Line {
        mock: mock.clone(),
        hold: Mutex::default(),
        held: Notify::new(),
        go: Notify::new(),
    });
    let network = Network {
        sign_in: None,
        tokens: sign_in.clone(),
        http: http.clone(),
        live: Arc::new(mock),
        graph: Arc::new(StoredGraphTokens),
    };
    let bridge = TeamsConnection::new(chats.clone(), Some(network), Pace::default());
    let apps = Apps {
        whatsapp: connection(&Arc::default()),
        teams: bridge.clone(),
        settings: settings.clone(),
        transforms: Default::default(),
        locks: None,
    };
    let messaging = Messaging::new(apps, chats.clone(), queues.clone(), AgentCatalog::default());
    let stores = Stores {
        teams_connection: Some(bridge),
        chats: Some(chats),
        queue: Some(queues),
        messaging: Some(messaging),
        ..Stores::default()
    };
    let asked = Arc::<Mutex<Vec<Value>>>::default();
    let (asking, adding) = (asked.clone(), queue.clone());
    let launch = NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        let command: Value = serde_json::from_str(body["input"].as_str().unwrap()).unwrap();
        let first = !asking
            .lock()
            .unwrap()
            .iter()
            .any(|c: &Value| c["conversationId"] == command["conversationId"]);
        let chat = format!("queue_{}", command["conversationId"].as_str().unwrap());
        let mut payload = json!({
            "kind": "chat", "workspaceId": "w1", "prompt": command["prompt"], "mode": "ask",
            "relayRequestId": command["id"],
        });
        if !first {
            payload["processId"] = json!(chat);
        }
        let id = if first { &command["conversationId"] } else { &command["id"] };
        let task = json!({
            "id": id, "type": "chat", "priority": "normal", "repoId": "w1", "processId": chat,
            "payload": payload, "config": {},
        });
        adding.change_now("enqueue", json!([task]));
        asking.lock().unwrap().push(command);
        json!({ "result": null }).to_string()
    });
    let decision =
        json!({ "answers": { "compliance": { "type": "choice", "probabilities": odds } } });
    let answers = Answers::from([
        ("teams-own-command", launch),
        ("copilot-transform", copilot_saying(&decision.to_string())),
    ]);
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    let server =
        Server { teams, http, sign_in, settings, database, queue, front, asked, _data: data };
    server.queue.change("open", json!([100])).await;
    server.call("messaging/restore", json!({ "input": "{}" })).await;
    let configure = json!({ "dataDir": server._data.path(), "hostname": "host" });
    server.call("teams_connection/configure", configure).await;
    server.call("teams_connection/update", json!({ "ic3Region": "amer" })).await;
    server
}

impl Server {
    async fn call(&self, op: &str, body: Value) -> Value {
        let mut answer = self.front.store(op, body).await;
        assert!(answer.get("error").is_none(), "{op}: {answer}");
        answer["result"].take()
    }

    async fn status(&self) -> Value {
        self.call("messaging/own-commands-status", json!({ "input": "{}" })).await
    }

    /// Waits until the status has `value` at `path`.
    async fn until(&self, path: &str, value: &str) -> Value {
        let mut status = Value::Null;
        for _ in 0..1000 {
            status = self.status().await;
            if status.pointer(path).and_then(Value::as_str) == Some(value) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{path} is not {value}: {status}");
    }

    /// Waits until Teams tells what happens in the chats.
    async fn listens(&self) {
        self.until("/trouter/state", "registered").await;
        // The mock server has no chat with oneself.
        self.until("/errorStage", "selfRead").await;
    }

    /// What Node was asked to queue, once it is `count` commands.
    async fn commands(&self, count: usize) -> Vec<Value> {
        for _ in 0..1000 {
            let asked = self.asked.lock().unwrap().clone();
            if asked.len() >= count {
                assert_eq!(asked.len(), count);
                return asked;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("not {count} commands: {:?}", self.asked.lock().unwrap());
    }

    /// Saves the chat of the commands with an answer to each, and ends the
    /// last one's task.
    async fn answers(&self, commands: &[Value], answers: &[&str]) {
        let conversation = commands[0]["conversationId"].as_str().unwrap();
        let chat = json!({
            "id": format!("queue_{conversation}"), "type": "chat", "status": "completed",
            "promptPreview": "p", "startTime": NOW,
            "metadata": { "type": "chat", "workspaceId": "w1", "queueTaskId": conversation },
        });
        let mut turns = Vec::new();
        for (command, answer) in commands.iter().zip(answers) {
            let at = turns.len();
            turns.push(json!({
                "role": "user", "content": "q", "turnIndex": at, "timestamp": NOW,
                "relayRequestId": command["id"],
            }));
            turns.push(json!({
                "role": "assistant", "content": answer, "turnIndex": at + 1, "timestamp": NOW,
            }));
        }
        insert_process_json(&self.database, &chat.to_string(), &json!(turns).to_string()).unwrap();
        for (at, command) in commands.iter().enumerate() {
            let task = if at == 0 { conversation } else { command["id"].as_str().unwrap() };
            self.queue.ends(task).await;
        }
    }

    /// Waits for a message of the chat that contains `what`; its content.
    async fn sent(&self, chat: &str, what: &str) -> String {
        for _ in 0..1000 {
            let messages = self.teams.messages(chat);
            if let Some(message) = messages.iter().find(|m| m.content.contains(what)) {
                return message.content.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no {what} in {chat}");
    }

    fn has_reaction(&self, chat: &str, message: &str, key: &str) -> bool {
        let messages = self.teams.messages(chat);
        let message = messages.iter().find(|m| m.id.as_deref() == Some(message)).unwrap();
        message.properties.emotions.iter().flatten().any(|emotion| emotion.key == key)
    }

    fn set(&self, key: &str, value: Js) {
        self.settings.update(&[(key.to_owned(), value)], &[]).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_gets_its_answer_in_the_same_teams_chat() {
    let server = start(allowed(true)).await;
    let chat = server.teams.create_chat(MockChatKind::Group, None, &[ANN]);
    server.listens().await;
    server.teams.post_as(ANN, &chat, "<p>@coc not mine</p>");
    server.teams.post_as(ME, &chat, "<p>hello</p>");
    let asked = server.teams.post_as(ME, &chat, "<p>@coc explain <b>this</b></p>");
    let command = server.commands(1).await.remove(0);
    assert_eq!(command["prompt"], "explain this");
    assert_eq!(command["workspaceId"], "w1");
    assert!(command["id"].as_str().unwrap().starts_with("ic3-command-"));
    assert!(command["conversationId"].as_str().unwrap().starts_with("ic3-chat-"));
    assert!(server.has_reaction(&chat, &asked, EYES));

    server.answers(std::slice::from_ref(&command), &["It is **green**."]).await;
    let answer = server.sent(&chat, "green").await;
    assert!(!answer.contains("<blockquote"), "it is in the thread: {answer}");

    // The answer is no command, and the next one goes on with the CoC chat.
    server.teams.post_as(ME, &chat, "<p>@coc and now?</p>");
    let commands = server.commands(2).await;
    assert_eq!(commands[1]["conversationId"], command["conversationId"]);
    assert_ne!(commands[1]["id"], command["id"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn all_follows_the_settings_and_older_messages_never_count() {
    let server = start(allowed(true)).await;
    let chat = server.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    server.listens().await;
    server.set("features.teamsIc3OwnCommands", Js::Bool(false));
    let off = server.until("/state", "disabled").await;
    assert_eq!(off["trouter"], json!({ "state": "disabled", "error": null }));
    server.teams.post_as(ME, &chat, "@coc while it is off");

    server.set("features.teamsIc3OwnCommands", Js::Bool(true));
    server.listens().await;
    server.teams.post_as(ME, &chat, "@coc now");
    assert_eq!(server.commands(1).await[0]["prompt"], "now");

    server.set("teamsRouting.workspaceId", Js::str("gone"));
    let status = server.until("/state", "error").await;
    assert_eq!(
        (&status["error"], &status["errorStage"]),
        (&json!("ConfigurationOrConnection"), &json!("setup"))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn another_account_is_never_used() {
    let server = start(allowed(true)).await;
    let chat = server.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    server.listens().await;
    *server.sign_in.0.lock().unwrap() = SOMEONE;
    server.teams.post_as(ME, &chat, "@coc hi");
    server.until("/error", "Authentication").await;
    assert!(server.asked.lock().unwrap().is_empty());
    assert_eq!(server.teams.messages(&chat).len(), 1);
}

/// A read that Teams answers after the Azure CLI signed in as another
/// account: its command is not queued, as the account can't answer it now.
#[tokio::test(flavor = "multi_thread")]
async fn a_read_answered_after_a_switch_queues_nothing() {
    let server = start(allowed(true)).await;
    let chat = server.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    server.listens().await;
    server.http.hold(&chat);
    server.teams.typing_as(ANN, &chat);
    server.http.held.notified().await;
    *server.sign_in.0.lock().unwrap() = SOMEONE;
    server.teams.post_as(ME, &chat, "@coc hi");
    server.http.go.notify_one();
    server.until("/error", "Authentication").await;
    assert!(server.asked.lock().unwrap().is_empty());
    assert_eq!(server.teams.messages(&chat).len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_blocked_answer_is_crossed_and_never_sent() {
    let server = start(allowed(false)).await;
    server.set("teamsOutboundCompliance.prompt", Js::str("No secrets."));
    server.set("features.teamsOutboundCompliance", Js::Bool(true));
    let chat = server.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    server.listens().await;
    let asked = server.teams.post_as(ME, &chat, "@coc tell");
    let commands = server.commands(1).await;
    server.answers(&commands, &["A secret."]).await;
    let status = server.until("/outboundCompliance/state", "blocked").await;
    let reason = &status["outboundCompliance"]["reason"];
    assert_eq!(reason, "Teams outbound text was blocked by the compliance policy.");
    assert!(server.has_reaction(&chat, &asked, CROSS));
    assert_eq!(server.teams.messages(&chat).len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_allowed_answer_is_sent() {
    let server = start(allowed(true)).await;
    server.set("teamsOutboundCompliance.prompt", Js::str("No secrets."));
    server.set("features.teamsOutboundCompliance", Js::Bool(true));
    let chat = server.teams.create_chat(MockChatKind::Meeting, None, &[ANN]);
    server.listens().await;
    server.teams.post_as(ME, &chat, "@coc tell");
    let commands = server.commands(1).await;
    server.answers(&commands, &["Nothing secret."]).await;
    let answer = server.sent(&chat, "Nothing secret.").await;
    assert!(answer.contains("<blockquote"), "a meeting has no threads: {answer}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_nobody_could_check_is_not_sent() {
    let server = start(json!("maybe")).await;
    server.set("teamsOutboundCompliance.prompt", Js::str("No secrets."));
    server.set("features.teamsOutboundCompliance", Js::Bool(true));
    let chat = server.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    server.listens().await;
    server.teams.post_as(ME, &chat, "@coc tell");
    let commands = server.commands(1).await;
    server.answers(&commands, &["Unchecked."]).await;
    server.until("/outboundCompliance/state", "failed").await;
    assert_eq!(server.teams.messages(&chat).len(), 1);
}
