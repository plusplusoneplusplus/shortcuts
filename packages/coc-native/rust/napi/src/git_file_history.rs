//! The working-tree path rules (`coc_native_core::git_file_history`).

use coc_native_core::git_file_history::{resolve_working_tree_path, to_repo_relative};
use coc_native_core::language_servers::runtimes::npath::NodePath;
use napi_derive::napi;

fn cwd() -> String {
    std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default()
}

fn flavour(win32: Option<bool>) -> bool {
    win32.unwrap_or(cfg!(windows))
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
