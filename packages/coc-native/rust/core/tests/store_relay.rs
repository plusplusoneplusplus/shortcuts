//! Relay projections of `store::relay`. forge's relay projection suite covers
//! the mapping to `RelayRequestProjection`.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::{Database, Row, Value};
use coc_native_core::store::relay::{self, RelayFailure};
use coc_native_core::store::{process, schema};

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn open(metadata: &str) -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    let mut row = Row::new();
    row.insert("id".into(), text("p"));
    row.insert("workspace_id".into(), text("ws"));
    row.insert("type".into(), text("clarification"));
    row.insert("status".into(), text("running"));
    row.insert("start_time".into(), text("2026-01-01T00:00:00.000Z"));
    row.insert("metadata".into(), text(metadata));
    process::insert_process(&database, &row, &[]).unwrap();
    database
}

fn turn(index: i64, role: &str, content: &str, relay: Option<&str>) -> Row {
    let mut row = Row::new();
    row.insert("process_id".into(), text("p"));
    row.insert("turn_index".into(), Value::Integer(index));
    row.insert("role".into(), text(role));
    row.insert("content".into(), text(content));
    row.insert("timestamp".into(), text("2026-01-01T00:00:00.000Z"));
    row.insert("relay_request_id".into(), relay.map_or(Value::Null, text));
    row
}

#[test]
fn owner_row_reads_metadata_only_when_valid() {
    let database = open("{\"workspaceId\":\"owner\",\"mode\":\"ask\"}");
    let row = relay::get_process_owner_row(&database, "p").unwrap().unwrap();
    assert_eq!(row["owner"], text("owner"));
    assert_eq!(row["mode"], text("ask"));
    assert_eq!(row["error"], Value::Null);
    let invalid = open("not json");
    assert_eq!(relay::get_process_owner_row(&invalid, "p").unwrap().unwrap()["owner"], Value::Null);
    assert!(relay::get_process_owner_row(&database, "missing").unwrap().is_none());
}

#[test]
fn admission_counts_user_turns_and_pending_messages() {
    let database = open("{\"__pendingMessages\":[{\"id\":\"m\",\"relayRequestId\":\"queued\"}]}");
    process::insert_turns(
        &database,
        &[turn(0, "user", "hi", Some("r1")), turn(1, "assistant", "ok", Some("r2"))],
    )
    .unwrap();
    assert!(relay::has_relay_request_admission(&database, "p", "r1").unwrap());
    assert!(relay::has_relay_request_admission(&database, "p", "queued").unwrap());
    assert!(!relay::has_relay_request_admission(&database, "p", "r2").unwrap());
    assert!(relay::has_relay_receipt_turn(&database, "p", "r2").unwrap());
    assert!(!relay::has_relay_receipt_turn(&database, "p", "queued").unwrap());
}

#[test]
fn projects_answers_failures_and_closure() {
    let database = open("{}");
    let missing = relay::get_relay_request_projection(&database, "p", "r1").unwrap();
    assert!(!missing.found && !missing.pending && !missing.closed);

    process::insert_turns(
        &database,
        &[
            turn(0, "user", "q1", Some("r1")),
            turn(1, "assistant", "answer", None),
            turn(2, "assistant", "Error: boom", None),
            turn(3, "user", "q2", Some("r2")),
            turn(4, "assistant", "partial", None),
        ],
    )
    .unwrap();
    let first = relay::get_relay_request_projection(&database, "p", "r1").unwrap();
    assert!(first.found && first.closed);
    assert_eq!(first.answer.as_deref(), Some("Error: boom"));
    assert_eq!(
        first.failure,
        Some(RelayFailure {
            interrupted: false,
            interruption_reason: None,
            content: "Error: boom".into()
        })
    );

    let second = relay::get_relay_request_projection(&database, "p", "r2").unwrap();
    assert!(second.found && !second.closed);
    assert_eq!(second.answer.as_deref(), Some("partial"));
    assert_eq!(second.failure, None);
}
