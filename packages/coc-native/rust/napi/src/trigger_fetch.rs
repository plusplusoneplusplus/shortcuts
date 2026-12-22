//! N-API bindings for the PR trigger fetchers (`core::triggers::{fetch,
//! pr_status, settled_wake}`): the CI failed-job log download and infra
//! rerun requests, the PR status fetcher's decisions and the settled-PR
//! wake-up pick. `src/trigger-fetch.ts` wraps them.
//!
//! The requests go out natively unless the caller passes `fetch`, a host
//! function (request JSON in, `{ status, body }` JSON out) that answers
//! them instead (tests, injected transports).

use std::sync::Arc;

use coc_native_core::providers::accounts::{AccountsFetch, FetchRequest, FetchResponse};
use coc_native_core::triggers::fetch::{self, CiRunWithToken};
use coc_native_core::triggers::logs::GithubActionsRun;
use coc_native_core::triggers::pr_status::{self, PrRawFields, PrReadResult, PrServiceKind};
use coc_native_core::triggers::settled_wake::{self, WakeCandidate};
use napi::bindgen_prelude::{Env, Function, Promise, PromiseRaw, Result};
use napi_derive::napi;
use serde_json::{json, Value};

use crate::triggers::{
    NativeCiFailedJob, NativeCiFailureLogs, NativeCiRunRef, NativeGithubActionsRun,
};

type HostFetch<'a> = Function<'a, String, Promise<String>>;

/// The host function as the transport the fetchers call.
fn host_fetch(function: HostFetch<'_>) -> Result<AccountsFetch> {
    let tsfn =
        Arc::new(function.build_threadsafe_function::<String>().callee_handled::<false>().build()?);
    Ok(Arc::new(move |request: FetchRequest| {
        let tsfn = tsfn.clone();
        Box::pin(async move {
            let text = json!({
                "url": request.url,
                "method": request.method,
                "headers": request.headers,
                "body": request.body,
            })
            .to_string();
            let promise = tsfn.call_async(text).await.map_err(|e| e.reason.to_string())?;
            let answer = promise.await.map_err(|e| e.reason.to_string())?;
            let answer: Value = serde_json::from_str(&answer).map_err(|e| e.to_string())?;
            Ok(FetchResponse {
                status: answer["status"].as_u64().unwrap_or(0) as u16,
                headers: Default::default(),
                body: answer["body"].as_str().unwrap_or_default().to_owned(),
            })
        })
    }))
}

fn transport(fetch: Option<HostFetch<'_>>) -> Result<AccountsFetch> {
    match fetch {
        Some(function) => host_fetch(function),
        None => Ok(fetch::ci_fetch_transport()),
    }
}

fn run_in(run: NativeGithubActionsRun) -> GithubActionsRun {
    GithubActionsRun { host: run.host, owner: run.owner, repo: run.repo, run_id: run.run_id }
}

// ---------------------------------------------------------------------------
// CI failure logs and reruns
// ---------------------------------------------------------------------------

/// A failing workflow run and the token to read it with.
#[napi(object)]
pub struct NativeCiRunToken {
    pub run: NativeGithubActionsRun,
    pub token: String,
}

/// The failed jobs found (undefined when none) and the lines for the debug log.
#[napi(object)]
pub struct NativeCiLogsFetch {
    pub logs: Option<NativeCiFailureLogs>,
    pub debug: Vec<String>,
}

/// Download the failed-job logs of each run, classify the jobs and cut the
/// excerpt. Never rejects: a failing run is skipped and named in `debug`.
#[napi(
    ts_args_type = "runs: NativeCiRunToken[], maxLines: number, maxJobLines: number, fetch?: ((request: string) => Promise<string>) | undefined | null",
    ts_return_type = "Promise<NativeCiLogsFetch>"
)]
pub fn fetch_ci_failure_logs<'env>(
    env: &'env Env,
    runs: Vec<NativeCiRunToken>,
    max_lines: f64,
    max_job_lines: f64,
    fetch: Option<HostFetch<'_>>,
) -> Result<PromiseRaw<'env, NativeCiLogsFetch>> {
    let transport = transport(fetch)?;
    let runs: Vec<CiRunWithToken> = runs
        .into_iter()
        .map(|entry| CiRunWithToken { run: run_in(entry.run), token: entry.token })
        .collect();
    env.spawn_future(async move {
        let found = fetch::fetch_ci_failure_logs(&transport, &runs, max_lines, max_job_lines).await;
        let logs = found.logs.map(|logs| NativeCiFailureLogs {
            excerpt: logs.excerpt,
            jobs: logs
                .jobs
                .into_iter()
                .map(|job| NativeCiFailedJob {
                    name: job.name,
                    job_id: job.job_id,
                    run: NativeCiRunRef {
                        host: job.run.host,
                        owner: job.run.owner,
                        repo: job.run.repo,
                        run_id: job.run.run_id,
                        attempt: job.run.attempt,
                        completed: job.run.completed,
                    },
                    infra_reason: job.infra_reason,
                })
                .collect(),
        });
        Ok(NativeCiLogsFetch { logs, debug: found.debug })
    })
}

/// Re-run the failed jobs of a run. Resolves the failure message, or
/// undefined once GitHub accepted it.
#[napi(
    ts_args_type = "run: NativeGithubActionsRun, token: string, fetch?: ((request: string) => Promise<string>) | undefined | null",
    ts_return_type = "Promise<string | undefined>"
)]
pub fn rerun_ci_failed_jobs<'env>(
    env: &'env Env,
    run: NativeGithubActionsRun,
    token: String,
    fetch: Option<HostFetch<'_>>,
) -> Result<PromiseRaw<'env, Option<String>>> {
    let transport = transport(fetch)?;
    let run = run_in(run);
    env.spawn_future(async move {
        Ok(fetch::rerun_ci_failed_jobs(&transport, &run, &token).await.err())
    })
}

// ---------------------------------------------------------------------------
// PR status fetcher
// ---------------------------------------------------------------------------

/// The service that reads a PR and the remote URL its credentials are for.
#[napi(object)]
pub struct NativePrServicePlan {
    pub remote_url: String,
    #[napi(ts_type = "'github' | 'ado'")]
    pub provider: String,
    /// GitHub: the owner.
    pub owner: Option<String>,
    /// Azure DevOps: the organization URL (always the PR's own organization).
    pub org_url: Option<String>,
    pub project: Option<String>,
    pub repo: Option<String>,
}

#[napi]
pub fn pr_service_plan(provider: String, host: String, repo_path: String) -> NativePrServicePlan {
    let plan = pr_status::pr_service_plan(&provider, &host, &repo_path);
    match plan.service {
        PrServiceKind::Github { owner, repo } => NativePrServicePlan {
            remote_url: plan.remote_url,
            provider: "github".into(),
            owner,
            org_url: None,
            project: None,
            repo,
        },
        PrServiceKind::Ado { org_url, project, repo } => NativePrServicePlan {
            remote_url: plan.remote_url,
            provider: "ado".into(),
            owner: None,
            org_url: Some(org_url),
            project,
            repo,
        },
    }
}

/// `repoPath.split('/').pop()`.
#[napi]
pub fn pr_repo_name(repo_path: String) -> String {
    pr_status::repo_name(&repo_path).to_owned()
}

#[napi(object)]
pub struct NativeBranchMergedTarget {
    pub pr: coc_native_core::shared_git::pull_requests::PrIdentity,
    /// The repository the merged-PR list call takes.
    pub repo: String,
}

/// The repository identity a branch-merged lookup reads; undefined for an
/// unsupported URL.
#[napi]
pub fn branch_merged_target(repo_url: String) -> Option<NativeBranchMergedTarget> {
    pr_status::branch_merged_target(&repo_url)
        .map(|(pr, repo)| NativeBranchMergedTarget { pr, repo })
}

/// A PR read, reduced to what its snapshot reads. `raw` fields cross as JSON text.
#[napi(object)]
pub struct NativePrReadResult {
    pub status: String,
    pub title: Option<String>,
    /// `{ mergeCommitSha, lastMergeCommitId, additions, deletions, changedFiles }`.
    pub raw_json: String,
    /// `mergedAt.getTime()` when it is a `Date`.
    pub merged_at_ms: Option<f64>,
}

#[napi(object)]
pub struct NativePrStatusSnapshot {
    pub status: String,
    pub title: String,
    pub url: String,
    pub merge_commit: Option<String>,
    pub additions: Option<f64>,
    pub deletions: Option<f64>,
    pub changed_files: Option<f64>,
    pub merged_at: Option<String>,
}

#[napi]
pub fn pr_status_snapshot(
    provider: String,
    url: String,
    result: NativePrReadResult,
) -> Result<NativePrStatusSnapshot> {
    let raw: Value = serde_json::from_str(&result.raw_json)
        .map_err(|e| napi::Error::from_reason(format!("raw is not JSON: {e}")))?;
    let field = |key: &str| raw.get(key).cloned();
    let snapshot = pr_status::pr_status_snapshot(
        &provider,
        &url,
        &PrReadResult {
            status: result.status,
            title: result.title,
            raw: PrRawFields {
                merge_commit_sha: field("mergeCommitSha"),
                last_merge_commit_id: field("lastMergeCommitId"),
                additions: field("additions"),
                deletions: field("deletions"),
                changed_files: field("changedFiles"),
            },
            merged_at_ms: result.merged_at_ms,
        },
    );
    Ok(NativePrStatusSnapshot {
        status: snapshot.status,
        title: snapshot.title,
        url: snapshot.url,
        merge_commit: snapshot.merge_commit,
        additions: snapshot.additions,
        deletions: snapshot.deletions,
        changed_files: snapshot.changed_files,
        merged_at: snapshot.merged_at,
    })
}

// ---------------------------------------------------------------------------
// Settled-PR wake-up
// ---------------------------------------------------------------------------

/// An agent wake-up of the owner thread; `firesAtMs` is `Date.parse(firesAt)`.
#[napi(object)]
pub struct NativeWakeCandidate {
    pub id: String,
    pub status: String,
    pub fires_at: String,
    pub fires_at_ms: f64,
}

#[napi(object)]
pub struct NativeSettledWake {
    pub id: String,
    pub note: String,
}

/// The earliest pending wake-up and the note it runs with.
#[napi]
pub fn pr_settled_wake(
    candidates: Vec<NativeWakeCandidate>,
    status: String,
    pr_number: String,
) -> Option<NativeSettledWake> {
    let candidates: Vec<WakeCandidate> = candidates
        .into_iter()
        .map(|c| WakeCandidate {
            id: c.id,
            status: c.status,
            fires_at: c.fires_at,
            fires_at_ms: c.fires_at_ms,
        })
        .collect();
    settled_wake::pr_settled_wake(&candidates, &status, &pr_number)
        .map(|wake| NativeSettledWake { id: wake.id, note: wake.note })
}
