use coc_native_core::sandbox_lifecycle as core;
use napi_derive::napi;

#[napi]
pub fn sandbox_worktree_holds_work(
    uncommitted: bool,
    unpushed_commits: f64,
    unmerged_commits: f64,
) -> bool {
    core::worktree_holds_work(uncommitted, unpushed_commits, unmerged_commits)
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
