//! Messages of the server's own that this process puts into a chat: what the
//! chat and the queue get, and that a message arrives once whatever a restart
//! cuts off.

mod common;

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use coc_native_core::processes::waiting_message::{Kind, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::sqlite::Database;
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use coc_native_core::store::process_ops::{
    edit_pending_messages, get_process_json, insert_process_json, PendingMessageEdit,
};
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_delivery::{ChatDelivery, Delivered, Message};
use coc_server::chat_timers::ChatTimers;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use coc_server::thread_results::ThreadResults;
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};

const MINUTE: f64 = 60_000.0;
const CHAT: &str = "queue_a";

struct Server {
    front: Front,
    delivery: ChatDelivery,
    database: Database,
    changes: AtomicU64,
    got: Mutex<Vec<(String, String)>>,
}

fn iso(ms: f64) -> String {
    iso_from_ms(ms).unwrap()
}

/// The answers of a Node that takes every task, or whose queue is broken.
fn answers(takes: bool) -> Answers {
    let broken = |_: &str| {
        json!({ "error": { "code": "internal", "message": "the queue is broken" } }).to_string()
    };
    let context = json!({ "queue": 1, "global": {}, "commands": [], "botControl": false });
    Answers::from([
        ("chat-timers-on", json!(true).into()),
        ("queue-context", context.into()),
        (
            "queue-change",
            if takes { json!({ "results": ["id"] }).into() } else { NodeAnswer::reply(broken) },
        ),
    ])
}

/// A server on the database in `data`; one more is a restart.
async fn start(data: &tempfile::TempDir, answers: Answers) -> Server {
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    cron::ensure_crons_table(&database).unwrap();
    cron::ensure_wakeups_table(&database).unwrap();
    let queue = TaskQueues::new(chats.clone());
    let delivery = ChatDelivery::new(chats.clone(), queue.clone());
    let timers = ChatTimers::new(chats.clone(), Some(delivery.clone()));
    let stores = Stores {
        queue: Some(queue),
        thread_results: Some(ThreadResults::new(chats.clone(), delivery.clone())),
        chat_delivery: Some(delivery.clone()),
        chat_timers: Some(timers),
        chats: Some(chats),
        ..Stores::default()
    };
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    let server =
        Server { front, delivery, database, changes: AtomicU64::default(), got: Mutex::default() };
    server.queue("open", json!([100])).await;
    server
}

/// A data folder with a finished chat, and what `rows` puts there.
fn folder(rows: impl FnOnce(&Database)) -> tempfile::TempDir {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    let chat = json!({
        "id": CHAT, "type": "chat", "status": "completed", "promptPreview": "",
        "startTime": iso(now_ms()), "workingDirectory": "/repo",
        "metadata": { "type": "chat", "workspaceId": "ws", "mode": "autopilot", "provider": "codex" },
    });
    insert_process_json(&database, &chat.to_string(), "[]").unwrap();
    cron::ensure_crons_table(&database).unwrap();
    cron::ensure_wakeups_table(&database).unwrap();
    rows(&database);
    data
}

fn wakeup() -> WakeupRecord {
    WakeupRecord {
        id: "w".to_owned(),
        process_id: CHAT.to_owned(),
        prompt: "Go on".to_owned(),
        model: None,
        status: "pending".to_owned(),
        created_at: iso(now_ms()),
        fires_at: iso(now_ms() - MINUTE),
        fired_at: None,
        failure_reason: None,
        workspace_id: Some("ws".to_owned()),
    }
}

fn due_cron() -> CronRecord {
    CronRecord {
        id: "c".to_owned(),
        process_id: CHAT.to_owned(),
        description: "Look".to_owned(),
        interval_ms: MINUTE,
        status: "active".to_owned(),
        created_at: iso(now_ms()),
        last_tick_at: None,
        next_tick_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
        tick_count: 0.0,
        consecutive_failures: 0.0,
        expires_at: iso(now_ms() + 60.0 * MINUTE),
        paused_reason: None,
        prompt: "Check".to_owned(),
        model: Some("m".to_owned()),
        workspace_id: Some("ws".to_owned()),
    }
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

    /// The tasks Node was asked to queue.
    fn asked(&self) -> Vec<Value> {
        let mut got = self.got.lock().unwrap();
        got.extend(self.front.node_got());
        let changes = got.iter().filter(|(path, _)| path.ends_with("queue-change"));
        let task = |(_, body): &(String, String)| {
            let body: Value = serde_json::from_str(body).unwrap();
            assert_eq!(body["op"], "enqueue");
            let args: Value = serde_json::from_str(body["args"].as_str().unwrap()).unwrap();
            args[0].clone()
        };
        changes.map(task).collect()
    }

    fn waiting(&self) -> Vec<Value> {
        let chat = get_process_json(&self.database, CHAT).unwrap().unwrap();
        let chat: Value = serde_json::from_str(&chat).unwrap();
        chat["pendingMessages"].as_array().cloned().unwrap_or_default()
    }

    fn wakeup(&self) -> WakeupRecord {
        cron::get_wakeup(&self.database, "w").unwrap().unwrap()
    }

    async fn until(&self, what: &str, ok: impl Fn() -> bool) {
        for _ in 0..500 {
            if ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never happened: {what}; Node got {:?}", self.got.lock().unwrap());
    }

    /// The task Node was asked for.
    async fn asked_for_one(&self) -> Value {
        self.until("a task", || !self.asked().is_empty()).await;
        self.settle().await;
        let mut asked = self.asked();
        // This Node stores no task, so the sender and the start both ask for it.
        asked.dedup_by_key(|task| task["id"].clone());
        assert_eq!(asked.len(), 1, "{asked:?}");
        asked.remove(0)
    }

    /// Long enough for a second message to show.
    async fn settle(&self) {
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

#[tokio::test]
async fn a_due_cron_waits_in_its_chat_and_gets_a_task() {
    let data = folder(|database| cron::insert_cron(database, &due_cron()).unwrap());
    let server = start(&data, answers(true)).await;
    let task = server.asked_for_one().await;
    let receipt = "cron:c:0:2026-01-01T00:00:00.000Z";
    let waiting = server.waiting();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0]["id"], receipt);
    assert_eq!(waiting[0]["content"], "Check");
    assert_eq!(waiting[0]["context"], json!({ "source": "cron", "cronId": "c" }));
    assert_eq!(task["id"], format!("pending-{CHAT}-{receipt}"));
    assert_eq!((&task["repoId"], &task["displayName"]), (&json!("ws"), &json!("[Cron] Look")));
    let payload = &task["payload"];
    assert_eq!(payload["deferredMessage"], waiting[0]);
    assert_eq!(
        [&payload["mode"], &payload["provider"], &payload["model"], &payload["workingDirectory"]],
        ["autopilot", "codex", "m", "/repo"]
    );

    server.queue("enqueue", json!([task])).await;
    server.queue("markStarted", json!([task["id"]])).await;
    // Node says so too, for the timers whose messages it sends.
    server.front.store("chat_timers/cron_done", json!({ "id": "c", "success": false })).await;
    server.queue("markCompleted", json!([task["id"]])).await;
    let row = || cron::get_cron(&server.database, "c").unwrap().unwrap();
    server.until("the tick is over", || row().tick_count == 1.0).await;
    assert_eq!(row().consecutive_failures, 0.0);
    assert_ne!(row().next_tick_at.as_deref(), Some("2026-01-01T00:00:00.000Z"));
}

#[tokio::test]
async fn a_message_arrives_once_whatever_a_restart_cuts_off() {
    let data = folder(|database| cron::insert_wakeup(database, &wakeup()).unwrap());
    // It is in the chat, and then the queue breaks.
    let first = start(&data, answers(false)).await;
    first.until("the message", || first.waiting().len() == 1).await;
    first.asked_for_one().await;
    assert_eq!(first.wakeup().status, "pending");

    // The next start queues the one that waits.
    let second = start(&data, answers(true)).await;
    let task = second.asked_for_one().await;
    assert_eq!(second.waiting().len(), 1);
    assert_eq!(task["payload"]["deferredMessage"], second.waiting()[0]);
    second.queue("enqueue", json!([task])).await;

    // The next one finds it queued, and follows it to its end.
    let third = start(&data, answers(true)).await;
    third.settle().await;
    assert_eq!(third.asked(), Vec::<Value>::new());
    assert_eq!((third.waiting().len(), third.wakeup().status.as_str()), (1, "pending"));

    // It fails while this one is down.
    third
        .database
        .exec("UPDATE queue_tasks SET status = 'failed', started_at = 1, error = 'no model'")
        .unwrap();
    let last = start(&data, answers(true)).await;
    last.until("the end", || last.wakeup().status == "failed").await;
    assert_eq!(last.wakeup().failure_reason.as_deref(), Some("no model"));
    last.settle().await;
    assert_eq!(last.asked(), Vec::<Value>::new());
}

#[tokio::test]
async fn a_message_someone_took_back_stays_away() {
    let data = folder(|database| cron::insert_wakeup(database, &wakeup()).unwrap());
    let first = start(&data, answers(false)).await;
    first.until("the message", || first.waiting().len() == 1).await;
    first
        .database
        .exec("UPDATE processes SET metadata = json_remove(metadata, '$.__pendingMessages')")
        .unwrap();
    let second = start(&data, answers(true)).await;
    second.until("the end", || second.wakeup().status == "failed").await;
    assert_eq!(second.wakeup().failure_reason.as_deref(), Some("Follow-up cancelled"));
    assert_eq!((second.waiting().len(), second.asked().len()), (0, 0));
}

#[tokio::test]
async fn earlier_messages_of_the_chat_go_first() {
    let data = folder(|database| {
        cron::insert_wakeup(database, &wakeup()).unwrap();
        let waits = json!([{ "id": "m", "content": "First", "createdAt": "now" }]);
        let set = format!(
            "UPDATE processes SET metadata = json_set(metadata, '$.__pendingMessages', json('{waits}'))"
        );
        database.exec(&set).unwrap();
    });
    let server = start(&data, answers(true)).await;
    server.until("both tasks", || server.asked().len() == 2).await;
    let ids: Vec<_> = server.asked().iter().map(|task| task["id"].clone()).collect();
    assert_eq!(ids, [format!("pending-{CHAT}-m"), format!("pending-{CHAT}-wakeup:w")]);
}

#[tokio::test]
async fn a_wakeup_of_a_chat_that_is_gone_fails() {
    let row = WakeupRecord { process_id: "gone".to_owned(), ..wakeup() };
    let data = folder(|database| cron::insert_wakeup(database, &row).unwrap());
    let server = start(&data, answers(true)).await;
    server.until("the end", || server.wakeup().status == "failed").await;
    let why = "Process not found: gone";
    assert_eq!(server.wakeup().failure_reason.as_deref(), Some(why));
}

fn fix<'a>(receipt: &'a str) -> Message<'a> {
    let source = Js::parse(r#"{"source":"trigger","triggerId":"t"}"#).unwrap();
    let note = Note { receipt, text: "Fix it", model: None, source, kind: Kind::Fix };
    Message { chat: CHAT, note, name: None }
}

impl Server {
    fn set(&self, field: &str, value: &str) {
        let set = format!("UPDATE processes SET {field} = '{value}'");
        self.database.exec(&set).unwrap();
    }

    fn turns(&self) -> Vec<Value> {
        let chat = get_process_json(&self.database, CHAT).unwrap().unwrap();
        let chat: Value = serde_json::from_str(&chat).unwrap();
        chat["conversationTurns"].as_array().cloned().unwrap_or_default()
    }
}

#[tokio::test]
async fn a_fix_is_handed_over_once_and_not_to_a_stopped_chat() {
    let data = folder(|_| {});
    let server = start(&data, answers(true)).await;
    let (delivery, node) = (&server.delivery, &server.front.node);
    server.set("status", "cancelled");
    let refused = delivery.hand_over(node, &fix("r")).await.unwrap();
    assert_eq!(refused, Err("Review parent has been stopped".to_owned()));
    assert_eq!((server.waiting().len(), server.asked().len()), (0, 0));

    server.set("status", "completed");
    assert_eq!(delivery.hand_over(node, &fix("r")).await.unwrap(), Ok(()));
    let task = server.asked_for_one().await;
    assert_eq!(
        (&task["priority"], &task["payload"]["mode"]),
        (&json!("high"), &json!("autopilot"))
    );
    assert_eq!(task["config"], json!({ "respectQueueBarriers": true }));
    server.queue("enqueue", json!([task])).await;
    assert_eq!(delivery.hand_over(node, &fix("r")).await.unwrap(), Ok(()));
    assert_eq!((server.waiting().len(), server.asked().len()), (1, 1));

    // One stopped with a fix still waiting stays stopped.
    server.database.exec("DELETE FROM queue_tasks").unwrap();
    server.set("status", "cancelled");
    assert_eq!(delivery.hand_over(node, &fix("r")).await.unwrap(), Ok(()));
    assert_eq!(server.asked().len(), 1);
}

#[tokio::test]
async fn a_fix_node_sent_before_is_not_sent_again() {
    let waits =
        json!([{ "id": "r", "relayRequestId": "r", "content": "Fix it", "createdAt": "now" }]);
    let data = folder(|database| {
        let set = format!(
            "UPDATE processes SET metadata = json_set(metadata, '$.__pendingMessages', json('{waits}'))"
        );
        database.exec(&set).unwrap();
    });
    let server = start(&data, answers(true)).await;
    assert_eq!(server.delivery.hand_over(&server.front.node, &fix("r")).await.unwrap(), Ok(()));
    assert_eq!((json!(server.waiting()), server.asked().len()), (waits, 1));
}

#[tokio::test]
async fn a_line_of_the_servers_own_is_added_once_to_a_quiet_chat() {
    let data = folder(|_| {});
    let server = start(&data, answers(true)).await;
    let (delivery, node) = (&server.delivery, &server.front.node);
    let post = || async { delivery.post(node, CHAT, "n", "I gave up").await };
    server.set("status", "running");
    assert_eq!(post().await, Ok(false));
    server.set("status", "completed");
    let task = json!({ "id": "t", "processId": CHAT, "type": "chat", "priority": "normal", "payload": { "kind": "chat" }, "config": {}, "repoId": "ws" });
    server.queue("enqueue", json!([task])).await;
    assert_eq!(post().await, Ok(false));
    server.database.exec("DELETE FROM queue_tasks").unwrap();

    assert_eq!((post().await, post().await), (Ok(true), Ok(true)));
    let turns = server.turns();
    assert_eq!(turns.len(), 1);
    assert_eq!(
        (&turns[0]["role"], &turns[0]["content"]),
        (&json!("assistant"), &json!("I gave up"))
    );
    assert_eq!(
        (&turns[0]["displayOnly"], &turns[0]["relayRequestId"]),
        (&json!(true), &json!("n"))
    );
    assert_eq!(server.asked().len(), 0);
    let gone = delivery.post(node, "gone", "n", "I gave up").await;
    assert_eq!(gone, Err("Process not found: gone".to_owned()));
}

/// A finished run of the thread `id`, as Node offers it to the chat; what became of it.
async fn offer(server: &Server, id: &str, batching: bool) -> Value {
    let report = json!({
        "projectId": "ws", "parentProcessId": CHAT, "key": "run:completed:1", "outcome": "completed",
        "summary": "Fixed it.", "serverIdentity": "far",
        "link": { "id": id, "projectId": "ws", "title": id, "workspaceId": "sandbox", "processId": "queue_t" },
    });
    let body = json!({ "report": report.to_string(), "settings": settings(batching).to_string() });
    server.front.store("chat_delivery/thread-result", body).await
}

fn settings(enabled: bool) -> Value {
    json!({
        "batching": { "enabled": enabled, "windowMs": 30_000, "maxWaitMs": 180_000, "quietMs": 0 },
        "running": [],
    })
}

async fn end_round(server: &Server) {
    let body = json!({ "settings": settings(true).to_string() });
    let answer = server.front.store("chat_delivery/thread-results-end", body).await;
    assert_eq!(answer, json!({ "result": null }));
}

fn result(state: &str) -> Value {
    json!({ "result": { "state": state } })
}

#[tokio::test]
async fn a_threads_result_becomes_one_message() {
    let data = folder(|_| {});
    let server = start(&data, answers(true)).await;
    assert_eq!(offer(&server, "a", false).await, result("reported"));
    let task = server.asked_for_one().await;
    server.queue("enqueue", json!([task])).await;
    assert_eq!(offer(&server, "a", false).await, result("reported"));
    assert_eq!(server.asked().len(), 1);
    let waiting = server.waiting();
    assert_eq!(waiting.len(), 1);
    let receipt = waiting[0]["relayRequestId"].as_str().unwrap();
    assert!(receipt.starts_with("thread-report-"), "{receipt}");
    assert!(waiting[0]["content"].as_str().unwrap().contains("Fixed it."));
    assert_eq!(task["payload"]["relayRequestId"], receipt);
}

#[tokio::test]
async fn results_of_several_threads_go_together() {
    let data = folder(|_| {});
    let server = start(&data, answers(true)).await;
    for id in ["a", "b"] {
        assert_eq!(offer(&server, id, true).await["result"]["state"], "wait");
    }
    assert_eq!(server.waiting().len(), 0);
    end_round(&server).await;
    assert_eq!(server.waiting().len(), 1);
    server.asked_for_one().await;
    // The chat has them, also for a server that did not send them.
    let next = start(&data, answers(true)).await;
    for server in [&server, &next] {
        for id in ["a", "b"] {
            assert_eq!(offer(server, id, true).await, result("reported"));
        }
        end_round(server).await;
    }
    assert_eq!(next.waiting().len(), 1);
}

#[tokio::test]
async fn a_result_a_restart_left_without_a_task_gets_one() {
    let data = folder(|_| {});
    let first = start(&data, answers(false)).await;
    assert_eq!(offer(&first, "a", true).await["result"]["state"], "wait");
    let body = json!({ "settings": settings(true).to_string() });
    let answer = first.front.store("chat_delivery/thread-results-end", body).await;
    assert_eq!(answer["error"]["code"], "internal");
    assert_eq!(first.waiting().len(), 1);
    let second = start(&data, answers(true)).await;
    assert_eq!(offer(&second, "a", true).await, result("reported"));
    second.asked_for_one().await;
    assert_eq!(second.waiting().len(), 1);
}

#[tokio::test]
async fn a_result_joins_a_turn_about_results() {
    for taken in [true, false] {
        let data = folder(|_| {});
        let mut node = answers(true);
        node.insert("message-steer", json!(taken).into());
        let server = start(&data, node).await;
        assert_eq!(offer(&server, "a", false).await, result("reported"));
        let task = server.asked_for_one().await;
        server.queue("enqueue", json!([task])).await;
        server.queue("markStarted", json!([task["id"]])).await;
        assert_eq!(offer(&server, "b", true).await, result("reported"));
        let got = server.got.lock().unwrap().clone();
        let got: Vec<_> = got.into_iter().chain(server.front.node_got()).collect();
        let steers = got.iter().filter(|(path, _)| path.ends_with("message-steer"));
        assert_eq!(steers.count(), 1);
        // One no turn takes waits like any other.
        assert_eq!(server.waiting().len(), if taken { 1 } else { 2 });
    }
}

#[tokio::test]
async fn a_stopped_chat_only_shows_the_result() {
    let stop = "UPDATE processes SET status = 'cancelled'";
    let data = folder(|database| database.exec(stop).unwrap());
    let server = start(&data, answers(true)).await;
    for _ in 0..2 {
        assert_eq!(offer(&server, "a", true).await, result("reported"));
    }
    let chat = get_process_json(&server.database, CHAT).unwrap().unwrap();
    let chat: Value = serde_json::from_str(&chat).unwrap();
    let turns = chat["conversationTurns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["displayOnly"], true);
    assert_eq!((server.waiting().len(), server.asked().len()), (0, 0));
}

#[tokio::test]
async fn a_message_whose_task_was_cut_off_gets_it_again() {
    for (stopped, kept) in [(false, false), (true, false), (false, true)] {
        let data = folder(|_| {});
        let first = start(&data, answers(true)).await;
        let node = &first.front.node;
        let kind = Kind::Chat { mode: None, effort: None };
        let said = Message { note: Note { kind, ..fix("said").note }, ..fix("said") };
        first.delivery.accept(node, &said).await.unwrap().unwrap();
        first.delivery.hand_over(node, &fix("fix")).await.unwrap().unwrap();
        assert_eq!(first.waiting().len(), 2);
        if stopped {
            first.set("status", "cancelled");
        }
        // Their tasks had started, so Node's start removed them, or kept them
        // as failed for a request that is still open.
        if kept {
            for task in first.asked() {
                first.queue("enqueue", json!([task])).await;
            }
            let cut = "UPDATE queue_tasks SET status = 'failed', started_at = 1, \
                       error = 'Task interrupted by server restart'";
            first.database.exec(cut).unwrap();
        }
        drop(first);

        let second = start(&data, answers(true)).await;
        second.until("the tasks", || !second.asked().is_empty()).await;
        second.settle().await;
        let ids: BTreeSet<_> =
            second.asked().iter().map(|task| task["id"].as_str().unwrap().to_owned()).collect();
        // Only what a chat said goes on with a stopped chat.
        let left: &[&str] = if stopped { &["said"] } else { &["fix", "said"] };
        assert_eq!(ids, left.iter().map(|id| format!("pending-{CHAT}-{id}")).collect());
        assert_eq!(second.waiting().len(), 2);
    }
}

/// A message of a project on another server, as Node takes it from the channel.
async fn receive(server: &Server, workspace: &str, receipt: &str) -> Value {
    let body = json!({
        "workspaceId": workspace, "chatId": CHAT, "receipt": receipt, "content": "Is it green?",
    });
    server.front.store("chat_delivery/receive", body).await
}

fn received() -> Value {
    json!({ "result": { "refused": null } })
}

/// As `answers`, with whether a running turn takes messages.
fn steers(taken: bool, takes: bool) -> Answers {
    let mut node = answers(takes);
    node.insert("message-steer", json!(taken).into());
    node
}

#[tokio::test]
async fn a_message_of_another_server_arrives_once_whatever_a_restart_cuts_off() {
    let data = folder(|_| {});
    // It is in the chat, but Node goes away before its task and before the answer.
    let first = start(&data, steers(false, false)).await;
    assert_eq!(receive(&first, "ws", "peer:a:1").await, received());
    assert_eq!(first.waiting().len(), 1);
    let shown = first.waiting()[0]["displayContent"].as_str().unwrap().to_owned();
    assert!(shown.ends_with("Is it green?"), "{shown}");
    drop(first);

    let second = start(&data, steers(false, true)).await;
    let task = second.asked_for_one().await;
    assert_eq!(task["payload"]["relayRequestId"], "peer:a:1");
    assert_eq!(task["config"], json!({ "respectQueueBarriers": true }));
    second.queue("enqueue", json!([task])).await;
    assert_eq!(receive(&second, "ws", "peer:a:1").await, received());
    // The chat takes no new ones now, but has this one.
    second.database.exec("UPDATE processes SET archived = 1").unwrap();
    assert_eq!(receive(&second, "ws", "peer:a:1").await, received());
    second.settle().await;
    assert_eq!((second.waiting().len(), second.asked().len()), (1, 1));
}

#[tokio::test]
async fn a_message_of_another_server_joins_a_running_turn() {
    let data = folder(|_| {});
    let server = start(&data, steers(true, true)).await;
    assert_eq!(receive(&server, "ws", "peer:a:1").await, received());
    server.settle().await;
    assert_eq!((server.waiting().len(), server.asked().len()), (0, 0));
}

#[tokio::test]
async fn a_chat_that_cannot_take_a_message_of_another_server_says_why() {
    let data = folder(|_| {});
    let server = start(&data, steers(true, true)).await;
    let refused = |why: &str| json!({ "result": { "refused": why } });
    let elsewhere = receive(&server, "other", "peer:a:1").await;
    assert_eq!(elsewhere, refused("Remote follow-up owner is unavailable"));
    server.set("status", "cancelled");
    let stopped = receive(&server, "ws", "peer:a:1").await;
    assert_eq!(stopped, refused("Remote follow-up target is unavailable or changed"));
    server.set("sdk_session_id", "s");
    assert_eq!(receive(&server, "ws", "peer:a:1").await, received());

    // Without an answer about the running turn, it is received again later.
    let unsure = start(&data, answers(true)).await;
    assert_eq!(receive(&unsure, "ws", "peer:a:2").await["error"]["code"], "internal");
    assert_eq!(unsure.waiting().len(), 0);
}

/// What a person sends, as `SendMessage` prepares it.
fn typed(text: &str, provider: &str) -> Js {
    let input = json!({
        "content": text, "displayContent": format!("shown {text}"), "mode": "ask",
        "deliveryMode": "enqueue", "provider": provider, "optimisticId": "o",
        "contentWithContext": format!("{text} and its file"),
        "metadataUpdate": { "type": "chat", "mode": "old", "chatStyle": "terse" },
    });
    Js::parse(&input.to_string()).unwrap()
}

impl Server {
    async fn deliver(&self, key: &str, input: &Js) -> Delivered {
        self.delivery.deliver(&self.front.node, CHAT, key, input).await.unwrap()
    }

    fn chat(&self) -> Value {
        let chat = get_process_json(&self.database, CHAT).unwrap().unwrap();
        serde_json::from_str(&chat).unwrap()
    }
}

fn taken(turn: i64) -> Delivered {
    Delivered::Taken(Js::obj(vec![
        ("processId", Js::str(CHAT)),
        ("turnIndex", Js::Num(turn as f64)),
        ("delivery", Js::str("queued")),
    ]))
}

#[tokio::test]
async fn what_a_person_sends_is_the_next_turn_at_once() {
    let data = folder(|_| {});
    let server = start(&data, answers(true)).await;
    let input = typed("Hi", "codex");
    assert_eq!(server.deliver("key", &input).await, taken(0));
    // The same again, and after a restart.
    assert_eq!(server.deliver("key", &input).await, taken(0));
    let task = server.asked_for_one().await;
    assert_eq!(task["payload"]["prompt"], "Hi and its file");
    assert_eq!(task["payload"]["deferredMessage"]["content"], "Hi");
    let chat = server.chat();
    assert_eq!(chat["status"], "running");
    assert_eq!(chat["metadata"]["chatStyle"], "terse");
    assert_eq!(chat["metadata"]["mode"], "autopilot", "only the message's own changes");
    assert_eq!(chat["pendingMessages"].as_array().map_or(0, Vec::len), 0);
    let turns = chat["conversationTurns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!((&turns[0]["role"], &turns[0]["content"]), (&json!("user"), &json!("shown Hi")));
    let receipt = format!("pending:{}", task["payload"]["deferredMessage"]["id"].as_str().unwrap());
    assert_eq!(turns[0]["relayRequestId"], receipt);

    assert_eq!((&task["id"], &task["payload"]["historyCutoffTurnIndex"]), (&json!("a"), &json!(0)));

    server.queue("enqueue", json!([task])).await;
    let again = start(&data, answers(true)).await;
    assert_eq!(again.deliver("key", &input).await, taken(0));
    again.settle().await;
    assert_eq!(again.asked(), Vec::<Value>::new());
}

#[tokio::test]
async fn a_message_that_only_got_its_task_becomes_the_turn_at_the_next_start() {
    let data = folder(|_| {});
    let input = typed("Hi", "codex");
    let server = start(&data, answers(true)).await;
    assert_eq!(server.deliver("key", &input).await, taken(0));
    let task = server.asked_for_one().await;
    server.queue("enqueue", json!([task])).await;
    // As if the server had gone away before it made the message the turn.
    server.database.exec("DELETE FROM conversation_turns").unwrap();
    server.set("status", "completed");
    let waits = task["payload"]["deferredMessage"].to_string();
    edit_pending_messages(&server.database, CHAT, PendingMessageEdit::Append(&waits)).unwrap();

    let again = start(&data, answers(true)).await;
    again.until("the turn", || again.waiting().is_empty()).await;
    assert_eq!(again.deliver("key", &input).await, taken(0));
    again.settle().await;
    assert_eq!(again.asked(), Vec::<Value>::new());
}

#[tokio::test]
async fn what_a_person_sends_waits_for_a_broken_queue() {
    let data = folder(|_| {});
    let input = typed("Hi", "codex");
    let first = start(&data, answers(false)).await;
    assert_eq!(first.deliver("key", &input).await, taken(-1));
    assert_eq!(first.waiting().len(), 1);
    // The client can't tell and sends it again to the next server.
    let second = start(&data, answers(true)).await;
    assert_eq!(second.deliver("key", &input).await, taken(-1));
    let task = second.asked_for_one().await;
    assert_eq!(second.waiting().len(), 1);
    assert_eq!(task["payload"]["deferredMessage"], second.waiting()[0]);
}

#[tokio::test]
async fn what_a_person_sends_waits_behind_other_work() {
    let data = folder(|_| {});
    let server = start(&data, answers(true)).await;
    let task = json!({ "id": "t", "type": "chat", "processId": CHAT, "repoId": "ws",
        "priority": "normal", "payload": { "kind": "chat" }, "config": {} });
    server.queue("enqueue", json!([task])).await;
    let refused = server.deliver("", &typed("Other", "claude")).await;
    assert!(matches!(refused, Delivered::Refused(409, "PROVIDER_SWITCH_REQUIRES_IDLE", _)));
    assert_eq!(server.deliver("key", &typed("Hi", "codex")).await, taken(-1));
    assert_eq!(server.waiting().len(), 1);
    // The end of the task that waits gives it its turn.
    server.settle().await;
    assert_eq!(server.asked(), Vec::<Value>::new());

    server.queue("markStarted", json!(["t"])).await;
    assert!(matches!(server.deliver("", &typed("Now", "codex")).await, Delivered::Runs(_)));
    // Also while a turn runs, the same message is known.
    assert_eq!(server.deliver("key", &typed("Hi", "codex")).await, taken(-1));
    assert_eq!(server.waiting().len(), 1);
}
