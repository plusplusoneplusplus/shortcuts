//! The provider calls of the `ci-failure` monitor's log fetcher and infra
//! rerunner: list a failing workflow run's latest jobs, download the failed
//! ones' logs (their check-run annotations when there is no log), classify
//! them and cut the excerpt; re-run a run's failed jobs. Token resolution
//! stays in coc: callers pass one token per run.
//!
//! Requests go through an [`AccountsFetch`] so tests (and coc's injected
//! `fetch`) can answer them; [`ci_fetch_transport`] is the real one
//! (`reqwest`, rustls, the 30 s per-request guard).
//!
//! Fault tolerance is the contract: a failing run is skipped (its message is
//! returned for the debug log) and never drops the other runs.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use super::evaluator::{CiFailedJob, CiFailureLogs, CiRunRef};
use super::infra::CiJobStep;
use super::js_text::{number_text, trim};
use super::logs::{build_failure_excerpt, classify_failed_job, FailedJobInput, GithubActionsRun};
use crate::github::request::{default_user_agent, encode_uri_component};
use crate::providers::accounts::{AccountsFetch, FetchRequest, FetchResponse};
use crate::providers::factory::{test_api, TEST_GITHUB_API};
use crate::providers::github::github_api_base;

/// Per-request guard (a single job log can be large).
pub const LOG_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Job conclusions whose logs explain a failure.
const FAILED_CONCLUSIONS: [&str; 3] = ["failure", "timed_out", "startup_failure"];

/// The real transport: `reqwest` (rustls), 30 s per request, redirects
/// followed (job logs redirect to blob storage).
pub fn ci_fetch_transport() -> AccountsFetch {
    transport(test_api(std::env::var(TEST_GITHUB_API).ok()))
}

/// GitHub answers a request without a user agent with 403. A redirect to
/// another host (blob storage) loses the `Authorization` header: reqwest
/// removes it when the host changes.
fn transport(api: Option<String>) -> AccountsFetch {
    let client = reqwest::Client::builder()
        .user_agent(default_user_agent())
        .timeout(LOG_REQUEST_TIMEOUT)
        .build()
        .ok();
    Arc::new(move |request: FetchRequest| {
        let client = client.clone();
        let api = api.clone();
        Box::pin(async move {
            let client = client.ok_or_else(|| "HTTP client unavailable".to_string())?;
            let method = reqwest::Method::from_bytes(request.method.as_bytes())
                .map_err(|e| e.to_string())?;
            let mut url = request.url;
            if let Some(api) = api {
                url = url.replacen(&github_api_base("github.com"), &api, 1);
            }
            let mut builder = client.request(method, &url);
            for (name, value) in &request.headers {
                builder = builder.header(name.as_str(), value.as_str());
            }
            if let Some(body) = request.body {
                builder = builder.body(body);
            }
            let response = builder.send().await.map_err(|e| innermost(&e))?;
            let status = response.status().as_u16();
            let body = response.text().await.map_err(|e| innermost(&e))?;
            Ok(FetchResponse { status, headers: Default::default(), body })
        })
    })
}

fn innermost(error: &reqwest::Error) -> String {
    let mut message = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        message = cause.to_string();
        source = cause.source();
    }
    message
}

/// `https://<api>/repos/<owner>/<repo>` for a run's repository.
pub fn repo_api_base(host: &str, owner: &str, repo: &str) -> String {
    format!(
        "{}/repos/{}/{}",
        github_api_base(host),
        encode_uri_component(owner),
        encode_uri_component(repo)
    )
}

/// One GitHub REST call with the token; a non-2xx status is an error
/// (`<METHOD> <url> returned <status>`), as is a transport failure.
async fn github_request(
    fetch: &AccountsFetch,
    url: String,
    token: &str,
    method: &str,
) -> Result<FetchResponse, String> {
    let response = fetch(FetchRequest {
        url: url.clone(),
        method: method.to_string(),
        headers: vec![
            ("Accept".into(), "application/vnd.github+json".into()),
            ("Authorization".into(), format!("Bearer {token}")),
            ("X-GitHub-Api-Version".into(), "2022-11-28".into()),
        ],
        body: None,
    })
    .await?;
    if !response.ok() {
        return Err(format!("{method} {url} returned {}", response.status));
    }
    Ok(response)
}

/// `response.json()`: the body without a leading BOM, parsed.
fn parse_json(body: &str) -> Result<Value, String> {
    serde_json::from_str(body.strip_prefix('\u{FEFF}').unwrap_or(body)).map_err(|e| e.to_string())
}

/// `String(value)` / `${value}` for a JSON value (`None` is `undefined`).
fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => number_text(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// `value.<key>` where `value` may be a primitive (whose own keys we never read).
fn prop<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|object| object.get(key))
}

/// JavaScript truthiness of a JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// An optional string field as the native binding takes it: absent or null
/// is `None`; any other non-string is the binding's type error.
fn optional_string(value: Option<&Value>, what: &str) -> Result<Option<String>, String> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(format!("{what} must be a string")),
    }
}

/// A job's `steps` as the classifier takes them (`steps?.map(...)`).
fn job_steps(steps: Option<&Value>) -> Result<Option<Vec<CiJobStep>>, String> {
    let items = match steps {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(items)) => items,
        Some(_) => return Err("steps.map is not a function".into()),
    };
    items
        .iter()
        .map(|step| {
            if step.is_null() {
                return Err("Cannot read properties of null (reading 'name')".into());
            }
            match prop(step, "number") {
                None | Some(Value::Null) | Some(Value::Number(_)) => {}
                Some(_) => return Err("step.number must be a number".into()),
            }
            Ok(CiJobStep {
                name: optional_string(prop(step, "name"), "step.name")?,
                conclusion: optional_string(prop(step, "conclusion"), "step.conclusion")?,
            })
        })
        .collect::<Result<Vec<_>, String>>()
        .map(Some)
}

/// Check-run annotation messages of a job (best-effort; the runner-lost
/// reason is often only here). `Err` is a message the classifier cannot take.
async fn job_annotations(
    fetch: &AccountsFetch,
    repo_api: &str,
    job_id: &str,
    token: &str,
) -> Result<Vec<String>, String> {
    let url = format!("{repo_api}/check-runs/{job_id}/annotations?per_page=50");
    let Ok(response) = github_request(fetch, url, token, "GET").await else {
        return Ok(Vec::new());
    };
    let Ok(Value::Array(items)) = parse_json(&response.body) else {
        return Ok(Vec::new());
    };
    // `a.message` on null throws inside the best-effort read: no annotations.
    if items.iter().any(Value::is_null) {
        return Ok(Vec::new());
    }
    let mut messages = Vec::new();
    for item in &items {
        match prop(item, "message") {
            Some(Value::String(s)) if !s.is_empty() => messages.push(s.clone()),
            Some(other) if truthy(other) => {
                return Err("annotation message must be a string".into());
            }
            _ => {}
        }
    }
    Ok(messages)
}

/// A failed job of a run, its full log (empty when it could not be read)
/// and its classification.
struct FailedJobLog {
    label: String,
    log: String,
    job: CiFailedJob,
}

/// Failed jobs of one run with their logs and infrastructure classification.
async fn failed_job_logs(
    fetch: &AccountsFetch,
    run: &GithubActionsRun,
    token: &str,
    debug: &mut Vec<String>,
) -> Result<Vec<FailedJobLog>, String> {
    let repo_api = repo_api_base(&run.host, &run.owner, &run.repo);
    let url = format!("{repo_api}/actions/runs/{}/jobs?filter=latest&per_page=100", run.run_id);
    let body = parse_json(&github_request(fetch, url, token, "GET").await?.body)?;
    // `const { jobs = [] } = body`.
    let jobs: Vec<Value> = match &body {
        Value::Null => return Err("Cannot destructure the jobs response".into()),
        other => match prop(other, "jobs") {
            None => Vec::new(),
            Some(Value::Array(jobs)) => jobs.clone(),
            Some(_) => return Err("jobs.every is not a function".into()),
        },
    };
    if jobs.iter().any(Value::is_null) {
        return Err("Cannot read properties of null (reading 'status')".into());
    }
    // `filter=latest` lists the newest attempt's jobs: the run can be re-run
    // once all of them completed.
    let run_ref = CiRunRef {
        host: run.host.clone(),
        owner: run.owner.clone(),
        repo: run.repo.clone(),
        run_id: run.run_id.clone(),
        attempt: jobs.first().and_then(|job| prop(job, "run_attempt")).and_then(Value::as_f64),
        completed: Some(jobs.iter().all(|job| match prop(job, "status") {
            None => true,
            Some(status) => status.as_str() == Some("completed"),
        })),
    };
    let mut result = Vec::new();
    for job in &jobs {
        let failed = prop(job, "conclusion")
            .and_then(Value::as_str)
            .is_some_and(|conclusion| FAILED_CONCLUSIONS.contains(&conclusion));
        if !failed {
            continue;
        }
        let id = js_string(prop(job, "id"));
        // A name of another type fails in the classifier, after the reads.
        let name = match prop(job, "name") {
            None | Some(Value::Null) => Ok(format!("job {id}")),
            Some(Value::String(name)) => Ok(name.clone()),
            Some(_) => Err("job name must be a string".to_string()),
        };
        let log =
            match github_request(fetch, format!("{repo_api}/actions/jobs/{id}/logs"), token, "GET")
                .await
            {
                Ok(response) => {
                    trim(response.body.strip_prefix('\u{FEFF}').unwrap_or(&response.body))
                        .to_string()
                }
                Err(error) => {
                    debug.push(format!("[CiLogFetcher] job {id} log failed: {error}"));
                    String::new()
                }
            };
        // A lost runner often leaves no log; its reason is in the check-run annotations.
        let annotations = if log.is_empty() {
            Some(job_annotations(fetch, &repo_api, &id, token).await?)
        } else {
            None
        };
        let name = name?;
        let classified = classify_failed_job(&FailedJobInput {
            name: name.clone(),
            run_id: run.run_id.clone(),
            steps: job_steps(prop(job, "steps"))?,
            log: log.clone(),
            annotations,
        });
        result.push(FailedJobLog {
            label: classified.label,
            log,
            job: CiFailedJob {
                name,
                job_id: Some(id),
                run: run_ref.clone(),
                infra_reason: classified.infra_reason.map(str::to_owned),
            },
        });
    }
    Ok(result)
}

/// A failing workflow run and the token CoC reads it with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CiRunWithToken {
    pub run: GithubActionsRun,
    pub token: String,
}

/// What [`fetch_ci_failure_logs`] found, plus the lines for the debug log.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiLogsFetch {
    /// `None` when no failed job was found.
    pub logs: Option<CiFailureLogs>,
    pub debug: Vec<String>,
}

/// Download the failed-job logs of each run (in order) and return the
/// classified failed jobs plus one bounded excerpt section per failed job.
pub async fn fetch_ci_failure_logs(
    fetch: &AccountsFetch,
    runs: &[CiRunWithToken],
    max_lines: f64,
    max_job_lines: f64,
) -> CiLogsFetch {
    let mut debug = Vec::new();
    let mut jobs: Vec<FailedJobLog> = Vec::new();
    for CiRunWithToken { run, token } in runs {
        match failed_job_logs(fetch, run, token, &mut debug).await {
            Ok(found) => jobs.extend(found),
            // Best-effort per run: one failing run must not drop the others.
            Err(error) => {
                debug.push(format!("[CiLogFetcher] run {} logs failed: {error}", run.run_id))
            }
        }
    }
    if jobs.is_empty() {
        return CiLogsFetch { logs: None, debug };
    }
    let sections: Vec<(String, String)> =
        jobs.iter().map(|job| (job.label.clone(), job.log.clone())).collect();
    let excerpt = build_failure_excerpt(&sections, max_lines, max_job_lines);
    let logs = CiFailureLogs { excerpt, jobs: jobs.into_iter().map(|job| job.job).collect() };
    CiLogsFetch { logs: Some(logs), debug }
}

/// Re-run the failed jobs of a completed GitHub Actions run
/// (`POST .../actions/runs/<id>/rerun-failed-jobs`). `Err` says why not.
pub async fn rerun_ci_failed_jobs(
    fetch: &AccountsFetch,
    run: &GithubActionsRun,
    token: &str,
) -> Result<(), String> {
    let url = format!(
        "{}/actions/runs/{}/rerun-failed-jobs",
        repo_api_base(&run.host, &run.owner, &run.repo),
        run.run_id
    );
    github_request(fetch, url, token, "POST").await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::Mutex;
    use std::thread;

    use super::*;

    type Seen = Arc<Mutex<Vec<(String, Vec<(String, String)>)>>>;

    /// Answers like GitHub: 403 when the request has no user agent, otherwise
    /// what `route` says for the path (a full HTTP response).
    fn serve(route: impl Fn(&str) -> String + Send + Sync + 'static) -> (u16, Seen) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen: Seen = Arc::default();
        let log = Arc::clone(&seen);
        let route = Arc::new(route);
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { break };
                let (route, log) = (Arc::clone(&route), Arc::clone(&log));
                thread::spawn(move || {
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    let path = line.split_whitespace().nth(1).unwrap().to_string();
                    let mut headers = Vec::new();
                    loop {
                        let mut header = String::new();
                        reader.read_line(&mut header).unwrap();
                        let header = header.trim_end();
                        if header.is_empty() {
                            break;
                        }
                        let (name, value) = header.split_once(':').unwrap();
                        headers.push((name.to_lowercase(), value.trim().to_string()));
                    }
                    let has_agent = headers.iter().any(|(name, _)| name == "user-agent");
                    log.lock().unwrap().push((path.clone(), headers));
                    let response = if has_agent {
                        route(&path)
                    } else {
                        let body = "Request forbidden by administrative rules. Please make sure your request has a User-Agent header.";
                        format!(
                            "HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                            body.len()
                        )
                    };
                    let mut stream = stream;
                    stream.write_all(response.as_bytes()).unwrap();
                });
            }
        });
        (port, seen)
    }

    fn json(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    fn run() -> GithubActionsRun {
        GithubActionsRun {
            host: "github.com".into(),
            owner: "o".into(),
            repo: "r".into(),
            run_id: "7".into(),
        }
    }

    fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
        headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    #[tokio::test]
    async fn job_logs_are_read_with_the_coc_user_agent() {
        // The log lives on another host; the token must not follow.
        let (blob, blob_seen) = serve(|_| {
            let body = "2024-01-01T00:00:00.0000000Z boom";
            format!(
                "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            )
        });
        let (api, api_seen) = serve(move |path| {
            if path.contains("/jobs?") {
                json(
                    r#"{"jobs":[{"id":9,"name":"build","status":"completed","conclusion":"failure","run_attempt":1}]}"#,
                )
            } else {
                format!(
                    "HTTP/1.1 302 Found\r\nconnection: close\r\ncontent-length: 0\r\nlocation: http://localhost:{blob}/log\r\n\r\n"
                )
            }
        });
        let fetch = transport(Some(format!("http://127.0.0.1:{api}")));
        let runs = [CiRunWithToken { run: run(), token: "secret".into() }];
        let found = fetch_ci_failure_logs(&fetch, &runs, 50.0, 50.0).await;
        assert_eq!(found.debug, Vec::<String>::new());
        let logs = found.logs.expect("logs");
        assert_eq!(logs.jobs.len(), 1);
        assert!(logs.excerpt.as_deref().unwrap_or_default().contains("boom"));

        let agent = default_user_agent();
        let api_seen = api_seen.lock().unwrap();
        assert_eq!(api_seen.len(), 2);
        for (_, headers) in api_seen.iter() {
            assert_eq!(header(headers, "user-agent"), Some(agent.as_str()));
            assert_eq!(header(headers, "authorization"), Some("Bearer secret"));
        }
        let blob_seen = blob_seen.lock().unwrap();
        assert_eq!(blob_seen.len(), 1);
        assert_eq!(header(&blob_seen[0].1, "authorization"), None);
    }

    #[tokio::test]
    async fn rerun_of_failed_jobs_sends_a_user_agent() {
        let (api, seen) = serve(|_| {
            "HTTP/1.1 201 Created\r\nconnection: close\r\ncontent-length: 0\r\n\r\n".to_string()
        });
        let fetch = transport(Some(format!("http://127.0.0.1:{api}")));
        rerun_ci_failed_jobs(&fetch, &run(), "secret").await.unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, "/repos/o/r/actions/runs/7/rerun-failed-jobs");
        assert_eq!(header(&seen[0].1, "user-agent"), Some(default_user_agent().as_str()));
    }
}
