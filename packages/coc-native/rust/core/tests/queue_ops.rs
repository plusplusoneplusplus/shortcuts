//! Replays `fixtures/queue_ops/golden.json`, recorded from coc's pre-port
//! `queue-ops.ts` and `MultiRepoQueueRouter` (see `generate-golden.cjs`):
//! the request checks, the history merge and the repo id <-> path registry
//! in both path flavours.

use coc_native_core::queue_ops::history::{merge_history, HistoryQuery, HistoryRowKey};
use coc_native_core::queue_ops::input::{self, JsInput, OpError};
use coc_native_core::queue_ops::repo_paths::RepoIdPaths;
use serde_json::{json, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/queue_ops/golden.json")).expect("golden parses")
}

/// Decodes the tagged values JSON cannot hold; `None` is `undefined`.
fn num(v: &Value) -> Option<f64> {
    match v.get("$").and_then(Value::as_str) {
        Some("undefined") => None,
        Some("NaN") => Some(f64::NAN),
        Some("Infinity") => Some(f64::INFINITY),
        Some("-Infinity") => Some(f64::NEG_INFINITY),
        Some("-0") => Some(-0.0),
        _ => v.as_f64(),
    }
}

fn same(a: Option<f64>, b: Option<f64>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => {
            (x.is_nan() && y.is_nan()) || (x == y && x.is_sign_negative() == y.is_sign_negative())
        }
        (None, None) => true,
        _ => false,
    }
}

fn js(v: &Value) -> JsInput {
    JsInput {
        kind: v["kind"].as_str().unwrap().to_owned(),
        number: v.get("number").and_then(num),
        text: v["text"].as_str().unwrap().to_owned(),
    }
}

fn err(e: &OpError) -> Value {
    json!({ "status": e.status, "message": e.message })
}

fn cases<'a>(g: &'a Value, key: &str) -> &'a Vec<Value> {
    g["validators"][key].as_array().expect(key)
}

#[test]
fn valid_task_types_match() {
    let g = golden();
    let expected: Vec<String> = serde_json::from_value(g["validTaskTypes"].clone()).unwrap();
    assert_eq!(input::valid_task_types(), expected);
}

#[test]
fn pause_scope_and_required_scope() {
    let g = golden();
    for c in cases(&g, "pauseScope") {
        match input::pause_scope(&js(&c["input"])) {
            Ok(s) => {
                assert_eq!(s.map(str::to_owned), c["scope"].as_str().map(str::to_owned), "{c}")
            }
            Err(e) => assert_eq!(err(&e), c["error"], "{c}"),
        }
    }
    for c in cases(&g, "requiredScope") {
        match input::required_scope(&js(&c["input"])) {
            Ok(s) => assert_eq!(json!(s), c["scope"], "{c}"),
            Err(e) => assert_eq!(err(&e), c["error"], "{c}"),
        }
    }
}

#[test]
fn duration_hours() {
    let g = golden();
    for c in cases(&g, "durationHours") {
        match input::duration_hours(&js(&c["input"])) {
            Ok(h) => assert!(same(h, num(&c["hours"])), "{c}"),
            Err(e) => assert_eq!(err(&e), c["error"], "{c}"),
        }
    }
}

#[test]
fn pause_until() {
    let g = golden();
    for c in cases(&g, "pauseUntil") {
        let parsed = num(&c["untilParsed"]).unwrap();
        let now = c["now"].as_f64().unwrap();
        match input::pause_until(&js(&c["durationHours"]), &js(&c["until"]), parsed, now) {
            Ok(u) => assert!(same(u, num(&c["until_ms"])), "{c} got {u:?}"),
            Err(e) => assert_eq!(err(&e), c["error"], "{c}"),
        }
    }
}

#[test]
fn task_delay() {
    let g = golden();
    for c in cases(&g, "taskDelay") {
        match input::task_delay(&js(&c["scope"]), &js(&c["delayMinutes"])) {
            Ok((scope, minutes)) => {
                assert_eq!(json!(scope), c["result"]["scope"], "{c}");
                let expected = &c["result"]["delayMinutes"];
                if expected.is_null() {
                    assert_eq!(minutes, None, "{c}");
                } else {
                    assert!(same(minutes, num(expected)), "{c}");
                }
            }
            Err(e) => assert_eq!(err(&e), c["error"], "{c}"),
        }
    }
}

#[test]
fn pause_marker() {
    let g = golden();
    for c in cases(&g, "pauseMarker") {
        match input::pause_marker(&js(&c["afterIndex"]), &js(&c["durationHours"]), &js(&c["scope"]))
        {
            Ok(m) => {
                let r = &c["result"];
                assert!(same(Some(m.after_index), num(&r["afterIndex"])), "{c}");
                assert!(same(m.duration_hours, num(&r["durationHours"])), "{c}");
                assert_eq!(
                    m.scope.map(str::to_owned),
                    r["scope"].as_str().map(str::to_owned),
                    "{c}"
                );
            }
            Err(e) => assert_eq!(err(&e), c["error"], "{c}"),
        }
    }
}

#[test]
fn position_fail_reason_and_type_filter() {
    let g = golden();
    for c in cases(&g, "position") {
        match input::position(&js(&c["input"])) {
            Ok(p) => assert!(same(Some(p), num(&c["position"])), "{c}"),
            Err(e) => assert_eq!(err(&e), c["error"], "{c}"),
        }
    }
    for c in cases(&g, "failReason") {
        assert_eq!(json!(input::fail_reason(&js(&c["input"]))), c["reason"], "{c}");
    }
    for c in cases(&g, "typeFilter") {
        match input::type_filter(&js(&c["input"])) {
            Ok(t) => assert_eq!(
                t.map(Value::String).unwrap_or(json!({"$": "undefined"})),
                c["type"],
                "{c}"
            ),
            Err(e) => assert_eq!(err(&e), c["error"], "{c}"),
        }
    }
}

/// The keys the coc-native wrapper reads from a row.
fn key(row: &Value) -> HistoryRowKey {
    let time = |v: &Value| match v {
        Value::Null => None,
        Value::Number(n) => n.as_f64(),
        other => panic!("unexpected time {other}"),
    };
    HistoryRowKey {
        id: row.get("id").and_then(Value::as_str).map(str::to_owned),
        r#type: row.get("type").and_then(Value::as_str).map(str::to_owned),
        status: row
            .get("status")
            .map_or("undefined".to_owned(), |s| s.as_str().unwrap().to_owned()),
        completed_at: row.get("completedAt").and_then(time),
        created_at: row.get("createdAt").and_then(time),
    }
}

#[test]
fn history_merge() {
    let g = golden();
    let h = &g["history"];
    let cases = h["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for c in cases {
        let set = &h["sets"][c["set"].as_str().unwrap()];
        let memory: Vec<_> = set["memoryRows"].as_array().unwrap().iter().map(key).collect();
        let persisted: Vec<HistoryRowKey> = if set["hasStore"].as_bool().unwrap() {
            set["persistedRows"].as_array().unwrap().iter().map(key).collect()
        } else {
            Vec::new()
        };
        let q = &c["query"];
        let query = HistoryQuery {
            r#type: q.get("type").and_then(Value::as_str).map(str::to_owned),
            status: q.get("status").map(|s| serde_json::from_value(s.clone()).unwrap()),
            limit: q.get("limit").and_then(num),
        };
        let got = merge_history(&memory, &persisted, &query);
        let expected: Vec<usize> = serde_json::from_value(c["expected"].clone()).unwrap();
        assert_eq!(got, expected, "{} {q}", c["set"]);
    }
}

fn replay_repo_paths(flavour: &Value, win32: bool) {
    let cwd = flavour["cwd"].as_str().unwrap();
    for script in flavour["scripts"].as_array().unwrap() {
        let mut reg = RepoIdPaths::new();
        for step in script.as_array().unwrap() {
            let args: Vec<&str> =
                step["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
            let mut relocations = Vec::new();
            let mut events = Vec::new();
            let result = match step["op"].as_str().unwrap() {
                "register" => {
                    if let Some(m) = reg.register(win32, cwd, args[0], args[1]) {
                        relocations.push(json!([m.previous, m.next]));
                        events.push(json!([args[0], m.next]));
                    }
                    None
                }
                "idFor" => Some(reg.id_for(win32, cwd, args[0])),
                "pathFor" => reg.path_for(args[0]),
                "idAt" => reg.id_at(win32, cwd, args[0]),
                "clear" => {
                    reg.clear();
                    None
                }
                op => panic!("unknown op {op}"),
            };
            let result = result.map(Value::String).unwrap_or(json!({"$": "undefined"}));
            assert_eq!(result, step["result"], "{step}");
            assert_eq!(Value::Array(relocations), step["relocations"], "{step}");
            assert_eq!(Value::Array(events), step["events"], "{step}");
        }
    }
}

#[test]
fn repo_paths_posix() {
    replay_repo_paths(&golden()["repoPaths"]["posix"], false);
}

#[test]
fn repo_paths_win32() {
    replay_repo_paths(&golden()["repoPaths"]["win32"], true);
}
