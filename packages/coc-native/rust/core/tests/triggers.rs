//! Replays `fixtures/triggers/golden.json` (what coc's TypeScript trigger
//! decisions answered) against `triggers`: the CI infrastructure classifier,
//! the failure-log helpers and excerpt, the prompt texts and the
//! `ci-failure` evaluator, including the order its next event's keys take.

use coc_native_core::transcripts::json::Json;
use coc_native_core::triggers::evaluator::{
    evaluate_ci_failure, CiCheck, CiEvaluationInput, CiEvaluationOutcome, CiEvaluationStep,
    CiFailedJob, CiFailureLogs, CiMergeability, CiMonitorState, CiNextState, CiRunRef, CiSnapshot,
    CiStateField, InfraReruns,
};
use coc_native_core::triggers::infra::{
    classify_ci_infra_failure, failed_before_checkout, match_infra_signature, CiJobFailureEvidence,
    CiJobStep,
};
use coc_native_core::triggers::logs::{
    build_failure_excerpt, classify_failed_job, collect_failing_runs, job_failure_excerpt,
    parse_github_actions_run, per_job_line_budget, truncate_to_last_lines, FailedJobInput,
    GithubActionsRun, DEFAULT_MAX_LOG_LINES,
};
use coc_native_core::triggers::prompt::{
    build_ci_infra_section, build_conflict_gave_up_notice, build_conflict_heads_up,
    build_infra_rerun_note, with_ci_infra_section, CiInfraFailedJob, CiInfraPromptMode,
};
use serde_json::{json, Map, Value};

const GOLDEN: &str = include_str!("fixtures/triggers/golden.json");

fn golden() -> Value {
    serde_json::from_str(GOLDEN).unwrap()
}

fn s(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn number(text: &Value) -> f64 {
    match text.as_str().unwrap() {
        "NaN" => f64::NAN,
        "Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        other => other.parse().unwrap(),
    }
}

/// `String(n)` for the budget results.
fn number_text(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value.is_infinite() {
        if value > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else {
        format!("{}", value as i64)
    }
}

fn steps(value: &Value) -> Option<Vec<CiJobStep>> {
    value.as_array().map(|steps| {
        steps
            .iter()
            .map(|step| CiJobStep { name: s(&step["name"]), conclusion: s(&step["conclusion"]) })
            .collect()
    })
}

fn strings(value: &Value) -> Option<Vec<String>> {
    value.as_array().map(|items| items.iter().map(|item| s(item).unwrap()).collect())
}

#[test]
fn classifier_matches_golden() {
    for case in golden()["classifier"].as_array().unwrap() {
        let evidence = &case["evidence"];
        let input = CiJobFailureEvidence {
            steps: steps(&evidence["steps"]),
            log: s(&evidence["log"]),
            annotations: strings(&evidence["annotations"]),
        };
        assert_eq!(
            classify_ci_infra_failure(&input).map(str::to_owned),
            s(&case["classify"]),
            "{evidence}"
        );
        assert_eq!(
            match_infra_signature(evidence["log"].as_str()).map(str::to_owned),
            s(&case["match"]),
            "{evidence}"
        );
        assert_eq!(
            failed_before_checkout(input.steps.as_deref()),
            case["beforeCheckout"].as_bool().unwrap(),
            "{evidence}"
        );
    }
}

fn run_json(run: &GithubActionsRun) -> Value {
    json!({ "host": run.host, "owner": run.owner, "repo": run.repo, "runId": run.run_id })
}

#[test]
fn log_helpers_match_golden() {
    let golden = golden();
    for case in golden["parse"].as_array().unwrap() {
        let run = parse_github_actions_run(case["url"].as_str());
        assert_eq!(
            run.as_ref().map(run_json).unwrap_or(Value::Null),
            case["run"],
            "{}",
            case["url"]
        );
    }
    for case in golden["collect"].as_array().unwrap() {
        let urls: Vec<Option<&str>> =
            case["urls"].as_array().unwrap().iter().map(Value::as_str).collect();
        let runs: Vec<Value> = collect_failing_runs(urls).iter().map(run_json).collect();
        assert_eq!(Value::Array(runs), case["runs"]);
    }
    for case in golden["truncate"].as_array().unwrap() {
        let max = if case["max"].is_null() { DEFAULT_MAX_LOG_LINES } else { number(&case["max"]) };
        assert_eq!(
            truncate_to_last_lines(case["text"].as_str().unwrap(), max),
            case["result"].as_str().unwrap(),
            "{case}"
        );
    }
    for case in golden["excerpt"].as_array().unwrap() {
        assert_eq!(
            job_failure_excerpt(case["log"].as_str().unwrap(), number(&case["max"])),
            case["result"].as_str().unwrap(),
            "{case}"
        );
    }
    for case in golden["budget"].as_array().unwrap() {
        let budget = per_job_line_budget(
            number(&case["jobs"]),
            number(&case["maxLines"]),
            number(&case["maxJobLines"]),
        );
        assert_eq!(number_text(budget), case["result"].as_str().unwrap(), "{case}");
    }
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}')
}

/// The fetcher scenarios: the jobs and logs the fake GitHub API served, and
/// the excerpt and classified jobs the TypeScript fetcher made of them.
#[test]
fn failure_excerpt_matches_golden() {
    for case in golden()["fetch"].as_array().unwrap() {
        let mut jobs: Vec<(String, String)> = Vec::new();
        let mut reasons: Vec<Value> = Vec::new();
        for run in case["runs"].as_array().unwrap() {
            let run_id = run["runId"].as_str().unwrap();
            for job in run["jobs"].as_array().unwrap() {
                let api = &job["api"];
                let conclusion = api["conclusion"].as_str().unwrap_or("");
                if !["failure", "timed_out", "startup_failure"].contains(&conclusion) {
                    continue;
                }
                let name = s(&api["name"]).unwrap_or_else(|| format!("job {}", api["id"]));
                let log = js_trim(job["log"].as_str().unwrap_or("")).to_owned();
                let annotations = job["annotations"]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .filter(|m| !m.is_empty())
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                let classified = classify_failed_job(&FailedJobInput {
                    name,
                    run_id: run_id.to_owned(),
                    steps: steps(&api["steps"]),
                    log: log.clone(),
                    annotations: Some(annotations),
                });
                reasons.push(classified.infra_reason.map_or(Value::Null, |r| json!(r)));
                jobs.push((classified.label, log));
            }
        }
        let result = &case["result"];
        if jobs.is_empty() {
            assert!(result.is_null(), "{case}");
            continue;
        }
        let expected_reasons: Vec<Value> = result["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|job| job["infraReason"].clone())
            .collect();
        assert_eq!(reasons, expected_reasons, "{case}");
        let excerpt = build_failure_excerpt(
            &jobs,
            case["maxLines"].as_f64().unwrap(),
            case["maxJobLines"].as_f64().unwrap(),
        );
        assert_eq!(excerpt.map_or(Value::Null, |e| json!(e)), result["excerpt"], "{case}");
    }
}

fn infra_jobs(value: &Value) -> Vec<CiInfraFailedJob> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|job| CiInfraFailedJob {
            name: s(&job["name"]).unwrap(),
            reason: s(&job["reason"]).unwrap(),
        })
        .collect()
}

fn pr_number(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

#[test]
fn prompt_texts_match_golden() {
    for case in golden()["prompts"].as_array().unwrap() {
        let args = &case["args"];
        let text = match case["kind"].as_str().unwrap() {
            "gaveUp" => build_conflict_gave_up_notice(
                &pr_number(&args["prNumber"]),
                args["reason"].as_str().unwrap(),
                args["headRef"].as_str(),
                args["baseRef"].as_str(),
            ),
            "headsUp" => build_conflict_heads_up(
                &pr_number(&args["prNumber"]),
                args["headRef"].as_str(),
                args["baseRef"].as_str(),
                args["headSha"].as_str(),
                args["baseSha"].as_str(),
            ),
            "infraSection" => build_ci_infra_section(
                &pr_number(&args["prNumber"]),
                CiInfraPromptMode::parse(args["mode"].as_str().unwrap()).unwrap(),
                &infra_jobs(&args["jobs"]),
            ),
            "rerunNote" => build_infra_rerun_note(&infra_jobs(&args["jobs"])),
            "withSection" => with_ci_infra_section(
                args["prompt"].as_str().unwrap(),
                args["section"].as_str().unwrap(),
            ),
            other => panic!("unknown prompt case {other}"),
        };
        assert_eq!(text, case["text"].as_str().unwrap(), "{case}");
    }
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

/// `serde_json` sorts object keys; the ordered parse keeps record order.
fn ordered_entries<V>(value: Option<&Json>, convert: impl Fn(&Json) -> V) -> Vec<(String, V)> {
    match value {
        Some(Json::Obj(items)) => items.iter().map(|(k, v)| (k.clone(), convert(v))).collect(),
        _ => Vec::new(),
    }
}

fn json_str(value: &Json) -> String {
    match value {
        Json::Str(text) => text.clone(),
        other => panic!("not a string: {other:?}"),
    }
}

fn json_num(value: &Json) -> f64 {
    match value {
        Json::Num(n) => *n,
        other => panic!("not a number: {other:?}"),
    }
}

fn state_in(event: &Value, ordered: &Json) -> CiMonitorState {
    CiMonitorState {
        last_seen_checks: ordered_entries(ordered.get("lastSeenChecks"), json_str),
        repair_scope: s(&event["repairScope"]),
        pr_key: s(&event["prKey"]),
        repair_status: s(&event["repairStatus"]),
        conflict_attempts: event["conflictAttempts"]
            .is_object()
            .then(|| ordered_entries(ordered.get("conflictAttempts"), json_num)),
        conflict_attempt_key: s(&event["conflictAttemptKey"]),
        conflict_awaiting_head: s(&event["conflictAwaitingHead"]),
        conflict_blocked: s(&event["conflictBlocked"]),
        conflict_notice_key: s(&event["conflictNoticeKey"]),
        conflict_steer_key: s(&event["conflictSteerKey"]),
        attempt_sha: s(&event["attemptSha"]),
        attempt_count: event["attemptCount"].as_f64(),
        attempt_notified: event["attemptNotified"].as_bool(),
        ci_failure_wait_since: event["ciFailureWaitSince"].as_f64(),
        infra_reruns: event["infraReruns"].is_object().then(|| InfraReruns {
            sha: s(&event["infraReruns"]["sha"]).unwrap(),
            runs: ordered_entries(ordered.get("infraReruns").and_then(|r| r.get("runs")), json_num),
            note: s(&event["infraReruns"]["note"]),
        }),
    }
}

fn snapshot_in(snapshot: &Value) -> CiSnapshot {
    CiSnapshot {
        pr_status: s(&snapshot["prStatus"]).unwrap(),
        pr_number: pr_number(&snapshot["prNumber"]),
        pr_url: s(&snapshot["prUrl"]),
        head_ref: s(&snapshot["headRef"]),
        head_sha: s(&snapshot["headSha"]),
        base_sha: s(&snapshot["baseSha"]),
        base_ref: s(&snapshot["baseRef"]),
        pr_key: s(&snapshot["prKey"]),
        checks_head_sha: s(&snapshot["checksHeadSha"]),
        mergeability: snapshot["mergeability"].is_object().then(|| CiMergeability {
            state: s(&snapshot["mergeability"]["state"]).unwrap(),
            blocked_reason: s(&snapshot["mergeability"]["blockedReason"]),
        }),
        checks: snapshot["checks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|check| CiCheck {
                id: s(&check["id"]).unwrap(),
                name: s(&check["name"]).unwrap(),
                status: s(&check["status"]).unwrap(),
                details_url: s(&check["detailsUrl"]),
            })
            .collect(),
    }
}

fn run_in(run: &Value) -> CiRunRef {
    CiRunRef {
        host: s(&run["host"]).unwrap(),
        owner: s(&run["owner"]).unwrap(),
        repo: s(&run["repo"]).unwrap(),
        run_id: s(&run["runId"]).unwrap(),
        attempt: run["attempt"].as_f64(),
        completed: run["completed"].as_bool(),
    }
}

fn run_out(run: &CiRunRef) -> Value {
    let mut value =
        json!({ "host": run.host, "owner": run.owner, "repo": run.repo, "runId": run.run_id });
    if let Some(attempt) = run.attempt {
        value["attempt"] = json!(attempt);
    }
    if let Some(completed) = run.completed {
        value["completed"] = json!(completed);
    }
    value
}

fn logs_answer(logs: &Value) -> Option<CiFailureLogs> {
    match logs["kind"].as_str().unwrap() {
        "string" => Some(CiFailureLogs { excerpt: s(&logs["value"]), jobs: Vec::new() }),
        "object" => Some(CiFailureLogs {
            excerpt: s(&logs["value"]["excerpt"]),
            jobs: logs["value"]["jobs"]
                .as_array()
                .unwrap()
                .iter()
                .map(|job| CiFailedJob {
                    name: s(&job["name"]).unwrap(),
                    job_id: s(&job["jobId"]),
                    run: run_in(&job["run"]),
                    infra_reason: s(&job["infraReason"]),
                })
                .collect(),
        }),
        _ => None,
    }
}

fn field_value(state: &CiMonitorState, field: &CiStateField) -> Option<Value> {
    let text = |value: &Option<String>| value.as_ref().map(|v| json!(v));
    let record = |items: &[(String, f64)]| {
        Value::Object(items.iter().map(|(k, v)| (k.clone(), json!(v))).collect::<Map<_, _>>())
    };
    match field {
        CiStateField::LastSeenChecks => Some(Value::Object(
            state.last_seen_checks.iter().map(|(k, v)| (k.clone(), json!(v))).collect(),
        )),
        CiStateField::AttemptSha => text(&state.attempt_sha),
        CiStateField::AttemptCount => state.attempt_count.map(|v| json!(v)),
        CiStateField::AttemptNotified => state.attempt_notified.map(|v| json!(v)),
        CiStateField::CiFailureWaitSince => state.ci_failure_wait_since.map(|v| json!(v)),
        CiStateField::InfraReruns => state.infra_reruns.as_ref().map(|r| {
            let mut value = json!({ "sha": r.sha, "runs": record(&r.runs) });
            if let Some(note) = &r.note {
                value["note"] = json!(note);
            }
            value
        }),
        CiStateField::PrKey => text(&state.pr_key),
        CiStateField::RepairStatus => text(&state.repair_status),
        CiStateField::ConflictAttemptKey => text(&state.conflict_attempt_key),
        CiStateField::ConflictAttempts => state.conflict_attempts.as_deref().map(record),
        CiStateField::ConflictAwaitingHead => text(&state.conflict_awaiting_head),
        CiStateField::ConflictBlocked => text(&state.conflict_blocked),
        CiStateField::ConflictSteerKey => text(&state.conflict_steer_key),
    }
}

/// `Object.assign({ ...event }, patch)` as JSON: the values and the key order.
fn next_event(event: &Value, event_keys: &[String], next: &CiNextState) -> (Value, Vec<String>) {
    let mut value = event.as_object().unwrap().clone();
    let mut keys: Vec<String> = event_keys.to_vec();
    for field in &next.assigned {
        let key = field.key().to_owned();
        if !keys.contains(&key) {
            keys.push(key.clone());
        }
        match field_value(&next.state, field) {
            Some(v) => {
                value.insert(key, v);
            }
            None => {
                value.remove(&key);
            }
        }
    }
    keys.retain(|key| value.contains_key(key));
    (Value::Object(value), keys)
}

fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), norm(v))).collect()),
        other => other.clone(),
    }
}

fn object_keys(value: Option<&Json>) -> Vec<String> {
    match value {
        Some(Json::Obj(items)) => items.iter().map(|(k, _)| k.clone()).collect(),
        _ => panic!("not an object"),
    }
}

fn check_outcome(case: &Value, ordered_case: &Json, outcome: &CiEvaluationOutcome) {
    let name = case["name"].as_str().unwrap();
    let expected = &case["outcome"];
    assert_eq!(json!(outcome.fire), expected["fire"], "{name}: fire");
    if let Some(status) = &outcome.settled {
        assert_eq!(expected["autoDisarm"]["reason"], json!(format!("PR {status}")), "{name}");
        assert_eq!(expected["settled"]["status"], json!(status), "{name}");
        assert_eq!(expected["event"], case["event"], "{name}");
        return;
    }
    assert!(expected["autoDisarm"].is_null(), "{name}: autoDisarm");
    assert_eq!(
        outcome.changed.map_or(Value::Null, |c| json!(c)),
        expected["changed"],
        "{name}: changed"
    );
    assert_eq!(
        outcome.action_prompt.as_ref().map_or(Value::Null, |p| json!(p)),
        expected["actionPrompt"],
        "{name}: actionPrompt"
    );
    assert_eq!(
        outcome.repair_kind.map_or(Value::Null, |k| json!(k)),
        expected["repairKind"],
        "{name}"
    );
    let fix = outcome.pr_auto_fix.as_ref().map_or(Value::Null, |fix| {
        let mut value = json!({ "kind": fix.kind, "prNumber": fix.pr_number });
        if let Some(url) = &fix.pr_url {
            value["prUrl"] = json!(url);
        }
        if let Some(count) = fix.failing_checks {
            value["failingChecks"] = json!(count);
        }
        value
    });
    assert_eq!(norm(&fix), norm(&expected["prAutoFix"]), "{name}: prAutoFix");
    assert_eq!(
        outcome.retry_limit_reached,
        expected["retryLimitReached"].as_bool().unwrap_or(false),
        "{name}: retryLimitReached"
    );
    let keyed = |text: &Option<coc_native_core::triggers::evaluator::KeyedText>| {
        text.as_ref().map_or(Value::Null, |t| json!({ "key": t.key, "text": t.text }))
    };
    assert_eq!(keyed(&outcome.notice), expected["notice"], "{name}: notice");
    assert_eq!(keyed(&outcome.heads_up), expected["headsUp"], "{name}: headsUp");
    let event_keys = object_keys(ordered_case.get("event"));
    let (event, keys) = match &outcome.next {
        Some(next) => next_event(&case["event"], &event_keys, next),
        None => (case["event"].clone(), event_keys),
    };
    assert_eq!(norm(&event), norm(&expected["event"]), "{name}: event");
    let expected_keys = object_keys(ordered_case.get("outcome").and_then(|o| o.get("event")));
    assert_eq!(keys, expected_keys, "{name}: event key order");
}

#[test]
fn evaluator_matches_golden() {
    let golden = golden();
    let ordered = Json::parse(GOLDEN).unwrap();
    let ordered_cases = match ordered.get("evaluator") {
        Some(Json::Arr(cases)) => cases,
        _ => panic!("no evaluator cases"),
    };
    for (case, ordered_case) in golden["evaluator"].as_array().unwrap().iter().zip(ordered_cases) {
        let name = case["name"].as_str().unwrap();
        let mut input = CiEvaluationInput {
            state: state_in(&case["event"], ordered_case.get("event").unwrap()),
            snapshot: snapshot_in(&case["snapshot"]),
            in_flight: case["inFlight"].as_bool().unwrap(),
            manual_ci: case["manualCi"].as_bool().unwrap(),
            now: case["now"].as_f64().unwrap(),
            has_log_fetcher: case["logs"]["kind"] != "none",
            has_rerunner: case["rerun"]["kind"] != "none",
            logs: None,
            reruns: None,
        };
        let mut log_requests: Vec<Value> = Vec::new();
        let mut rerun_requests: Vec<Value> = Vec::new();
        let answers = case["rerun"]["answers"].as_array().cloned().unwrap_or_default();
        let outcome = loop {
            match evaluate_ci_failure(&input) {
                CiEvaluationStep::Outcome(outcome) => break outcome,
                CiEvaluationStep::FetchLogs(indexes) => {
                    assert!(input.logs.is_none(), "{name}: logs asked twice");
                    log_requests.push(json!(indexes
                        .iter()
                        .map(|&i| input.snapshot.checks[i].id.clone())
                        .collect::<Vec<_>>()));
                    input.logs = Some(logs_answer(&case["logs"]));
                }
                CiEvaluationStep::Rerun(runs) => {
                    assert!(input.reruns.is_none(), "{name}: reruns asked twice");
                    let mut results = Vec::new();
                    for run in &runs {
                        let answer = answers[rerun_requests.len() % answers.len()].clone();
                        results.push(answer == json!(true));
                        rerun_requests.push(json!({ "run": run_out(run), "answer": answer }));
                    }
                    input.reruns = Some(results);
                }
            }
        };
        assert_eq!(Value::Array(log_requests), case["calls"]["logs"], "{name}: log fetches");
        assert_eq!(
            norm(&Value::Array(rerun_requests)),
            norm(&case["calls"]["reruns"]),
            "{name}: reruns"
        );
        check_outcome(case, ordered_case, &outcome);
    }
}
