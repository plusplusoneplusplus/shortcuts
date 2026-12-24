//! Chat lists of `store::process_index`. forge's
//! `sqlite-process-store-index-golden.test.ts` replays
//! `fixtures/process_index/golden.json` against them end to end.

#[path = "support/chat_database.rs"]
mod chat_database;

use std::collections::HashMap;

use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::{Database, Parameters, Row, Value};
use coc_native_core::store::process_index::{self, ReplyPreviews};
use coc_native_core::store::{process, schema};
use serde_json::Value as Json;

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn row(entries: &[(&str, Value)]) -> Row {
    entries.iter().map(|(name, value)| ((*name).to_owned(), value.clone())).collect()
}

fn open() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    database
}

fn add_chat(database: &Database, id: &str, status: &str, start: &str, reply: &str, timeline: &str) {
    let at = "2026-01-01T00:00:00.000Z";
    let process = row(&[
        ("id", text(id)),
        ("workspace_id", text("ws")),
        ("type", text("chat")),
        ("status", text(status)),
        ("start_time", text(start)),
        ("last_event_at", text(at)),
    ]);
    let turn = |index: i64, role: &str, content: &str, timeline: &str| {
        row(&[
            ("process_id", text(id)),
            ("turn_index", Value::Integer(index)),
            ("role", text(role)),
            ("content", text(content)),
            ("timeline", text(timeline)),
            ("timestamp", text(at)),
        ])
    };
    let turns = [turn(0, "user", "ask", "[]"), turn(1, "assistant", reply, timeline)];
    process::insert_process(database, &process, &turns).unwrap();
}

fn summaries(database: &Database, cache: &ReplyPreviews) -> Vec<Json> {
    let page =
        process_index::summaries_json(database, cache, &ProcessFilter::default(), &HashMap::new())
            .unwrap();
    serde_json::from_str::<Json>(&page).unwrap()["entries"].as_array().unwrap().clone()
}

#[test]
fn heads_come_from_the_covering_index() {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    for statuses in [0, 2] {
        let mut values = vec![text("ws")];
        values.extend((0..statuses).map(|_| text("completed")));
        let plan = database
            .prepare(format!("EXPLAIN QUERY PLAN {}", process_index::heads_sql(statuses)))
            .all(&Parameters::Positional(values))
            .unwrap();
        let covered = plan.iter().any(|step| match &step["detail"] {
            Value::Text(detail) => detail.contains("USING COVERING INDEX idx_processes_ws_heads"),
            _ => false,
        });
        assert!(covered, "{plan:?}");
    }
    assert_eq!(process_index::heads_json(&database, "ws", &[]).unwrap(), "[]");
}

#[test]
fn previews_a_reply_whose_text_was_cut_inside_an_emoji() {
    let database = open();
    let timeline = r#"[{"type":"content","timestamp":"2026-01-01T00:00:00.000Z","content":"Kept \\ud83d \ud83d\ude00 half \ud83d"}]"#;
    add_chat(&database, "cut", "completed", "2026-01-01T00:00:00.000Z", "opening", timeline);
    let entries = summaries(&database, &ReplyPreviews::default());
    assert_eq!(entries[0]["lastReplyPreview"], "Kept \\ud83d 😀 half \u{fffd}");
}

#[test]
fn keeps_a_preview_until_the_chat_moves() {
    let database = open();
    for id in ["a", "b", "c", "d", "e", "f"] {
        let reply = format!("reply {id}");
        add_chat(&database, id, "completed", "2026-01-01T00:00:00.000Z", &reply, "[]");
    }
    let cache = ReplyPreviews::default();
    for entry in summaries(&database, &cache) {
        let id = entry["id"].as_str().unwrap();
        assert_eq!(entry["lastReplyPreview"], format!("reply {id}"));
    }
    process::update_turn_content(&database, "a", 1, "edited").unwrap();
    let preview = |cache| {
        let entries = summaries(&database, cache);
        entries.iter().find(|entry| entry["id"] == "a").unwrap()["lastReplyPreview"].clone()
    };
    assert_eq!(preview(&cache), "reply a");
    assert_eq!(preview(&ReplyPreviews::default()), "edited");
}

#[test]
fn a_date_that_does_not_parse_stays_as_stored() {
    let database = open();
    add_chat(&database, "odd", "queued", "soon", "x", "[]");
    let entries = summaries(&database, &ReplyPreviews::default());
    assert_eq!(entries[0]["startTime"], "soon");
}
