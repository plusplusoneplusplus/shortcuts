//! N-API binding for repo groups, the dashboard's projects
//! (`core::repo_groups`). `src/repo-groups.ts` wraps it.
//!
//! One operation on `group.json` crosses per call as JSON text and answers
//! `{"value": …}` or `{"error": {kind, message, code?, details?}}`, from
//! which the wrapper rebuilds the error the TypeScript threw. Calls are
//! synchronous: the files are small, and callers read them while building a
//! response.

use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::lock::{lock, GroupLock};
use coc_native_core::repo_groups::{access, extensions, ops, values};
use napi::{Error, Result};
use napi_derive::napi;

fn parse(json: &str) -> Result<Js> {
    Js::parse(json).ok_or_else(|| Error::from_reason("invalid repo group JSON"))
}

/// Runs one group operation (`op` names it; see `repo_groups::ops::run`).
/// `now_iso` is the time a change is stamped with.
#[napi]
pub fn repo_group_run(data_dir: String, op_json: String, now_iso: String) -> Result<String> {
    let answer = match ops::run(&data_dir, &parse(&op_json)?, &now_iso) {
        Ok(Js::Undef) => return Ok("{}".into()),
        Ok(value) => Js::obj(vec![("value", value)]),
        Err(error) => Js::obj(vec![("error", error.to_js())]),
    };
    Ok(answer.to_pretty_json().unwrap_or_default())
}

/// The lock on every project's files in a data directory, which `coc-server`
/// takes too (`repo_groups::lock`).
#[napi]
pub struct RepoGroupLock(Option<GroupLock>);

#[napi]
impl RepoGroupLock {
    /// Frees the lock; again does nothing.
    #[napi]
    pub fn release(&mut self) {
        self.0 = None;
    }
}

/// Waits for the lock on the project files of `data_dir`.
#[napi]
pub async fn repo_group_lock(data_dir: String) -> Result<RepoGroupLock> {
    let held = napi::tokio::task::spawn_blocking(move || lock(&data_dir)).await;
    let held = held.map_err(|e| Error::from_reason(e.to_string()))?;
    let held = held.map_err(|e| Error::from_reason(e.to_js().prop("message").js_string()))?;
    Ok(RepoGroupLock(Some(held)))
}

/// True for a well-formed group workspace id (`group-<slug>`).
#[napi]
pub fn repo_group_is_id(id: String) -> bool {
    values::is_group_id(&id)
}

/// True for a saved environment's id (`env_` and hex).
#[napi]
pub fn repo_group_is_environment_id(value: String) -> bool {
    values::is_environment_id(&value)
}

/// True for a project icon or color key (a short lowercase slug).
#[napi]
pub fn repo_group_is_appearance_key(value: String) -> bool {
    values::is_appearance_key(&value)
}

/// True for a branch name git accepts and cannot read as an option.
#[napi]
pub fn repo_group_is_safe_branch_name(value: String) -> bool {
    values::is_safe_branch_name(&value)
}

/// True when a repo URL carries a password or a personal user name.
#[napi]
pub fn repo_group_url_has_credentials(url: String) -> bool {
    values::url_has_credentials(&url)
}

/// `text` with the user name and password of every URL replaced by `***`.
#[napi]
pub fn repo_group_redact_url_credentials(text: String) -> String {
    values::redact_url_credentials(&text)
}

/// A project file path with forward slashes; null when it is not a plain
/// relative path.
#[napi]
pub fn repo_group_normalize_file_path(value: String) -> Option<String> {
    values::normalize_file_path(&value)
}

/// A model choice (JSON) read tolerantly; null when it picks nothing.
#[napi]
pub fn repo_group_parse_model_choice(value_json: String) -> Result<Option<String>> {
    Ok(values::parse_model_choice(&parse(&value_json)?).to_pretty_json())
}

/// One member's sandbox setup (JSON) read tolerantly; null when it sets nothing.
#[napi]
pub fn repo_group_parse_sandbox_setup(value_json: String) -> Result<Option<String>> {
    Ok(values::parse_sandbox_setup_entry(&parse(&value_json)?).to_pretty_json())
}

/// True when two folders are the same or one holds the other, by the path
/// rules of `platform` (a `process.platform`; default this host's).
#[napi]
pub fn repo_group_roots_overlap(left: String, right: String, platform: Option<String>) -> bool {
    let platform = platform.as_deref().unwrap_or_else(|| access::host_platform());
    access::roots_overlap(&left, &right, platform)
}

/// Packs a project's own skills and MCP servers for another server's sandbox,
/// or keeps what another server sent (see `repo_groups::extensions::run`).
/// Whole skill folders move, so it runs on the blocking pool.
#[napi]
pub async fn project_extensions_run(data_dir: String, op_json: String) -> Result<String> {
    let op = parse(&op_json)?;
    crate::workspaces::blocking(move || extensions::run(&data_dir, &op)).await
}
