//! The Git tab's reads (`coc_native_core::server_git::git_reads`) and the one
//! cache they share in this process. Git runs on the repository's own route,
//! off the Node thread.

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, LazyLock};

use coc_native_core::forge_git::safe_directory;
use coc_native_core::server_git::git_reads::{read_checkout, ReadCache, ReadError};
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Env, Error, PromiseRaw, Result, Status};
use napi_derive::napi;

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
        let safe_directory = safe_directory::entry_for(&repo_root).await;
        with_repo(repo_root, move |repo| {
            let (answer, logs) =
                read_checkout(repo, safe_directory, &CACHE, &workspace_id, cancelled, &op, &input);
            let mut answer = match answer {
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
            let logs = logs.into_iter().map(|(message, error)| line(message, error)).collect();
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
