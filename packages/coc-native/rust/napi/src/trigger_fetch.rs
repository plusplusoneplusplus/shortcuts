//! N-API bindings for coc's pull request reads (`core::triggers::{pr_status,
//! settled_wake}`): the PR status fetcher's decisions and the settled-PR
//! wake-up pick. `src/trigger-fetch.ts` wraps them.

use coc_native_core::triggers::pr_status::{self, PrRawFields, PrReadResult, PrServiceKind};
use coc_native_core::triggers::settled_wake::{self, WakeCandidate};
use napi::bindgen_prelude::Result;
use napi_derive::napi;
use serde_json::Value;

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
