//! coc's `server/repos` state (`coc_native_core::repos`): pull request review
//! progress and "Recently opened" records over a shared `NativeDatabaseHandle`,
//! and a registered repo's `RepoInfo` with its git reads shared per root.
//!
//! Records cross as JSON text (the stored rows verbatim), so the wrapper's
//! `JSON.parse` hands callers exactly what the TypeScript stores returned.

use coc_native_core::forge_git::repo::ExecOptions;
use coc_native_core::ralph::json::Js;
use coc_native_core::repos::git_info::{
    read_repo_git_info, repo_info, shared_cache, RepoGitInfo, RepoWorkspace,
    REPO_GIT_INFO_TIMEOUT_MS,
};
use coc_native_core::repos::pr_review_state::{
    empty_review_progress, recent_opened_validation_json, review_progress_validation_json,
    PrReviewState, RecentOpenedInput, ReviewProgressInput, StateError, StorageScope,
};
use coc_native_core::repos::rules;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Either, Error, Result, Status};
use napi_derive::napi;

use crate::forge_git_repo::with_repo;
use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn state_error(error: StateError) -> Error {
    match error {
        StateError::Sqlite(error) => to_napi_error(error),
        other => Error::new(Status::GenericFailure, other.to_string()),
    }
}

/// `{ storageOriginId }` of a `PullRequestStorageScopeInput`.
#[napi(object)]
pub struct NativePrStorageScope {
    pub storage_origin_id: Option<String>,
}

fn storage_scope(arg: &Option<Either<String, NativePrStorageScope>>) -> StorageScope<'_> {
    match arg {
        None => StorageScope::None,
        Some(Either::A(text)) => StorageScope::Text(text),
        Some(Either::B(object)) => StorageScope::Origin(object.storage_origin_id.as_deref()),
    }
}

/// A review progress write (`lastSelectedFile: null` clears it).
#[napi(object)]
pub struct NativeReviewProgressWrite {
    pub head_sha: String,
    pub reviewed_files: Vec<String>,
    pub visited_files: Vec<String>,
    pub last_selected_file: Option<String>,
}

/// A "Recently opened" entry to record.
#[napi(object)]
pub struct NativeRecentOpenedWrite {
    pub number: f64,
    pub title: String,
    pub web_url: Option<String>,
}

fn json_list(items: Vec<String>) -> String {
    format!("[{}]", items.join(","))
}

fn parse_input(json: &str) -> Result<Json> {
    Json::parse(json).ok_or_else(|| Error::new(Status::InvalidArg, "input is not JSON text"))
}

/// `validateReviewProgressInput` over `JSON.stringify(input)`; answers the
/// result's JSON text.
#[napi]
pub fn validate_review_progress_input(input_json: String) -> Result<String> {
    Ok(review_progress_validation_json(&parse_input(&input_json)?).stringify())
}

/// `validateRecentOpenedPullRequestInput` over `JSON.stringify(input)`.
#[napi]
pub fn validate_recent_opened_pull_request_input(input_json: String) -> Result<String> {
    Ok(recent_opened_validation_json(&parse_input(&input_json)?).stringify())
}

/// `emptyReviewProgress` as JSON text.
#[napi]
pub fn empty_review_progress_json(repo_id: String, pr_id: String, head_sha: String) -> String {
    empty_review_progress(&repo_id, &pr_id, &head_sha).stringify()
}

/// Review progress and "Recently opened" records in the `documents` table.
/// Every call is synchronous on the writer connection.
#[napi]
pub struct NativePrReviewStateHandle {
    state: PrReviewState,
}

#[napi]
impl NativePrReviewStateHandle {
    /// Opens the collections, creating the `documents` table when missing.
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        let state = PrReviewState::new(database.database.clone()).map_err(to_napi_error)?;
        Ok(Self { state })
    }

    /// The record's JSON text (the empty record's when the head moved).
    #[napi]
    pub fn read_review_progress(
        &self,
        workspace_id: String,
        repo_id: String,
        pr_id: String,
        head_sha: String,
        scope: Option<Either<String, NativePrStorageScope>>,
    ) -> Result<String> {
        self.state
            .read_review_progress(&workspace_id, &repo_id, &pr_id, &head_sha, storage_scope(&scope))
            .map_err(state_error)
    }

    /// Store a PR's progress; answers the stored record's JSON text.
    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn write_review_progress(
        &self,
        workspace_id: String,
        repo_id: String,
        pr_id: String,
        record: NativeReviewProgressWrite,
        updated_at: Option<String>,
        now_ms: f64,
        scope: Option<Either<String, NativePrStorageScope>>,
    ) -> Result<String> {
        let input = ReviewProgressInput {
            head_sha: record.head_sha,
            reviewed_files: record.reviewed_files,
            visited_files: record.visited_files,
            last_selected_file: record.last_selected_file,
        };
        self.state
            .write_review_progress(
                &workspace_id,
                &repo_id,
                &pr_id,
                &input,
                updated_at.as_deref(),
                now_ms,
                storage_scope(&scope),
            )
            .map_err(state_error)
    }

    /// The scope's newest entries as a JSON array text.
    #[napi]
    pub fn list_recent_opened(
        &self,
        workspace_id: String,
        repo_id: String,
        scope: Option<Either<String, NativePrStorageScope>>,
    ) -> Result<String> {
        self.state
            .list_recent_opened(&workspace_id, &repo_id, storage_scope(&scope))
            .map(json_list)
            .map_err(state_error)
    }

    /// Record a PR (newest first, capped); answers the list as JSON text.
    #[napi]
    pub fn record_recent_opened(
        &self,
        workspace_id: String,
        repo_id: String,
        entry: NativeRecentOpenedWrite,
        opened_at: Option<String>,
        now_ms: f64,
        scope: Option<Either<String, NativePrStorageScope>>,
    ) -> Result<String> {
        let input =
            RecentOpenedInput { number: entry.number, title: entry.title, web_url: entry.web_url };
        self.state
            .record_recent_opened(
                &workspace_id,
                &repo_id,
                &input,
                opened_at.as_deref(),
                now_ms,
                storage_scope(&scope),
            )
            .map(json_list)
            .map_err(state_error)
    }

    /// Remove a PR's entry; answers the list as JSON text.
    #[napi]
    pub fn remove_recent_opened(
        &self,
        workspace_id: String,
        repo_id: String,
        number: f64,
        scope: Option<Either<String, NativePrStorageScope>>,
    ) -> Result<String> {
        self.state
            .remove_recent_opened(&workspace_id, &repo_id, number, storage_scope(&scope))
            .map(json_list)
            .map_err(state_error)
    }
}

/// The workspace fields `toRepoInfo` reads.
#[napi(object)]
pub struct NativeRepoWorkspace {
    pub id: String,
    /// Carried through as given (older registries may lack it).
    pub name: Option<String>,
    pub root_path: String,
    pub remote_url: Option<String>,
}

/// The REST `RepoInfo` (`remoteUrl` absent when neither the workspace nor
/// git's origin has one).
#[napi(object)]
pub struct NativeRepoInfo {
    pub id: String,
    pub name: Option<String>,
    pub local_path: String,
    pub head_sha: String,
    pub cloned_at: String,
    pub remote_url: Option<String>,
}

/// `RepoTreeService.toRepoInfo`: head sha and origin URL from git (shared
/// by concurrent callers and reused for 15 s per root from `nowMs`).
#[napi]
pub async fn repo_info_from_workspace(
    workspace: NativeRepoWorkspace,
    now_ms: f64,
) -> Result<NativeRepoInfo> {
    let entry = shared_cache().entry(&workspace.root_path, now_ms);
    let git = match entry.get() {
        Some(info) => info.clone(),
        None => with_repo(workspace.root_path.clone(), move |repo| {
            let options =
                ExecOptions { timeout_ms: REPO_GIT_INFO_TIMEOUT_MS, ..ExecOptions::exec() };
            Ok(entry.get_or_read(|| {
                read_repo_git_info(|args| {
                    let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
                    repo.exec(&args, &options).ok()
                })
            }))
        })
        .await
        .unwrap_or_else(|_| RepoGitInfo::default()),
    };
    let info = repo_info(
        &RepoWorkspace {
            id: workspace.id,
            name: workspace.name,
            root_path: workspace.root_path,
            remote_url: workspace.remote_url,
        },
        &git,
        now_ms,
    );
    Ok(NativeRepoInfo {
        id: info.id,
        name: info.name,
        local_path: info.local_path,
        head_sha: info.head_sha,
        cloned_at: info.cloned_at,
        remote_url: info.remote_url,
    })
}

/// Forget every root's cached git reads (tests).
#[napi]
pub fn clear_repo_git_info_cache() {
    shared_cache().clear();
}

/// Runs one pull request or repo file rule (`op` names it; see
/// `repos::rules::run`). Values cross as JSON text.
#[napi]
pub fn repo_rule_run(op_json: String) -> Result<String> {
    let op = Js::parse_with_undefined(&op_json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "invalid operation JSON"))?;
    let value = rules::run(&op).map_err(Error::from_reason)?;
    Ok(value.stringify().unwrap_or_else(|| "null".into()))
}
