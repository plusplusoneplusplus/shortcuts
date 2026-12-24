//! Replays `fixtures/storage_stores/golden.json`, recorded from coc's
//! pre-port DocumentCollection, TurnPerformanceStore and
//! ConversationToolInventoryStore: every step's answer or error, in order,
//! over one database.

#[path = "support/chat_database.rs"]
mod chat_database;

use std::collections::HashMap;
use std::path::Path;

use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::store::documents::{note_written, Documents};
use coc_native_core::store::schema;
use coc_native_core::store::tool_inventory::{
    begin_turn, ensure_tool_inventory_table, read_inventory, record_inventory, Inventory,
    InventoryTurn,
};
use coc_native_core::store::turn_performance::{
    delete_all_turns, ensure_turn_performance_table, prune_turns, query_turns, record_turn,
    TurnPerformanceFilter, TurnPerformanceRecord,
};

fn golden(part: &str) -> Js {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/storage_stores/golden.json");
    Js::parse(&std::fs::read_to_string(path).unwrap()).unwrap().prop(part)
}

fn items(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        other => panic!("expected a list, got {other:?}"),
    }
}

fn string(value: &Js) -> String {
    opt_string(value).unwrap_or_else(|| panic!("expected text, got {value:?}"))
}

fn opt_string(value: &Js) -> Option<String> {
    match value {
        Js::Str(text) => Some(text.clone()),
        _ => None,
    }
}

fn number(value: &Js) -> f64 {
    opt_number(value).unwrap_or_else(|| panic!("expected a number, got {value:?}"))
}

fn opt_number(value: &Js) -> Option<f64> {
    match value {
        Js::Num(number) => Some(*number),
        _ => None,
    }
}

fn strings(list: Vec<String>) -> Js {
    Js::Arr(list.into_iter().map(Js::Str).collect())
}

/// Compares a step with what was recorded, as JSON text.
fn check(at: usize, step: &Js, got: Result<Js, String>) {
    let expected = match opt_string(&step.prop("error")) {
        Some(error) => Err(error),
        None => Ok(step.prop("answer").to_json()),
    };
    assert_eq!(got.map(|answer| answer.to_json()), expected, "step {at}: {}", step.to_json());
}

fn memory() -> Database {
    chat_database::open()
}

#[test]
fn documents_answer_like_the_typescript() {
    let golden = golden("documents");
    let database = memory();
    let collections: HashMap<&str, Documents> = ["things", "others"]
        .map(|name| (name, Documents::new(database.clone(), name).unwrap()))
        .into();
    let json = |text: Option<String>| text.map_or(Js::Undef, |text| Js::parse(&text).unwrap());
    let rows = |rows: &[(String, String)]| {
        Js::Arr(rows.iter().map(|(_, text)| Js::parse(text).unwrap()).collect())
    };
    for (at, step) in items(golden.prop("steps")).iter().enumerate() {
        let documents = &collections[string(&step.prop("collection")).as_str()];
        let args = items(step.prop("args"));
        let arg = |index: usize| string(&args[index]);
        let answer = match string(&step.prop("op")).as_str() {
            "put" => {
                let value = args[2].to_json();
                documents.put(&arg(0), &arg(1), &value, number(&args[3]) as i64).unwrap();
                Js::Undef
            }
            "get" => json(documents.get(&arg(0), &arg(1)).unwrap()),
            "getCached" => json(documents.get_cached(&arg(0), &arg(1)).unwrap()),
            "list" => rows(&documents.list(&arg(0)).unwrap()),
            "listCached" => rows(&documents.list_cached(&arg(0)).unwrap()),
            "listIds" => strings(documents.list_ids(&arg(0)).unwrap()),
            "listWorkspaceIds" => strings(documents.list_workspace_ids().unwrap()),
            "delete" => Js::Bool(documents.delete(&arg(0), &arg(1)).unwrap()),
            "deleteOlderThan" => {
                Js::Num(documents.delete_older_than(number(&args[0]) as i64).unwrap() as f64)
            }
            op => panic!("unknown op {op}"),
        };
        check(at, step, Ok(answer));
    }
    let left = database
        .prepare("SELECT * FROM documents ORDER BY collection, workspace_id, id")
        .all(&Parameters::Positional(Vec::new()))
        .unwrap();
    let expected = items(golden.prop("rows"));
    assert_eq!(left.len(), expected.len());
    for (row, expected) in left.iter().zip(&expected) {
        for column in ["collection", "workspace_id", "id", "json"] {
            assert_eq!(row.get(column), Some(&Value::Text(string(&expected.prop(column)))));
        }
        let updated_at = number(&expected.prop("updated_at")) as i64;
        assert_eq!(row.get("updated_at"), Some(&Value::Integer(updated_at)));
    }
}

#[test]
fn cached_documents_change_only_after_a_noted_write() {
    let database = memory();
    let documents = Documents::new(database.clone(), "things").unwrap();
    documents.put("ws", "a", "1", 0).unwrap();
    assert_eq!(documents.get_cached("ws", "a").unwrap().as_deref(), Some("1"));
    database.exec("UPDATE documents SET json = '2'").unwrap();
    assert_eq!(documents.get("ws", "a").unwrap().as_deref(), Some("2"));
    note_written();
    assert_eq!(documents.get_cached("ws", "a").unwrap().as_deref(), Some("2"));
    assert_eq!(documents.get_cached("ws", "missing").unwrap(), None);
}

fn performance(event: &Js) -> TurnPerformanceRecord {
    let text = |key: &str| string(&event.prop(key));
    let optional = |key: &str| opt_string(&event.prop(key));
    let count = |key: &str| opt_number(&event.prop(key));
    TurnPerformanceRecord {
        id: text("id"),
        process_id: text("processId"),
        turn_index: number(&event.prop("turnIndex")),
        workspace_id: optional("workspaceId"),
        provider: optional("provider"),
        model: optional("model"),
        effort_tier: optional("effortTier"),
        mode: optional("mode"),
        kind: optional("kind"),
        enqueued_at: optional("enqueuedAt"),
        started_at: text("startedAt"),
        first_output_at: optional("firstOutputAt"),
        ended_at: text("endedAt"),
        ttft_ms: count("ttftMs"),
        queue_wait_ms: count("queueWaitMs"),
        generation_ms: count("generationMs"),
        wall_ms: number(&event.prop("wallMs")),
        input_tokens: count("inputTokens"),
        output_tokens: count("outputTokens"),
        total_tokens: count("totalTokens"),
        tps_generation: count("tpsGeneration"),
        tps_wall: count("tpsWall"),
        status: text("status"),
    }
}

#[test]
fn turn_performance_answers_like_the_typescript() {
    let database = memory();
    ensure_turn_performance_table(&database).unwrap();
    ensure_turn_performance_table(&database).unwrap();
    for (at, step) in items(golden("turnPerformance").prop("steps")).iter().enumerate() {
        let args = items(step.prop("args"));
        match string(&step.prop("op")).as_str() {
            "record" => {
                let done = record_turn(&database, &performance(&args[0]));
                check(at, step, done.map(|()| Js::Bool(true)).map_err(|e| e.to_string()));
            }
            "queryEvents" => {
                let query = &args[0];
                let statuses = match query.prop("statuses") {
                    Js::Arr(list) => list.iter().map(string).collect(),
                    _ => Vec::new(),
                };
                let found = query_turns(
                    &database,
                    &TurnPerformanceFilter {
                        days: opt_number(&query.prop("days"))
                            .map(|days| (days, number(&query.prop("now")))),
                        process_id: opt_string(&query.prop("processId")),
                        first_turn_only: query.prop("firstTurnOnly").truthy(),
                        statuses,
                    },
                );
                match opt_string(&step.prop("error")) {
                    Some(error) => assert_eq!(found.unwrap_err().to_string(), error, "step {at}"),
                    None => {
                        let expected: Vec<_> =
                            items(step.prop("answer")).iter().map(performance).collect();
                        assert_eq!(found.unwrap(), expected, "step {at}");
                    }
                }
            }
            "pruneOlderThan" => {
                let removed = prune_turns(&database, &string(&args[0])).unwrap();
                check(at, step, Ok(Js::Num(removed as f64)));
            }
            "deleteAll" => {
                delete_all_turns(&database).unwrap();
                check(at, step, Ok(Js::Undef));
            }
            op => panic!("unknown op {op}"),
        }
    }
}

fn turn(value: &Js) -> InventoryTurn {
    let text = |key: &str| string(&value.prop(key));
    InventoryTurn {
        workspace_id: text("workspaceId"),
        process_id: text("processId"),
        turn_id: text("turnId"),
        turn_index: number(&value.prop("turnIndex")),
        provider: text("provider"),
        started_at: text("startedAt"),
    }
}

/// The recorded `{ state, turn, snapshot }`.
fn inventory(value: &Js) -> Option<Inventory> {
    if *value == Js::Undef {
        return None;
    }
    Some(match string(&value.prop("state")).as_str() {
        "unavailable" => Inventory::Unavailable,
        "pending" => Inventory::Pending(turn(&value.prop("turn"))),
        _ => Inventory::Captured(turn(&value.prop("turn")), value.prop("snapshot").to_json()),
    })
}

#[test]
fn tool_inventory_answers_like_the_typescript() {
    let database = memory();
    schema::initialize(&database).unwrap();
    ensure_tool_inventory_table(&database).unwrap();
    database
        .exec(
            "INSERT INTO processes (id, workspace_id, status, start_time) VALUES
                ('p1', 'ws1', 'running', 'x'), ('p2', 'ws2', 'running', 'x')",
        )
        .unwrap();
    for (at, step) in items(golden("toolInventory").prop("steps")).iter().enumerate() {
        let args = items(step.prop("args"));
        match string(&step.prop("op")).as_str() {
            "begin" => {
                let begun = match step.prop("answer") {
                    Js::Undef => InventoryTurn {
                        workspace_id: string(&args[0]),
                        process_id: string(&args[1]),
                        provider: string(&args[2]),
                        turn_index: number(&args[3]),
                        turn_id: "refused".into(),
                        started_at: "refused".into(),
                    },
                    answer => turn(&answer),
                };
                let done = begin_turn(&database, &begun).map_err(|e| e.to_string());
                check(at, step, done.map(|()| step.prop("answer")));
            }
            "record" => {
                let done = record_inventory(&database, &turn(&args[0]), &args[1].to_json(), &[]);
                check(at, step, done.map(Js::Bool).map_err(|e| e.to_string()));
            }
            "get" => {
                let found = read_inventory(&database, &string(&args[0]), &string(&args[1]));
                match opt_string(&step.prop("error")) {
                    Some(error) => assert_eq!(found.unwrap_err().to_string(), error, "step {at}"),
                    None => {
                        assert_eq!(found.unwrap(), inventory(&step.prop("answer")), "step {at}");
                    }
                }
            }
            "store" => {
                let text = match opt_number(&step.prop("repeat")) {
                    Some(length) => "x".repeat(length as usize),
                    None => string(&args[0]),
                };
                database
                    .prepare("UPDATE conversation_tool_inventory SET snapshot = ?")
                    .run(&Parameters::Positional(vec![Value::Text(text)]))
                    .unwrap();
            }
            op => panic!("unknown op {op}"),
        }
    }
}

#[test]
fn a_tool_with_an_unsafe_schema_is_left_out_and_marks_its_source_partial() {
    let database = memory();
    schema::initialize(&database).unwrap();
    ensure_tool_inventory_table(&database).unwrap();
    database
        .exec(
            "INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p', 'w', 'running', 'x')",
        )
        .unwrap();
    let turn = InventoryTurn {
        workspace_id: "w".into(),
        process_id: "p".into(),
        turn_id: "t".into(),
        turn_index: 0.0,
        provider: "codex".into(),
        started_at: "2026-06-10T00:00:00.000Z".into(),
    };
    begin_turn(&database, &turn).unwrap();
    let json = r#"{"version":1,"provider":"codex","capturedAt":"2026-06-10T00:00:00.000Z","truncated":false,"categories":[{"source":"builtin","status":"complete"},{"source":"coc","status":"complete"},{"source":"mcp","status":"complete"}],"tools":[{"name":"a","source":"coc","inputSchema":{}},{"name":"b","source":"builtin"}]}"#;
    assert!(record_inventory(&database, &turn, json, &[0, 9]).unwrap());
    let Some(Inventory::Captured(_, snapshot)) = read_inventory(&database, "w", "p").unwrap()
    else {
        panic!("expected a capture");
    };
    let snapshot = Js::parse(&snapshot).unwrap();
    assert_eq!(items(snapshot.prop("tools")).len(), 1);
    assert_eq!(snapshot.prop("truncated"), Js::Bool(true));
    let categories = items(snapshot.prop("categories"));
    assert_eq!(categories[1].prop("status"), Js::str("partial"));
    assert_eq!(categories[0].prop("status"), Js::str("complete"));
}
