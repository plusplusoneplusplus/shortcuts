//! Scenario tests for the trigger store (`store::trigger`): the table
//! creates itself, older tables gain the to-do columns, the active limit,
//! revision-guarded writes and the row mapping coc's `TriggerStore` relied on.

use coc_native_core::sqlite::{Database, Parameters};
use coc_native_core::store::trigger::{self, TriggerRecord, MAX_ACTIVE_TRIGGERS};

fn record(id: &str, status: &str, created_at: &str) -> TriggerRecord {
    TriggerRecord {
        id: id.into(),
        workspace_id: "ws".into(),
        process_id: "p1".into(),
        status: status.into(),
        event: r#"{"type":"date-time","firesAt":"2026-01-01T00:00:00Z","timeZone":"UTC"}"#.into(),
        action: r#"{"type":"send-message","processId":"p1","prompt":"hi","mode":"autopilot"}"#
            .into(),
        in_flight: false,
        created_at: created_at.into(),
        expires_at: Some("2026-02-01T00:00:00Z".into()),
        last_tick_at: None,
        next_tick_at: None,
        revision: 1.0,
        binding: None,
        outcome: None,
        outcome_reason: None,
        delivery: None,
    }
}

fn open() -> Database {
    let database = Database::open(":memory:", false).unwrap();
    trigger::ensure_table(&database).unwrap();
    database
}

#[test]
fn round_trips_a_record_and_maps_empty_text_to_absent() {
    let database = open();
    let mut full = record("t1", "active", "2026-01-01");
    full.in_flight = true;
    full.expires_at = None;
    full.last_tick_at = Some("2026-01-02".into());
    full.binding = Some(r#"{"itemId":"i"}"#.into());
    full.outcome = Some(String::new());
    full.outcome_reason = Some("why".into());
    full.delivery = Some("{}".into());
    full.revision = 4.0;
    trigger::insert(&database, &full).unwrap();
    let read = trigger::get_by_id(&database, "t1").unwrap().unwrap();
    // `expires_at` is stored as '' and read back as none; '' outcome is absent.
    assert_eq!(read, TriggerRecord { outcome: None, ..full });
    assert!(trigger::get_by_id(&database, "missing").unwrap().is_none());
}

#[test]
fn lists_in_the_old_orders() {
    let database = open();
    trigger::insert(&database, &record("a", "active", "2026-01-02")).unwrap();
    trigger::insert(&database, &record("b", "disarmed", "2026-01-03")).unwrap();
    trigger::insert(&database, &record("c", "active", "2026-01-01")).unwrap();
    let ids = |records: Vec<TriggerRecord>| records.into_iter().map(|r| r.id).collect::<Vec<_>>();
    assert_eq!(ids(trigger::get_active(&database).unwrap()), ["c", "a"]);
    assert_eq!(ids(trigger::get_all(&database).unwrap()), ["b", "a", "c"]);
    assert_eq!(ids(trigger::get_by_process(&database, "p1").unwrap()), ["b", "a", "c"]);
    assert_eq!(ids(trigger::get_by_workspace(&database, "ws").unwrap()), ["b", "a", "c"]);
    assert_eq!(trigger::count_active(&database).unwrap(), 2);
    assert!(trigger::delete(&database, "a").unwrap());
    assert!(!trigger::delete(&database, "a").unwrap());
    assert_eq!(trigger::count_active(&database).unwrap(), 1);
}

#[test]
fn enforces_the_active_limit_on_insert_only() {
    let database = open();
    for i in 0..MAX_ACTIVE_TRIGGERS {
        trigger::insert(&database, &record(&format!("t{i}"), "active", "2026-01-01")).unwrap();
    }
    let error = trigger::insert(&database, &record("over", "active", "2026-01-01")).unwrap_err();
    assert_eq!(error.to_string(), "Server-wide active trigger limit reached (50)");
    trigger::insert(&database, &record("done", "fired", "2026-01-01")).unwrap();
}

#[test]
fn revision_guarded_update() {
    let database = open();
    trigger::insert(&database, &record("t", "active", "2026-01-01")).unwrap();
    let mut next = record("t", "disarmed", "2026-01-01");
    next.revision = 2.0;
    assert!(!trigger::update_if_revision(&database, &next, 5.0).unwrap());
    assert!(trigger::update_if_revision(&database, &next, 1.0).unwrap());
    assert_eq!(trigger::get_by_id(&database, "t").unwrap().unwrap().status, "disarmed");
    next.status = "expired".into();
    trigger::update(&database, &next).unwrap();
    assert_eq!(trigger::get_by_id(&database, "t").unwrap().unwrap().status, "expired");
    database.transaction(|| trigger::reserve_writer(&database)).unwrap();
}

#[test]
fn adds_the_todo_columns_to_an_old_table() {
    let database = Database::open(":memory:", false).unwrap();
    database
        .exec(
            "CREATE TABLE triggers (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, process_id TEXT NOT NULL,
             status TEXT NOT NULL DEFAULT 'active', event TEXT NOT NULL, action TEXT NOT NULL,
             in_flight INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
             last_tick_at TEXT, next_tick_at TEXT);
             INSERT INTO triggers (id, workspace_id, process_id, event, action, created_at, expires_at)
             VALUES ('old', 'ws', 'p', '{}', '{}', '2025', '');",
        )
        .unwrap();
    trigger::ensure_table(&database).unwrap();
    trigger::ensure_table(&database).unwrap();
    let old = trigger::get_by_id(&database, "old").unwrap().unwrap();
    assert_eq!(old.revision, 1.0);
    assert_eq!(old.expires_at, None);
    assert_eq!(old.binding, None);
    let columns =
        database.prepare("PRAGMA table_info(triggers)").all(&Parameters::None).unwrap().len();
    assert_eq!(columns, 16);
}

#[test]
fn pr_auto_repair_ledger_records_each_pr_and_task_once() {
    let database = Database::open(":memory:", false).unwrap();
    trigger::ensure_auto_repair_table(&database).unwrap();
    trigger::ensure_auto_repair_table(&database).unwrap();
    assert!(!trigger::auto_repair_armed(&database, "o", "1", "t").unwrap());
    trigger::record_auto_repair(&database, "o", "1", "t", "2026-01-01T00:00:00.000Z").unwrap();
    trigger::record_auto_repair(&database, "o", "1", "t", "2026-02-01T00:00:00.000Z").unwrap();
    assert!(trigger::auto_repair_armed(&database, "o", "1", "t").unwrap());
    assert!(!trigger::auto_repair_armed(&database, "o", "1", "other").unwrap());
    assert!(!trigger::auto_repair_armed(&database, "o", "2", "t").unwrap());
    let rows = database
        .prepare("SELECT armed_at FROM pr_auto_repair_armed")
        .all(&Parameters::None)
        .unwrap();
    assert_eq!(rows.len(), 1);
}
