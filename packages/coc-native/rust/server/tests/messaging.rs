//! The chat apps answered by this process: what somebody writes in the group,
//! what Node is asked, and what goes back. WhatsApp, Teams and Node are made up.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_native_core::messaging::teams_state::ChannelBinding;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{
    insert_process_json, insert_turn_json, register_workspace_json,
};
use coc_server::agent_catalog::AgentCatalog;
use coc_server::chat_database::ChatDatabase;
use coc_server::internal::Registry;
use coc_server::live_config::LiveConfig;
use coc_server::messaging::{Apps, Messaging};
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use coc_server::teams_connection::{Pace, TeamsConnection};
use common::graph::{network, page, post, sign_in, Graph, AFTER, ME, POSTS, SEND, TENANT};
use common::phone::{connection, inbound, Phone};
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};

const GROUP: &str = "1@g.us";
const NOW: &str = "2100-01-01T00:00:00.000Z";

struct Server {
    front: Front,
    database: Database,
    phone: Arc<Mutex<Phone>>,
    graph: Arc<Graph>,
    teams: TeamsConnection,
    settings: LiveConfig,
    messaging: Messaging,
    queue: Queue,
    got: Mutex<Vec<(String, Value)>>,
    data: tempfile::TempDir,
}

/// What Node's queue sends here.
#[derive(Clone)]
struct Queue(Arc<(Registry, Mutex<u64>)>);

impl Queue {
    fn new(queues: &TaskQueues) -> Queue {
        let mut registry = Registry::default();
        queues.register(&mut registry);
        Queue(Arc::new((registry, Mutex::default())))
    }

    async fn change(&self, op: &str, args: Value) {
        let seq = {
            let mut seq = self.0 .1.lock().unwrap();
            *seq += 1;
            *seq
        };
        let op = json!({
            "queue": 1, "seq": seq, "repoId": "w1", "rootPath": "/w1", "op": op,
            "args": args.to_string(), "made": "made", "now": now_ms(),
        });
        let apply = self.0 .0.get("queue", "apply").unwrap();
        assert!(apply(json!({ "ops": [op] })).await.is_ok());
    }
}

fn input(body: &str) -> Value {
    let body: Value = serde_json::from_str(body).unwrap();
    serde_json::from_str(body["input"].as_str().unwrap()).unwrap()
}

/// Node, which queues each request at once; `admitting` may answer instead.
fn node(queue: &Queue, admitting: Option<Value>) -> Answers {
    let queue = queue.clone();
    let request = NodeAnswer::reply(move |body| {
        if let Some(answer) = &admitting {
            return answer.to_string();
        }
        let request = input(body);
        let mut payload = json!({
            "kind": "chat", "workspaceId": request["workspaceId"], "prompt": request["text"],
            "relayRequestId": request["taskId"],
        });
        if request["followUp"] == true {
            payload["processId"] = request["processId"].clone();
        }
        let task = json!({
            "id": request["taskId"], "type": "chat", "priority": "normal", "repoId": "w1",
            "processId": request["processId"], "payload": payload, "config": {},
        });
        tokio::task::block_in_place(|| {
            tokio::runtime::Handle::current().block_on(queue.change("enqueue", json!([task])));
        });
        json!({ "result": { "outcome": "admitted" } }).to_string()
    });
    Answers::from([
        ("messaging-request", request),
        ("messaging-controls-chats", json!(false).into()),
        ("messaging-project-chat", Value::Null.into()),
        ("messaging-answers", json!(true).into()),
        ("messaging-held-answer", json!(true).into()),
    ])
}

/// A server with WhatsApp connected.
async fn start(admitting: Option<Value>) -> Server {
    let data = tempfile::tempdir().unwrap();
    let folder = data.path().join("messaging/whatsapp/native");
    std::fs::create_dir_all(&folder).unwrap();
    let config =
        json!({ "enabled": true, "deviceName": "CoC", "groupJid": GROUP, "groupName": "Home" });
    std::fs::write(folder.join("config.json"), config.to_string()).unwrap();
    let selection = json!({ "selectedRepo": "w1", "topics": {}, "outboundIds": [] });
    std::fs::write(folder.join("state.json"), selection.to_string()).unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    let workspace =
        json!({ "id": "w1", "name": "Alpha", "rootPath": data.path(), "lastSeenAt": NOW });
    register_workspace_json(&database, &workspace.to_string()).unwrap();
    let phone = Arc::<Mutex<Phone>>::default();
    let whatsapp = connection(&phone);
    let queues = TaskQueues::new(chats.clone());
    let queue = Queue::new(&queues);
    let (graph, settings) = (Graph::with_channel(), LiveConfig::default());
    let config = data.path().join("config.yaml");
    std::fs::write(&config, "features:\n  teamsAiAnswerRelay: true\n").unwrap();
    settings.open(config.to_str().unwrap(), None).unwrap();
    let short = Duration::from_millis(20);
    let pace = Pace { active: short, idle: short, idle_after: short };
    let teams = TeamsConnection::new(chats.clone(), Some(network(&graph)), pace);
    let apps =
        Apps { whatsapp: whatsapp.clone(), teams: teams.clone(), settings: settings.clone() };
    let messaging = Messaging::new(apps, chats.clone(), queues.clone(), AgentCatalog::default());
    let stores = Stores {
        whatsapp: Some(whatsapp),
        teams_connection: Some(teams.clone()),
        chats: Some(chats),
        queue: Some(queues),
        messaging: Some(messaging.clone()),
        ..Stores::default()
    };
    let front = Front::start_with("CHAT_SERVICE", stores, node(&queue, admitting), None).await;
    let got = Mutex::default();
    let server =
        Server { front, database, phone, graph, teams, settings, messaging, queue, got, data };
    server.queue.change("open", json!([100])).await;
    let data_dir = server.data.path().to_str().unwrap();
    server.front.store("whatsapp/configure", json!({ "dataDir": data_dir })).await;
    // As Node does: first what an earlier run left, then the connection.
    assert_eq!(server.call("restore", json!({})).await, Value::Null);
    server.front.store("whatsapp/connect", json!({})).await;
    server
}

impl Server {
    async fn call(&self, op: &str, body: Value) -> Value {
        let body = json!({ "input": body.to_string() });
        let mut answer = self.front.store(&format!("messaging/{op}"), body).await;
        assert!(answer.get("error").is_none(), "{answer}");
        answer["result"].take()
    }

    /// Somebody writes in the group.
    async fn say(&self, id: &str, text: &str, reply_to: Option<&str>) {
        let message = json!({
            "chatJid": GROUP, "senderJid": GROUP, "fromMe": true, "messageId": id, "text": text,
            "quotedMessageId": reply_to,
        });
        let observer = self.phone.lock().unwrap().observer.clone().unwrap();
        observer.on_message(inbound(&message)).await;
    }

    /// Waits until WhatsApp was asked for something that contains `what`.
    async fn seen(&self, what: &str) -> String {
        for _ in 0..500 {
            let calls = self.phone.lock().unwrap().calls.clone();
            if let Some(call) = calls.iter().find(|call| call.contains(what)) {
                return call.clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no {what}: {:#?}", self.phone.lock().unwrap().calls);
    }

    /// Waits until a question is in the group and a reply can answer it.
    async fn question(&self, what: &str) {
        self.seen(what).await;
        for _ in 0..500 {
            if self.messaging.questions_waiting() == 1 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{what} does not wait for a reply");
    }

    fn count(&self, what: &str) -> usize {
        let phone = self.phone.lock().unwrap();
        phone.calls.iter().filter(|call| call.contains(what)).count()
    }

    fn asked_so_far(&self, name: &str) -> Vec<Value> {
        let mut got = self.got.lock().unwrap();
        got.extend(self.front.node_got().into_iter().map(|(path, body)| {
            let input = if path.contains("/query/") { input(&body) } else { Value::Null };
            (path, input)
        }));
        let asked = got.iter().filter(|(path, _)| path.ends_with(&format!("/{name}")));
        asked.map(|(_, input)| input.clone()).collect()
    }

    /// What Node was asked with this query, once it was asked `count` times.
    async fn asked(&self, name: &str, count: usize) -> Vec<Value> {
        for _ in 0..500 {
            let asked = self.asked_so_far(name);
            if asked.len() >= count {
                return asked;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("Node was not asked {name} {count} times: {:?}", self.got);
    }

    /// The chat of a request, with its turns.
    fn chat(&self, id: &str, request: &str, answer: &str) {
        let chat = json!({
            "id": id, "type": "chat", "status": "completed", "promptPreview": "p", "title": "Tests",
            "startTime": NOW, "metadata": { "type": "chat", "workspaceId": "w1" },
        });
        let turns = json!([
            { "role": "user", "content": "q", "turnIndex": 0, "timestamp": NOW, "relayRequestId": request },
            { "role": "assistant", "content": answer, "turnIndex": 1, "timestamp": NOW },
        ]);
        insert_process_json(&self.database, &chat.to_string(), &turns.to_string()).unwrap();
    }

    async fn teams(&self, op: &str, body: Value) {
        let answer = self.front.store(&format!("teams_connection/{op}"), body).await;
        assert!(answer["result"]["error"].is_null(), "{op}: {answer}");
    }

    /// Connects the Teams channel, which is bound to the chat `c`.
    async fn connect_teams(&self) {
        sign_in(self.data.path(), ME);
        let configure = json!({ "dataDir": self.data.path(), "hostname": "host" });
        self.teams("configure", configure).await;
        self.teams("update", json!({ "tenantId": TENANT, "enabled": true })).await;
        let chat = json!({
            "id": "c", "type": "chat", "status": "completed", "promptPreview": "p", "title": "Tests",
            "startTime": NOW, "metadata": { "type": "chat", "workspaceId": "w1", "mode": "ask" },
        });
        insert_process_json(&self.database, &chat.to_string(), "[]").unwrap();
        self.graph.answer(SEND, 201, json!({ "id": "90" }));
        self.teams("connect", json!({})).await;
        let binding = ChannelBinding {
            identity: self.teams.identity().unwrap(),
            workspace_id: "w1".into(),
            process_id: "c".into(),
        };
        self.teams.bindings().unwrap().bind(&binding, || true).await.unwrap();
    }

    /// Somebody posts in the channel; CoC's replies there can be sent.
    fn post(&self, id: &str, text: &str) {
        self.graph.answer(&replies(id), 200, page(json!([])));
        self.graph.answer(&reply(id), 201, json!({ "id": format!("{id}9") }));
        self.graph.answer(POSTS, 200, page(json!([post(id, AFTER, text)])));
    }

    /// Waits until Graph was sent something that contains `what`.
    async fn sent(&self, request: &str, what: &str) {
        for _ in 0..500 {
            if self.graph.got(request).iter().any(|body| body.to_string().contains(what)) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no {what}: {:#?}", self.graph.got(request));
    }

    async fn ends(&self, task: &str) {
        self.queue.change("markStarted", json!([task])).await;
        self.queue.change("markCompleted", json!([task, null])).await;
    }

    /// Starts a chat from the group, and answers its request.
    async fn request(&self) -> Value {
        self.say("M1", "Run the tests", None).await;
        let request = self.asked("messaging-request", 1).await.remove(0);
        self.seen("react 1@g.us M1").await;
        request
    }
}

/// The replies to a post in the channel, as they are read.
fn replies(root: &str) -> String {
    format!("GET /beta/teams/t1/channels/c1/messages/{root}/replies?$top=50")
}

/// A reply to a post in the channel, as it is sent.
fn reply(root: &str) -> String {
    format!("{SEND}/{root}/replies")
}

#[tokio::test(flavor = "multi_thread")]
async fn the_channel_talks_to_its_chat() {
    let server = start(None).await;
    server.connect_teams().await;
    server.post("1", "Run the tests");
    let request = server.asked("messaging-request", 1).await.remove(0);
    assert_eq!(
        (&request["source"], &request["text"], &request["processId"], &request["followUp"]),
        (&json!("teams"), &json!("Run the tests"), &json!("c"), &json!(true))
    );
    let task = request["taskId"].as_str().unwrap();
    let turn = json!({ "processId": "c", "requestId": task });
    let origin = server.call("origin", turn).await;
    let origin: Value = serde_json::from_str(origin.as_str().unwrap()).unwrap();
    assert_eq!((&origin["connector"], &origin["threadId"]), (&json!("teams"), &json!("1")));

    let turns = json!([
        { "role": "user", "content": "q", "turnIndex": 0, "timestamp": NOW, "relayRequestId": task },
        { "role": "assistant", "content": "All green.", "turnIndex": 1, "timestamp": NOW },
    ]);
    for turn in turns.as_array().unwrap() {
        insert_turn_json(&server.database, "c", &turn.to_string()).unwrap();
    }
    server.ends(task).await;
    server.sent(&reply("1"), "All green.").await;

    // A reply there goes on with the chat; CoC's own answer does not.
    let told = json!([post("2", AFTER, "Again"), post("19", AFTER, "All green.")]);
    server.graph.answer(&replies("1"), 200, page(told));
    let next = server.asked("messaging-request", 2).await.remove(1);
    assert_eq!((&next["text"], &next["processId"]), (&json!("Again"), &json!("c")));

    // How a job ended is a post of its own.
    server.chat("queue_j1", "j1", "Done.");
    let task = json!([{
        "id": "j1", "type": "chat", "priority": "normal", "repoId": "w1", "processId": "queue_j1",
        "payload": { "kind": "chat", "workspaceId": "w1", "prompt": "p" }, "config": {},
    }]);
    server.queue.change("enqueue", task).await;
    let origin = json!({ "connector": "teams", "chatKey": origin["chatKey"] });
    let job = json!({ "workspaceId": "w1", "processId": "queue_j1", "origin": origin });
    server.call("track", job).await;
    server.ends("j1").await;
    server.sent(SEND, "Alpha").await;

    assert_eq!(server.asked("messaging-request", 2).await.len(), 2);
    let asked = |name: &str| server.asked_so_far(name).len();
    assert_eq!(
        (
            asked("teams-channel-threads"),
            asked("teams-channel-known"),
            asked("teams-channel-message")
        ),
        (0, 0, 0),
        "Node never hears of messages"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_channel_follows_the_settings() {
    let server = start(None).await;
    let relay = |on: bool| {
        let value = Js::Bool(on);
        server.settings.update(&[("features.teamsAiAnswerRelay".into(), value)], &[]).unwrap();
    };
    relay(false);
    server.connect_teams().await;
    server.post("1", "Run the tests");
    server.sent(&reply("1"), "").await;
    assert!(server.asked("messaging-request", 0).await.is_empty());

    relay(true);
    server.post("2", "Run them now");
    let request = server.asked("messaging-request", 1).await.remove(0);
    assert_eq!(request["text"], "Run them now");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_starts_a_chat_and_its_answer_comes_back() {
    let server = start(None).await;
    let request = server.request().await;
    assert_eq!(request["followUp"], false);
    assert_eq!(
        (&request["source"], &request["text"]),
        (&json!("whatsapp"), &json!("Run the tests"))
    );
    assert_eq!(request["images"], json!({}));
    let (task, chat) =
        (request["taskId"].as_str().unwrap(), request["processId"].as_str().unwrap());
    assert_eq!(chat, format!("queue_{task}"));

    server.chat(chat, task, "All **green**.");
    server.ends(task).await;
    let answer = server.seen("All **green**.").await;
    assert!(answer.starts_with("send 1@g.us Alpha · Tests") && answer.ends_with(" M1"), "{answer}");

    // A reply to the answer goes on with that chat.
    server.say("M2", "Again", Some("S1")).await;
    let next = server.asked("messaging-request", 2).await.remove(1);
    assert_eq!((&next["followUp"], &next["processId"]), (&json!(true), &json!(chat)));
    // The same message twice is one request, and Node never hears of messages.
    server.say("M2", "Again", Some("S1")).await;
    server.say("M3", "help", None).await;
    server.seen("list topics").await;
    assert_eq!(server.asked("messaging-request", 2).await.len(), 2);
    assert!(server.asked("whatsapp-message", 0).await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn questions_go_to_the_group_and_answers_to_node() {
    let server = start(None).await;
    let request = server.request().await;
    let (task, chat) = (&request["taskId"], &request["processId"]);
    let turn = json!({ "processId": chat, "requestId": task });
    let origin = server.call("origin", turn.clone()).await;
    let origin: Value = serde_json::from_str(origin.as_str().unwrap()).unwrap();
    assert_eq!(origin, json!({ "connector": "whatsapp", "chatKey": GROUP }));
    let other = json!({ "processId": chat, "requestId": "other" });
    assert_eq!(server.call("origin", other.clone()).await, Value::Null);

    let question = |id: &str| {
        json!({
            "questionId": id, "batchId": "b", "question": format!("Which {id}?"), "type": "select",
            "options": [{ "label": "Postgres", "value": "pg" }, { "label": "SQLite", "value": "lite" }],
        })
    };
    let ask = |questions: Value, held: Value| {
        let mut ask = turn.clone();
        ask["questions"] = questions;
        if !held.is_null() {
            ask["held"] = held;
        }
        ask
    };
    // One that waits in its chat.
    let mut elsewhere = other;
    elsewhere["questions"] = json!([question("q0")]);
    assert_eq!(server.call("ask", elsewhere).await, false);
    let posted = json!({
        "id": chat, "type": "chat", "status": "running", "promptPreview": "p", "startTime": NOW,
        "metadata": { "type": "chat", "workspaceId": "w1" }, "pendingAskUser": [question("q1")],
    });
    insert_process_json(&server.database, &posted.to_string(), "[]").unwrap();
    assert_eq!(server.call("ask", ask(json!([question("q1")]), Value::Null)).await, true);
    server.question("Which q1?").await;
    server.say("M2", "2", None).await;
    let answers = server.asked("messaging-answers", 1).await;
    assert_eq!(answers[0]["processId"], *chat);
    assert_eq!(
        (&answers[0]["batchId"], &answers[0]["answers"]),
        (&json!("b"), &json!([{ "questionId": "q1", "answer": "lite" }]),)
    );
    server.seen("react 1@g.us M2").await;

    // Two a turn waits for: one answered here, one in the dashboard.
    let both = ask(json!([question("q2"), question("q3")]), json!("held"));
    assert_eq!(server.call("ask", both).await, true);
    server.question("Which q2?").await;
    server.say("M3", "1", None).await;
    let held = server.asked("messaging-held-answer", 1).await;
    let expected = json!({ "held": "held", "questionId": "q2", "outcome": { "answer": "pg" } });
    assert_eq!(held, [expected]);
    server.question("Which q3?").await;
    let sent = format!("S{}", server.count("send "));
    server.call("question-settled", json!({ "held": "held", "questionId": "q3" })).await;
    server.say("M4", "1", Some(&sent)).await;
    server.seen("This question was already answered. M4").await;
    server.call("turn-ended", json!({ "held": "held" })).await;
    server.say("M5", "1", Some(&sent)).await;
    server.seen("This question is no longer active. M5").await;
    assert_eq!(server.asked("messaging-held-answer", 1).await.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_group_hears_how_its_jobs_ended() {
    let server = start(None).await;
    let origin = json!({ "connector": "whatsapp", "chatKey": GROUP });
    server.chat("queue_j1", "j1", "Done.");
    let task = |id: &str| {
        json!([{
            "id": id, "type": "chat", "priority": "normal", "repoId": "w1", "processId": format!("queue_{id}"),
            "payload": { "kind": "chat", "workspaceId": "w1", "prompt": "p" }, "config": {},
        }])
    };
    server.queue.change("enqueue", task("j1")).await;
    let job = json!({ "workspaceId": "w1", "processId": "queue_j1", "origin": origin });
    server.call("track", job).await;
    server.ends("j1").await;
    server.seen("Alpha · Tests · ✅").await;

    // One that was over before it was tracked.
    server.chat("queue_j2", "j2", "Done.");
    server.queue.change("enqueue", task("j2")).await;
    server.ends("j2").await;
    let job =
        json!({ "workspaceId": "w1", "processId": "queue_j2", "origin": origin, "taskId": "j2" });
    server.call("track", job).await;
    // A job of one task is a compaction.
    server.seen("Alpha · Tests · Compaction · ✅").await;

    let result = json!({
        "workspaceId": "w1", "processId": "queue_j1", "origin": origin, "receiptId": "r1",
        "repo": "Alpha", "title": "Tests", "body": "They pass.", "status": "completed",
    });
    server.call("queue-result", result.clone()).await;
    server.seen("They pass.").await;
    server.call("queue-result", result).await;
    server.call("reconcile", json!({})).await;
    assert_eq!(server.count("They pass."), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_nobody_knows_of_is_not_sent_again() {
    let failed = json!({ "error": { "code": "internal", "message": "gone" } });
    let server = start(Some(failed)).await;
    server.say("M1", "Run the tests", None).await;
    server.seen("WhatsApp request admission is unconfirmed").await;

    let refused = json!({ "result": { "outcome": "refused" } });
    let server = start(Some(refused)).await;
    server.say("M1", "Run the tests", None).await;
    server.seen("Could not queue the request. Please try again. M1").await;
    assert_eq!(server.count("react"), 0);
}

/// Node's start waits for the results it recovers, so they must be saved
/// before Node is up.
#[tokio::test]
async fn a_result_is_saved_while_node_still_starts() {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    let messaging = Messaging::new(
        Apps {
            whatsapp: connection(&Arc::default()),
            teams: TeamsConnection::new(chats.clone(), None, Pace::default()),
            settings: LiveConfig::default(),
        },
        chats.clone(),
        TaskQueues::new(chats.clone()),
        AgentCatalog::default(),
    );
    let mut registry = Registry::default();
    messaging.register(&mut registry);
    let call = |op: &str, body: Value| {
        registry.get("messaging", op).unwrap()(json!({ "input": body.to_string() }))
    };
    chats.open(data.path().to_str().unwrap()).unwrap();
    call("restore", json!({})).await.map_err(|error| error.message).unwrap();
    let result = json!({
        "workspaceId": "w1", "processId": "c", "receiptId": "r1", "repo": "Alpha", "title": "Tests",
        "origin": { "connector": "teams", "chatKey": "T" }, "body": "They pass.", "status": "completed",
    });
    call("queue-result", result).await.map_err(|error| error.message).unwrap();
    let file = data.path().join("repos/w1/messaging-job-notices-native.json");
    let saved = Js::parse(&std::fs::read_to_string(file).unwrap()).unwrap();
    assert!(saved.to_json().contains("They pass."));
}
