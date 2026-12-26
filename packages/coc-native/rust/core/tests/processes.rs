//! Replays `fixtures/processes/golden.json` (what coc's pre-port
//! `server/processes` restart intent, auto-compact, stale-task and output
//! pruner code answered) against `processes`.
//!
//! The golden's clock was frozen at `golden.now`, which is passed wherever
//! the old code read the time. Intent ids read `<id>` and the writing pid
//! `"<pid>"`; results here are normalized the same way. Store-driven cases
//! (classification, the auto-compact check and its writes) are replayed by
//! the same loop the TypeScript wrapper runs around these plans.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;

use coc_native_core::canvas::js;
use coc_native_core::processes::auto_compact::{
    self as ac, CheckInput, CheckOutcome, CheckTurn, SettleResult,
};
use coc_native_core::processes::output_pruner::{
    cleanup_orphan_outputs, cleanup_stale_queue_entries, QueueCleanupError,
};
use coc_native_core::processes::restart_intent::{
    self as ri, EndTime, LiveTurn, RestartProcess, RestartVerdict,
};
use coc_native_core::processes::stale_tasks::{stale_verdict, RunningTask, StaleVerdict};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

fn golden() -> Json {
    js::parse(include_str!("fixtures/processes/golden.json")).unwrap()
}

/// `Json` → `serde_json::Value` with numbers as `f64`.
fn val(v: &Json) -> Value {
    norm(&serde_json::from_str(&v.stringify()).unwrap())
}

fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), norm(v))).collect()),
        other => other.clone(),
    }
}

/// Keys of a JSON text in order, recursively (serde sorts them).
fn key_order(v: &Json) -> String {
    v.stringify()
}

fn s<'a>(v: &'a Json, k: &str) -> &'a str {
    v.get(k).and_then(Json::as_str).unwrap_or_else(|| panic!("{k} missing"))
}

fn arr<'a>(v: &'a Json, k: &str) -> &'a [Json] {
    v.get(k).and_then(Json::as_array).unwrap_or_else(|| panic!("{k} missing"))
}

fn num(v: &Json) -> f64 {
    match v {
        Json::Num(n) => *n,
        other => panic!("not a number: {other:?}"),
    }
}

fn undef(v: Option<&Json>) -> Option<&Json> {
    v.filter(|v| v.as_str() != Some("<undefined>"))
}

fn pid() -> f64 {
    std::process::id() as f64
}

fn normalize_text(text: &str) -> String {
    let pid = regex::Regex::new(&format!(r#""pid":{}([,}}])"#, std::process::id())).unwrap();
    let text = pid.replace_all(text, r#""pid":"<pid>"$1"#);
    let uuid =
        regex::Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap();
    uuid.replace_all(&text, "<id>").into_owned()
}

fn normalized(v: Option<&Json>) -> Value {
    match v {
        None => Value::Null,
        Some(v) => norm(&serde_json::from_str(&normalize_text(&v.stringify())).unwrap()),
    }
}

// ---------------------------------------------------------------------------
// Restart intent
// ---------------------------------------------------------------------------

#[test]
fn clears_only_a_restart_error() {
    let g = golden();
    for row in arr(g.get("restart").unwrap(), "clearStale") {
        let error = row.get("error").and_then(Json::as_str).filter(|e| *e != "<undefined>");
        let cleared = row.get("result").unwrap().get("error").is_some();
        assert_eq!(ri::is_stale_restart_error(error), cleared, "{row:?}");
    }
}

fn live(v: &Json) -> LiveTurn {
    LiveTurn { process_id: v.get("processId").cloned(), provider: v.get("provider").cloned() }
}

#[test]
fn collects_runs_like_the_typescript() {
    let g = golden();
    for case in arr(g.get("restart").unwrap(), "collect") {
        let lives: Vec<LiveTurn> = arr(case, "live").iter().map(live).collect();
        let runs = ri::collect_restart_intent_runs(
            arr(case, "running"),
            arr(case, "history"),
            num(case.get("now").unwrap()),
            &lives,
        );
        let got = Json::Arr(runs);
        assert_eq!(key_order(&got), key_order(case.get("result").unwrap()));
    }
}

fn end_time(v: Option<&Json>) -> EndTime {
    match v {
        None => EndTime::Missing,
        Some(Json::Str(t)) if t == "<undefined>" => EndTime::Missing,
        Some(Json::Str(t)) => EndTime::Text(t.clone()),
        Some(o) => EndTime::Date(match o.get("date") {
            Some(Json::Num(n)) => *n,
            _ => f64::NAN,
        }),
    }
}

#[test]
fn judges_shutdown_failures() {
    let g = golden();
    let cases = arr(g.get("restart").unwrap(), "failedByShutdown");
    assert!(cases.len() > 1000);
    for case in cases {
        let error = undef(case.get("error")).and_then(Json::as_str);
        let got = ri::failed_by_shutdown(
            &end_time(case.get("endTime")),
            error,
            Some(s(case, "interruptedAt")),
            Some(s(case, "requestedAt")),
        );
        assert_eq!(Json::Bool(got), *case.get("result").unwrap(), "{case:?}");
    }
}

fn restart_process(p: &Json) -> RestartProcess {
    RestartProcess {
        archived: js::truthy(p.get("archived")),
        workspace_id: p
            .get("metadata")
            .and_then(|m| m.get("workspaceId"))
            .and_then(Json::as_str)
            .map(str::to_owned),
        status: s(p, "status").to_owned(),
        end_time: end_time(p.get("endTime")),
        error: p.get("error").and_then(Json::as_str).map(str::to_owned),
    }
}

#[test]
fn classifies_runs_with_the_same_store_calls() {
    let g = golden();
    for sc in arr(g.get("restart").unwrap(), "classify") {
        let intent = sc.get("intent").unwrap();
        let procs = sc.get("procs").unwrap();
        let has = |k: &str, id: &str| arr(sc, k).iter().any(|v| v.as_str() == Some(id));
        let workspaces: Vec<&str> = arr(sc, "workspaces").iter().filter_map(Json::as_str).collect();
        let mut calls: Vec<Value> = Vec::new();
        let mut interrupted = Vec::new();
        let mut skipped = Vec::new();
        for run in arr(intent, "runs") {
            let id = s(run, "processId");
            calls.push(json!(["get", id]));
            let proc = if has("throwing", id) { None } else { procs.get(id).map(restart_process) };
            let requested = Some(s(intent, "requestedAt"));
            let mut verdict = ri::classify_restart_run(run, proc.as_ref(), requested, None);
            if let RestartVerdict::CheckWorkspace(ws) = &verdict {
                calls.push(json!(["exists", ws]));
                let exists = !ws.starts_with("sandbox-") || workspaces.contains(&ws.as_str());
                verdict = ri::classify_restart_run(run, proc.as_ref(), requested, Some(exists));
            }
            match verdict {
                RestartVerdict::Skip(reason) => {
                    skipped.push(json!({ "processId": id, "reason": reason }))
                }
                RestartVerdict::CheckWorkspace(_) => panic!("asked twice"),
                RestartVerdict::Interrupted { error } => {
                    if let Some(error) = error {
                        calls.push(json!(["update", id, { "error": error }]));
                    }
                    interrupted.push(json!(id));
                }
            }
        }
        let expected = val(sc);
        assert_eq!(Value::Array(calls), expected["calls"]);
        assert_eq!(json!({ "interrupted": interrupted, "skipped": skipped }), expected["result"]);
    }
}

fn read_tree(root: &Path) -> BTreeMap<String, String> {
    fn walk(dir: &Path, rel: &str, out: &mut BTreeMap<String, String>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if e.file_type().unwrap().is_dir() {
                walk(&e.path(), &r, out);
            } else {
                out.insert(r, fs::read_to_string(e.path()).unwrap());
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, "", &mut out);
    out
}

fn tree_value(tree: &BTreeMap<String, String>) -> Value {
    Value::Object(tree.iter().map(|(k, v)| (k.clone(), Value::String(normalize_text(v)))).collect())
}

fn strings(v: Option<&Json>) -> Vec<String> {
    v.and_then(Json::as_array)
        .unwrap_or(&[])
        .iter()
        .filter_map(|s| s.as_str().map(str::to_owned))
        .collect()
}

fn tasks(v: Option<&Json>) -> Vec<Json> {
    v.and_then(Json::as_array).map(<[Json]>::to_vec).unwrap_or_default()
}

#[test]
fn replays_intent_file_scenarios() {
    let g = golden();
    for sc in arr(g.get("restart").unwrap(), "files") {
        let name = s(sc, "name");
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        if sc.get("pre").and_then(Json::as_str) == Some("file") {
            fs::write(root.join("file"), "x").unwrap();
        }
        let dir = match sc.get("sub").and_then(Json::as_str) {
            Some(sub) => sub.split('/').fold(root.clone(), |p, part| p.join(part)),
            None => root.clone(),
        };
        let dir = dir.to_string_lossy().into_owned();
        for step in arr(sc, "steps") {
            let op = s(step, "op");
            let a = step.get("args").unwrap();
            let n = |k: &str| num(a.get(k).unwrap());
            let result: Option<Json> = match op {
                "read" => ri::read_restart_intent(&dir),
                "write" => {
                    ri::write_restart_intent(&dir, s(a, "reason"), arr(a, "runs"), n("now"), pid())
                }
                "record" => {
                    let queue = a.get("queue").filter(|q| !matches!(q, Json::Null));
                    let running = match queue {
                        Some(q) if !js::truthy(q.get("runningThrows")) => tasks(q.get("running")),
                        _ => vec![],
                    };
                    let history = match queue {
                        Some(q) if !js::truthy(q.get("historyThrows")) => tasks(q.get("history")),
                        _ => vec![],
                    };
                    let lives: Vec<LiveTurn> = match a.get("live") {
                        Some(Json::Arr(items)) => items.iter().map(live).collect(),
                        _ => vec![],
                    };
                    ri::record_restart_intent(
                        &dir,
                        &running,
                        &history,
                        &lives,
                        s(a, "reason"),
                        n("now"),
                        pid(),
                    )
                }
                "startup" => {
                    ri::record_startup_recovery(&dir, &strings(a.get("swept")), n("now"), pid())
                }
                "clear" => {
                    ri::clear_restart_intent(&dir, s(a, "id"));
                    None
                }
                "clearRead" => {
                    let intent = ri::read_restart_intent(&dir);
                    if let Some(i) = &intent {
                        ri::clear_restart_intent(&dir, s(i, "id"));
                    }
                    intent
                }
                "put" => {
                    fs::create_dir_all(&dir).unwrap();
                    let text = s(a, "text").replace("<pid>", &std::process::id().to_string());
                    fs::write(Path::new(&dir).join("restart-intent.json"), text).unwrap();
                    None
                }
                other => panic!("unknown op {other}"),
            };
            let expected = val(step);
            if op != "put" {
                assert_eq!(normalized(result.as_ref()), expected["result"], "{name} {op}");
                if let Some(r) = &result {
                    let text = normalize_text(&r.stringify());
                    let golden_text = normalize_text(&step.get("result").unwrap().stringify());
                    assert_eq!(text, golden_text, "{name} {op} key order");
                }
            }
            assert_eq!(tree_value(&read_tree(&root)), expected["tree"], "{name} {op} tree");
        }
    }
}

#[test]
fn merges_candidates_once_in_order() {
    let lists = vec![
        vec!["a".to_owned(), "b".to_owned()],
        vec!["b".to_owned(), "c".to_owned(), "a".to_owned()],
    ];
    assert_eq!(ri::merge_restart_candidates(&lists), vec!["a", "b", "c"]);
}

// ---------------------------------------------------------------------------
// Auto-compact
// ---------------------------------------------------------------------------

fn auto(g: &Json) -> &Json {
    g.get("autoCompact").unwrap()
}

fn now(g: &Json) -> String {
    s(g, "now").to_owned()
}

#[test]
fn validates_settings() {
    let g = golden();
    for row in arr(auto(&g), "parse") {
        let body = row.get("body").unwrap();
        let body = if body.as_str() == Some("<undefined>") { Json::Null } else { body.clone() };
        let got = match ac::parse_auto_compact_settings(Some(&body)) {
            Ok(settings) => ac::settings_json(settings),
            Err(message) => Json::Str(message.to_owned()),
        };
        assert_eq!(key_order(&got), key_order(row.get("result").unwrap()), "{body:?}");
    }
    for row in arr(auto(&g), "read") {
        let metadata = undef(row.get("metadata"));
        let got = ac::read_auto_compact(metadata).cloned().unwrap_or(Json::Null);
        assert_eq!(got, *row.get("result").unwrap(), "{metadata:?}");
    }
}

fn codex(row: &Json) -> bool {
    matches!(row.get("codex"), Some(Json::Bool(true)))
}

#[test]
fn maps_thresholds_to_native_options() {
    let g = golden();
    for row in arr(auto(&g), "natively") {
        assert_eq!(
            Json::Bool(ac::compacts_natively(s(row, "provider"), codex(row))),
            *row.get("result").unwrap()
        );
    }
    for row in arr(auto(&g), "nativeOptions") {
        let proc = undef(row.get("proc"));
        let got = ac::native_compaction_options(
            s(row, "provider"),
            proc.and_then(|p| p.get("metadata")),
            proc.and_then(|p| p.get("tokenLimit")),
            codex(row),
        );
        assert_eq!(key_order(&got), key_order(row.get("result").unwrap()), "{row:?}");
    }
    for row in arr(auto(&g), "usage") {
        let value = row.get("value").unwrap();
        let input = match value.as_str() {
            Some("<undefined>") => None,
            Some("NaN") => Some(Json::Num(f64::NAN)),
            Some("Infinity") => Some(Json::Num(f64::INFINITY)),
            _ => Some(value.clone()),
        };
        let got = ac::context_usage_tokens(input.as_ref()).map_or(Json::Null, Json::Num);
        assert_eq!(got, *row.get("result").unwrap(), "{value:?}");
    }
}

#[test]
fn settles_states() {
    let g = golden();
    let at = now(&g);
    for row in arr(auto(&g), "settle") {
        let details = undef(row.get("details")).cloned().unwrap_or(Json::Obj(vec![]));
        let got = ac::settle_auto_compact_state(
            row.get("state").unwrap(),
            s(row, "outcome"),
            &details,
            &at,
        );
        assert_eq!(key_order(&got), key_order(row.get("result").unwrap()), "{row:?}");
    }
    for row in arr(auto(&g), "cancelled") {
        let metadata = row.get("metadata").unwrap();
        let got = ac::auto_compact_cancelled_metadata(metadata, s(row, "taskId"), &at);
        assert_eq!(got.is_none(), matches!(row.get("same"), Some(Json::Bool(true))), "{row:?}");
        let got = got.unwrap_or_else(|| metadata.clone());
        assert_eq!(key_order(&got), key_order(row.get("result").unwrap()));
    }
}

fn provider_of(proc: &Json) -> String {
    proc.get("activeProviderSession")
        .and_then(|a| a.get("provider"))
        .or_else(|| proc.get("metadata").and_then(|m| m.get("provider")))
        .and_then(Json::as_str)
        .unwrap_or("copilot")
        .to_owned()
}

fn check_turns(proc: &Json) -> Vec<CheckTurn> {
    tasks(proc.get("conversationTurns"))
        .iter()
        .map(|t| CheckTurn {
            role: s(t, "role").to_owned(),
            display_only: js::truthy(t.get("displayOnly")),
            streaming: js::truthy(t.get("streaming")),
            turn_index: num(t.get("turnIndex").unwrap()),
        })
        .collect()
}

fn writes_of(metadatas: &[Json]) -> Vec<String> {
    metadatas.iter().map(|m| Json::Obj(vec![("metadata".into(), m.clone())]).stringify()).collect()
}

fn golden_writes(row: &Json) -> Vec<String> {
    arr(row, "writes").iter().map(Json::stringify).collect()
}

#[test]
fn plans_the_post_response_check() {
    let g = golden();
    let at = now(&g);
    for row in arr(auto(&g), "check") {
        let name = s(row, "name");
        let result = row.get("result").unwrap();
        let ok = result.get("ok");
        let Some(proc) = row.get("proc").filter(|_| !matches!(row.get("bridge"), Some(Json::Null)))
        else {
            let reason = ok.and_then(|o| o.get("reason")).and_then(Json::as_str);
            assert!(matches!(reason, Some("disabled" | "not-found")), "{name}");
            continue;
        };
        let metadata = proc.get("metadata");
        let task_id = metadata
            .and_then(|m| m.get("autoCompact"))
            .and_then(|a| a.get("taskId"))
            .and_then(Json::as_str);
        let bridge_task_status = row.get("getTask").map(|tasks| {
            task_id.and_then(|id| tasks.get(id)).and_then(Json::as_str).map(str::to_owned)
        });
        let settings_codex = row.get("settings").and_then(|s| s.get("codexBackgroundCompaction"));
        let turns = check_turns(proc);
        let provider = provider_of(proc);
        let input = CheckInput {
            metadata,
            provider: &provider,
            codex_background_compaction: matches!(settings_codex, Some(Json::Bool(true))),
            current_tokens: proc.get("currentTokens"),
            turns: &turns,
            bridge_task_status,
            bridge_has_compaction_task: js::truthy(row.get("find")),
            now: &at,
        };
        let plan = ac::plan_auto_compact_check(&input);
        let mut writes: Vec<Json> = plan.reconciled.iter().cloned().collect();
        match &plan.outcome {
            CheckOutcome::Skip { reason, write } => {
                writes.extend(write.iter().cloned());
                assert_eq!(
                    ok.and_then(|o| o.get("action")).and_then(Json::as_str),
                    Some("skipped"),
                    "{name}"
                );
                assert_eq!(
                    ok.and_then(|o| o.get("reason")).and_then(Json::as_str),
                    Some(*reason),
                    "{name}"
                );
            }
            CheckOutcome::Failed { error } => {
                assert_eq!(
                    ok.and_then(|o| o.get("error")).and_then(Json::as_str),
                    Some(*error),
                    "{name}"
                );
            }
            CheckOutcome::Claim { metadata } => {
                // The golden's store failed right after the claim was written.
                writes.push(metadata.clone());
                assert!(
                    ok.is_none_or(|o| o.get("action").and_then(Json::as_str) == Some("failed")),
                    "{name}"
                );
            }
        }
        assert_eq!(writes_of(&writes), golden_writes(row), "{name}");
    }
}

#[test]
fn plans_settings_writes() {
    let g = golden();
    let at = now(&g);
    for row in arr(auto(&g), "settleCompaction") {
        let name = s(row, "name");
        let proc = row.get("proc");
        let r = row.get("input").unwrap();
        let result = SettleResult {
            unsupported: js::truthy(r.get("unsupported")),
            error: r.get("error").and_then(Json::as_str).map(str::to_owned),
            tokens_before: r.get("tokensBefore").map(num),
        };
        let task_id = row.get("taskId").and_then(Json::as_str);
        let plan = proc.and_then(|p| {
            ac::plan_settle_auto_compaction(
                p.get("metadata"),
                task_id,
                &result,
                p.get("currentTokens"),
                p.get("tokenLimit"),
                &at,
            )
        });
        let expected = row.get("result").unwrap().get("ok").unwrap();
        assert_eq!(
            key_order(&plan.as_ref().map_or(Json::Null, |w| w.state.clone())),
            key_order(expected),
            "{name}"
        );
        assert_eq!(
            writes_of(&plan.into_iter().map(|w| w.metadata).collect::<Vec<_>>()),
            golden_writes(row),
            "{name}"
        );
    }
    for row in arr(auto(&g), "save") {
        let name = s(row, "name");
        let settings = row.get("settings");
        let plan = match ac::parse_auto_compact_settings(settings) {
            Err(message) => {
                assert_eq!(
                    row.get("result")
                        .unwrap()
                        .get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(Json::as_str),
                    Some(message)
                );
                continue;
            }
            Ok(parsed) => {
                row.get("proc").map(|p| ac::plan_save_auto_compact(p.get("metadata"), parsed, &at))
            }
        };
        let expected = row.get("result").unwrap().get("ok").unwrap();
        assert_eq!(
            key_order(&plan.as_ref().map_or(Json::Null, |w| w.state.clone())),
            key_order(expected),
            "{name}"
        );
        assert_eq!(
            writes_of(&plan.into_iter().map(|w| w.metadata).collect::<Vec<_>>()),
            golden_writes(row),
            "{name}"
        );
    }
    for row in arr(auto(&g), "resume") {
        let name = s(row, "name");
        let metadata = row.get("proc").and_then(|p| p.get("metadata"));
        match ac::plan_resume_auto_compact(metadata) {
            Err(message) => {
                assert_eq!(
                    row.get("result")
                        .unwrap()
                        .get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(Json::as_str),
                    Some(message),
                    "{name}"
                );
            }
            Ok(plan) => {
                let expected = row.get("result").unwrap().get("ok").unwrap();
                assert_eq!(
                    key_order(&plan.as_ref().map_or(Json::Null, |w| w.state.clone())),
                    key_order(expected),
                    "{name}"
                );
                assert_eq!(
                    writes_of(&plan.into_iter().map(|w| w.metadata).collect::<Vec<_>>()),
                    golden_writes(row),
                    "{name}"
                );
            }
        }
    }
    for row in arr(auto(&g), "orchestrator") {
        let name = s(row, "name");
        let proc = row.get("proc");
        let write = proc.and_then(|p| {
            ac::plan_orchestrator_auto_compact(
                p.get("metadata"),
                num(row.get("threshold").unwrap()),
                &at,
            )
        });
        assert_eq!(
            writes_of(&write.iter().cloned().collect::<Vec<_>>()),
            golden_writes(row),
            "{name}"
        );
        // The returned process is the stored one with the new metadata.
        let expected = row.get("result").unwrap().get("ok").unwrap();
        if let (Some(p), Some(m)) = (proc, &write) {
            let mut next = p.clone();
            js::set(&mut next, "metadata", m.clone());
            assert_eq!(key_order(&next), key_order(expected), "{name}");
        }
    }
}

// ---------------------------------------------------------------------------
// Stale tasks
// ---------------------------------------------------------------------------

/// `DEFAULT_AI_TIMEOUT_MS`: the default the golden's detector used.
const DEFAULT_AI_TIMEOUT_MS: f64 = 8.0 * 3_600_000.0;
/// The detector's default grace period.
const DEFAULT_GRACE_MS: f64 = 300_000.0;

#[test]
fn judges_stale_tasks() {
    let g = golden();
    let now = coc_native_core::repo_groups::values::date_parse(s(&g, "now"));
    let tasks_json: Vec<Json> = {
        // The task list is the same for every run; it is not in the golden, so
        // it is rebuilt here from the generator's table.
        let t =
            |id: &str, started: Option<f64>, timeout: Option<Option<f64>>, pid: Option<&str>| {
                let mut e = vec![("id".to_owned(), Json::Str(id.into()))];
                if let Some(s) = started {
                    e.push(("startedAt".into(), Json::Num(s)));
                }
                if let Some(t) = timeout {
                    e.push(("timeoutMs".into(), t.map_or(Json::Null, Json::Num)));
                }
                if let Some(p) = pid {
                    e.push(("processId".into(), Json::Str(p.into())));
                }
                Json::Obj(e)
            };
        vec![
            t("a", None, None, None),
            t("b", Some(0.0), None, Some("pb")),
            t("c", Some(now - 1000.0), Some(Some(0.0)), Some("pc")),
            t("d", Some(now - 1000.0), Some(Some(1000.0)), Some("pd")),
            t("e", Some(now - 1001.0), Some(Some(1000.0)), Some("pe")),
            t("f", Some(now - 301_000.0), Some(Some(1000.0)), Some("pf")),
            t("g", Some(now - 301_001.0), Some(Some(1000.0)), Some("pg")),
            t("h", Some(now - 10.0 * 3_600_000.0 - 61_000.0), None, Some("ph")),
            t("i", Some(now - 3_600_000.0), None, None),
            t("j", Some(now - 3_700_000.0), Some(None), None),
            t("k", Some(now - 59_999.0), Some(Some(1.0)), None),
            t("l", Some(now + 5_000.0), Some(Some(1.0)), None),
            t("m", Some(now - 400_000.0), Some(Some(1.0)), Some("")),
            t("n", Some(now - 3_599_999.0), Some(Some(1.0)), Some("pn")),
            t("o", Some(now - 86_400_000.0 * 3.0), Some(Some(1.0)), Some("po")),
            t("p", Some(now - 200.0), Some(Some(100.0)), Some("pp")),
        ]
    };
    for run in arr(&g, "stale") {
        let options = run.get("options").unwrap();
        let grace = options.get("gracePeriodMs").map_or(DEFAULT_GRACE_MS, num);
        let default_timeout = options.get("defaultTimeoutMs").map_or(DEFAULT_AI_TIMEOUT_MS, num);
        let with_store = matches!(run.get("withStore"), Some(Json::Bool(true)));
        let (mut marked, mut mark_updates, mut failed) = (0.0, Vec::new(), Vec::new());
        for task in &tasks_json {
            let verdict = stale_verdict(
                RunningTask {
                    started_at: task.get("startedAt").map(num),
                    timeout_ms: task.get("timeoutMs").and_then(|t| {
                        if let Json::Num(n) = t {
                            Some(*n)
                        } else {
                            None
                        }
                    }),
                },
                now,
                default_timeout,
                grace,
            );
            let pid = task.get("processId").and_then(Json::as_str).filter(|p| !p.is_empty());
            match verdict {
                StaleVerdict::Ok => {}
                StaleVerdict::PastTimeout => {
                    marked += 1.0;
                    if let (true, Some(p)) = (with_store, pid) {
                        mark_updates.push(json!({ "id": p, "updates": { "stale": true } }));
                    }
                }
                StaleVerdict::Stale { error, .. } => {
                    failed.push(json!({ "id": s(task, "id"), "error": error }))
                }
            }
        }
        let expected = val(run);
        assert_eq!(json!(marked), expected["marked"]);
        assert_eq!(Value::Array(mark_updates), expected["markUpdates"]);
        assert_eq!(json!(failed.len() as f64), expected["failedCount"]);
        assert_eq!(Value::Array(failed), expected["failed"]);
    }
}

// ---------------------------------------------------------------------------
// Output pruner
// ---------------------------------------------------------------------------

#[test]
fn prunes_outputs_and_queue_entries() {
    let g = golden();
    for sc in arr(&g, "pruner") {
        let name = s(sc, "name");
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        if let Some(Json::Obj(files)) = sc.get("files") {
            for (rel, content) in files {
                let path = rel
                    .split('/')
                    .filter(|p| !p.is_empty())
                    .fold(root.clone(), |p, part| p.join(part));
                if rel.ends_with('/') {
                    fs::create_dir_all(&path).unwrap();
                    continue;
                }
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(&path, content.as_str().unwrap()).unwrap();
            }
        }
        let ids: HashSet<String> = strings(sc.get("ids")).into_iter().collect();
        let data_dir = root.to_string_lossy().into_owned();
        let expected = val(sc);
        let orphans = cleanup_orphan_outputs(&data_dir, &ids);
        assert_eq!(json!({ "ok": orphans as f64 }), expected["orphans"], "{name}");
        assert_eq!(tree_value(&read_tree(&root)), expected["afterOrphans"], "{name}");
        let queue = match cleanup_stale_queue_entries(&data_dir, &ids) {
            Ok(n) => json!({ "ok": n as f64 }),
            Err(QueueCleanupError::Null(message)) => json!({ "error": { "message": message } }),
        };
        assert_eq!(queue, expected["queue"], "{name}");
        assert_eq!(tree_value(&read_tree(&root)), expected["afterQueue"], "{name}");
    }
}

/// A chat that the queues refused to bring back must not go on another way.
#[test]
fn a_chat_that_was_not_continued_stays_so() {
    let run = js::parse(r#"{"processId":"queue_a"}"#).unwrap();
    let failed = |error: &str| RestartProcess {
        archived: false,
        workspace_id: None,
        status: "failed".into(),
        end_time: EndTime::Text("2027-01-15T08:00:05.000Z".into()),
        error: Some(error.into()),
    };
    let classify = |error| {
        let requested = Some("2027-01-15T08:00:00.000Z");
        ri::classify_restart_run(&run, Some(&failed(error)), requested, None)
    };
    assert!(matches!(classify("lost"), RestartVerdict::Interrupted { .. }));
    let refused = classify("Not continued after the restart: its first message is missing");
    assert_eq!(refused, RestartVerdict::Skip("not-continued"));
}
