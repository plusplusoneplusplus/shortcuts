//! `result` and `structured_result` live in `process_results`, not in the
//! `processes` row, so list reads never walk a large result's overflow pages.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::process_reads::{self, ProcessFilter};
use coc_native_core::sqlite::{Database, Parameters, Row, Value};
use coc_native_core::store::{process, schema};
use tempfile::tempdir;

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn process_row(id: &str, result: Option<&str>) -> Row {
    let mut row = Row::new();
    for (column, value) in [
        ("id", id),
        ("workspace_id", "ws"),
        ("status", "completed"),
        ("start_time", "2026-01-01T00:00:00.000Z"),
        ("last_event_at", "2026-01-01T00:00:00.000Z"),
        ("type", "chat"),
    ] {
        row.insert(column.into(), text(value));
    }
    if let Some(result) = result {
        row.insert("result".into(), text(result));
    }
    row
}

fn scalar(database: &Database, sql: &str) -> Value {
    let row = database.prepare(sql).get(&Parameters::None).unwrap().unwrap();
    row.into_values().next().unwrap()
}

fn open() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    database
}

#[test]
fn insert_and_read_keep_the_result_out_of_the_processes_row() {
    let database = open();
    process::insert_process(&database, &process_row("p1", Some("the answer")), &[]).unwrap();
    process::insert_process(&database, &process_row("p2", None), &[]).unwrap();
    assert_eq!(
        scalar(&database, "SELECT COUNT(*) FROM processes WHERE result IS NOT NULL"),
        Value::Integer(0)
    );
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM process_results"), Value::Integer(1));

    let row = process::get_process_row(&database, "p1").unwrap().unwrap();
    assert_eq!(row["result"], text("the answer"));
    assert_eq!(row["status"], text("completed"));
    let none = process::get_process_row(&database, "p2").unwrap().unwrap();
    assert_eq!(none["result"], Value::Null);

    let filter = ProcessFilter { workspace_id: Some("ws".into()), ..ProcessFilter::default() };
    let all = process_reads::get_all_processes(&database, &filter).unwrap();
    let p1 = all.iter().find(|p| p.process["id"] == text("p1")).unwrap();
    assert_eq!(p1.process["result"], text("the answer"));
    let json = process_reads::get_all_processes_json(&database, &filter).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    let first = parsed.as_array().unwrap().iter().find(|p| p["process"]["id"] == "p1").unwrap();
    assert_eq!(first["process"]["result"], "the answer");
    let paged = ProcessFilter { limit: Some(1), ..filter };
    assert_eq!(process_reads::get_all_processes(&database, &paged).unwrap().len(), 1);
}

#[test]
fn update_writes_results_and_delete_removes_them() {
    let database = open();
    process::insert_process(&database, &process_row("p1", None), &[]).unwrap();
    let changes = process::update_process(
        &database,
        "p1",
        &[("result".into(), text("v1")), ("status".into(), text("running"))],
        None,
    )
    .unwrap();
    assert_eq!(changes, 1);
    let changes =
        process::update_process(&database, "p1", &[("structured_result".into(), text("{}"))], None)
            .unwrap();
    assert_eq!(changes, 1);
    let row = process::get_process_row(&database, "p1").unwrap().unwrap();
    assert_eq!(
        (row["result"].clone(), row["structured_result"].clone(), row["status"].clone()),
        (text("v1"), text("{}"), text("running"))
    );
    assert_eq!(
        process::update_process(&database, "missing", &[("result".into(), text("x"))], None)
            .unwrap(),
        0
    );
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM process_results"), Value::Integer(1));
    process::delete_process(&database, "p1").unwrap();
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM process_results"), Value::Integer(0));
}

#[test]
fn upgrading_from_v42_moves_stored_results_once() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("p.db");
    {
        let database = Database::open(&path, false).unwrap();
        schema::initialize(&database).unwrap();
        process::insert_process(&database, &process_row("p1", None), &[]).unwrap();
        // What a v42 build left behind: the result in the row.
        database.exec("UPDATE processes SET result = 'old', structured_result = '{\"a\":1}' WHERE id = 'p1'; PRAGMA user_version = 42;").unwrap();
    }
    let database = Database::open(&path, false).unwrap();
    schema::initialize(&database).unwrap();
    assert_eq!(database.schema_version().unwrap(), schema::SCHEMA_VERSION);
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM processes WHERE result IS NOT NULL OR structured_result IS NOT NULL"), Value::Integer(0));
    let row = process::get_process_row(&database, "p1").unwrap().unwrap();
    assert_eq!(
        (row["result"].clone(), row["structured_result"].clone()),
        (text("old"), text("{\"a\":1}"))
    );
    schema::initialize(&database).unwrap();
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM process_results"), Value::Integer(1));
}

#[test]
fn summaries_and_list_reads_do_not_read_results() {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    // A result too large to read back quickly if a summary touched it.
    let big = "r".repeat(4 << 20);
    for index in 0..20 {
        process::insert_process(&database, &process_row(&format!("p{index}"), Some(&big)), &[])
            .unwrap();
    }
    let filter = ProcessFilter { workspace_id: Some("ws".into()), ..ProcessFilter::default() };
    let page = process_reads::get_process_summaries(&database, &filter).unwrap();
    assert_eq!(page.rows.len(), 20);
    assert!(page.rows.iter().all(|row| !row.contains_key("result")));
    // Every later column of the processes row stays a short read.
    let bytes = scalar(&database, "SELECT SUM(pgsize) FROM dbstat WHERE name = 'processes'");
    if let Value::Integer(bytes) = bytes {
        assert!(bytes < 1 << 20, "processes table holds {bytes} bytes");
    }
}
