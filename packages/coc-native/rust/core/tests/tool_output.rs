//! Replays `fixtures/tool_output/golden.json` (what forge's TypeScript
//! `tool-output-dedupe` answered) against `store::tool_output`, then checks
//! that the store packs on insert and unpacks on every read.

use coc_native_core::sqlite::{Database, Parameters, Row, Value};
use coc_native_core::store::tool_output::{
    compact_result_batch, compact_stored_process_result, compact_stored_turn, compact_turn_batch,
    pack_turn_tool_data, process_result_text, unpack_turn_tool_data,
};
use coc_native_core::store::{process, schema};
use serde_json::Value as Json;

fn golden() -> Json {
    serde_json::from_str(include_str!("fixtures/tool_output/golden.json")).unwrap()
}

fn opt(value: &Json) -> Option<&str> {
    value.as_str()
}

#[test]
fn pack_matches_typescript() {
    let golden = golden();
    for case in golden["pack"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let (timeline, tool_calls) =
            pack_turn_tool_data(case["timeline"].as_str().unwrap(), opt(&case["toolCalls"]));
        assert_eq!(timeline, case["packed"]["timeline"].as_str().unwrap(), "{name}: timeline");
        assert_eq!(tool_calls.as_deref(), opt(&case["packed"]["toolCalls"]), "{name}: tool calls");
    }
}

#[test]
fn unpack_matches_typescript() {
    let golden = golden();
    for case in golden["unpack"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let tool_calls = opt(&case["toolCalls"]);
        let timeline = opt(&case["timeline"]);
        let (got_calls, got_timeline) = match unpack_turn_tool_data(tool_calls, timeline) {
            Some((calls, timeline)) => (calls, timeline),
            None => (tool_calls.map(str::to_owned), timeline.map(str::to_owned)),
        };
        assert_eq!(got_calls.as_deref(), opt(&case["restored"]["toolCalls"]), "{name}: tool calls");
        assert_eq!(got_timeline.as_deref(), opt(&case["restored"]["timeline"]), "{name}: timeline");
    }
}

#[test]
fn compact_turn_matches_typescript() {
    let golden = golden();
    for case in golden["compactTurn"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let got = compact_stored_turn(opt(&case["toolCalls"]), opt(&case["timeline"]));
        let expected = &case["compacted"];
        match got {
            None => assert!(expected.is_null(), "{name}: expected a rewrite"),
            Some((calls, timeline)) => {
                assert!(!expected.is_null(), "{name}: expected no rewrite");
                assert_eq!(calls.as_deref(), opt(&expected["toolCalls"]), "{name}: tool calls");
                assert_eq!(timeline, expected["timeline"].as_str().unwrap(), "{name}: timeline");
            }
        }
    }
}

#[test]
fn compact_result_matches_typescript() {
    let golden = golden();
    for case in golden["compactResult"].as_array().unwrap() {
        let input = opt(&case["input"]);
        assert_eq!(
            compact_stored_process_result(input).as_deref(),
            opt(&case["compacted"]),
            "{input:?}"
        );
    }
    for case in golden["resultText"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        assert_eq!(process_result_text(input), case["text"].as_str().unwrap(), "{input}");
    }
}

fn database() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let database = Database::open(dir.path().join("coc.db"), false).unwrap();
    schema::initialize(&database).unwrap();
    (dir, database)
}

fn row(entries: &[(&str, Value)]) -> Row {
    entries.iter().map(|(k, v)| ((*k).to_owned(), v.clone())).collect()
}

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn stored(database: &Database) -> (Option<String>, Option<String>) {
    let row = database
        .prepare("SELECT tool_calls, timeline FROM conversation_turns WHERE turn_index = 1")
        .get(&Parameters::Positional(vec![]))
        .unwrap()
        .unwrap();
    let get = |column: &str| match row.get(column) {
        Some(Value::Text(text)) => Some(text.clone()),
        _ => None,
    };
    (get("tool_calls"), get("timeline"))
}

fn parsed(value: Option<&Value>) -> Json {
    match value {
        Some(Value::Text(text)) => serde_json::from_str(text).unwrap(),
        other => panic!("not text: {other:?}"),
    }
}

#[test]
fn store_packs_on_insert_and_unpacks_on_read() {
    let golden = golden();
    let case = &golden["pack"][0];
    let (_dir, database) = database();
    let process = row(&[
        ("id", text("p1")),
        ("workspace_id", text("ws")),
        ("status", text("running")),
        ("start_time", text("2026-01-01T00:00:00.000Z")),
        ("stale", Value::Integer(0)),
        ("archived", Value::Integer(0)),
    ]);
    let turn = |index: i64, tool_calls: Option<&str>, timeline: &str| {
        row(&[
            ("process_id", text("p1")),
            ("turn_index", Value::Integer(index)),
            ("role", text("assistant")),
            ("content", text("c")),
            ("timestamp", text("2026-01-01T00:00:00.000Z")),
            ("streaming", Value::Integer(0)),
            ("interrupted", Value::Integer(0)),
            ("tool_calls", tool_calls.map_or(Value::Null, text)),
            ("timeline", text(timeline)),
        ])
    };
    let plain_calls = case["toolCalls"].as_str().unwrap();
    let plain_timeline = case["timeline"].as_str().unwrap();
    process::insert_process(&database, &process, &[turn(0, None, "[]")]).unwrap();
    process::insert_turns(&database, &[turn(1, Some(plain_calls), plain_timeline)]).unwrap();

    let (calls, timeline) = stored(&database);
    assert_eq!(calls.as_deref(), case["packed"]["toolCalls"].as_str());
    assert_eq!(timeline.as_deref(), case["packed"]["timeline"].as_str());

    for rows in [
        process::get_turn_rows(&database, "p1").unwrap(),
        process::get_process(&database, "p1").unwrap().unwrap().turns,
        process::get_process_history(&database, "p1", None, 10, None, true).unwrap().unwrap().turns,
    ] {
        // Restored fields land last, as the TypeScript restore put them.
        assert_eq!(parsed(rows[1].get("tool_calls")), parsed(Some(&text(plain_calls))));
        assert_eq!(parsed(rows[1].get("timeline")), parsed(Some(&text(plain_timeline))));
    }

    // Rows stored before packing are compacted in batches and read the same.
    database
        .prepare("UPDATE conversation_turns SET tool_calls = ?, timeline = ? WHERE turn_index = 1")
        .run(&Parameters::Positional(vec![text(plain_calls), text(plain_timeline)]))
        .unwrap();
    let first = compact_turn_batch(&database, 0, 1).unwrap();
    assert_eq!((first.scanned, first.rewritten), (1, 0));
    let second = compact_turn_batch(&database, first.last_id, 1).unwrap();
    assert_eq!((second.scanned, second.rewritten), (1, 1));
    assert!(second.bytes_after < second.bytes_before);
    assert_eq!(compact_turn_batch(&database, second.last_id, 1).unwrap().scanned, 0);
    let (calls, timeline) = stored(&database);
    assert_eq!(calls.as_deref(), case["packed"]["toolCalls"].as_str());
    assert_eq!(timeline.as_deref(), case["packed"]["timeline"].as_str());

    process::update_process(
        &database,
        "p1",
        &[("result".to_owned(), text(r#"{"response":"r","timeline":[1]}"#))],
        None,
    )
    .unwrap();
    let results = compact_result_batch(&database, 0, 10).unwrap();
    assert_eq!((results.scanned, results.rewritten), (1, 1));
    let record = process::get_process(&database, "p1").unwrap().unwrap();
    assert_eq!(record.process.get("result"), Some(&text(r#"{"response":"r"}"#)));
}
