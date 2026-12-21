use coc_native_core::sandbox_lifecycle as core;
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;

#[napi]
pub fn sandbox_base_ref_error(value: Utf16String) -> Option<String> {
    core::base_ref_error(&value).map(str::to_owned)
}

#[napi(object)]
pub struct NativeSandboxWorktree {
    pub dir: String,
    pub branch: Option<String>,
}

#[napi]
pub fn sandbox_parse_worktrees(output: String) -> Vec<NativeSandboxWorktree> {
    core::parse_worktrees(&output)
        .into_iter()
        .map(|worktree| NativeSandboxWorktree { dir: worktree.dir, branch: worktree.branch })
        .collect()
}

#[napi]
pub fn sandbox_worktree_has_uncommitted_changes(
    output: String,
    worktree_path: String,
    worktree_paths: Vec<String>,
) -> bool {
    core::worktree_has_uncommitted_changes(&output, &worktree_path, &worktree_paths)
}

#[napi]
pub fn sandbox_worktree_holds_work(
    uncommitted: bool,
    unpushed_commits: f64,
    unmerged_commits: f64,
) -> bool {
    core::worktree_holds_work(uncommitted, unpushed_commits, unmerged_commits)
}

#[napi]
pub fn sandbox_lifecycle_route(operation: String, status: String, root_exists: bool) -> String {
    match core::lifecycle_route(&operation, &status, root_exists) {
        core::LifecycleRoute::Ready => "ready",
        core::LifecycleRoute::RestoreParked => "restore-parked",
        core::LifecycleRoute::ReviveRemoved => "revive-removed",
        core::LifecycleRoute::RecoverMissingReady => "recover-missing-ready",
        core::LifecycleRoute::NotFound => "not-found",
        core::LifecycleRoute::InvalidState => "invalid-state",
        core::LifecycleRoute::NotReady => "not-ready",
    }
    .to_owned()
}

#[napi]
pub fn sandbox_release_action(
    status: String,
    park_mode: String,
    has_unsaved_work: bool,
    force: bool,
    has_uncommitted_work: bool,
) -> String {
    match core::release_action(&status, &park_mode, has_unsaved_work, force, has_uncommitted_work) {
        core::ReleaseAction::Park => "park",
        core::ReleaseAction::Remove => "remove",
        core::ReleaseAction::RefuseUncommittedWork => "refuse-uncommitted-work",
    }
    .to_owned()
}
