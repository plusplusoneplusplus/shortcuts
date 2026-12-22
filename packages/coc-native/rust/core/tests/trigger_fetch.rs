//! Replays `fixtures/trigger_fetch/golden.json` (what coc's TypeScript CI
//! log fetcher, infra rerunner, PR settled wake-up and PR status snapshot
//! answered) against `triggers::{fetch, settled_wake, pr_status}`. The
//! fetcher cases run on a mock transport that answers from the recorded
//! responses and must see the same requests, in the same order.

use std::sync::{Arc, Mutex};

use coc_native_core::providers::accounts::{AccountsFetch, FetchRequest, FetchResponse};
use coc_native_core::triggers::evaluator::CiFailureLogs;
use coc_native_core::triggers::fetch::{
    fetch_ci_failure_logs, rerun_ci_failed_jobs, CiRunWithToken,
};
use coc_native_core::triggers::logs::{
    collect_failing_runs, GithubActionsRun, DEFAULT_MAX_JOB_LOG_LINES, DEFAULT_MAX_LOG_LINES,
};
use coc_native_core::triggers::pr_status::{pr_status_snapshot, PrRawFields, PrReadResult};
use coc_native_core::triggers::settled_wake::{pr_settled_wake, WakeCandidate};
use serde_json::{json, Map, Value};

const GOLDEN: &str = include_str!("fixtures/trigger_fetch/golden.json");

fn golden() -> Value {
    serde_json::from_str(GOLDEN).unwrap()
}

type Calls = Arc<Mutex<Vec<Value>>>;

/// Answers each request from `responses[url]` (`{ status, body }` or
/// `{ error }`), 404 otherwise, and records it as the golden did.
fn mock_fetch(responses: &Value) -> (AccountsFetch, Calls) {
    let responses = responses.clone();
    let calls: Calls = Arc::default();
    let recorded = calls.clone();
    let fetch: AccountsFetch = Arc::new(move |request: FetchRequest| {
        let headers: Map<String, Value> =
            request.headers.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
        recorded.lock().unwrap().push(json!({
            "method": request.method, "url": request.url, "headers": headers,
        }));
        let entry = responses.get(&request.url).cloned();
        Box::pin(async move {
            let entry = entry.unwrap_or_else(|| json!({ "status": 404, "body": "Not Found" }));
            if let Some(error) = entry.get("error") {
                return Err(error.as_str().unwrap().to_owned());
            }
            Ok(FetchResponse {
                status: entry["status"].as_u64().unwrap() as u16,
                headers: Default::default(),
                body: entry["body"].as_str().unwrap().to_owned(),
            })
        })
    });
    (fetch, calls)
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
}

/// The token coc resolves for a run: `THROW`, null, empty and missing skip it.
fn token_for(tokens: &Value, run: &GithubActionsRun) -> Option<String> {
    let remote = format!("https://{}/{}/{}", run.host, run.owner, run.repo);
    match tokens.get(&remote).and_then(Value::as_str) {
        Some("THROW") | Some("") | None => None,
        Some(token) => Some(token.to_owned()),
    }
}

fn logs_json(logs: &CiFailureLogs) -> Value {
    let jobs: Vec<Value> = logs
        .jobs
        .iter()
        .map(|job| {
            let mut run = json!({
                "host": job.run.host, "owner": job.run.owner, "repo": job.run.repo, "runId": job.run.run_id,
            });
            if let Some(attempt) = job.run.attempt {
                run["attempt"] = json!(attempt);
            }
            if let Some(completed) = job.run.completed {
                run["completed"] = json!(completed);
            }
            let mut value = json!({ "name": job.name, "run": run });
            if let Some(id) = &job.job_id {
                value["jobId"] = json!(id);
            }
            if let Some(reason) = &job.infra_reason {
                value["infraReason"] = json!(reason);
            }
            value
        })
        .collect();
    let mut value = json!({ "jobs": jobs });
    if let Some(excerpt) = &logs.excerpt {
        value["excerpt"] = json!(excerpt);
    }
    value
}

/// Numbers compare as f64 (`2` and `2.0` are the same JavaScript number).
fn normalize(value: &Value) -> Value {
    match value {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(items) => Value::Array(items.iter().map(normalize).collect()),
        Value::Object(map) => {
            Value::Object(map.iter().map(|(k, v)| (k.clone(), normalize(v))).collect())
        }
        other => other.clone(),
    }
}

#[test]
fn ci_failure_logs_match_the_typescript_fetcher() {
    let golden = golden();
    let rt = runtime();
    let cases = golden["logs"].as_array().unwrap();
    assert!(cases.len() > 50);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let urls: Vec<Option<&str>> =
            case["checks"].as_array().unwrap().iter().map(|c| c["detailsUrl"].as_str()).collect();
        let runs: Vec<CiRunWithToken> = collect_failing_runs(urls)
            .into_iter()
            .filter_map(|run| {
                Some(CiRunWithToken { token: token_for(&case["tokens"], &run)?, run })
            })
            .collect();
        let (fetch, calls) = mock_fetch(&case["responses"]);
        let max_lines = case["maxLines"].as_f64().unwrap_or(DEFAULT_MAX_LOG_LINES);
        let max_job_lines = case["maxJobLines"].as_f64().unwrap_or(DEFAULT_MAX_JOB_LOG_LINES);
        let found = rt.block_on(fetch_ci_failure_logs(&fetch, &runs, max_lines, max_job_lines));
        assert_eq!(Value::Array(calls.lock().unwrap().clone()), case["calls"], "{name}: requests");
        let actual = found.logs.as_ref().map(logs_json).unwrap_or(Value::Null);
        assert_eq!(normalize(&actual), normalize(&case["result"]), "{name}: result");
    }
}

#[test]
fn infra_reruns_match_the_typescript_rerunner() {
    let golden = golden();
    let rt = runtime();
    for case in golden["reruns"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let run = &case["run"];
        let run = GithubActionsRun {
            host: run["host"].as_str().unwrap().into(),
            owner: run["owner"].as_str().unwrap().into(),
            repo: run["repo"].as_str().unwrap().into(),
            run_id: run["runId"].as_str().unwrap().into(),
        };
        let (fetch, calls) = mock_fetch(&case["responses"]);
        let ok = match token_for(&case["tokens"], &run) {
            Some(token) => rt.block_on(rerun_ci_failed_jobs(&fetch, &run, &token)).is_ok(),
            None => false,
        };
        assert_eq!(Value::Array(calls.lock().unwrap().clone()), case["calls"], "{name}: requests");
        assert_eq!(json!(ok), case["result"], "{name}");
    }
}

#[test]
fn settled_wakes_match_the_typescript_pick() {
    let golden = golden();
    for case in golden["wakes"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let candidates: Vec<WakeCandidate> = case["wakeups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|w| w["agent"].as_bool().unwrap())
            .map(|w| WakeCandidate {
                id: w["id"].as_str().unwrap().into(),
                status: w["status"].as_str().unwrap().into(),
                fires_at: w["firesAt"].as_str().unwrap().into(),
                fires_at_ms: w["firesAtMs"].as_f64().unwrap_or(f64::NAN),
            })
            .collect();
        let settled = &case["settled"];
        let wake = pr_settled_wake(
            &candidates,
            settled["status"].as_str().unwrap(),
            settled["prNumber"].as_str().unwrap(),
        );
        let fired: Vec<Value> =
            wake.iter().map(|w| json!({ "id": w.id, "note": w.note })).collect();
        assert_eq!(Value::Array(fired), case["fired"], "{name}: fired");
        let fire_now = case["fireNow"].as_bool().unwrap();
        let result = wake.filter(|_| fire_now).map(|w| json!(w.id)).unwrap_or(Value::Null);
        assert_eq!(result, case["result"], "{name}: result");
    }
}

#[test]
fn pr_status_snapshots_match_the_typescript_projection() {
    let golden = golden();
    for (index, case) in golden["snapshots"].as_array().unwrap().iter().enumerate() {
        let raw = &case["raw"];
        let field = |key: &str| raw.as_object().and_then(|o| o.get(key)).cloned();
        let merged_at_ms = match case.get("mergedAt") {
            Some(m) if m.get("date").is_some() => Some(m["date"].as_f64().unwrap_or(f64::NAN)),
            _ => None,
        };
        let result = PrReadResult {
            status: case["status"].as_str().unwrap().into(),
            title: case["title"].as_str().map(str::to_owned),
            raw: PrRawFields {
                merge_commit_sha: field("merge_commit_sha"),
                last_merge_commit_id: field("lastMergeCommit")
                    .and_then(|c| c.as_object().and_then(|o| o.get("commitId")).cloned()),
                additions: field("additions"),
                deletions: field("deletions"),
                changed_files: field("changed_files"),
            },
            merged_at_ms,
        };
        let pr = &case["pr"];
        let snapshot = pr_status_snapshot(
            pr["provider"].as_str().unwrap(),
            pr["url"].as_str().unwrap(),
            &result,
        );
        let mut actual =
            json!({ "status": snapshot.status, "title": snapshot.title, "url": snapshot.url });
        if let Some(v) = snapshot.merge_commit {
            actual["mergeCommit"] = json!(v);
        }
        for (key, value) in [
            ("additions", snapshot.additions),
            ("deletions", snapshot.deletions),
            ("changedFiles", snapshot.changed_files),
        ] {
            if let Some(v) = value {
                actual[key] = json!(v);
            }
        }
        if let Some(v) = snapshot.merged_at {
            actual["mergedAt"] = json!(v);
        }
        assert_eq!(normalize(&actual), normalize(&case["snapshot"]), "snapshot case {index}");
    }
}
