//! Robot reactions in the user's own Teams chats, on messaging-sdk's mock
//! Teams server: nothing here reaches Teams. Node and its queue are made up,
//! and so are the notifications about reactions, which the mock doesn't send.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common::phone::connection;
use crate::common::queue::Queue;
use crate::common::teams::{SignIn, ANN, ME};
use crate::common::{copilot_saying, Answers, Front, NodeAnswer};
use async_trait::async_trait;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{insert_process_json, register_workspace_json};
use coc_server::agent_catalog::AgentCatalog;
use coc_server::chat_database::ChatDatabase;
use coc_server::live_config::LiveConfig;
use coc_server::messaging::{Apps, Messaging};
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use coc_server::teams_chats::channels::StoredGraphTokens;
use coc_server::teams_chats::client::Network;
use coc_server::teams_connection::{Pace, TeamsConnection};
use serde_json::{json, Value};
use teams::mock::{MockChatKind, MockController, MockTeamsServer};
use teams::notifications::{NotificationConnector, NotificationSocket};
use tokio::sync::broadcast;
use url::Url;

const NOW: &str = "2100-01-01T00:00:00.000Z";
const EYES: &str = "1f440_eyes";
const CROSS: &str = "274c_crossmark";
const CHECK: &str = "2714_heavycheckmark";

/// The mock's notifications, and the frames of the test.
struct Live(MockTeamsServer, broadcast::Sender<String>);

struct LiveSocket(Box<dyn NotificationSocket>, broadcast::Receiver<String>);

#[async_trait]
impl NotificationConnector for Live {
    async fn connect(&self, url: Url) -> teams::Result<Box<dyn NotificationSocket>> {
        Ok(Box::new(LiveSocket(self.0.connect(url).await?, self.1.subscribe())))
    }
}

#[async_trait]
impl NotificationSocket for LiveSocket {
    async fn send(&mut self, frame: String) -> teams::Result<()> {
        self.0.send(frame).await
    }

    async fn receive(&mut self) -> teams::Result<Option<String>> {
        tokio::select! {
            frame = self.1.recv() => Ok(frame.ok()),
            frame = self.0.receive() => frame,
        }
    }
}

/// What Node does with the next request.
#[derive(Clone, Copy)]
enum Launch {
    Queue,
    Refuse,
    Fail,
}

struct Server {
    teams: MockController,
    frames: broadcast::Sender<String>,
    settings: LiveConfig,
    database: Database,
    queue: Queue,
    front: Front,
    launch: Arc<Mutex<Launch>>,
    asked: Arc<Mutex<Vec<Value>>>,
    _data: tempfile::TempDir,
}

async fn start(allowed: bool) -> Server {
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
    let on = "features:\n  teamsReactionDelegation: true\nteamsRouting:\n  workspaceId: w1\n\
              teamsReactionDelegation:\n  dispatcherSkill: go\n";
    std::fs::write(&config, on).unwrap();
    settings.open(config.to_str().unwrap(), None).unwrap();

    let mock = MockTeamsServer::new(ME, "Fixture");
    let teams = mock.controller();
    teams.add_user(ANN, "Ann Lee");
    let frames = broadcast::Sender::new(16);
    let network = Network {
        sign_in: None,
        tokens: Arc::new(SignIn(Mutex::new(ME))),
        http: Arc::new(mock.clone()),
        live: Arc::new(Live(mock, frames.clone())),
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
    let launch = Arc::new(Mutex::new(Launch::Queue));
    let (asking, adding, how) = (asked.clone(), queue.clone(), launch.clone());
    let reaction = NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        let request: Value = serde_json::from_str(body["input"].as_str().unwrap()).unwrap();
        let id = request["requestId"].as_str().unwrap().to_owned();
        asking.lock().unwrap().push(request);
        match *how.lock().unwrap() {
            Launch::Queue => {}
            Launch::Refuse => return json!({ "result": { "refused": "no skill" } }).to_string(),
            Launch::Fail => return json!({ "result": null }).to_string(),
        }
        let payload = json!({
            "kind": "chat", "workspaceId": "w1", "prompt": "p", "mode": "ask",
            "relayRequestId": id,
        });
        let task = json!({
            "id": id, "type": "chat", "priority": "normal", "repoId": "w1",
            "payload": payload, "config": {},
        });
        adding.change_now("enqueue", json!([task]));
        let job = json!({ "workspaceId": "w1", "processId": format!("queue_{id}") });
        json!({ "result": job }).to_string()
    });
    let skill = json!({
        "workspaceId": "w1", "workingDirectory": data.path(), "dispatcherSkill": "go",
        "dispatcherSkillPath": "/skills/go/SKILL.md",
    });
    let odds = json!({ "allow": f64::from(allowed), "block": f64::from(!allowed) });
    let decision =
        json!({ "answers": { "compliance": { "type": "choice", "probabilities": odds } } });
    let answers = Answers::from([
        ("teams-reaction", reaction),
        (
            "teams-reaction-dispatcher",
            NodeAnswer::reply(move |_| json!({ "result": skill }).to_string()),
        ),
        ("copilot-transform", copilot_saying(&decision.to_string())),
    ]);
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    let server =
        Server { teams, frames, settings, database, queue, front, launch, asked, _data: data };
    server.queue.change("open", json!([100])).await;
    server.call("messaging/restore", json!({ "input": "{}" })).await;
    let configure = json!({ "dataDir": server._data.path(), "hostname": "host" });
    server.call("teams_connection/configure", configure).await;
    server
}

/// One whose notifications have started.
async fn listening(allowed: bool) -> Server {
    let server = start(allowed).await;
    server.call("teams_connection/update", json!({ "ic3Region": "amer" })).await;
    server.until("/state", "connected").await;
    server
}

impl Server {
    async fn call(&self, op: &str, body: Value) -> Value {
        let mut answer = self.front.store(op, body).await;
        assert!(answer.get("error").is_none(), "{op}: {answer}");
        answer["result"].take()
    }

    /// Waits until the status has `value` at `path`.
    async fn until(&self, path: &str, value: &str) -> Value {
        let mut status = Value::Null;
        for _ in 0..1000 {
            status = self.call("messaging/reactions-status", json!({ "input": "{}" })).await;
            if status.pointer(path).and_then(Value::as_str) == Some(value) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{path} is not {value}: {status}");
    }

    /// Teams tells that `users` have the Robot reaction on a message, each
    /// since some time.
    fn robots(&self, chat: &str, message: &str, users: &[(&str, i64)]) {
        let users: Vec<Value> = users
            .iter()
            .map(|(user, at)| json!({ "mri": format!("8:orgid:{user}"), "time": at }))
            .collect();
        let body = json!({
            "type": "EventMessage", "resourceType": "MessageUpdate", "time": now_ms() as i64,
            "resource": {
                "id": message, "to": chat,
                "properties": { "emotions": [{ "key": "smilerobot", "users": users }] },
            },
        });
        let frame = json!({ "id": 1, "body": body.to_string() });
        self.frames.send(format!("3:::{frame}")).unwrap();
    }

    /// The user adds the reaction now. Events of one time count once.
    async fn robot(&self, chat: &str, message: &str) {
        tokio::time::sleep(Duration::from_millis(5)).await;
        self.robots(chat, message, &[(ME, now_ms() as i64)]);
    }

    /// What Node was asked to start, once it is `count` chats.
    async fn requests(&self, count: usize) -> Vec<Value> {
        for _ in 0..1000 {
            let asked = self.asked.lock().unwrap().clone();
            if asked.len() >= count {
                assert_eq!(asked.len(), count);
                return asked;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("not {count} requests: {:?}", self.asked.lock().unwrap());
    }

    /// Ends the chat of a request with an answer that reports `outcome`.
    async fn reports(&self, request: &Value, outcome: &str) {
        let id = request["requestId"].as_str().unwrap();
        let chat = json!({
            "id": format!("queue_{id}"), "type": "chat", "status": "completed",
            "promptPreview": "p", "startTime": NOW,
            "metadata": {
                "type": "chat", "workspaceId": "w1", "queueTaskId": id, "mode": "ask",
            },
        });
        let report = json!({ "requestId": id, "kind": "task", "outcome": outcome });
        let answer = format!("Looked.\n\n```teams-delegation-result\n{report}\n```");
        let turns = json!([
            {
                "role": "user", "content": "p", "turnIndex": 0, "timestamp": NOW,
                "relayRequestId": id,
            },
            { "role": "assistant", "content": answer, "turnIndex": 1, "timestamp": NOW },
        ]);
        insert_process_json(&self.database, &chat.to_string(), &turns.to_string()).unwrap();
        self.queue.ends(id).await;
    }

    async fn reacted(&self, chat: &str, message: &str, key: &str) {
        for _ in 0..1000 {
            if self.has_reaction(chat, message, key) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no {key} on {message}");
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
async fn a_reaction_hands_a_message_over_once() {
    let server = listening(true).await;
    let chat = server.teams.create_chat(MockChatKind::Group, None, &[ANN]);
    server.teams.post_as(ANN, &chat, "<p>The build is red.</p>");
    let message = server.teams.post_as(ANN, &chat, "<p>Can you look?</p>");
    // Somebody else's, and one from before this started.
    server.robots(&chat, &message, &[(ANN, now_ms() as i64)]);
    server.robots(&chat, &message, &[(ME, now_ms() as i64 - 60_000)]);
    tokio::time::sleep(Duration::from_millis(5)).await;
    let added = now_ms() as i64;
    server.robots(&chat, &message, &[(ANN, added), (ME, added)]);
    tokio::time::sleep(Duration::from_millis(5)).await;
    server.robots(&chat, &message, &[(ANN, added), (ME, added)]);

    let request = server.requests(1).await.remove(0);
    let context = request["messageContext"].as_str().unwrap();
    assert!(context.contains("Can you look?") && context.contains("The build is red."));
    assert!(server.has_reaction(&chat, &message, EYES));
    assert!(!server.has_reaction(&chat, &message, CHECK));

    server.reports(&request, "done").await;
    server.reacted(&chat, &message, CHECK).await;
    assert_eq!(server.teams.messages(&chat).len(), 2, "done needs no words");
    assert_eq!(server.requests(1).await.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_task_gets_a_reply_and_a_cross() {
    let server = listening(true).await;
    let chat = server.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    let message = server.teams.post_as(ANN, &chat, "<p>Can you look?</p>");
    server.robot(&chat, &message).await;
    // Added again while the first chat runs: that one waits for its end.
    server.robot(&chat, &message).await;
    let first = server.requests(1).await.remove(0);
    tokio::time::sleep(Duration::from_millis(100)).await;
    server.requests(1).await;
    server.reports(&first, "rejected").await;
    server.reacted(&chat, &message, CROSS).await;
    let reply = server.teams.messages(&chat).last().unwrap().content.clone();
    assert!(reply.contains("Task rejected.") && reply.contains("Can you look?"), "{reply}");
    let second = server.requests(2).await.remove(1);
    assert_ne!(second["requestId"], first["requestId"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_blocked_reply_is_never_sent() {
    let server = listening(false).await;
    server.set("teamsOutboundCompliance.prompt", Js::str("No secrets."));
    server.set("features.teamsOutboundCompliance", Js::Bool(true));
    let chat = server.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    let message = server.teams.post_as(ANN, &chat, "A secret?");
    server.robot(&chat, &message).await;
    let request = server.requests(1).await.remove(0);
    server.reports(&request, "rejected").await;
    server.until("/outboundCompliance/state", "blocked").await;
    assert!(server.has_reaction(&chat, &message, CROSS));
    assert_eq!(server.teams.messages(&chat).len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_waits_for_nothing_after_a_refusal_but_stops_after_doubt() {
    let server = listening(true).await;
    let chat = server.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    let message = server.teams.post_as(ANN, &chat, "Can you look?");
    *server.launch.lock().unwrap() = Launch::Refuse;
    server.robot(&chat, &message).await;
    server.requests(1).await;
    assert_eq!(server.until("/error", "pickup").await["state"], "degraded");

    // Nobody knows whether this one started a chat.
    *server.launch.lock().unwrap() = Launch::Fail;
    server.robot(&chat, &message).await;
    server.requests(2).await;
    server.robot(&chat, &message).await;
    let other = server.teams.post_as(ANN, &chat, "And this?");
    *server.launch.lock().unwrap() = Launch::Queue;
    server.robot(&chat, &other).await;
    let last = server.requests(3).await.remove(2);
    assert!(last["messageContext"].as_str().unwrap().contains("And this?"));
    tokio::time::sleep(Duration::from_millis(100)).await;
    server.requests(3).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn it_follows_the_settings() {
    let server = start(true).await;
    // There is no region yet.
    assert_eq!(server.until("/error", "configuration").await["state"], "error");
    server.call("teams_connection/update", json!({ "ic3Region": "amer" })).await;
    server.until("/trouter/state", "registered").await;
    server.until("/state", "connected").await;
    server.set("features.teamsReactionDelegation", Js::Bool(false));
    let off = server.until("/state", "disabled").await;
    let nothing = json!({ "state": "disabled", "error": null });
    assert_eq!(off, json!({ "state": "disabled", "trouter": nothing }));
}

#[tokio::test(flavor = "multi_thread")]
async fn it_goes_on_after_the_connection_was_lost() {
    let server = listening(true).await;
    let chat = server.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    let message = server.teams.post_as(ANN, &chat, "Can you look?");
    server.teams.drop_connections();
    server.until("/error", "notification").await;
    server.until("/state", "connected").await;
    server.robot(&chat, &message).await;
    server.requests(1).await;
}
