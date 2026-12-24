//! Replays `fixtures/repos/golden.json` (what coc's TypeScript review progress
//! and "Recently opened" stores answered) against `repos::pr_review_state`.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::repos::pr_review_state::{
    empty_review_progress, recent_opened_validation_json, review_progress_validation_json,
    PrReviewState, RecentOpenedInput, ReviewProgressInput, StorageScope, MAX_FILES_PER_SET,
    MAX_FILE_PATH_LENGTH, MAX_RECENT_OPENED_PULL_REQUESTS, MAX_RECENT_PR_TITLE_LENGTH,
    MAX_RECENT_PR_WEB_URL_LENGTH,
};
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    Json::parse(include_str!("fixtures/repos/golden.json")).expect("golden.json parses")
}

fn arr(value: Option<&Json>) -> &[Json] {
    value.and_then(Json::as_array).expect("an array")
}

fn str_of<'a>(op: &'a Json, key: &str) -> &'a str {
    op.get(key).and_then(Json::as_str).unwrap_or_else(|| panic!("{key} is a string"))
}

fn num(value: Option<&Json>) -> f64 {
    match value {
        Some(Json::Num(n)) => *n,
        other => panic!("not a number: {other:?}"),
    }
}

fn strings(value: Option<&Json>) -> Vec<String> {
    arr(value).iter().map(|v| v.as_str().unwrap().to_owned()).collect()
}

fn scope(op: &Json) -> StorageScope<'_> {
    match op.get("scope") {
        None => StorageScope::None,
        Some(Json::Str(text)) => StorageScope::Text(text),
        Some(obj @ Json::Obj(_)) => {
            StorageScope::Origin(obj.get("storageOriginId").and_then(Json::as_str))
        }
        Some(other) => panic!("unexpected scope {other:?}"),
    }
}

fn parsed(text: &str) -> String {
    Json::parse(text).expect("store answered JSON").stringify()
}

fn parsed_list(items: Vec<String>) -> String {
    Json::Arr(items.iter().map(|t| Json::parse(t).unwrap()).collect()).stringify()
}

#[test]
fn limits_match() {
    let g = golden();
    let limits = g.get("limits").unwrap();
    assert_eq!(num(limits.get("MAX_FILES_PER_SET")), MAX_FILES_PER_SET as f64);
    assert_eq!(num(limits.get("MAX_FILE_PATH_LENGTH")), MAX_FILE_PATH_LENGTH as f64);
    assert_eq!(
        num(limits.get("MAX_RECENT_OPENED_PULL_REQUESTS")),
        MAX_RECENT_OPENED_PULL_REQUESTS as f64
    );
    assert_eq!(num(limits.get("MAX_RECENT_PR_TITLE_LENGTH")), MAX_RECENT_PR_TITLE_LENGTH as f64);
    assert_eq!(
        num(limits.get("MAX_RECENT_PR_WEB_URL_LENGTH")),
        MAX_RECENT_PR_WEB_URL_LENGTH as f64
    );
    assert_eq!(
        empty_review_progress("repo", "1", "sha").stringify(),
        g.get("empty").unwrap().stringify()
    );
}

#[test]
fn validation_matches() {
    let g = golden();
    let validation = g.get("validation").unwrap();
    for case in arr(validation.get("review")) {
        let input = case.get("input").unwrap();
        assert_eq!(
            review_progress_validation_json(input).stringify(),
            case.get("output").unwrap().stringify(),
            "review input {}",
            input.stringify().chars().take(200).collect::<String>()
        );
    }
    for case in arr(validation.get("recent")) {
        let input = case.get("input").unwrap();
        assert_eq!(
            recent_opened_validation_json(input).stringify(),
            case.get("output").unwrap().stringify(),
            "recent input {}",
            input.stringify().chars().take(200).collect::<String>()
        );
    }
}

fn run_op(state: &PrReviewState, db: &Database, op: &Json, now: f64) -> Result<String, String> {
    let ws = || str_of(op, "ws");
    let repo = || str_of(op, "repo");
    let err = |e: coc_native_core::repos::pr_review_state::StateError| e.to_string();
    match str_of(op, "op") {
        "read" => state
            .read_review_progress(ws(), repo(), str_of(op, "pr"), str_of(op, "head"), scope(op))
            .map(|t| parsed(&t))
            .map_err(err),
        "write" => {
            let record = op.get("record").unwrap();
            let input = ReviewProgressInput {
                head_sha: str_of(record, "headSha").to_owned(),
                reviewed_files: strings(record.get("reviewedFiles")),
                visited_files: strings(record.get("visitedFiles")),
                last_selected_file: record
                    .get("lastSelectedFile")
                    .and_then(Json::as_str)
                    .map(str::to_owned),
            };
            let updated_at = op.get("updatedAt").and_then(Json::as_str);
            state
                .write_review_progress(
                    ws(),
                    repo(),
                    str_of(op, "pr"),
                    &input,
                    updated_at,
                    now,
                    scope(op),
                )
                .map(|t| parsed(&t))
                .map_err(err)
        }
        "list" => state.list_recent_opened(ws(), repo(), scope(op)).map(parsed_list).map_err(err),
        "record" => {
            let entry = op.get("entry").unwrap();
            let input = RecentOpenedInput {
                number: num(entry.get("number")),
                title: str_of(entry, "title").to_owned(),
                web_url: entry.get("webUrl").and_then(Json::as_str).map(str::to_owned),
            };
            let opened_at = op.get("openedAt").and_then(Json::as_str);
            state
                .record_recent_opened(ws(), repo(), &input, opened_at, now, scope(op))
                .map(parsed_list)
                .map_err(err)
        }
        "remove" => state
            .remove_recent_opened(ws(), repo(), num(op.get("number")), scope(op))
            .map(parsed_list)
            .map_err(err),
        "raw" => {
            db.prepare("INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (collection, workspace_id, id) DO UPDATE SET json = excluded.json")
                .run(&Parameters::Positional(vec![
                    Value::Text(str_of(op, "collection").into()),
                    Value::Text(ws().into()),
                    Value::Text(str_of(op, "id").into()),
                    Value::Text(str_of(op, "json").into()),
                    Value::Integer(0),
                ]))
                .unwrap();
            Ok("null".into())
        }
        other => panic!("unknown op {other}"),
    }
}

#[test]
fn store_scenarios_match() {
    let g = golden();
    for scenario in arr(g.get("scenarios")) {
        let name = str_of(scenario, "name");
        let db = chat_database::open();
        let state = PrReviewState::new(db.clone()).unwrap();
        let mut now = 0.0;
        for (index, op) in arr(scenario.get("ops")).iter().enumerate() {
            if let Some(Json::Num(n)) = op.get("now") {
                now = *n;
            }
            let actual = run_op(&state, &db, op, now);
            match (op.get("error"), actual) {
                (Some(Json::Str(expected)), Err(message)) => {
                    assert_eq!(&message, expected, "{name} op {index}")
                }
                (None, Ok(result)) => {
                    assert_eq!(result, op.get("result").unwrap().stringify(), "{name} op {index}")
                }
                (expected, actual) => {
                    panic!("{name} op {index}: expected {expected:?}, got {actual:?}")
                }
            }
        }
        let rows = db
            .prepare("SELECT collection, workspace_id, id, json, updated_at FROM documents ORDER BY collection, workspace_id, id")
            .all(&Parameters::None)
            .unwrap();
        let expected = arr(scenario.get("rows"));
        assert_eq!(rows.len(), expected.len(), "{name} rows");
        for (row, want) in rows.iter().zip(expected) {
            let text = |key: &str| match row.get(key) {
                Some(Value::Text(t)) => t.clone(),
                other => panic!("{key}: {other:?}"),
            };
            assert_eq!(text("collection"), str_of(want, "collection"), "{name}");
            assert_eq!(text("workspace_id"), str_of(want, "workspaceId"), "{name}");
            assert_eq!(text("id"), str_of(want, "id"), "{name}");
            assert_eq!(text("json"), str_of(want, "json"), "{name} json of {}", text("id"));
            let updated = match row.get("updated_at") {
                Some(Value::Integer(n)) => *n as f64,
                Some(Value::Real(n)) => *n,
                other => panic!("updated_at {other:?}"),
            };
            assert_eq!(updated, num(want.get("updatedAt")), "{name} updated_at");
        }
    }
}
