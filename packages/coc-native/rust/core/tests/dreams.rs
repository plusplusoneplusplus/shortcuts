//! Replays `fixtures/dreams/golden.json` (what coc's TypeScript dream logic
//! answered) against `dreams`: the candidate prefilter and fingerprint, every
//! store operation with the stored lists' JSON text, the analyzer and critic
//! prompts and answers, and the idle check. `dream_run.rs` replays its
//! selections and analyses.

#[path = "support/chat_database.rs"]
mod chat_database;

use std::collections::VecDeque;

use coc_native_core::dreams::analysis::{
    build_analysis_prompt, build_critic_prompt, normalize_analysis_candidates,
    parse_critic_response,
};
use coc_native_core::dreams::candidate::{build_dedup_fingerprint, prefilter_candidate};
use coc_native_core::dreams::idle::{check_idle_readiness, resolve_limits};
use coc_native_core::dreams::store::{DreamError, DreamStore, FixedClock};
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::transcripts::json::Json;

const GOLDEN: &str = include_str!("fixtures/dreams/golden.json");

fn golden() -> Json {
    Json::parse(GOLDEN).unwrap()
}

fn list<'a>(value: &'a Json, key: &str) -> &'a [Json] {
    value.get(key).and_then(Json::as_array).unwrap_or(&[])
}

fn text<'a>(value: &'a Json, key: &str) -> &'a str {
    value.get(key).and_then(Json::as_str).unwrap_or_else(|| panic!("{key} is a string"))
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

fn same(actual: &Json, expected: &Json, what: &str) {
    assert_eq!(actual.stringify(), expected.stringify(), "{what}");
}

#[test]
fn prefilter_matches_typescript() {
    let golden = golden();
    for case in list(&golden, "prefilter") {
        let input = case.get("input").unwrap();
        let expected = case.get("result").unwrap();
        let actual = match prefilter_candidate(input) {
            Ok(candidate) => obj(vec![("accepted", Json::Bool(true)), ("candidate", candidate)]),
            Err(reasons) => obj(vec![
                ("accepted", Json::Bool(false)),
                ("reasons", Json::Arr(reasons.into_iter().map(Json::Str).collect())),
            ]),
        };
        same(&actual, expected, &input.stringify());
    }
    for case in list(&golden, "fingerprints") {
        let input = case.get("input").unwrap();
        assert_eq!(
            build_dedup_fingerprint(
                text(input, "category"),
                text(input, "observedPattern"),
                text(input, "recommendation")
            ),
            text(case, "fingerprint"),
            "{}",
            input.stringify()
        );
    }
}

fn rows(database: &Database) -> Json {
    let rows = database
        .prepare("SELECT workspace_id, id, json FROM documents WHERE collection = 'dreams' ORDER BY workspace_id, id")
        .all(&Parameters::None)
        .unwrap();
    Json::Arr(
        rows.into_iter()
            .map(|row| {
                let text = |key: &str| match row.get(key) {
                    Some(Value::Text(t)) => Json::Str(t.clone()),
                    other => panic!("{key}: {other:?}"),
                };
                obj(vec![
                    ("workspace_id", text("workspace_id")),
                    ("id", text("id")),
                    ("json", text("json")),
                ])
            })
            .collect(),
    )
}

fn run_op(
    store: &DreamStore,
    op: &str,
    args: &[Json],
    clock: &mut FixedClock,
) -> Result<Json, DreamError> {
    let s = |i: usize| args[i].as_str().unwrap();
    let empty = Json::Obj(Vec::new());
    let arg = |i: usize| args.get(i).unwrap_or(&empty);
    let opt = |value: Option<Json>| value.unwrap_or(Json::Null);
    Ok(match op {
        "createRun" => store.create_run(arg(0), clock)?,
        "listRuns" => Json::Arr(store.list_runs(s(0))?),
        "getRun" => opt(store.get_run(s(0), s(1))?),
        "completeRun" => store.complete_run(s(0), s(1), arg(2), clock)?,
        "failRun" => store.fail_run(s(0), s(1), arg(2), clock)?,
        "listCoveredSourceRanges" => Json::Arr(store.list_covered_source_ranges(s(0))?),
        "createCandidate" => store.create_candidate(arg(0), clock)?,
        "listCards" => {
            let options = arg(1);
            let include_hidden = matches!(options.get("includeHidden"), Some(Json::Bool(true)));
            Json::Arr(store.list_cards(s(0), include_hidden, options.get("statuses"))?)
        }
        "getCard" => opt(store.get_card(s(0), s(1))?),
        "findCardsByFingerprint" => Json::Arr(store.find_cards_by_fingerprint(s(0), &args[1])?),
        "promoteCandidate" => store.promote_candidate(s(0), s(1), arg(2), clock)?,
        "approveCard" => store.approve_card(s(0), s(1), clock)?,
        "dismissCard" => store.dismiss_card(s(0), s(1), arg(2), clock)?,
        "convertCard" => store.convert_card(s(0), s(1), arg(2), clock)?,
        "markSuperseded" => store.mark_superseded(s(0), s(1), arg(2), clock)?,
        other => panic!("unknown op {other}"),
    })
}

#[test]
fn store_matches_typescript() {
    let golden = golden();
    for scenario in list(&golden, "store") {
        let name = text(scenario, "name");
        let database = chat_database::open();
        let store = DreamStore::new(database.clone()).unwrap();
        for (index, step) in list(scenario, "steps").iter().enumerate() {
            let op = text(step, "op");
            let what = format!("{name} #{index} {op}");
            if op == "seed" {
                database
                    .prepare("INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES ('dreams', ?, ?, ?, 0) ON CONFLICT (collection, workspace_id, id) DO UPDATE SET json = excluded.json")
                    .run(&Parameters::Positional(vec![
                        Value::Text(text(step, "workspaceId").into()),
                        Value::Text(text(step, "id").into()),
                        Value::Text(text(step, "json").into()),
                    ]))
                    .unwrap();
                continue;
            }
            let Some(Json::Num(now)) = step.get("nowMs") else { panic!("{what}: nowMs") };
            let mut clock = FixedClock {
                now_ms: *now as i64,
                suffixes: list(step, "suffixes")
                    .iter()
                    .map(|s| s.as_str().unwrap().to_owned())
                    .collect::<VecDeque<_>>(),
            };
            let outcome = run_op(&store, op, list(step, "args"), &mut clock);
            match (outcome, step.get("error")) {
                (Ok(result), None) => same(&result, step.get("result").unwrap(), &what),
                (Err(error), Some(expected)) => {
                    assert_eq!(error.to_string(), text(expected, "message"), "{what}");
                    let reasons = match &error {
                        DreamError::Prefilter(reasons) => Some(reasons.clone()),
                        _ => None,
                    };
                    let expected_reasons =
                        expected.get("reasons").and_then(Json::as_array).map(|r| {
                            r.iter().map(|s| s.as_str().unwrap().to_owned()).collect::<Vec<_>>()
                        });
                    assert_eq!(reasons, expected_reasons, "{what}");
                }
                (outcome, _) => panic!("{what}: {outcome:?} vs {}", step.stringify()),
            }
            assert!(clock.suffixes.is_empty(), "{what}: unused id suffixes");
            let expected_rows: Vec<Json> = list(step, "rows")
                .iter()
                .map(|row| {
                    obj(["workspace_id", "id", "json"]
                        .iter()
                        .map(|k| (*k, row.get(k).cloned().unwrap()))
                        .collect())
                })
                .collect();
            same(&rows(&database), &Json::Arr(expected_rows), &format!("{what} rows"));
        }
    }
}

#[test]
fn prompts_and_answers_match_typescript() {
    let golden = golden();
    for case in list(&golden, "analysisPrompts") {
        assert_eq!(build_analysis_prompt(case.get("input").unwrap()), text(case, "prompt"));
    }
    for case in list(&golden, "criticPrompts") {
        assert_eq!(build_critic_prompt(case.get("input").unwrap()), text(case, "prompt"));
    }
    for case in list(&golden, "normalize") {
        let actual = normalize_analysis_candidates(text(case, "raw"), case.get("options").unwrap());
        match (actual, case.get("result")) {
            (Ok(result), Some(expected)) => same(&result, expected, text(case, "raw")),
            (Err(error), None) => assert_eq!(error, text(case, "error")),
            (actual, _) => panic!("{actual:?} vs {}", case.stringify()),
        }
    }
    for case in list(&golden, "critic") {
        match (parse_critic_response(text(case, "raw")), case.get("decisions")) {
            (Ok(decisions), Some(expected)) => {
                same(&Json::Arr(decisions), expected, text(case, "raw"))
            }
            (Err(error), None) => assert_eq!(error, text(case, "error")),
            (actual, _) => panic!("{actual:?} vs {}", case.stringify()),
        }
    }
}

#[test]
fn idle_check_matches_typescript() {
    let golden = golden();
    for case in list(&golden, "idle") {
        let name = text(case, "name");
        let Some(latest) = case.get("latest").filter(|l| l.is_object()) else {
            // A workspace without chats; coc throws before the check.
            assert!(case.get("error").is_some(), "{name}");
            continue;
        };
        let latest_at = ["activityAt", "lastEventAt", "endTime", "startTime"]
            .iter()
            .find_map(|k| latest.get(k).cloned())
            .unwrap();
        let tasks: Vec<Json> = list(case, "tasks")
            .iter()
            .map(|task| {
                let mut entries = vec![("status", task.get("status").cloned().unwrap())];
                if let Some(repo) = task.get("repoId") {
                    entries.push(("repoId", repo.clone()));
                }
                if let Some(ws) = task.get("payload").and_then(|p| p.get("workspaceId")) {
                    entries.push(("payloadWorkspaceId", ws.clone()));
                }
                obj(entries)
            })
            .collect();
        let running: Vec<Json> = list(case, "running")
            .iter()
            .map(|r| {
                obj(vec![
                    ("processId", r.get("id").cloned().unwrap()),
                    ("turns", r.get("turns").cloned().unwrap()),
                ])
            })
            .collect();
        let options = case.get("options").unwrap();
        let mut input = vec![("workspaceId", Json::Str("ws-1".into()))];
        if let Some(min) = options.get("minIdleMs") {
            input.push(("minIdleMs", min.clone()));
        }
        if let Some(d @ Json::Num(_)) = case.get("defaultMinIdleMs") {
            input.push(("defaultMinIdleMs", d.clone()));
        }
        input.extend([
            ("nowMs", case.get("nowMs").cloned().unwrap()),
            ("tasks", Json::Arr(tasks)),
            ("runningChats", Json::Arr(running)),
            ("latestActivityAt", latest_at),
        ]);
        same(&check_idle_readiness(&obj(input)), case.get("result").unwrap(), name);
    }
}

#[test]
fn limits_follow_the_old_normalizers() {
    let limits = |input: &str| resolve_limits(&Json::parse(input).unwrap()).stringify();
    assert_eq!(limits("{}"), r#"{"conversationLimit":20,"idleCheckIntervalMs":300000}"#);
    assert_eq!(
        limits(r#"{"conversationLimit":0.5,"idleCheckIntervalMs":10}"#),
        r#"{"conversationLimit":1,"idleCheckIntervalMs":1000}"#
    );
    assert_eq!(
        limits(
            r#"{"conversationLimit":null,"defaultConversationLimit":7,"idleCheckIntervalMs":90000.9}"#
        ),
        r#"{"conversationLimit":7,"idleCheckIntervalMs":90000}"#
    );
    assert_eq!(
        limits(r#"{"conversationLimit":12.9,"defaultConversationLimit":7}"#),
        r#"{"conversationLimit":12,"idleCheckIntervalMs":300000}"#
    );
}
