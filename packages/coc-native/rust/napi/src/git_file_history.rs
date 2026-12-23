//! A file's history and blame on the current branch and the working-tree
//! path rules (`coc_native_core::git_file_history`). Git runs on
//! `execGitAsync`'s route for the repository (host or WSL distro), off the
//! Node thread. Loads answer JSON text: the value, or `{"badRequest": …}`
//! for a 400; any other failure rejects.

use coc_native_core::forge_git::repo::ExecOptions;
use coc_native_core::git_file_history::{
    load_file_blame, load_file_history, load_renamed_commit_file_patch, resolve_working_tree_path,
    to_repo_relative, FileReadError,
};
use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;

use crate::forge_git_repo::with_repo;

fn cwd() -> String {
    std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default()
}

fn flavour(win32: Option<bool>) -> bool {
    win32.unwrap_or(cfg!(windows))
}

fn answer(result: std::result::Result<Json, FileReadError>) -> Result<String> {
    match result {
        Ok(value) => Ok(Json::Obj(vec![("value".into(), value)]).stringify()),
        Err(FileReadError::BadRequest(message)) => {
            Ok(Json::Obj(vec![("badRequest".into(), Json::Str(message))]).stringify())
        }
        Err(FileReadError::Failed(message)) => Err(Error::new(Status::GenericFailure, message)),
    }
}

/// `resolveWorkingTreePath`: the absolute path, or `null` outside the root.
#[napi]
pub fn git_resolve_working_tree_path(
    repo_root: String,
    file_path: String,
    win32: Option<bool>,
) -> Option<String> {
    let cwd = cwd();
    resolve_working_tree_path(NodePath::new(flavour(win32), &cwd), &repo_root, &file_path)
}

/// `toRepoRelative`: the repository-relative, forward-slash path.
#[napi]
pub fn git_to_repo_relative(repo_root: String, abs_path: String, win32: Option<bool>) -> String {
    let cwd = cwd();
    to_repo_relative(NodePath::new(flavour(win32), &cwd), &repo_root, &abs_path)
}

/// `loadFileHistory`: `{"value": FileHistoryPage}` or `{"badRequest"}`.
#[napi]
pub async fn git_load_file_history(
    repo_root: String,
    request_path: String,
    limit: u32,
    skip: u32,
) -> Result<String> {
    with_repo(repo_root.clone(), move |repo| {
        let exec =
            |args: &[String]| repo.exec(args, &ExecOptions::exec()).map_err(|e| e.to_string());
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        answer(
            load_file_history(&exec, np, &repo_root, &request_path, limit, skip)
                .map(|page| page.to_json()),
        )
    })
    .await
}

/// `loadFileBlame`: `{"value": FileBlame}` or `{"badRequest"}`.
#[napi]
pub async fn git_load_file_blame(repo_root: String, request_path: String) -> Result<String> {
    with_repo(repo_root.clone(), move |repo| {
        let exec =
            |args: &[String]| repo.exec(args, &ExecOptions::exec()).map_err(|e| e.to_string());
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        answer(load_file_blame(&exec, np, &repo_root, &request_path).map(|blame| blame.to_json()))
    })
    .await
}

/// `loadRenamedCommitFilePatch`: `{"value": "<diff>"}` or `{"badRequest"}`.
#[napi]
pub async fn git_load_renamed_commit_file_patch(
    repo_root: String,
    hash: String,
    old_path: String,
    file_path: String,
) -> Result<String> {
    with_repo(repo_root.clone(), move |repo| {
        let exec =
            |args: &[String]| repo.exec(args, &ExecOptions::exec()).map_err(|e| e.to_string());
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        answer(
            load_renamed_commit_file_patch(&exec, np, &repo_root, &hash, &old_path, &file_path)
                .map(Json::Str),
        )
    })
    .await
}
