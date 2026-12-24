//! Queue rows and repo state of `store::queue`. forge's `SqliteQueueStore`
//! suite covers the task mapping end to end through the addon.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::{Database, Row, Value};
use coc_native_core::store::{queue, schema};

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn open() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    database
}

fn task(
    id: &str,
    repo: &str,
    status: &str,
    created: i64,
    position: Option<i64>,
    kind: &str,
) -> Row {
    let mut row = Row::new();
    row.insert("id".into(), text(id));
    row.insert("repo_id".into(), text(repo));
    row.insert("type".into(), text(if kind == "task" { "chat" } else { "pause-marker" }));
    row.insert("priority".into(), text("normal"));
    row.insert("status".into(), text(status));
    row.insert("created_at".into(), Value::Integer(created));
    row.insert("kind".into(), text(kind));
    row.insert("queue_position".into(), position.map_or(Value::Null, Value::Integer));
    row.insert("payload".into(), text("{}"));
    row.insert("config".into(), text("{}"));
    row.insert("not_a_column".into(), text("ignored"));
    row
}

fn ids(rows: &[Row]) -> Vec<String> {
    rows.iter()
        .map(|row| match &row["id"] {
            Value::Text(id) => id.clone(),
            other => panic!("id {other:?}"),
        })
        .collect()
}

#[test]
fn orders_by_position_then_creation_and_filters() {
    let database = open();
    queue::upsert_queue_task(&database, &task("late", "r1", "queued", 1, None, "task")).unwrap();
    queue::upsert_queue_task(&database, &task("second", "r1", "running", 5, Some(2), "task"))
        .unwrap();
    queue::upsert_queue_task(&database, &task("first", "r1", "queued", 9, Some(1), "task"))
        .unwrap();
    queue::upsert_queue_task(
        &database,
        &task("marker", "r1", "queued", 3, Some(3), "pause-marker"),
    )
    .unwrap();
    queue::upsert_queue_task(&database, &task("other", "r2", "queued", 2, None, "task")).unwrap();

    let all = queue::get_queue_task_rows(&database, Some("r1"), &[], false).unwrap();
    assert_eq!(ids(&all), ["first", "second", "marker", "late"]);
    let tasks = queue::get_queue_task_rows(&database, Some("r1"), &[], true).unwrap();
    assert_eq!(ids(&tasks), ["first", "second", "late"]);
    let queued = queue::get_queue_task_rows(&database, None, &["queued".to_owned()], true).unwrap();
    assert_eq!(ids(&queued), ["first", "late", "other"]);
    assert_eq!(all[3]["started_at"], Value::Null);
}

#[test]
fn upsert_replaces_and_clear_scopes_to_a_repo() {
    let database = open();
    queue::upsert_queue_task(&database, &task("t", "r1", "queued", 1, None, "task")).unwrap();
    queue::upsert_queue_task(&database, &task("t", "r1", "completed", 1, None, "task")).unwrap();
    let rows = queue::get_queue_task_rows(&database, None, &[], false).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["status"], text("completed"));

    queue::upsert_queue_task(&database, &task("u", "r2", "queued", 1, None, "task")).unwrap();
    assert_eq!(queue::clear_queue_tasks(&database, Some("r1")).unwrap(), 1);
    assert_eq!(queue::remove_queue_task(&database, "missing").unwrap(), 0);
    assert_eq!(queue::clear_queue_tasks(&database, None).unwrap(), 1);
}

#[test]
fn repo_state_writers_keep_each_others_columns() {
    let database = open();
    assert!(queue::get_queue_repo_state_row(&database, "r1").unwrap().is_none());
    queue::set_queue_repo_state(&database, "r1", true, Some("{\"kind\":\"user\"}")).unwrap();
    queue::set_queue_control_state(
        &database,
        "r1",
        &queue::QueueControlState {
            queue_paused: true,
            queue_paused_until: Value::Integer(1_700_000_000_000),
            autopilot_paused: false,
            autopilot_paused_until: Value::Null,
            task_delay_minutes: Value::Integer(5),
            autopilot_task_delay_minutes: Value::Null,
        },
    )
    .unwrap();
    queue::set_repo_gate_state(&database, "r1", Some("{\"prNumber\":1}")).unwrap();

    let row = queue::get_queue_repo_state_row(&database, "r1").unwrap().unwrap();
    assert_eq!(row["is_paused"], Value::Integer(1));
    assert_eq!(row["pause_reason"], text("{\"kind\":\"user\"}"));
    assert_eq!(row["queue_paused"], Value::Integer(1));
    assert_eq!(row["queue_paused_until"], Value::Integer(1_700_000_000_000));
    assert_eq!(row["autopilot_paused"], Value::Integer(0));
    assert_eq!(row["task_delay_minutes"], Value::Integer(5));
    assert_eq!(row["pr_gate"], text("{\"prNumber\":1}"));

    queue::set_repo_gate_state(&database, "r1", None).unwrap();
    queue::set_queue_repo_state(&database, "r2", false, None).unwrap();
    let rows = queue::get_all_queue_repo_state_rows(&database).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(
        queue::get_queue_repo_state_row(&database, "r1").unwrap().unwrap()["pr_gate"],
        Value::Null
    );
    assert_eq!(queue::remove_queue_repo_state(&database, "r2").unwrap(), 1);
    assert_eq!(queue::get_all_queue_repo_state_rows(&database).unwrap().len(), 1);
}
