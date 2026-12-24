//! `git status` of every local repo: coc's `server/messaging/git-status.ts`.
//! A project shows its repos, but only those that are in the list of
//! workspaces itself. Reading changes nothing in a repo, not even its index.

use std::collections::HashSet;
use std::path::PathBuf;

use coc_base::workspace::node_path_resolve;
use coc_native_core::forge_git::repo::{ExecOptions, RepoGit};
use coc_native_core::git::branch::parse_porcelain_v2_branch_status;
use coc_native_core::git::status::{parse_porcelain, ChangeStage};
use coc_native_core::messaging::status::{
    git_changes, git_failure, git_reply, git_summary, GitCounts,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file;
use coc_native_core::repo_groups::values::is_group_id;

use super::Style;
use crate::chat_messages::values::{string, text};

const TIMEOUT_MS: u64 = 15_000;

/// One line per repo, then the projects whose repos are not known.
pub(super) async fn reply(
    workspaces: Vec<Js>,
    data_dir: Option<PathBuf>,
    style: Style,
) -> Result<String, String> {
    let read = move || {
        let (repos, notices) = local_repos(&workspaces, data_dir, style);
        let mut lines: Vec<String> = repos.iter().map(|repo| line(repo, style)).collect();
        lines.extend(notices);
        git_reply(repos.len() as u32, &lines)
    };
    tokio::task::spawn_blocking(read).await.map_err(|error| error.to_string())
}

fn label(workspace: &Js, style: Style) -> String {
    let name = string(workspace, "name").filter(|name| !name.is_empty());
    style.escape(name.unwrap_or_else(|| text(workspace, "id")))
}

/// Every local repo once, by its folder, and a notice for each project that
/// can't be read.
fn local_repos(
    workspaces: &[Js],
    data_dir: Option<PathBuf>,
    style: Style,
) -> (Vec<&Js>, Vec<String>) {
    let id_of = |workspace: &Js| text(workspace, "id").to_owned();
    let local: Vec<&Js> =
        workspaces.iter().filter(|w| !text(w, "id").starts_with("remote:")).collect();
    let (mut repos, mut notices) = (Vec::new(), Vec::new());
    let mut seen = HashSet::new();
    let mut add = |workspace| {
        if Js::prop(workspace, "virtual").truthy() || is_group_id(text(workspace, "id")) {
            return;
        }
        let folder = match text(workspace, "rootPath") {
            "" => id_of(workspace),
            root => node_path_resolve(cfg!(windows), root),
        };
        if seen.insert(folder) {
            repos.push(workspace);
        }
    };
    for &workspace in &local {
        if !is_group_id(text(workspace, "id")) {
            add(workspace);
            continue;
        }
        let group = data_dir.as_ref().and_then(|data_dir| {
            file::read(&data_dir.to_string_lossy(), text(workspace, "id"), false)
        });
        let Some(Js::Arr(members)) = group.map(|group| group.prop("members")) else {
            let notice = format!("{}: group membership unavailable", label(workspace, style));
            notices.push(notice);
            continue;
        };
        for member in members {
            if let Some(&repo) = local.iter().find(|w| Js::Str(id_of(w)) == member) {
                add(repo);
            }
        }
    }
    (repos, notices)
}

fn line(repo: &Js, style: Style) -> String {
    let label = label(repo, style);
    let root = text(repo, "rootPath");
    if root.is_empty() {
        return format!("{label}: repository path unavailable");
    }
    match counts(root) {
        Ok(counts) => format!("{label} - {}", git_summary(&counts)),
        Err(error) => {
            eprintln!("[coc-server] no Git status of {}: {error}", text(repo, "id"));
            format!("{label}: {}", git_failure(&error))
        }
    }
}

fn counts(root: &str) -> Result<GitCounts, String> {
    let git = RepoGit::open(root, None);
    let options =
        ExecOptions { timeout_ms: TIMEOUT_MS, safe_directory: false, ..ExecOptions::exec() };
    let run = |args: &[&str]| {
        let args = ["--no-optional-locks", "status"].iter().chain(args);
        let args: Vec<String> = args.map(|arg| (*arg).to_owned()).collect();
        git.exec(&args, &options).map_err(|error| error.to_string())
    };
    let v2 = run(&["--porcelain=v2", "--branch", "--untracked-files=all"])?;
    let v1 = run(&["--porcelain", "--untracked-files=all"])?;
    let changes = git_changes(&v2, &v1);
    let branch = parse_porcelain_v2_branch_status(&v2);
    let entries = parse_porcelain(&changes.ordinary);
    let count = |stage| entries.iter().filter(|entry| entry.stage == stage).count() as u32;
    let tracks = changes.tracking
        && !branch.is_detached
        && !branch.unborn
        && branch.tracking_branch.is_some_and(|branch| !branch.is_empty());
    Ok(GitCounts {
        staged: count(ChangeStage::Staged),
        unstaged: count(ChangeStage::Unstaged),
        untracked: count(ChangeStage::Untracked),
        conflicts: changes.conflicts,
        ahead: tracks.then_some(f64::from(branch.ahead)),
    })
}
