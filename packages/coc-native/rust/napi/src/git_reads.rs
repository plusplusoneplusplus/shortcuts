//! The Git tab's reads (`coc_native_core::server_git::git_reads`) and the one
//! cache they share in this process. Git runs on the repository's own route,
//! off the Node thread.

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, LazyLock};

use coc_native_core::forge_git::branch_service::BranchService;
use coc_native_core::forge_git::services::GitServices;
use coc_native_core::forge_git::transport::ProcessSpawner;
use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::server_git::git_reads::{Checkout, GitReads, ReadCache, ReadError};
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Env, Error, PromiseRaw, Result, Status};
use napi_derive::napi;

use crate::forge_git::{safe_directory_entry, unix_now};
use crate::forge_git_repo::{with_repo, ForgeGitCancellation};

static CACHE: LazyLock<ReadCache> = LazyLock::new(ReadCache::default);

fn line(message: String, error: Option<String>) -> Json {
    let mut entries = vec![("message".to_owned(), Json::Str(message))];
    entries.extend(error.map(|error| ("error".to_owned(), Json::Str(error))));
    Json::Obj(entries)
}

/// Runs one read (`op` is its name in `src/git-reads.ts`) and resolves with
/// `{ value }`, `{ error: { status, message, code } }`, `{ failed }` or, when
/// cancelled, neither; always with `logs: [{ message, error? }]`.
#[napi(ts_return_type = "Promise<string>")]
pub fn server_git_read<'env>(
    env: &'env Env,
    repo_root: String,
    workspace_id: String,
    op: String,
    input_json: String,
    cancellation: Option<&ForgeGitCancellation>,
) -> Result<PromiseRaw<'env, String>> {
    let input = Json::parse(&input_json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "git read: invalid JSON"))?;
    let cancelled =
        cancellation.map_or_else(|| Arc::new(AtomicBool::new(false)), |c| c.flag.clone());
    env.spawn_future(async move {
        let safe_directory = safe_directory_entry(&repo_root).await;
        with_repo(repo_root, move |repo| {
            let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
            let paths = NodePath::new(cfg!(windows), &cwd);
            let services = GitServices::new(repo, cancelled.clone());
            let branches = BranchService::new(
                repo.repo_root(),
                repo.route().clone(),
                &ProcessSpawner,
                safe_directory,
                Vec::new(),
                unix_now(),
            );
            let source = Checkout { repo, services: &services, branches: &branches, paths };
            let reads = GitReads {
                source: &source,
                cache: &CACHE,
                paths,
                workspace: &workspace_id,
                root: repo.repo_root(),
                cancelled: &cancelled,
            };
            let mut answer = match reads.run(&op, &input) {
                Ok(value) => vec![("value".to_owned(), value)],
                Err(ReadError::Refused(refusal)) => {
                    match Json::parse(&refusal.stringify().unwrap_or_default()) {
                        Some(Json::Obj(entries)) => entries,
                        _ => Vec::new(),
                    }
                }
                Err(ReadError::Failed(message)) => vec![("failed".to_owned(), Json::Str(message))],
                Err(ReadError::Aborted) => Vec::new(),
            };
            let mut logs: Vec<Json> =
                services.take_logs().into_iter().map(|l| line(l.message, l.error)).collect();
            logs.extend(branches.take_logs().into_iter().map(|l| line(l.message, l.error)));
            answer.push(("logs".to_owned(), Json::Arr(logs)));
            Ok(Json::Obj(answer).stringify())
        })
        .await
    })
}

/// Forgets what was read of one workspace, or of all of them.
#[napi]
pub fn server_git_forget_reads(workspace_id: Option<String>) {
    match workspace_id {
        Some(workspace) => CACHE.invalidate(&workspace),
        None => CACHE.clear(),
    }
}
