//! Chats' crons and wake-ups with their timers in this process: what fires,
//! what Node is asked and told, and what the rows say afterwards.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common::queue::Queue;
use crate::common::{Answers, Front, NodeAnswer};
use coc_api_core::thread_move::SourceCommand;
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::sqlite::Database;
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use coc_native_core::thread_moves::sides::Sides;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_delivery::ChatDelivery;
use coc_server::chat_timers::ChatTimers;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use coc_server::timer_lane::HANDOVER_LIMIT;
use serde_json::{json, Value};

const MINUTE: f64 = 60_000.0;

struct Server {
    front: Front,
    database: Database,
    /// What Node got so far.
    got: Mutex<Vec<(String, String)>>,
    _data: tempfile::TempDir,
}

fn iso(ms: f64) -> String {
    iso_from_ms(ms).unwrap()
}

/// A cron of chat `id`, due `due` milliseconds from now.
fn cron(id: &str, due: f64) -> CronRecord {
    CronRecord {
        id: id.to_owned(),
        process_id: format!("chat-{id}"),
        description: "Look".to_owned(),
        interval_ms: MINUTE,
        status: "active".to_owned(),
        created_at: iso(now_ms()),
        last_tick_at: None,
        next_tick_at: Some(iso(now_ms() + due)),
        tick_count: 0.0,
        consecutive_failures: 0.0,
        expires_at: iso(now_ms() + 60.0 * MINUTE),
        paused_reason: None,
        prompt: "Check".to_owned(),
        model: None,
        workspace_id: Some("ws".to_owned()),
    }
}

fn wakeup(id: &str, due: f64) -> WakeupRecord {
    WakeupRecord {
        id: id.to_owned(),
        process_id: format!("chat-{id}"),
        prompt: "Go on".to_owned(),
        model: None,
        status: "pending".to_owned(),
        created_at: iso(now_ms()),
        fires_at: iso(now_ms() + due),
        fired_at: None,
        failure_reason: None,
        workspace_id: None,
    }
}

fn chat(database: &Database, id: &str, status: &str, metadata: Value) {
    let metadata = metadata.to_string();
    database
        .exec(&format!(
            "INSERT INTO processes (id, type, prompt_preview, full_prompt, status, start_time, workspace_id, metadata) \
             VALUES ('{id}', 'chat', '', '', '{status}', '2026-01-01T00:00:00.000Z', 'ws', '{metadata}')"
        ))
        .unwrap();
}

/// A front on a database that holds what `rows` put there, with a finished chat
/// for each timer but those named `bad`. Its Node has timers `on`, and every
/// message it queues gets a turn that ends well, but for the chat `chat-both`,
/// whose turn goes on.
async fn start_with(on: bool, rows: impl FnOnce(&Database)) -> Server {
    let context = json!({ "queue": 1, "global": {}, "commands": [], "botControl": false });
    start_timers(on, HANDOVER_LIMIT, context.into(), Arc::default(), rows).await
}

/// [`start_with`], with due timers keeping their order while each hand-over
/// takes up to `limit`, Node answering `queue-context` with `context`, and
/// `queued` counting the messages Node queued.
async fn start_timers(
    on: bool,
    limit: Duration,
    context: NodeAnswer,
    queued: Arc<AtomicUsize>,
    rows: impl FnOnce(&Database),
) -> Server {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    cron::ensure_crons_table(&database).unwrap();
    cron::ensure_wakeups_table(&database).unwrap();
    rows(&database);
    for timers in ["crons", "wakeups"] {
        database
            .exec(&format!(
                "INSERT OR IGNORE INTO processes (id, type, prompt_preview, full_prompt, status, start_time, workspace_id, metadata) \
                 SELECT process_id, 'chat', '', '', 'completed', '2026-01-01T00:00:00.000Z', 'ws', '{{\"workspaceId\":\"ws\"}}' \
                 FROM {timers} WHERE id != 'bad'"
            ))
            .unwrap();
    }
    let queues = TaskQueues::new(chats.clone());
    let queue = Queue::new(&queues);
    queue.change("open", json!([100])).await;
    let runs = move |body: &str| {
        let body: Value = serde_json::from_str(body).unwrap();
        assert_eq!(body["op"], "enqueue");
        let task: Value = serde_json::from_str(body["args"].as_str().unwrap()).unwrap();
        let (id, ends) = (json!([task[0]["id"], null]), task[0]["processId"] != "chat-both");
        queue.change_now("enqueue", task);
        queued.fetch_add(1, Ordering::SeqCst);
        queue.change_now("markStarted", id.clone());
        if ends {
            queue.change_now("markCompleted", id);
        }
        json!({ "result": { "results": ["made"] } }).to_string()
    };
    let answers = Answers::from([
        ("chat-timers-on", json!(on).into()),
        ("queue-context", context),
        ("queue-change", NodeAnswer::reply(runs)),
    ]);
    let delivery = ChatDelivery::new(chats.clone(), queues.clone());
    let stores = Stores {
        chat_timers: Some(ChatTimers::with_handover_limit(chats.clone(), delivery.clone(), limit)),
        chat_delivery: Some(delivery),
        queue: Some(queues),
        chats: Some(chats),
        ..Stores::default()
    };
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    Server { front, database, got: Mutex::default(), _data: data }
}

async fn start(rows: impl FnOnce(&Database)) -> Server {
    start_with(true, rows).await
}

impl Server {
    /// The bodies Node got for one query or event.
    fn asked(&self, what: &str) -> Vec<Value> {
        let mut got = self.got.lock().unwrap();
        got.extend(self.front.node_got());
        got.iter()
            .filter(|(path, _)| path.ends_with(what))
            .map(|(_, body)| serde_json::from_str(body).unwrap())
            .collect()
    }

    /// The messages that got a turn: `(timer, text)`, in the order they got it.
    fn fired(&self) -> Vec<(String, String)> {
        let message = |body: Value| {
            let task: Value = serde_json::from_str(body["args"].as_str().unwrap()).unwrap();
            let message = &task[0]["payload"]["deferredMessage"];
            let context = &message["context"];
            let timer = context["cronId"].as_str().or(context["wakeupId"].as_str()).unwrap();
            (timer.to_owned(), message["content"].as_str().unwrap().to_owned())
        };
        self.asked("query/queue-change").into_iter().map(message).collect()
    }

    fn fired_ids(&self) -> Vec<String> {
        self.fired().into_iter().map(|(id, _)| id).collect()
    }

    fn told(&self) -> Vec<String> {
        let events = self.asked("event/chat-timer-changed");
        let words = |event: &Value| {
            format!("{} {}", event["type"].as_str().unwrap(), event["id"].as_str().unwrap())
        };
        events.iter().map(words).collect()
    }

    async fn until_told(&self, event: &str) {
        self.until(event, || self.told().iter().any(|told| told == event)).await;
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

    fn cron(&self, id: &str) -> CronRecord {
        cron::get_cron(&self.database, id).unwrap().unwrap()
    }

    fn wakeup(&self, id: &str) -> WakeupRecord {
        cron::get_wakeup(&self.database, id).unwrap().unwrap()
    }

    async fn call(&self, op: &str, body: Value) {
        assert_eq!(
            self.front.store(&format!("chat_timers/{op}"), body).await,
            json!({ "result": null })
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_due_cron_sends_its_message_and_waits_for_its_next_time() {
    let server = start(|database| {
        cron::insert_cron(database, &cron("late", -5.0 * MINUTE)).unwrap();
        cron::insert_cron(database, &cron("soon", 200.0)).unwrap();
        cron::insert_cron(database, &cron("later", 30.0 * MINUTE)).unwrap();
    })
    .await;
    server.until_told("cron-tick late").await;
    server.until_told("cron-tick soon").await;
    let check = |id: &str| (id.to_owned(), "Check".to_owned());
    assert_eq!(server.fired(), [check("late"), check("soon")]);
    let late = server.cron("late");
    assert_eq!((late.tick_count, late.consecutive_failures), (1.0, 0.0));
    let next = date_parse(late.next_tick_at.as_deref().unwrap()) - now_ms();
    assert!(next > 0.9 * MINUTE && next <= MINUTE, "next in {next}");
}

/// Five timers due at the start, written in another order than they are due,
/// crons and wake-ups mixed.
fn five_due(database: &Database) {
    cron::insert_cron(database, &cron("c3", -MINUTE)).unwrap();
    cron::insert_wakeup(database, &wakeup("w2", -3.0 * MINUTE)).unwrap();
    cron::insert_cron(database, &cron("c5", -0.1 * MINUTE)).unwrap();
    cron::insert_cron(database, &cron("c1", -9.0 * MINUTE)).unwrap();
    cron::insert_wakeup(database, &wakeup("w4", -0.5 * MINUTE)).unwrap();
    cron::insert_cron(database, &cron("later", 30.0 * MINUTE)).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn timers_due_at_the_start_send_their_messages_earliest_due_first() {
    // The order holds while each hand-over is within the limit, which a busy
    // machine can pass by seconds; how the limit works is the next test's.
    let context = json!({ "queue": 1, "global": {}, "commands": [], "botControl": false });
    let limit = Duration::from_secs(600);
    let server = start_timers(true, limit, context.into(), Arc::default(), five_due).await;
    server.until("five messages", || server.fired().len() == 5).await;
    assert_eq!(server.fired_ids(), ["c1", "w2", "c3", "w4", "c5"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_hand_over_past_the_limit_lets_the_next_timers_go() {
    // Node is slow to answer the first hand-over, c1's, until it has queued
    // the four others: they get there only once c1 gives up its turn.
    let queued = Arc::new(AtomicUsize::new(0));
    let (calls, others) = (AtomicUsize::new(0), queued.clone());
    let context = NodeAnswer::reply(move |_| {
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            // Off the runtime's own threads, which go on with the others.
            tokio::task::block_in_place(|| {
                let start = std::time::Instant::now();
                while others.load(Ordering::SeqCst) < 4 {
                    assert!(start.elapsed() < Duration::from_secs(60), "the others never went");
                    std::thread::sleep(Duration::from_millis(10));
                }
            });
        }
        json!({ "result": { "queue": 1, "global": {}, "commands": [], "botControl": false } })
            .to_string()
    });
    let started = std::time::Instant::now();
    let server = start_timers(true, HANDOVER_LIMIT, context, queued, five_due).await;
    server.until("five messages", || server.fired().len() == 5).await;
    assert_eq!(server.fired_ids(), ["w2", "c3", "w4", "c5", "c1"]);
    assert!(started.elapsed() >= HANDOVER_LIMIT);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_timers_of_a_thread_that_moves_wait() {
    let server = start(|database| {
        let metadata = json!({ "workspaceId": "sandbox-sb1" });
        for id in ["chat-a", "chat-b"] {
            chat(database, id, "completed", metadata.clone());
        }
        chat(database, "chat-c", "completed", json!({ "workspaceId": "sandbox-sb2" }));
        cron::ensure_wakeups_table(database).unwrap();
        cron::insert_cron(database, &cron("a", 0.0)).unwrap();
        cron::insert_wakeup(database, &wakeup("b", 0.0)).unwrap();
        cron::insert_cron(database, &cron("c", 300.0)).unwrap();
        let sides = Sides::new(database.clone()).unwrap();
        sides.source("m", "sb1", &SourceCommand::Hold).unwrap();
    })
    .await;
    // Due last, so the others had their turn before.
    server.until("c", || !server.fired().is_empty()).await;
    assert_eq!(server.fired_ids(), ["c"]);
    assert_eq!(
        (server.cron("a").status, server.wakeup("b").status),
        ("active".into(), "pending".into())
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cron_that_keeps_failing_pauses_itself() {
    let server = start(|database| {
        cron::insert_cron(database, &CronRecord { interval_ms: 20.0, ..cron("bad", 0.0) }).unwrap();
    })
    .await;
    server.until_told("cron-paused bad").await;
    assert_eq!(server.told(), ["cron-tick bad", "cron-tick bad", "cron-paused bad"]);
    let bad = server.cron("bad");
    assert_eq!(bad.paused_reason.as_deref(), Some("auto-paused: 3 consecutive failures"));
    assert_eq!((bad.status.as_str(), bad.next_tick_at), ("paused", None));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cron_goes_by_its_chat_and_its_expiry() {
    let server = start(|database| {
        for (id, status) in [("busy", "running"), ("broken", "failed")] {
            chat(database, &format!("chat-{id}"), status, json!({ "workspaceId": "ws" }));
            cron::insert_cron(database, &cron(id, 0.0)).unwrap();
        }
        let old = CronRecord { expires_at: iso(now_ms() - 1.0), ..cron("old", 0.0) };
        cron::insert_cron(database, &old).unwrap();
        // One message at a time per chat.
        for id in ["first", "second"] {
            let both = CronRecord { process_id: "chat-both".to_owned(), ..cron(id, 0.0) };
            cron::insert_cron(database, &both).unwrap();
        }
    })
    .await;
    server.until_told("cron-paused broken").await;
    server.until_told("cron-expired old").await;
    let moved = |id: &str| date_parse(server.cron(id).next_tick_at.as_deref().unwrap()) > now_ms();
    server.until("the busy chat's next tick", || moved("busy")).await;
    server.until("one of the two to wait", || moved("first") != moved("second")).await;
    assert_eq!(server.fired().len(), 1);
    assert_eq!(server.cron("broken").paused_reason.as_deref(), Some("auto-paused: process failed"));
    assert_eq!(server.cron("old").status, "expired");
    // Skipping a tick is not news.
    assert_eq!(server.told().len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wakeup_fires_once_and_says_how_it_went() {
    let long_ago = iso(now_ms() - 8.0 * 24.0 * 60.0 * MINUTE);
    let server = start(|database| {
        for row in [
            wakeup("late", -MINUTE),
            wakeup("bad", 100.0),
            WakeupRecord {
                status: "fired".to_owned(),
                created_at: long_ago.clone(),
                ..wakeup("done", 0.0)
            },
            // Old, but it never fired.
            WakeupRecord { created_at: long_ago.clone(), ..wakeup("old", 30.0 * MINUTE) },
        ] {
            cron::insert_wakeup(database, &row).unwrap();
        }
    })
    .await;
    server.until_told("wakeup-fired late").await;
    server.until_told("wakeup-failed bad").await;
    assert_eq!(server.wakeup("late").status, "fired");
    assert!(server.wakeup("late").fired_at.is_some());
    assert_eq!(server.wakeup("bad").failure_reason.as_deref(), Some("Process not found: chat-bad"));
    assert!(cron::get_wakeup(&server.database, "done").unwrap().is_none());

    // What it was waiting for happened.
    server.call("fire_now", json!({ "id": "old", "note": "It merged." })).await;
    server.until_told("wakeup-fired old").await;
    server.call("fire_now", json!({ "id": "old", "note": null })).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let fired = server.fired();
    assert_eq!(fired.len(), 2, "{fired:?}");
    assert_eq!(fired[1], ("old".to_owned(), "It merged.\n\nGo on".to_owned()));
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_current_restart_resume_fires() {
    let server = start(|database| {
        let resume = |id: &str| json!({ "workspaceId": "ws", "restartResume": { "wakeupId": id, "firesAt": iso(now_ms()), "attempt": 1 } });
        chat(database, "chat-restart-resume_now", "failed", resume("restart-resume_now"));
        chat(database, "chat-restart-resume_old", "failed", resume("restart-resume_other"));
        chat(database, "chat-restart-resume_ran", "completed", resume("restart-resume_ran"));
        for id in ["now", "old", "ran", "gone"] {
            cron::insert_wakeup(database, &wakeup(&format!("restart-resume_{id}"), -1.0)).unwrap();
        }
    })
    .await;
    for told in [
        "fired restart-resume_now",
        "cancelled restart-resume_old",
        "cancelled restart-resume_ran",
        "cancelled restart-resume_gone",
    ] {
        server.until_told(&format!("wakeup-{told}")).await;
    }
    assert_eq!(server.fired_ids(), ["restart-resume_now"]);
    assert_eq!(server.wakeup("restart-resume_old").status, "cancelled");
}

#[tokio::test(flavor = "multi_thread")]
async fn rows_node_changes_set_and_stop_the_clocks() {
    let server = start(|database| {
        cron::insert_wakeup(database, &wakeup("cancelled", 700.0)).unwrap();
        cron::insert_cron(database, &cron("paused", 700.0)).unwrap();
    })
    .await;
    server.until("the start", || !server.asked("chat-timers-on").is_empty()).await;
    // Cancelled without a word: the row decides.
    cron::cancel_wakeup(&server.database, "cancelled").unwrap();
    let paused =
        CronRecord { status: "paused".to_owned(), next_tick_at: None, ..cron("paused", 0.0) };
    cron::update_cron(&server.database, &paused).unwrap();
    server.call("changed", json!({ "kind": "cron", "id": "paused" })).await;
    for id in ["new", "closing"] {
        chat(&server.database, &format!("chat-{id}"), "completed", json!({ "workspaceId": "ws" }));
    }
    cron::insert_wakeup(&server.database, &wakeup("new", 100.0)).unwrap();
    server.call("changed", json!({ "kind": "wakeup", "id": "new" })).await;
    server.until_told("wakeup-fired new").await;

    cron::insert_wakeup(&server.database, &wakeup("closing", 300.0)).unwrap();
    server.call("changed", json!({ "kind": "wakeup", "id": "closing" })).await;
    server.call("stop", json!({})).await;
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(server.fired_ids(), ["new"]);
    assert_eq!(server.wakeup("closing").status, "pending");
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_fires_while_node_has_crons_off() {
    let server = start_with(false, |database| {
        cron::insert_wakeup(database, &wakeup("late", -1.0)).unwrap();
    })
    .await;
    server.call("changed", json!({ "kind": "wakeup", "id": "late" })).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(server.fired().is_empty());
}
