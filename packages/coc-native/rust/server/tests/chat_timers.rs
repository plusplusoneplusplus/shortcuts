//! Chats' crons and wake-ups with their timers in this process: what fires,
//! what Node is asked and told, and what the rows say afterwards.

mod common;

use std::sync::Mutex;
use std::time::Duration;

use coc_api_core::thread_move::SourceCommand;
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::sqlite::Database;
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use coc_native_core::thread_moves::sides::Sides;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_timers::ChatTimers;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use common::{Answers, Front, NodeAnswer};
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

/// The answers of a Node that has timers on, sends every message and whose turns end well.
fn answers() -> Answers {
    Answers::from([
        ("chat-timers-on", json!(true).into()),
        ("cron-fire", json!(true).into()),
        ("wakeup-fire", json!({}).into()),
    ])
}

/// A front on a database that holds what `rows` put there.
async fn start(answers: Answers, rows: impl FnOnce(&Database)) -> Server {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    cron::ensure_crons_table(&database).unwrap();
    rows(&database);
    let timers = ChatTimers::new(chats.clone(), None);
    let stores = Stores { chats: Some(chats), chat_timers: Some(timers), ..Stores::default() };
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    Server { front, database, got: Mutex::default(), _data: data }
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

#[tokio::test]
async fn a_due_cron_sends_its_message_and_waits_for_the_turn() {
    let server = start(answers(), |database| {
        cron::insert_cron(database, &cron("late", -5.0 * MINUTE)).unwrap();
        cron::insert_cron(database, &cron("soon", 200.0)).unwrap();
        cron::insert_cron(database, &cron("later", 30.0 * MINUTE)).unwrap();
    })
    .await;
    server.until("two messages", || server.asked("cron-fire").len() == 2).await;
    assert_eq!(server.asked("cron-fire"), [json!({ "id": "late" }), json!({ "id": "soon" })]);
    assert_eq!(server.cron("late").tick_count, 0.0);

    server.call("cron_done", json!({ "id": "late", "success": true })).await;
    let late = server.cron("late");
    assert_eq!((late.tick_count, late.consecutive_failures), (1.0, 0.0));
    let next = date_parse(late.next_tick_at.as_deref().unwrap()) - now_ms();
    assert!(next > 0.9 * MINUTE && next <= MINUTE, "next in {next}");
    assert_eq!(server.told(), ["cron-tick late"]);
}

/// Node's queries for the timers' messages, as `kind id`, in the order Node got them.
fn fired(server: &Server) -> Vec<String> {
    let mut got = server.got.lock().unwrap();
    got.extend(server.front.node_got());
    got.iter()
        .filter_map(|(path, body)| {
            let kind =
                ["cron-fire", "wakeup-fire"].into_iter().find(|kind| path.ends_with(kind))?;
            let body: Value = serde_json::from_str(body).unwrap();
            Some(format!("{kind} {}", body["id"].as_str().unwrap()))
        })
        .collect()
}

#[tokio::test]
async fn timers_due_at_the_start_send_their_messages_earliest_due_first() {
    // Written in another order than they are due, crons and wake-ups mixed.
    let server = start(answers(), |database| {
        cron::insert_cron(database, &cron("c3", -MINUTE)).unwrap();
        cron::insert_wakeup(database, &wakeup("w2", -3.0 * MINUTE)).unwrap();
        cron::insert_cron(database, &cron("c5", -0.1 * MINUTE)).unwrap();
        cron::insert_cron(database, &cron("c1", -9.0 * MINUTE)).unwrap();
        cron::insert_wakeup(database, &wakeup("w4", -0.5 * MINUTE)).unwrap();
        cron::insert_cron(database, &cron("later", 30.0 * MINUTE)).unwrap();
    })
    .await;
    server.until("five messages", || fired(&server).len() == 5).await;
    assert_eq!(
        fired(&server),
        ["cron-fire c1", "wakeup-fire w2", "cron-fire c3", "wakeup-fire w4", "cron-fire c5"]
    );
}

#[tokio::test]
async fn the_timers_of_a_thread_that_moves_wait() {
    let server = start(answers(), |database| {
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
    server.until("c", || !server.asked("query/cron-fire").is_empty()).await;
    let fired = server.asked("query/cron-fire");
    assert_eq!(fired, [json!({ "id": "c" })]);
    assert!(server.asked("query/wakeup-fire").is_empty());
    assert_eq!(
        (server.cron("a").status, server.wakeup("b").status),
        ("active".into(), "pending".into())
    );
}

#[tokio::test]
async fn a_cron_that_keeps_failing_pauses_itself() {
    let failing = NodeAnswer::reply(|_| {
        json!({ "error": { "code": "internal", "message": "the query failed" } }).to_string()
    });
    let mut answers = answers();
    answers.insert("cron-fire", failing);
    let server = start(answers, |database| {
        cron::insert_cron(database, &CronRecord { interval_ms: 20.0, ..cron("bad", 0.0) }).unwrap();
    })
    .await;
    server.until_told("cron-paused bad").await;
    assert_eq!(server.told(), ["cron-tick bad", "cron-tick bad", "cron-paused bad"]);
    let bad = server.cron("bad");
    assert_eq!(bad.paused_reason.as_deref(), Some("auto-paused: 3 consecutive failures"));
    assert_eq!((bad.status.as_str(), bad.next_tick_at), ("paused", None));
}

#[tokio::test]
async fn a_cron_goes_by_its_chat_and_its_expiry() {
    let server = start(answers(), |database| {
        for (id, status) in [("busy", "running"), ("broken", "failed")] {
            chat(database, &format!("chat-{id}"), status, json!({}));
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
    assert_eq!(server.asked("cron-fire").len(), 1);
    assert_eq!(server.cron("broken").paused_reason.as_deref(), Some("auto-paused: process failed"));
    assert_eq!(server.cron("old").status, "expired");
    // Skipping a tick is not news.
    assert_eq!(server.told().len(), 2);
}

#[tokio::test]
async fn a_wakeup_fires_once_and_says_how_it_went() {
    let mut answers = answers();
    let reply = |body: &str| {
        let body: Value = serde_json::from_str(body).unwrap();
        let failed = body["id"] == "bad";
        json!({ "result": if failed { json!({ "error": "no such chat" }) } else { json!({}) } })
            .to_string()
    };
    answers.insert("wakeup-fire", NodeAnswer::reply(reply));
    let long_ago = iso(now_ms() - 8.0 * 24.0 * 60.0 * MINUTE);
    let server = start(answers, |database| {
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
    assert_eq!(server.wakeup("bad").failure_reason.as_deref(), Some("no such chat"));
    assert!(cron::get_wakeup(&server.database, "done").unwrap().is_none());

    // What it was waiting for happened.
    server.call("fire_now", json!({ "id": "old", "note": "It merged." })).await;
    server.until_told("wakeup-fired old").await;
    server.call("fire_now", json!({ "id": "old", "note": null })).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let asked = server.asked("wakeup-fire");
    assert_eq!(asked.len(), 3, "{asked:?}");
    assert_eq!(asked[2], json!({ "id": "old", "note": "It merged." }));
}

#[tokio::test]
async fn only_the_current_restart_resume_fires() {
    let server = start(answers(), |database| {
        let resume = |id: &str| json!({ "restartResume": { "wakeupId": id, "firesAt": iso(now_ms()), "attempt": 1 } });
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
    assert_eq!(server.asked("wakeup-fire"), [json!({ "id": "restart-resume_now", "note": null })]);
    assert_eq!(server.wakeup("restart-resume_old").status, "cancelled");
}

#[tokio::test]
async fn rows_node_changes_set_and_stop_the_clocks() {
    let server = start(answers(), |database| {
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
    cron::insert_wakeup(&server.database, &wakeup("new", 100.0)).unwrap();
    server.call("changed", json!({ "kind": "wakeup", "id": "new" })).await;
    server.until_told("wakeup-fired new").await;

    cron::insert_wakeup(&server.database, &wakeup("closing", 300.0)).unwrap();
    server.call("changed", json!({ "kind": "wakeup", "id": "closing" })).await;
    server.call("stop", json!({})).await;
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(server.asked("wakeup-fire").len(), 1);
    assert!(server.asked("cron-fire").is_empty());
    assert_eq!(server.wakeup("closing").status, "pending");
}

#[tokio::test]
async fn nothing_fires_while_node_has_crons_off() {
    let mut answers = answers();
    answers.insert("chat-timers-on", json!(false).into());
    let server = start(answers, |database| {
        cron::insert_wakeup(database, &wakeup("late", -1.0)).unwrap();
    })
    .await;
    server.call("changed", json!({ "kind": "wakeup", "id": "late" })).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(server.asked("wakeup-fire").is_empty());
}
