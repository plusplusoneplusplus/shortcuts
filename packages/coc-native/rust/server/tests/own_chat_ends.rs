//! Stopping a chat's work on a server without Node, as far as no turn runs;
//! `rust-front-approval-cards.conformance.test.ts` of coc stops running ones.

use std::sync::Arc;

use coc_base::store_owner::StoreOwners;
use coc_native_core::store::process_ops::{get_process_head_json, insert_process_json};
use coc_server::own_answers::OwnAnswers;
use coc_server::stores::Stores;
use serde_json::{json, Value};

struct Setup {
    dir: tempfile::TempDir,
    stores: Stores,
    own: OwnAnswers,
}

/// A server whose queues start nothing by themselves.
fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap().to_owned();
    let config = dir.path().join("config.yaml").to_str().unwrap().to_owned();
    std::fs::write(&config, "{}").unwrap();
    let stores = Stores::for_owners(&StoreOwners::from_env(|_| Some("server".to_owned())).unwrap());
    stores.settings.as_ref().unwrap().open(&config, None).unwrap();
    stores.chats.as_ref().unwrap().open(&data).unwrap();
    let place = (data, config);
    let host = "127.0.0.1".to_owned();
    let own = OwnAnswers::new(
        stores.clone(),
        Arc::default(),
        place,
        host,
        dir.path(),
        Default::default(),
    );
    Setup { own: own.unwrap(), dir, stores }
}

impl Setup {
    fn chat(&self, id: &str, status: &str, waiting: Value) {
        let folder = self.dir.path().to_str().unwrap();
        let chat = json!({
            "id": id, "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": status,
            "startTime": "2026-01-01T00:00:00.000Z", "workingDirectory": folder,
            "metadata": { "type": "chat", "workspaceId": "ws" }, "pendingMessages": waiting,
        });
        let database = self.stores.chats.as_ref().unwrap().get().unwrap();
        insert_process_json(&database, &chat.to_string(), "[]").unwrap();
    }

    fn stored(&self, id: &str) -> Value {
        let database = self.stores.chats.as_ref().unwrap().get().unwrap();
        let head = get_process_head_json(&database, id, false).unwrap().unwrap();
        serde_json::from_str(&head).unwrap()
    }

    /// Queue a turn of `chat`; its task.
    async fn queue(&self, chat: &str) -> String {
        let folder = self.dir.path().to_str().unwrap();
        let task = json!({
            "type": "chat", "priority": "normal", "config": {}, "processId": chat,
            "payload": { "kind": "chat", "mode": "ask", "prompt": "Hi", "processId": chat, "workingDirectory": folder },
        });
        let queued = self.ask("queue-add", json!({ "task": task.to_string() })).await;
        queued["id"].as_str().unwrap_or_else(|| panic!("{queued}")).to_owned()
    }

    /// The status of `task`.
    fn task(&self, task: &str) -> Option<String> {
        let queues = self.stores.queue.as_ref().unwrap();
        let status = |queue: coc_server::task_queues::RepoQueue| {
            queue.tasks.task(task).map(|task| task.prop("status").js_string())
        };
        queues.read(None, status).into_iter().flatten().next()
    }

    async fn ask(&self, name: &str, body: Value) -> Value {
        self.own.answer(name, &body).await.expect("answered without Node").unwrap()
    }

    async fn act(&self, chat: &str, act: &str, args: Value) -> Value {
        self.ask("chat-act", json!({ "chatId": chat, "act": act, "args": args })).await
    }
}

fn message(id: &str, content: &str, more: Value) -> Value {
    let mut message =
        json!({ "id": id, "content": content, "createdAt": "2026-01-01T00:00:00.000Z" });
    message.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    message
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_gives_back_what_the_person_sent_and_keeps_the_rest() {
    let server = setup();
    let ours = [
        message("result", "A thread is done", json!({ "relayRequestId": "r" })),
        message("cron", "Look", json!({ "context": { "source": "cron" } })),
        message("other", "Hey", json!({ "relayFrom": { "chatId": "c" } })),
    ];
    let mut waiting = ours.to_vec();
    waiting.insert(0, message("one", "wrapped: first", json!({ "displayContent": " first " })));
    waiting.push(message("two", "second", json!({ "context": { "files": ["a"] } })));
    waiting.push(message("blank", " ", json!({})));
    server.chat("queue_a", "running", json!(waiting));
    server.chat("queue_b", "running", json!([]));
    let (first, second) = (server.queue("queue_a").await, server.queue("queue_a").await);
    let others = server.queue("queue_b").await;

    let done = server.act("queue_a", "stop", Value::Null).await;
    assert_eq!(done, json!({ "done": { "restoredMessages": ["first", "second"] } }));
    let chat = server.stored("queue_a");
    assert_eq!(chat["status"], "cancelled");
    assert!(chat["endTime"].is_string());
    let left: Vec<&Value> =
        chat["pendingMessages"].as_array().unwrap().iter().map(|m| &m["id"]).collect();
    assert_eq!(left, ["result", "cron", "other"]);
    for task in [&first, &second] {
        assert_eq!(server.task(task).as_deref(), Some("cancelled"));
    }
    assert_eq!(server.task(&others).as_deref(), Some("queued"));
    assert_eq!(server.stored("queue_b")["status"], "running");

    // Nothing is left to stop: what CoC has for the chat is not work of now.
    let again = server.act("queue_a", "stop", Value::Null).await;
    assert_eq!(
        again["refused"],
        json!({ "status": 409, "code": "CONFLICT", "message": "Process is already in terminal state: cancelled" })
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_finished_chat_keeps_its_status_when_what_waits_is_stopped() {
    let server = setup();
    server.chat("queue_a", "completed", json!([]));
    let task = server.queue("queue_a").await;
    assert_eq!(server.act("queue_a", "stop", Value::Null).await, json!({ "done": {} }));
    assert_eq!(server.task(&task).as_deref(), Some("cancelled"));
    assert_eq!(server.stored("queue_a")["status"], "completed");
    let none = server.act("queue_none", "stop", Value::Null).await;
    assert_eq!(none["refused"]["status"], 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn work_that_must_not_be_stopped_goes_on() {
    let server = setup();
    let queues = server.stores.queue.as_ref().unwrap();
    for (chat, kind, config) in
        [("queue_a", "compact", json!({})), ("queue_b", "chat", json!({ "cancelRunning": false }))]
    {
        server.chat(chat, "running", json!([message("m", "wait", json!({}))]));
        let folder = server.dir.path().to_str().unwrap();
        let task = json!({
            "type": "chat", "priority": "normal", "config": config, "processId": chat,
            "payload": { "kind": kind, "processId": chat, "workingDirectory": folder },
        });
        let queued = server.ask("queue-add", json!({ "task": task.to_string() })).await;
        let task = queued["id"].as_str().unwrap();
        let queue = queues.read(None, |queue| queue.id)[0];
        // Only a start that knows the queue as it is counts.
        let mut seen = 0;
        while server.task(task).as_deref() != Some("running") {
            let start = json!({ "queue": queue, "seen": seen, "item": task });
            server.ask("queue-start", start).await;
            seen += 1;
            assert!(seen < 100, "the task does not start");
        }
        let refused = server.act(chat, "stop", Value::Null).await;
        assert_eq!(refused["refused"]["status"], 409, "{refused}");
        assert_eq!(server.task(task).as_deref(), Some("running"));
        let stored = server.stored(chat);
        assert_eq!(stored["status"], "running");
        assert_eq!(stored["pendingMessages"].as_array().unwrap().len(), 1);
    }

    let missing = server.act("queue_x", "force-fail", json!({ "task": "x" })).await;
    let message = "Task not found or not running";
    assert_eq!(missing, json!({ "refused": { "status": 404, "message": message } }));
    let failed = server.act("", "force-fail-running", json!({ "reason": " Lost " })).await;
    assert_eq!(failed, json!({ "done": 2 }));
    for chat in ["queue_a", "queue_b"] {
        let stored = server.stored(chat);
        assert_eq!((&stored["status"], &stored["error"]), (&json!("failed"), &json!("Lost")));
    }
}
