use std::collections::HashMap;

use coc_base::workspace::{self, Host};
use coc_native_core::forge_git;
use coc_native_core::forge_git::branch_service::{call_json, BranchService};
use coc_native_core::forge_git::safe_directory;
use coc_native_core::forge_git::transport::{ProcessSpawner, Route};
use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi]
pub fn forge_git_parse_version(text: String) -> Option<Vec<f64>> {
    forge_git::parse_git_version(&text).map(|version| version.to_vec())
}

#[napi]
pub fn forge_git_is_merge_tree_conflict(message: String) -> bool {
    forge_git::is_merge_tree_conflict(&message)
}

#[napi]
pub fn forge_git_push_failure_detail(text: String) -> String {
    forge_git::push_failure_detail(&text)
}

#[napi]
pub fn forge_git_is_push_up_to_date(text: String) -> bool {
    forge_git::is_push_up_to_date(&text)
}

#[napi]
pub fn forge_git_parse_symref_default_branch(output: String) -> Option<String> {
    forge_git::parse_symref_default_branch(&output)
}

#[napi]
pub fn forge_git_split_tokens(text: String) -> Vec<String> {
    forge_git::split_whitespace_tokens(&text)
}

#[napi]
pub fn forge_git_parse_config_values(output: String) -> Vec<String> {
    forge_git::parse_config_values(&output)
}

#[napi]
pub fn forge_git_parse_behind_ahead(output: String) -> Vec<f64> {
    forge_git::parse_behind_ahead(&output).to_vec()
}

#[napi]
pub fn forge_git_is_valid_commit_hash(text: String) -> bool {
    forge_git::is_valid_commit_hash(&text)
}

#[napi]
pub fn forge_git_is_cherry_pick_conflict(message: String) -> bool {
    forge_git::is_cherry_pick_conflict(&message)
}

#[napi]
pub fn forge_git_is_am_conflict(message: String) -> bool {
    forge_git::is_am_conflict(&message)
}

#[napi]
pub fn forge_git_parse_name_list(output: String) -> Vec<String> {
    forge_git::parse_name_list(&output)
}

/// The global `safe.directory` entry a WSL-hosted repository needs on
/// Windows (`undefined` elsewhere); resolves the default distro when the path
/// is a bare Linux path.
pub(crate) async fn safe_directory_entry(repo_root: &str) -> Option<String> {
    let win32 = cfg!(windows);
    let distro = if safe_directory::needs_default_distro(repo_root, win32) {
        workspace::default_wsl_distro_async(win32).await
    } else {
        None
    };
    safe_directory::resolve_entry(repo_root, win32, distro.as_deref())
}

/// `resolveGitSafeDirectory`.
#[napi]
pub async fn forge_git_resolve_safe_directory(repo_root: String) -> Option<String> {
    safe_directory_entry(&repo_root).await
}

/// `ensureGitSafeDirectoryAsync`: add the entry to the global list once per process.
#[napi]
pub async fn forge_git_ensure_safe_directory(repo_root: String) -> Result<()> {
    let entry = safe_directory_entry(&repo_root).await;
    napi::tokio::task::spawn_blocking(move || safe_directory::ensure(entry.as_deref()))
        .await
        .map_err(|e| Error::new(Status::GenericFailure, e.to_string()))?
        .map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
}

/// `clearGitSafeDirectoryCache`.
#[napi]
pub fn forge_git_clear_safe_directory_cache() {
    safe_directory::clear_cache();
}

/// The epoch seconds relative dates are rendered against.
pub(crate) fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

/// Run one `BranchService` method for `repoRoot` (`op` is the method name,
/// `inputJson` its arguments by name) and resolve with
/// `{"result": ..., "logs": [{message, error?}]}` as JSON text. Host
/// repositories run git (and the `gix` reads) here; WSL ones go through
/// `wsl.exe`. `networkEnv` is layered onto push, pull and fetch.
#[napi]
pub async fn forge_git_branch_service(
    repo_root: String,
    op: String,
    input_json: String,
    network_env: Option<HashMap<String, String>>,
) -> Result<String> {
    let safe_directory = safe_directory_entry(&repo_root).await;
    let context = Host::current().resolve_context(Some(&repo_root));
    let system_root = std::env::var("SystemRoot").ok();
    let route = Route::from_context(context, system_root.as_deref());
    let network_env: Vec<(String, String)> =
        network_env.map(|e| e.into_iter().collect()).unwrap_or_default();
    let now = unix_now();
    napi::tokio::task::spawn_blocking(move || {
        let service =
            BranchService::new(repo_root, route, &ProcessSpawner, safe_directory, network_env, now);
        call_json(&service, &op, &input_json)
    })
    .await
    .map_err(|e| Error::new(Status::GenericFailure, e.to_string()))?
    .map_err(|message| Error::new(Status::GenericFailure, message))
}
