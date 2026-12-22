//! Replays `fixtures/repo_event_diff/golden.json`, recorded from coc's
//! pre-port `repo-event-diff.ts` over chains of polls.

use std::path::Path;

use coc_native_core::schedules::repo_event_diff::{
    diff_repo_items, DiffInput, MAX_SNAPSHOT_ITEMS, SNAPSHOT_RETENTION_MS,
};
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    let text = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/repo_event_diff/golden.json"),
    )
    .unwrap();
    Json::parse(&text).unwrap()
}

#[test]
fn diff_matches_typescript() {
    let golden = golden();
    assert_eq!(golden.get("retentionMs"), Some(&Json::Num(SNAPSHOT_RETENTION_MS)));
    assert_eq!(golden.get("maxItems"), Some(&Json::Num(MAX_SNAPSHOT_ITEMS as f64)));
    let cases = golden.get("cases").and_then(Json::as_array).unwrap();
    for (index, case) in cases.iter().enumerate() {
        let input = case.get("input").unwrap();
        let Some(Json::Obj(previous)) = input.get("previous") else { panic!("previous") };
        let now_ms = match input.get("nowMs") {
            Some(Json::Num(n)) => *n,
            _ => f64::NAN,
        };
        let result = diff_repo_items(&DiffInput {
            kind: input.get("kind").and_then(Json::as_str).unwrap(),
            repo: input.get("repo").and_then(Json::as_str).unwrap(),
            previous,
            page: input.get("page").and_then(Json::as_array).unwrap(),
            new_since: input.get("newSince").and_then(Json::as_str).unwrap(),
            now_ms,
        });
        let output = case.get("output").unwrap();
        match (result, output.get("ok")) {
            (Ok(result), Some(expected)) => {
                let actual = Json::Obj(vec![
                    ("events".into(), Json::Arr(result.events)),
                    ("snapshot".into(), Json::Obj(result.snapshot)),
                ]);
                // Text equality: key order is part of the contract.
                assert_eq!(actual.stringify(), expected.stringify(), "case {index}");
            }
            (Err(error), None) => {
                assert_eq!(Some(error.as_str()), output.get("error").and_then(Json::as_str));
            }
            (result, _) => panic!("case {index}: unexpected {:?}", result.err()),
        }
    }
}
