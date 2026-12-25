//! What chats say to each other with `send_message` when the messages are sent
//! from here: what the other chat and the queue get, and that a message
//! arrives once whatever a restart cuts off. That both owners answer an agent
//! the same is coc's `test/conformance/rust-front-agent-tools.conformance.test.ts`.

mod common;

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use coc_native_core::chat_tools::image_ids_block;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{get_process_json, insert_process_json};
use coc_server::agent_tools::{AgentTools, Messages};
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_delivery::ChatDelivery;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};

const IMAGE: &str = "data:image/png;base64,iVBORw0KGgo=";

struct Server {
    front: Front,
    database: Database,
    changes: AtomicU64,
}

/// The answers of a Node whose chats are idle.
fn answers() -> Answers {
    let context = json!({ "queue": 1, "global": {}, "commands": [], "botControl": false });
    let settings = json!({ "autoRouting": false, "defaultProvider": "claude", "browser": false, "tiers": {}, "models": null });
    Answers::from([
        ("message-prepare", json!({}).into()),
        ("message-steer", json!(false).into()),
        ("queue-context", context.into()),
        ("queue-change", json!({ "results": ["id"] }).into()),
        ("queue-new-chat", settings.into()),
        ("queue-add", json!({ "id": "added" }).into()),
        ("agent-tool-op", json!(json!({ "ok": null }).to_string()).into()),
    ])
}

fn broken() -> NodeAnswer {
    NodeAnswer::reply(|_| {
        json!({ "error": { "code": "internal", "message": "the queue is broken" } }).to_string()
    })
}

/// The chats `queue_a`, which leads its project, and `queue_b`.
fn folder() -> tempfile::TempDir {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let sql = "INSERT INTO workspaces (id, name, root_path) VALUES ('ws', 'ws', '/repo')";
    chats.get().unwrap().exec(sql).unwrap();
    for (id, title, leads) in [("queue_a", "Lead", true), ("queue_b", "Work", false)] {
        let chat = json!({
            "id": id, "type": "chat", "status": "completed", "promptPreview": "", "title": title,
            "startTime": "2026-01-01T00:00:00.000Z", "workingDirectory": "/repo",
            "metadata": {
                "type": "chat", "workspaceId": "ws", "mode": "ask", "provider": "claude",
                "orchestrator": leads,
            },
        });
        let turn = json!([{
            "role": "user", "content": "Do the work", "timestamp": "2026-01-01T00:00:00.000Z",
            "turnIndex": 0, "timeline": [], "images": [IMAGE],
        }]);
        insert_process_json(&chats.get().unwrap(), &chat.to_string(), &turn.to_string()).unwrap();
    }
    data
}

/// A server on the database in `data`; one more is a restart.
async fn start(data: &tempfile::TempDir, answers: Answers) -> Server {
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    let queue = TaskQueues::new(chats.clone());
    let delivery = ChatDelivery::new(chats.clone(), queue.clone());
    let messages = Messages { delivery: Some(delivery.clone()), queues: Some(queue.clone()) };
    let tools = AgentTools::new(
        chats.clone(),
        Default::default(),
        None,
        Default::default(),
        Default::default(),
    );
    let stores = Stores {
        queue: Some(queue),
        chat_delivery: Some(delivery),
        agent_tools: Some(tools.with_messages(messages)),
        chats: Some(chats),
        ..Stores::default()
    };
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    let server = Server { front, database, changes: AtomicU64::default() };
    server.queue("open", json!([100])).await;
    server
}

impl Server {
    /// A change of the queue, as Node sends it.
    async fn queue(&self, op: &str, args: Value) {
        let seq = self.changes.fetch_add(1, Ordering::Relaxed) + 1;
        let op = json!({
            "queue": 1, "seq": seq, "repoId": "ws", "rootPath": "/repo", "op": op,
            "args": args.to_string(), "made": "made", "now": now_ms(),
        });
        let answer = self.front.store("queue/apply", json!({ "ops": [op] })).await;
        assert_eq!(answer, json!({ "result": null }));
    }

    /// What `send_message` answers an agent of `queue_a`.
    async fn send(&self, args: Value) -> Value {
        self.send_from("queue_a", args).await
    }

    async fn send_from(&self, chat: &str, args: Value) -> Value {
        let context = json!({
            "workspaceId": "ws", "parentProcessId": chat,
            "serverIdentity": "11111111-1111-4111-8111-111111111111", "can": { "post": true },
        });
        let tool = json!({
            "name": "send_message", "description": "", "inputSchema": { "type": "object" },
            "context": context,
        });
        let body = json!({ "id": "r", "turn": "t", "tools": [tool] });
        let made = self.front.store("agent_tools/register", body).await["result"].clone();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let sent = client
            .post(format!("{}/call", made["endpoint"].as_str().unwrap()))
            .bearer_auth(made["token"].as_str().unwrap())
            .body(json!({ "name": "send_message", "arguments": args }).to_string())
            .send()
            .await
            .unwrap();
        let answer: Value = serde_json::from_str(&sent.text().await.unwrap()).unwrap();
        let text = answer["content"][0]["text"].as_str().unwrap();
        serde_json::from_str(text).unwrap_or_else(|_| json!(text))
    }

    /// What Node was asked for by the name `query`.
    fn asked(&self, query: &str) -> Vec<Value> {
        let got = self.front.node_got().into_iter();
        got.filter(|(path, _)| path.ends_with(query))
            .map(|(_, body)| serde_json::from_str(&body).unwrap())
            .collect()
    }

    fn waiting(&self, chat: &str) -> Vec<Value> {
        let chat = get_process_json(&self.database, chat).unwrap().unwrap();
        let chat: Value = serde_json::from_str(&chat).unwrap();
        chat["pendingMessages"].as_array().cloned().unwrap_or_default()
    }
}

fn task(change: &Value) -> Value {
    assert_eq!(change["op"], "enqueue");
    let args: Value = serde_json::from_str(change["args"].as_str().unwrap()).unwrap();
    args[0].clone()
}

#[tokio::test]
async fn a_message_waits_in_the_other_chat_and_gets_a_task() {
    let data = folder();
    let server = start(&data, answers()).await;
    let args = json!({ "thread": "queue_b", "content": "Go on", "mode": "autopilot" });
    let sent = server.send(args).await;
    assert_eq!(sent["thread"], "queue_b", "{sent}");
    assert_eq!((&sent["delivery"], &sent["title"]), (&json!("queued"), &json!("Work")));

    let waiting = server.waiting("queue_b");
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0]["content"], "Go on");
    assert_eq!(waiting[0]["mode"], "autopilot");
    let from = json!({
        "source": "chat", "chatId": "queue_a", "workspaceId": "ws", "title": "Lead",
        "role": "orchestrator",
    });
    assert_eq!(waiting[0]["relayFrom"], from);
    let got = server.front.node_got();
    let named = |name: &str| got.iter().filter(|(path, _)| path.ends_with(name)).count();
    assert_eq!(named("message-steer"), 0, "another mode needs a turn of its own");
    assert_eq!((named("queue-change"), named("agent-tool-op")), (1, 0));

    server.send(json!({ "thread": "queue_b", "content": "Go on" })).await;
    assert_eq!(server.waiting("queue_b").len(), 2, "said twice is two messages");
}

#[tokio::test]
async fn a_message_joins_the_running_turn_that_takes_it() {
    let data = folder();
    let mut node = answers();
    node.insert("message-steer", json!(true).into());
    let server = start(&data, node).await;
    let sent = server.send(json!({ "thread": "queue_b", "content": "Go on" })).await;
    assert_eq!(sent["delivery"], "steered", "{sent}");
    assert_eq!(server.waiting("queue_b"), Vec::<Value>::new());
    let steers = server.asked("message-steer");
    assert_eq!(steers.len(), 1);
    assert_eq!(steers[0]["relayFrom"]["title"], "Lead");
}

#[tokio::test]
async fn images_for_a_chat_whose_turns_node_runs_are_left_to_node() {
    let data = folder();
    let mut node = answers();
    let posted = json!({ "ok": { "turnIndex": 3, "delivery": "steered" } });
    node.insert("agent-tool-op", json!(posted.to_string()).into());
    let server = start(&data, node).await;
    let block = image_ids_block(&[IMAGE.to_owned()]);
    let images = json!([block.split('"').nth(1).unwrap()]);
    let args = json!({ "thread": "queue_b", "content": "Look", "attachments": images });
    let sent = server.send(args).await;
    assert_eq!(sent["delivery"], "steered", "{sent}");
    let asked = server.asked("agent-tool-op");
    assert_eq!(asked.len(), 1);
    assert!(asked[0].to_string().contains("chats.post"), "{}", asked[0]);
    assert_eq!(server.waiting("queue_b"), Vec::<Value>::new());
}

#[tokio::test]
async fn a_message_arrives_once_though_node_and_this_process_go_away() {
    let data = folder();
    let mut node = answers();
    node.insert("message-steer", broken());
    node.insert("queue-change", broken());
    let server = start(&data, node).await;
    let sent = server.send(json!({ "thread": "queue_b", "content": "Go on" })).await;
    assert_eq!(sent["delivery"], "queued", "the chat has it, so the agent need not say it again");
    assert_eq!(server.waiting("queue_b").len(), 1);
    drop(server);

    let server = start(&data, answers()).await;
    let mut changes = Vec::new();
    for _ in 0..500 {
        changes.extend(server.asked("queue-change"));
        if !changes.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(changes.len(), 1);
    let task = task(&changes[0]);
    let waiting = server.waiting("queue_b");
    assert_eq!(waiting.len(), 1);
    assert_eq!(task["payload"]["deferredMessage"], waiting[0]);
    server.queue("enqueue", json!([task])).await;
    drop(server);

    let server = start(&data, answers()).await;
    server.send(json!({ "thread": "queue_a", "content": "Done" })).await;
    let changes = server.asked("queue-change");
    assert!(changes.iter().all(|change| self::task(change)["processId"] == "queue_a"));
}

#[tokio::test]
async fn what_a_chat_can_not_take_is_refused() {
    let data = folder();
    let mut node = answers();
    let server = start(&data, node.clone()).await;
    let args = json!({ "thread": "queue_a", "content": "Go on", "mode": "autopilot" });
    let sent = server.send(args).await;
    assert!(sent["error"].as_str().unwrap().ends_with("must remain read-only."), "{sent}");
    let sent = server.send(json!({ "thread": "queue_x", "content": "Go on" })).await;
    assert_eq!(sent["error"], "Conversation 'queue_x' not found; no message was sent.");
    drop(server);

    node.insert("message-prepare", json!({ "refused": "The sandbox is closed" }).into());
    let server = start(&data, node).await;
    let sent = server.send(json!({ "thread": "queue_b", "content": "Go on" })).await;
    assert!(sent["error"].as_str().unwrap().ends_with("The sandbox is closed"), "{sent}");
    assert_eq!(server.waiting("queue_b"), Vec::<Value>::new());
    assert!(server.asked("message-steer").is_empty());
}

#[tokio::test]
async fn a_new_chat_is_queued_under_an_id_chosen_here() {
    let data = folder();
    let add = |body: &str| {
        let body: Value = serde_json::from_str(body).unwrap();
        let task: Value = serde_json::from_str(body["task"].as_str().unwrap()).unwrap();
        json!({ "result": { "id": task["id"] } }).to_string()
    };
    let mut node = answers();
    node.insert("queue-add", NodeAnswer::reply(add));
    let server = start(&data, node).await;
    let new = json!({ "content": "Look at it", "title": "Look", "model": "opus" });
    let sent = server.send_from("queue_b", new.clone()).await;
    let added = server.asked("queue-add");
    assert_eq!(added.len(), 1, "{sent}");
    let task: Value = serde_json::from_str(added[0]["task"].as_str().unwrap()).unwrap();
    assert_eq!(sent["thread"], format!("queue_{}", task["id"].as_str().unwrap()));
    assert_eq!(task["payload"]["prompt"], "Look at it");
    assert_eq!(task["payload"]["context"]["spawnedFromProcessId"], "queue_b");
    assert_eq!(task["payload"].get("images"), None);

    // With the images of its own chat that the agent names, all or none.
    let block = image_ids_block(&[IMAGE.to_owned()]);
    let mut shown = new.clone();
    shown["attachments"] = json!(["img_0"]);
    let refused = server.send_from("queue_b", shown.clone()).await;
    assert!(refused.to_string().contains("attachment id: img_0"), "{refused}");
    assert!(server.asked("queue-add").is_empty());
    shown["attachments"] = json!([block.split('"').nth(1).unwrap()]);
    let sent = server.send_from("queue_b", shown).await;
    let added = server.asked("queue-add");
    assert_eq!(added.len(), 1, "{sent}");
    let task: Value = serde_json::from_str(added[0]["task"].as_str().unwrap()).unwrap();
    assert_eq!(task["payload"]["images"], json!([IMAGE]), "{task}");
    drop(server);

    let mut node = answers();
    node.insert("queue-add", broken());
    let server = start(&data, node).await;
    let sent = server.send_from("queue_b", new).await;
    assert!(sent.to_string().contains("adding the chat to its queue failed"), "{sent}");
}
