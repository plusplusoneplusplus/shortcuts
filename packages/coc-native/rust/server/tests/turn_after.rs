//! What follows a chat turn that ran here (`turn_after.rs`): the compaction,
//! the messages that waited, the plan file and the cron or pull request watch
//! that sent the message, the chat's title and binding the pull requests it
//! opened, against a real chat database and queue and a fake
//! Node that records the queue changes it is asked for.

mod common;

use coc_native_core::sqlite::Database;
use coc_native_core::store::cron::{self, CronRecord};
use coc_native_core::store::process_ops::{
    edit_pending_messages, get_process_json, insert_process_json, PendingMessageEdit,
};
use coc_native_core::store::trigger::{self, TriggerRecord};
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_delivery::ChatDelivery;
use coc_server::chat_runner::Providers;
use coc_server::chat_timers::ChatTimers;
use coc_server::chat_turns::{Links, Prepared, Provider, Reply};
use coc_server::one_shot::{Question, Reply as Answer};
use coc_server::pr_watches::PrWatches;
use coc_server::rpc::Upstream;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::task_queues::TaskQueues;
use coc_server::turn_after::{Ended, Naming, TurnAfter};
use coc_server::turns::Turn;
use common::queue::Queue;
use common::{node_answering, NodeAnswer, Seen};
use serde_json::{json, Value};

const CHAT: &str = "queue_a";
const MINUTE: f64 = 60_000.0;

struct Setup {
    after: TurnAfter,
    node: Upstream,
    seen: Seen,
    queue: Queue,
    database: Database,
    _data: tempfile::TempDir,
}

fn iso(ms: f64) -> String {
    coc_native_core::schedules::iso_from_ms(ms).unwrap()
}

/// A chat with `fields` over a finished codex chat, and `turns`.
async fn start(fields: Value, turns: Value) -> Setup {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    cron::ensure_crons_table(&database).unwrap();
    cron::ensure_wakeups_table(&database).unwrap();
    trigger::ensure_table(&database).unwrap();
    let mut chat = json!({
        "id": CHAT, "type": "chat", "status": "completed", "promptPreview": "",
        "startTime": iso(now_ms()), "workingDirectory": "/repo", "sdkSessionId": "s1",
        "metadata": { "type": "chat", "workspaceId": "w1", "mode": "autopilot", "provider": "codex" },
    });
    for (key, value) in fields.as_object().unwrap() {
        chat[key] = value.clone();
    }
    insert_process_json(&database, &chat.to_string(), &turns.to_string()).unwrap();
    let queues = TaskQueues::new(chats.clone());
    let queue = Queue::new(&queues);
    queue.change("open", json!([100])).await;
    let (node, seen) = node_answering([("queue-change", taking(&queue))]).await;
    let delivery = ChatDelivery::new(chats.clone(), queues.clone());
    // Without chat delivery the timers follow a cron's turn themselves.
    let timers = ChatTimers::new(chats.clone(), None);
    let watches = PrWatches::new(chats.clone(), None);
    let after = TurnAfter::new(chats, queues, &delivery, timers, watches);
    Setup { after, node, seen, queue, database, _data: data }
}

fn task(payload: &Value) -> Turn {
    Turn {
        queue: 1,
        task_id: "t1".into(),
        attempt: 1,
        process_id: CHAT.into(),
        repo_id: "w1".into(),
        root_path: "/w1".into(),
        task_type: "chat".into(),
        kind: "chat".into(),
        provider: "codex".into(),
        timeout_ms: None,
        payload: payload.to_string(),
        config: "{}".into(),
    }
}

/// Node's queue: it applies each change, which reaches the queue here before
/// Node answers.
fn taking(queue: &Queue) -> NodeAnswer {
    let queue = queue.clone();
    NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        let op = body["op"].as_str().unwrap();
        let args: Value = serde_json::from_str(body["args"].as_str().unwrap()).unwrap();
        queue.change_now(op, args);
        json!({ "result": { "results": ["made"] } }).to_string()
    })
}

/// A chat's first turn: its payload names no chat.
fn first() -> Value {
    json!({ "kind": "chat", "prompt": "Hi", "workspaceId": "w1" })
}

/// A later turn, sent by `context`.
fn later(context: Value) -> Value {
    json!({ "kind": "chat", "processId": CHAT, "prompt": "Go on", "context": context })
}

fn message(id: &str, content: &str, extra: Value) -> Value {
    let mut message = json!({
        "id": id, "content": content, "createdAt": "2026-12-24T10:00:00.000Z",
        "mode": "autopilot", "provider": "codex",
    });
    for (key, value) in extra.as_object().unwrap() {
        message[key] = value.clone();
    }
    message
}

fn user(index: u32, content: &str, extra: Value) -> Value {
    let mut turn = json!({
        "role": "user", "content": content, "timestamp": "2026-12-24T09:00:00.000Z",
        "turnIndex": index, "timeline": [],
    });
    for (key, value) in extra.as_object().unwrap() {
        turn[key] = value.clone();
    }
    turn
}

/// The user's turn of a message steered into the running turn.
fn steered_in(id: &str) -> Value {
    let steering = json!({
        "type": "steering", "timestamp": "2026-12-24T09:00:30.000Z", "steeringId": id,
        "content": "Steered",
    });
    user(2, "Steered", json!({ "timeline": [steering] }))
}

fn assistant(index: u32, timeline: Value) -> Value {
    json!({
        "role": "assistant", "content": "Done", "timestamp": "2026-12-24T09:01:00.000Z",
        "turnIndex": index, "timeline": timeline,
    })
}

impl Setup {
    fn wait(&self, message: &Value) {
        let message = message.to_string();
        edit_pending_messages(&self.database, CHAT, PendingMessageEdit::Append(&message)).unwrap();
    }

    async fn after(&self, payload: &Value, end: Value, stopped: bool) {
        let ended = Ended { payload: &payload.to_string(), stopped, end: &end };
        self.after.after_turn(&self.node, &task(payload), ended).await;
    }

    async fn done(&self, payload: &Value) {
        self.after(payload, json!({ "outcome": "done", "response": "Done" }), false).await;
    }

    fn chat(&self) -> Value {
        let chat = get_process_json(&self.database, CHAT).unwrap().unwrap();
        serde_json::from_str(&chat).unwrap()
    }

    fn waiting(&self) -> Vec<Value> {
        self.chat()["pendingMessages"].as_array().cloned().unwrap_or_default()
    }

    /// The queue changes Node was asked for: `(op, args)`.
    fn asked(&self) -> Vec<(String, Value)> {
        let seen = self.seen.lock().unwrap();
        let changes = seen.iter().filter(|(path, _)| path.ends_with("/query/queue-change"));
        changes
            .map(|(_, body)| {
                let body: Value = serde_json::from_str(body).unwrap();
                assert_eq!(body["queue"], 1);
                let args = serde_json::from_str(body["args"].as_str().unwrap()).unwrap();
                (body["op"].as_str().unwrap().to_owned(), args)
            })
            .collect()
    }

    /// The `args` text of each queue change, as Node got it.
    fn asked_raw(&self) -> Vec<String> {
        let seen = self.seen.lock().unwrap();
        let changes = seen.iter().filter(|(path, _)| path.ends_with("/query/queue-change"));
        changes
            .map(|(_, body)| {
                let body: Value = serde_json::from_str(body).unwrap();
                body["args"].as_str().unwrap().to_owned()
            })
            .collect()
    }

    fn told_changed(&self) -> bool {
        self.seen.lock().unwrap().iter().any(|(path, _)| path.ends_with("/event/chat-changed"))
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_completed_first_turn_gives_the_next_waiting_message_its_turn() {
    // `m0` was steered into the turn already: it is dropped, not run again.
    let steered = steered_in("m0");
    let turns = json!([user(0, "Hi", json!({})), assistant(1, json!([])), steered]);
    let setup = start(json!({}), turns).await;
    setup.wait(&message("m0", "Steered", json!({})));
    setup.wait(&message(
        "m1",
        "  Look at the failing test in the parser module and fix it, then run all of the tests  ",
        json!({ "skillNames": ["review"], "context": { "source": "cron", "cronId": "c" } }),
    ));
    setup.wait(&message("m2", "After that", json!({})));
    setup.done(&first()).await;

    let asked = setup.asked();
    assert_eq!(asked.len(), 1, "{asked:?}");
    let (op, args) = &asked[0];
    assert_eq!(op, "enqueue");
    assert_eq!(args[1], json!({ "beforeQueuedProcessTasks": false }));
    let input = &args[0];
    let payload = &input["payload"];
    // The message's own turn is in the chat before its task.
    let turns = setup.chat()["conversationTurns"].as_array().unwrap().clone();
    assert_eq!(turns.len(), 4);
    let last = &turns[3];
    assert_eq!(last["role"], "user");
    assert_eq!(last["relayRequestId"], "pending:m1");
    assert_eq!(last["turnSource"], json!({ "source": "cron", "cronId": "c" }));
    assert_eq!((&last["mode"], &last["provider"]), (&json!("autopilot"), &json!("codex")));
    assert_eq!(last["timestamp"], "2026-12-24T10:00:00.000Z");
    assert_eq!(payload["historyCutoffTurnIndex"], last["turnIndex"]);
    assert_eq!(payload["relayRequestId"], "pending:m1");
    assert_eq!(payload["workspaceId"], "w1");
    assert_eq!(
        payload["context"],
        json!({ "source": "cron", "cronId": "c", "skills": ["review"] })
    );
    assert_eq!(
        input["displayName"],
        "Look at the failing test in the parser module and fix it,..."
    );
    assert_eq!(input["priority"], "normal");
    // Node's key order, which the queue keeps.
    let raw = setup.asked_raw().remove(0);
    let start = r#"[{"processId":"queue_a","type":"chat","priority":"normal","payload":{"kind":"chat","processId":"queue_a","workspaceId":"w1","prompt":"#;
    assert!(raw.starts_with(start), "{raw}");
    assert!(input.get("id").is_none());
    // The one that went is no longer waiting; the next one waits for its turn.
    let waiting: Vec<Value> = setup.waiting().iter().map(|m| m["id"].clone()).collect();
    assert_eq!(waiting, [json!("m2")]);
    assert!(setup.told_changed());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_steered_into_the_turn_is_dropped_and_not_run_again() {
    let steered = steered_in("m0");
    let turns = json!([user(0, "Hi", json!({})), assistant(1, json!([])), steered]);
    let setup = start(json!({}), turns).await;
    setup.wait(&message("m0", "Steered", json!({})));
    setup.done(&first()).await;
    assert_eq!(setup.waiting(), Vec::<Value>::new());
    assert_eq!(setup.asked(), Vec::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_whose_task_is_queued_already_is_left_to_it() {
    let setup = start(json!({}), json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    let waiting = message("m1", "Next", json!({}));
    setup.wait(&waiting);
    let task = json!({
        "id": format!("pending-{CHAT}-m1"), "processId": CHAT, "type": "chat",
        "priority": "normal", "payload": { "kind": "chat", "processId": CHAT, "prompt": "Next" },
        "config": {}, "displayName": "Next",
    });
    setup.queue.change("enqueue", json!([task])).await;
    setup.done(&first()).await;
    assert_eq!(setup.asked(), Vec::new());
    assert_eq!(setup.waiting().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_review_receipt_already_queued_only_leaves_the_waiting_list() {
    let setup = start(json!({}), json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    setup.wait(&message("r1", "Review", json!({ "relayRequestId": "r1" })));
    let task = json!({
        "id": "r1", "processId": CHAT, "type": "chat", "priority": "normal",
        "payload": { "kind": "chat", "processId": CHAT, "prompt": "Review", "relayRequestId": "r1", "workspaceId": "w1" },
        "config": {}, "displayName": "Review",
    });
    setup.queue.change("enqueue", json!([task])).await;
    setup.done(&first()).await;
    assert_eq!(setup.asked(), Vec::new());
    assert_eq!(setup.waiting(), Vec::<Value>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_review_receipt_of_another_chat_stays_and_is_an_error() {
    let setup = start(json!({}), json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    setup.wait(&message("r1", "Review", json!({ "relayRequestId": "r1" })));
    let task = json!({
        "id": "r1", "processId": "queue_other", "type": "chat", "priority": "normal",
        "payload": { "kind": "chat", "processId": "queue_other", "prompt": "Review", "relayRequestId": "r1" },
        "config": {}, "displayName": "Review",
    });
    setup.queue.change("enqueue", json!([task])).await;
    setup.done(&first()).await;
    assert_eq!(setup.asked(), Vec::new());
    assert_eq!(setup.waiting().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_or_failed_first_turn_sends_no_waiting_message() {
    for status in ["cancelled", "failed"] {
        let setup = start(json!({ "status": status }), json!([user(0, "Hi", json!({}))])).await;
        setup.wait(&message("m1", "Next", json!({})));
        setup.after(&first(), json!({ "outcome": "cancelled" }), true).await;
        assert_eq!(setup.asked(), Vec::new(), "{status}");
        assert_eq!(setup.waiting().len(), 1, "{status}");
    }
    let setup = start(json!({ "status": "failed" }), json!([user(0, "Hi", json!({}))])).await;
    setup.wait(&message("m1", "Next", json!({})));
    setup.after(&first(), json!({ "outcome": "failed", "message": "no model" }), false).await;
    assert_eq!(setup.asked(), Vec::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_later_turn_drains_even_when_it_failed_unless_the_chat_was_stopped() {
    let setup =
        start(json!({ "status": "failed", "error": "boom" }), json!([user(0, "Hi", json!({}))]))
            .await;
    setup.wait(&message("m1", "Next", json!({})));
    setup.after(&later(json!({})), json!({ "outcome": "failed", "message": "boom" }), false).await;
    assert_eq!(setup.asked().len(), 1);

    let setup = setup_stopped().await;
    setup.after(&later(json!({})), json!({ "outcome": "cancelled" }), true).await;
    assert_eq!(setup.asked(), Vec::new());
}

async fn setup_stopped() -> Setup {
    let setup = start(json!({ "status": "cancelled" }), json!([user(0, "Hi", json!({}))])).await;
    setup.wait(&message("m1", "Next", json!({})));
    setup
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_that_compacts_queues_the_waiting_message_behind_the_compaction() {
    let compacting = json!({ "metadata": {
        "type": "chat", "workspaceId": "w1", "provider": "codex",
        "compaction": { "state": "queued", "taskId": "k1" },
    } });
    let setup = start(compacting, json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    setup.wait(&message("m1", "Next", json!({})));
    setup.done(&first()).await;
    let asked = setup.asked();
    assert_eq!(asked.len(), 1);
    let input = &asked[0].1[0];
    assert_eq!(input["id"], format!("pending-{CHAT}-m1"));
    assert_eq!(input["payload"]["deferredMessage"]["id"], "m1");
    assert!(input.get("repoId").is_none());
    // Its turn is written when it runs.
    assert_eq!(setup.chat()["conversationTurns"].as_array().unwrap().len(), 2);
    assert_eq!(setup.waiting().len(), 1);
}

fn auto_compact(current_tokens: u32) -> Value {
    json!({
        "currentTokens": current_tokens,
        "metadata": {
            "type": "chat", "workspaceId": "w1", "provider": "codex", "mode": "autopilot",
            "autoCompact": { "enabled": true, "thresholdTokens": 1000 },
        },
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_response_over_the_threshold_queues_a_compaction_ahead_of_the_waiting_message() {
    let setup =
        start(auto_compact(5000), json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    setup.wait(&message("m1", "Next", json!({})));
    setup.done(&first()).await;

    let asked = setup.asked();
    assert_eq!(asked.len(), 2, "{asked:?}");
    let (compaction, options) = (&asked[0].1[0], &asked[0].1[1]);
    assert_eq!(options, &json!({ "beforeQueuedProcessTasks": true }));
    assert_eq!(compaction["displayName"], "Compact conversation");
    assert_eq!(
        compaction["payload"],
        json!({ "kind": "compact", "processId": CHAT, "workspaceId": "w1", "workingDirectory": "/repo", "trigger": "auto" })
    );
    assert_eq!(
        compaction["config"],
        json!({ "retryOnFailure": false, "retryAttempts": 0, "pauseOnFailure": false, "timeoutMs": 0, "cancelRunning": false })
    );
    let task_id = compaction["id"].as_str().unwrap();
    let metadata = &setup.chat()["metadata"];
    assert_eq!(metadata["compaction"]["state"], "queued");
    assert_eq!(metadata["compaction"]["taskId"], task_id);
    assert_eq!(metadata["compaction"]["priorStatus"], "completed");
    assert_eq!(metadata["autoCompact"]["taskId"], task_id);
    assert_eq!(metadata["autoCompact"]["lastEvaluatedTurnIndex"], 1);
    // The waiting message follows it, in its own task.
    assert_eq!(asked[1].1[0]["id"], format!("pending-{CHAT}-m1"));
    assert_eq!(asked[1].1[1], json!({ "beforeQueuedProcessTasks": false }));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_response_under_the_threshold_is_only_marked_evaluated() {
    let setup =
        start(auto_compact(500), json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    setup.done(&first()).await;
    assert_eq!(setup.asked(), Vec::new());
    let metadata = &setup.chat()["metadata"];
    assert!(metadata.get("compaction").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_compaction_that_can_not_be_queued_is_recorded_as_failed() {
    let mut fields = auto_compact(5000);
    fields["sdkSessionId"] = Value::Null;
    let setup = start(fields, json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    setup.done(&first()).await;
    assert_eq!(setup.asked(), Vec::new());
    let last = &setup.chat()["metadata"]["autoCompact"]["lastResult"];
    assert_eq!(last["outcome"], "failed");
    assert_eq!(last["error"], "Process has no SDK session to compact");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_later_turn_is_not_compacted() {
    let setup =
        start(auto_compact(5000), json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    setup.after(&later(json!({})), json!({ "outcome": "done" }), true).await;
    assert_eq!(setup.asked(), Vec::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ask_chat_that_wrote_a_plan_keeps_its_path() {
    let call = json!({ "type": "tool-complete", "timestamp": "2026-12-24T09:00:30.000Z", "toolCall": {
        "id": "c1", "name": "create", "status": "completed", "startTime": "2026-12-24T09:00:20.000Z",
        "args": { "path": "/repo/notes/fix.plan.md", "file_text": "# Plan" },
    } });
    let fields = json!({ "metadata": { "type": "chat", "workspaceId": "w1", "provider": "codex", "mode": "ask" } });
    let setup =
        start(fields, json!([user(0, "Plan it", json!({})), assistant(1, json!([call]))])).await;
    setup.done(&first()).await;
    let metadata = &setup.chat()["metadata"];
    assert_eq!(metadata["planFilePath"], "/repo/notes/fix.plan.md");
    assert_eq!(metadata["mode"], "ask");

    // Not in autopilot, and not for a later turn.
    let fields = json!({ "metadata": { "type": "chat", "workspaceId": "w1", "provider": "codex", "mode": "autopilot" } });
    let setup =
        start(fields, json!([user(0, "Plan it", json!({})), assistant(1, json!([call]))])).await;
    setup.done(&first()).await;
    assert!(setup.chat()["metadata"].get("planFilePath").is_none());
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
        next_tick_at: Some(iso(now_ms())),
        tick_count: 0.0,
        consecutive_failures: 0.0,
        expires_at: iso(now_ms() + 60.0 * MINUTE),
        paused_reason: None,
        prompt: "Check".to_owned(),
        model: None,
        workspace_id: Some("w1".to_owned()),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_cron_that_sent_the_message_hears_how_its_turn_went() {
    let cron_turn = later(json!({ "source": "cron", "cronId": "c" }));
    let setup = start(json!({}), json!([user(0, "Hi", json!({}))])).await;
    cron::insert_cron(&setup.database, &due_cron()).unwrap();
    setup.done(&cron_turn).await;
    let row = cron::get_cron(&setup.database, "c").unwrap().unwrap();
    assert_eq!((row.tick_count, row.consecutive_failures), (1.0, 0.0));

    let setup = setup_failed().await;
    cron::insert_cron(&setup.database, &due_cron()).unwrap();
    setup.after(&cron_turn, json!({ "outcome": "failed", "message": "boom" }), false).await;
    let row = cron::get_cron(&setup.database, "c").unwrap().unwrap();
    assert_eq!(row.consecutive_failures, 1.0);
}

async fn setup_failed() -> Setup {
    start(json!({ "status": "failed", "error": "boom" }), json!([user(0, "Hi", json!({}))])).await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_first_turn_tells_no_cron() {
    let setup = start(json!({}), json!([user(0, "Hi", json!({}))])).await;
    cron::insert_cron(&setup.database, &due_cron()).unwrap();
    let mut payload = first();
    payload["context"] = json!({ "source": "cron", "cronId": "c" });
    setup.done(&payload).await;
    assert_eq!(cron::get_cron(&setup.database, "c").unwrap().unwrap().tick_count, 0.0);
}

fn watch(status: &str, delivery: &str) -> TriggerRecord {
    TriggerRecord {
        id: "w".into(),
        workspace_id: "w1".into(),
        process_id: CHAT.into(),
        status: status.into(),
        event: json!({
            "type": "condition-monitor", "monitor": "ci-failure", "originId": "o", "prId": "7",
            "pollIntervalMs": 60_000, "lastSeenChecks": {},
            "repairDelivery": { "id": delivery, "state": "admitted", "attempts": 1 },
        })
        .to_string(),
        action: json!({ "type": "send-message", "processId": CHAT, "prompt": "Fix it", "mode": "autopilot" })
            .to_string(),
        in_flight: true,
        created_at: iso(now_ms()),
        expires_at: Some(iso(now_ms() + 60.0 * MINUTE)),
        last_tick_at: None,
        next_tick_at: Some(iso(now_ms() + MINUTE)),
        revision: 1.0,
        binding: None,
        outcome: None,
        outcome_reason: None,
        delivery: None,
    }
}

fn watch_event(database: &Database) -> (bool, Value) {
    let row = trigger::get_by_id(database, "w").unwrap().unwrap();
    (row.in_flight, serde_json::from_str(&row.event).unwrap())
}

#[tokio::test(flavor = "multi_thread")]
async fn the_watch_that_sent_a_fix_hears_how_its_turn_went() {
    let setup = start(json!({}), json!([user(0, "Hi", json!({}))])).await;
    trigger::insert(&setup.database, &watch("active", "d1")).unwrap();
    let context = json!({ "source": "trigger", "triggerId": "w", "deliveryId": "d1" });
    setup.done(&later(context)).await;
    let (in_flight, event) = watch_event(&setup.database);
    assert!(!in_flight);
    assert_eq!(
        event["repairStatus"],
        "Repair completed; waiting for the provider head and fresh CI"
    );
    assert!(event.get("repairDelivery").is_none());

    // Another fix's end is not this one's.
    let setup = start(json!({}), json!([user(0, "Hi", json!({}))])).await;
    trigger::insert(&setup.database, &watch("active", "d1")).unwrap();
    let context = json!({ "source": "trigger", "triggerId": "w", "deliveryId": "d0" });
    setup.done(&later(context)).await;
    assert!(watch_event(&setup.database).0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fix_that_went_out_of_date_while_it_waited_is_dropped() {
    let setup = start(json!({}), json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    // The watch was turned off: the fix need not run.
    trigger::insert(&setup.database, &watch("disarmed", "d1")).unwrap();
    let context = json!({ "source": "trigger", "triggerId": "w", "deliveryId": "d1" });
    setup.wait(&message("f1", "Fix the CI", json!({ "context": context })));
    setup.done(&first()).await;
    assert_eq!(setup.waiting(), Vec::<Value>::new());
    assert_eq!(setup.asked(), Vec::new());
    let (in_flight, event) = watch_event(&setup.database);
    assert!(!in_flight);
    assert_eq!(event["repairStatus"], "Skipped an outdated fix request: the PR monitor is off");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_queue_change_leaves_the_message_waiting() {
    let mut setup =
        start(json!({}), json!([user(0, "Hi", json!({})), assistant(1, json!([]))])).await;
    let broken = |_: &str| {
        json!({ "error": { "code": "internal", "message": "the queue is broken" } }).to_string()
    };
    let (node, seen) = node_answering([("queue-change", NodeAnswer::reply(broken))]).await;
    (setup.node, setup.seen) = (node, seen);
    setup.wait(&message("m1", "Next", json!({})));
    setup.done(&first()).await;
    assert_eq!(setup.asked().len(), 1);
    assert_eq!(setup.waiting().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ralph_repair_turn_that_did_not_finish_the_loop_tells_its_cron_nothing() {
    let repair = json!({ "source": "cron", "cronId": "c", "ralph": { "finalCheck": { "repairTurn": true } } });
    let mut payload = later(repair);
    payload["mode"] = json!("ralph");
    // Ralph went on with another turn: the chat runs.
    let setup = start(json!({ "status": "running" }), json!([user(0, "Hi", json!({}))])).await;
    cron::insert_cron(&setup.database, &due_cron()).unwrap();
    setup.done(&payload).await;
    let row = cron::get_cron(&setup.database, "c").unwrap().unwrap();
    assert_eq!((row.tick_count, row.consecutive_failures), (0.0, 0.0));

    // The loop is done: the cron hears of it.
    let setup = start(json!({}), json!([user(0, "Hi", json!({}))])).await;
    cron::insert_cron(&setup.database, &due_cron()).unwrap();
    setup.done(&payload).await;
    assert_eq!(cron::get_cron(&setup.database, "c").unwrap().unwrap().tick_count, 1.0);
}

// ----------------------------------------------------------------------
// The chat's title
// ----------------------------------------------------------------------

/// A provider that only answers questions, and keeps them.
struct Namer {
    text: &'static str,
    model: Option<&'static str>,
    asked: std::sync::Arc<std::sync::Mutex<Vec<Question>>>,
}

#[async_trait::async_trait]
impl Provider for Namer {
    async fn run(&self, _turn: &Prepared, _links: Links) -> Reply {
        unreachable!("only asked questions")
    }

    async fn answer(&self, question: Question, base_url: &str) -> Result<Answer, String> {
        assert_eq!(base_url, "http://codex.example");
        self.asked.lock().unwrap().push(question);
        Ok(Answer {
            text: self.text.into(),
            model: self.model.map(Into::into),
            ..Answer::default()
        })
    }
}

type Asked = std::sync::Arc<std::sync::Mutex<Vec<Question>>>;

fn namer(
    name: &'static str,
    text: &'static str,
    model: Option<&'static str>,
) -> (Providers, Asked) {
    let asked = Asked::default();
    let namer = Namer { text, model, asked: asked.clone() };
    (vec![(name, std::sync::Arc::new(namer) as std::sync::Arc<dyn Provider>)], asked)
}

fn naming() -> Naming {
    let mut environment = serde_json::Map::new();
    environment.insert("CODEX_KEY".into(), json!("k"));
    Naming {
        provider: "codex".into(),
        codex_base_url: "http://codex.example".into(),
        environment: Some(environment),
    }
}

fn queued_task() -> Value {
    json!({
        "id": "a", "type": "chat", "priority": "normal",
        "payload": { "kind": "chat", "prompt": "Fix the build", "workspaceId": "w1" },
        "config": {}, "displayName": "Fix the build",
    })
}

impl Setup {
    /// Name the chat, and wait until that is over.
    async fn name(&self, providers: Providers, naming: Naming) {
        self.after.name_chat(&self.node, CHAT, providers.clone(), naming);
        // A second call while it names the chat does nothing.
        self.after.name_chat(&self.node, CHAT, providers, Naming::default());
        for _ in 0..200 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            let seen = self.seen.lock().unwrap();
            if seen.iter().any(|(path, _)| path.ends_with("/query/queue-change")) {
                return;
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_is_named_by_its_provider_s_cheapest_model_and_its_task_after_it() {
    let turns = json!([user(0, "Fix the build", json!({})), assistant(1, json!([]))]);
    let setup = start(json!({}), turns).await;
    setup.queue.change("enqueue", json!([queued_task()])).await;
    let (providers, asked) = namer("codex", "\"Fix the build.\"", None);
    setup.name(providers, naming()).await;
    assert_eq!(setup.chat()["title"], "Fix the build");
    assert!(setup.told_changed());
    let asked = asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].model.as_deref(), Some("gpt-6-luna"));
    assert_eq!(asked[0].effort.as_deref(), Some("low"));
    assert_eq!(asked[0].environment.as_ref().unwrap()["CODEX_KEY"], "k");
    assert!(!asked[0].work);
    assert!(asked[0].prompt.contains("Fix the build"));
    assert_eq!(
        setup.asked(),
        [("updateTask".to_owned(), json!(["a", { "displayName": "Fix the build" }]))]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_titled_chat_is_not_asked_about_and_its_task_takes_the_custom_title() {
    let turns = json!([user(0, "Fix the build", json!({}))]);
    let setup = start(json!({ "title": "Build", "customTitle": "Mine" }), turns).await;
    setup.queue.change("enqueue", json!([queued_task()])).await;
    let (providers, asked) = namer("codex", "Other", None);
    setup.name(providers, naming()).await;
    assert!(asked.lock().unwrap().is_empty());
    assert_eq!(setup.chat()["title"], "Build");
    assert_eq!(setup.asked(), [("updateTask".to_owned(), json!(["a", { "displayName": "Mine" }]))]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_title_stays_unset_when_its_provider_is_not_here_or_another_model_answers() {
    let turns = json!([user(0, "Fix the build", json!({}))]);
    let setup = start(json!({}), turns).await;
    setup.queue.change("enqueue", json!([queued_task()])).await;
    // Claude does not run here: nobody else is asked.
    let (providers, asked) = namer("claude", "Title", None);
    setup.name(providers, naming()).await;
    assert!(asked.lock().unwrap().is_empty());
    // Codex answers with another model than the one asked for.
    let (providers, asked) = namer("codex", "Title", Some("gpt-big"));
    setup.name(providers, naming()).await;
    assert_eq!(asked.lock().unwrap().len(), 1);
    assert!(setup.chat().get("title").is_none_or(Value::is_null), "{}", setup.chat());
    assert_eq!(setup.asked(), Vec::new());
}

/// A turn whose agent opened `https://github.com/acme/app/pull/7` in the repo
/// `w1`, whose remote is that repo.
async fn opened_a_pull_request() -> Setup {
    let call = json!({
        "type": "tool-complete", "timestamp": "2026-12-24T09:00:30.000Z", "toolCall": {
            "id": "t0", "name": "bash", "args": { "command": "gh pr create --fill" },
            "result": "https://github.com/acme/app/pull/7", "status": "completed",
            "startTime": "2026-12-24T09:00:30.000Z",
        },
    });
    let turns = json!([user(0, "Open a PR", json!({})), assistant(1, json!([call]))]);
    let setup = start(json!({}), turns).await;
    let root = setup._data.path().to_str().unwrap().replace('\'', "''");
    let rows = format!(
        "INSERT INTO workspaces (id, name, root_path, remote_url, virtual)
         VALUES ('w1', 'App', '{root}', 'https://github.com/acme/app', 0)"
    );
    setup.database.exec(&rows).unwrap();
    setup
}

fn owner_of_pull_request(setup: &Setup) -> Option<String> {
    use coc_native_core::store::chat_bindings::{BoundTo, ChatBindings};
    let bindings = ChatBindings::new(setup.database.clone(), BoundTo::PullRequest);
    bindings.get("gh_acme_app", "7").unwrap().map(|binding| binding.task_id)
}

#[tokio::test(flavor = "multi_thread")]
async fn the_pull_requests_a_turn_opened_are_bound_to_its_chat_also_when_it_failed() {
    let setup = opened_a_pull_request().await;
    let failed = json!({ "outcome": "failed", "message": "The agent crashed" });
    setup.after(&first(), failed, false).await;
    assert_eq!(owner_of_pull_request(&setup), Some("a".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_later_turn_binds_the_pull_requests_the_chat_opened_too() {
    let setup = opened_a_pull_request().await;
    setup.done(&later(json!({}))).await;
    assert_eq!(owner_of_pull_request(&setup), Some("a".into()));
}
