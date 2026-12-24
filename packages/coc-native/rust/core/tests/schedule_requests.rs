//! Replays `fixtures/schedule_requests/golden.json` (what coc's TypeScript
//! schedule request parser and repo-event store answered) against
//! `schedules::request` and `schedules::repo_event_store`: every create and
//! update body, the mode and provider coercions, and the store scenarios with
//! the `documents` rows after every write.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::schedules::repo_event_store::{
    RepoEventStore, ITEM_CHAT_RETENTION_MS, REPO_EVENT_RETENTION_MS,
};
use coc_native_core::schedules::request::{
    normalize_schedule_mode, normalize_schedule_provider, parse_result_json,
    parse_schedule_create_body, parse_schedule_update_body, validate_schedule_input,
};
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::transcripts::json::Json;

const GOLDEN: &str = include_str!("fixtures/schedule_requests/golden.json");

fn golden() -> Json {
    Json::parse(GOLDEN).unwrap()
}

fn list<'a>(value: &'a Json, key: &str) -> &'a [Json] {
    value.get(key).and_then(Json::as_array).unwrap_or(&[])
}

fn text<'a>(value: &'a Json, key: &str) -> &'a str {
    value.get(key).and_then(Json::as_str).unwrap_or_else(|| panic!("{key} is a string"))
}

fn same(actual: &Json, expected: &Json, what: &str) {
    assert_eq!(actual.stringify(), expected.stringify(), "{what}");
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

#[test]
fn create_bodies_match_the_typescript() {
    let golden = golden();
    let cases = list(&golden, "create");
    assert!(cases.len() > 200);
    for case in cases {
        let body = case.get("body").unwrap();
        let validate = match validate_schedule_input(body) {
            Ok(()) => obj(vec![("valid", Json::Bool(true))]),
            Err(error) => obj(vec![("valid", Json::Bool(false)), ("error", Json::Str(error))]),
        };
        same(&validate, case.get("validate").unwrap(), &format!("validate {}", body.stringify()));
        let result = parse_result_json(&parse_schedule_create_body(body));
        same(&result, case.get("result").unwrap(), &format!("create {}", body.stringify()));
    }
}

#[test]
fn update_bodies_match_the_typescript() {
    let golden = golden();
    let cases = list(&golden, "update");
    assert!(cases.len() > 200);
    for case in cases {
        let body = case.get("body").unwrap();
        let result = parse_result_json(&parse_schedule_update_body(body));
        same(&result, case.get("result").unwrap(), &format!("update {}", body.stringify()));
    }
}

#[test]
fn modes_and_providers_match_the_typescript() {
    let golden = golden();
    for case in list(&golden, "modes") {
        let output =
            normalize_schedule_mode(case.get("input")).map_or(Json::Null, |m| Json::Str(m.into()));
        same(&output, case.get("output").unwrap(), &format!("mode {:?}", case.get("input")));
    }
    for case in list(&golden, "providers") {
        let output = normalize_schedule_provider(case.get("input"))
            .map_or(Json::Null, |p| Json::Str(p.into()));
        same(&output, case.get("output").unwrap(), &format!("provider {:?}", case.get("input")));
    }
    let constants = golden.get("constants").unwrap();
    same(
        &Json::Num(REPO_EVENT_RETENTION_MS as f64),
        constants.get("repoEventRetentionMs").unwrap(),
        "retention",
    );
    same(
        &Json::Num(ITEM_CHAT_RETENTION_MS as f64),
        constants.get("itemChatRetentionMs").unwrap(),
        "chat retention",
    );
}

fn table(database: &Database) -> Vec<String> {
    database
        .prepare("SELECT collection, workspace_id, id, json, updated_at FROM documents ORDER BY collection, workspace_id, id")
        .all(&Parameters::Positional(Vec::new()))
        .unwrap()
        .into_iter()
        .map(|row| {
            let cell = |key: &str| match row.get(key) {
                Some(Value::Text(text)) => text.clone(),
                Some(Value::Integer(n)) => n.to_string(),
                other => panic!("{key}: {other:?}"),
            };
            format!("{} {} {} {} {}", cell("collection"), cell("workspace_id"), cell("id"), cell("json"), cell("updated_at"))
        })
        .collect()
}

fn expected_table(rows: &[Json]) -> Vec<String> {
    rows.iter()
        .map(|row| {
            let n = match row.get("updated_at") {
                Some(Json::Num(n)) => *n as i64,
                other => panic!("updated_at {other:?}"),
            };
            format!(
                "{} {} {} {} {n}",
                text(row, "collection"),
                text(row, "workspace_id"),
                text(row, "id"),
                text(row, "json")
            )
        })
        .collect()
}

#[test]
fn repo_event_store_scenarios_match_the_typescript() {
    let golden = golden();
    for scenario in list(&golden, "scenarios") {
        let name = text(scenario, "name");
        let database = chat_database::open();
        let mut store: Option<RepoEventStore> = None;
        for (index, op) in list(scenario, "ops").iter().enumerate() {
            let what = format!("{name} #{index}");
            let kind = text(op, "op");
            if kind == "advance" {
                continue;
            }
            if kind == "open" {
                store = Some(RepoEventStore::new(database.clone()).unwrap());
                continue;
            }
            let store = store.as_mut().unwrap();
            let now = match op.get("now") {
                Some(Json::Num(n)) => *n as i64,
                _ => panic!("{what}: now"),
            };
            let args = list(op, "args");
            let s = |i: usize| args[i].as_str().unwrap();
            let read: Option<Json> = match kind {
                "getCursor" => Some(
                    store
                        .get_cursor(s(0), s(1))
                        .unwrap()
                        .map_or(Json::Null, |t| Json::parse(&t).unwrap()),
                ),
                "hasReceipt" => Some(Json::Bool(store.has_receipt(s(0), s(1), s(2)).unwrap())),
                "getItemChat" => Some(
                    store
                        .get_item_chat(s(0), s(1), s(2))
                        .unwrap()
                        .map_or(Json::Null, |t| Json::parse(&t).unwrap()),
                ),
                "listSkips" => Some(Json::Arr(store.list_skips(s(0), s(1)).unwrap())),
                "putCursor" => {
                    store.put_cursor(s(0), s(1), &args[2], now).unwrap();
                    None
                }
                "retainCursors" => {
                    let keep: Vec<String> = args[1]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|k| k.as_str().unwrap().to_owned())
                        .collect();
                    store.retain_cursors(s(0), &keep).unwrap();
                    None
                }
                "putReceipt" => {
                    store.put_receipt(s(0), s(1), s(2), now).unwrap();
                    None
                }
                "putItemChat" => {
                    store.put_item_chat(s(0), s(1), s(2), s(3), now).unwrap();
                    None
                }
                "addSkip" => {
                    store.add_skip(s(0), s(1), &args[2], now).unwrap();
                    None
                }
                "removeSchedule" => {
                    store.remove_schedule(s(0), s(1)).unwrap();
                    None
                }
                "prune" => {
                    store.prune(now).unwrap();
                    None
                }
                other => panic!("{what}: unknown op {other}"),
            };
            match read {
                Some(value) => same(&value, op.get("value").unwrap(), &what),
                None => {
                    if let Some(rows) = op.get("table").and_then(Json::as_array) {
                        assert_eq!(table(&database), expected_table(rows), "{what}");
                    }
                }
            }
        }
    }
}
