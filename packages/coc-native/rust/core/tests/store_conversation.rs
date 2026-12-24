//! Conversation appends and truncation of `store::conversation`. forge's
//! append and truncate suites cover the full flow through the addon.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::{Database, Parameters, Row, Value};
use coc_native_core::store::{conversation, process, schema};

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn open() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    let mut row = Row::new();
    row.insert("id".into(), text("p"));
    row.insert("workspace_id".into(), text("ws"));
    row.insert("type".into(), text("clarification"));
    row.insert("status".into(), text("running"));
    row.insert("start_time".into(), text("2026-01-01T00:00:00.000Z"));
    process::insert_process(&database, &row, &[]).unwrap();
    database
}

fn turn(index: i64, role: &str, streaming: bool) -> Row {
    let mut row = Row::new();
    row.insert("process_id".into(), text("p"));
    row.insert("turn_index".into(), Value::Integer(index));
    row.insert("role".into(), text(role));
    row.insert("content".into(), text(&format!("{role} {index}")));
    row.insert("timestamp".into(), text(&format!("2026-01-01T00:00:0{index}.000Z")));
    row.insert("streaming".into(), Value::Integer(i64::from(streaming)));
    row
}

fn revision(database: &Database) -> Value {
    database
        .prepare("SELECT history_revision FROM processes WHERE id = 'p'")
        .get(&Parameters::None)
        .unwrap()
        .unwrap()["history_revision"]
        .clone()
}

#[test]
fn claims_the_next_index() {
    let database = open();
    assert_eq!(conversation::claim_turn_index(&database, "p", false).unwrap(), 0);
    process::insert_turns(&database, &[turn(0, "user", false), turn(1, "assistant", true)])
        .unwrap();
    assert_eq!(conversation::claim_turn_index(&database, "p", false).unwrap(), 2);
    // Without filtering, the placeholder stays.
    assert_eq!(process::get_turn_rows(&database, "p").unwrap().len(), 2);
}

#[test]
fn filtering_reuses_the_placeholder_index_without_a_history_edit() {
    let database = open();
    process::insert_turns(&database, &[turn(0, "user", false), turn(1, "assistant", true)])
        .unwrap();
    let before = revision(&database);
    assert_eq!(conversation::claim_turn_index(&database, "p", true).unwrap(), 1);
    assert_eq!(process::get_turn_rows(&database, "p").unwrap().len(), 1);
    assert_eq!(revision(&database), before);
}

#[test]
fn filtering_skips_a_placeholder_index_already_overtaken() {
    let database = open();
    process::insert_turns(
        &database,
        &[turn(0, "user", false), turn(1, "assistant", true), turn(2, "user", false)],
    )
    .unwrap();
    assert_eq!(conversation::claim_turn_index(&database, "p", true).unwrap(), 3);
}

#[test]
fn touches_activity_and_preview() {
    let database = open();
    conversation::touch_process(&database, "p", "2026-02-01T00:00:00.000Z", Some("hello")).unwrap();
    conversation::touch_process(&database, "p", "2026-02-02T00:00:00.000Z", None).unwrap();
    let row = process::get_process_row(&database, "p").unwrap().unwrap();
    assert_eq!(row["last_event_at"], text("2026-02-02T00:00:00.000Z"));
    assert_eq!(row["last_message_preview"], text("hello"));
    conversation::set_last_activity(&database, "p", None, None).unwrap();
    let row = process::get_process_row(&database, "p").unwrap().unwrap();
    assert_eq!(row["last_event_at"], Value::Null);
    assert_eq!(row["last_message_preview"], Value::Null);
}

#[test]
fn truncation_returns_the_removed_turns_in_order() {
    let database = open();
    process::insert_turns(
        &database,
        &[turn(0, "user", false), turn(1, "assistant", false), turn(2, "user", false)],
    )
    .unwrap();
    let removed = conversation::truncate_turns(&database, "p", 1).unwrap();
    let indexes = removed.iter().map(|row| row["turn_index"].clone()).collect::<Vec<_>>();
    assert_eq!(indexes, [Value::Integer(1), Value::Integer(2)]);
    assert_eq!(process::get_turn_rows(&database, "p").unwrap().len(), 1);
    assert!(conversation::truncate_turns(&database, "p", 5).unwrap().is_empty());
}
