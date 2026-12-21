//! Pure sandbox release and work-preservation decisions.

#[derive(Debug, PartialEq, Eq)]
pub enum ReleaseAction {
    Park,
    Remove,
    RefuseUncommittedWork,
}

#[derive(Debug, PartialEq, Eq)]
pub enum LifecycleRoute {
    Ready,
    RestoreParked,
    ReviveRemoved,
    RecoverMissingReady,
    NotFound,
    InvalidState,
    NotReady,
}

pub fn lifecycle_route(operation: &str, status: &str, root_exists: bool) -> LifecycleRoute {
    match operation {
        "ensure-ready" => match status {
            "ready" if root_exists => LifecycleRoute::Ready,
            "ready" => LifecycleRoute::RecoverMissingReady,
            "parked" => LifecycleRoute::RestoreParked,
            "removed" => LifecycleRoute::ReviveRemoved,
            "" => LifecycleRoute::NotFound,
            _ => LifecycleRoute::NotReady,
        },
        "restore" => match status {
            "ready" => LifecycleRoute::Ready,
            "parked" => LifecycleRoute::RestoreParked,
            "" | "removed" => LifecycleRoute::NotFound,
            _ => LifecycleRoute::InvalidState,
        },
        "revive" => match status {
            "ready" => LifecycleRoute::Ready,
            "removed" => LifecycleRoute::ReviveRemoved,
            "" => LifecycleRoute::NotFound,
            _ => LifecycleRoute::InvalidState,
        },
        _ => LifecycleRoute::InvalidState,
    }
}

pub fn worktree_holds_work(
    uncommitted: bool,
    unpushed_commits: f64,
    unmerged_commits: f64,
) -> bool {
    uncommitted || unpushed_commits > 0.0 || unmerged_commits > 0.0
}

pub fn release_action(
    status: &str,
    park_mode: &str,
    has_unsaved_work: bool,
    force: bool,
    has_uncommitted_work: bool,
) -> ReleaseAction {
    if status == "ready" && (park_mode == "always" || (park_mode == "if-work" && has_unsaved_work))
    {
        ReleaseAction::Park
    } else if !force && has_uncommitted_work {
        ReleaseAction::RefuseUncommittedWork
    } else {
        ReleaseAction::Remove
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktree_holds_any_uncommitted_or_unmerged_work() {
        assert!(worktree_holds_work(true, 0.0, 0.0));
        assert!(worktree_holds_work(false, 1.0, 0.0));
        assert!(worktree_holds_work(false, 0.0, 1.0));
        assert!(!worktree_holds_work(false, 0.0, 0.0));
    }

    #[test]
    fn release_action_preserves_existing_park_and_refusal_rules() {
        assert_eq!(release_action("ready", "always", false, false, false), ReleaseAction::Park);
        assert_eq!(release_action("ready", "if-work", true, false, false), ReleaseAction::Park);
        assert_eq!(
            release_action("ready", "if-work", false, false, true),
            ReleaseAction::RefuseUncommittedWork
        );
        assert_eq!(release_action("failed", "always", true, true, true), ReleaseAction::Remove);
        assert_eq!(release_action("parked", "never", true, false, false), ReleaseAction::Remove);
    }

    #[test]
    fn lifecycle_route_handles_ready_restore_and_revival_states() {
        assert_eq!(lifecycle_route("ensure-ready", "ready", true), LifecycleRoute::Ready);
        assert_eq!(
            lifecycle_route("ensure-ready", "ready", false),
            LifecycleRoute::RecoverMissingReady
        );
        assert_eq!(lifecycle_route("ensure-ready", "parked", false), LifecycleRoute::RestoreParked);
        assert_eq!(
            lifecycle_route("ensure-ready", "removed", false),
            LifecycleRoute::ReviveRemoved
        );
        assert_eq!(lifecycle_route("ensure-ready", "preparing", true), LifecycleRoute::NotReady);
        assert_eq!(lifecycle_route("ensure-ready", "", false), LifecycleRoute::NotFound);

        assert_eq!(lifecycle_route("restore", "ready", false), LifecycleRoute::Ready);
        assert_eq!(lifecycle_route("restore", "parked", false), LifecycleRoute::RestoreParked);
        assert_eq!(lifecycle_route("restore", "removed", false), LifecycleRoute::NotFound);
        assert_eq!(lifecycle_route("restore", "failed", false), LifecycleRoute::InvalidState);

        assert_eq!(lifecycle_route("revive", "ready", false), LifecycleRoute::Ready);
        assert_eq!(lifecycle_route("revive", "removed", false), LifecycleRoute::ReviveRemoved);
        assert_eq!(lifecycle_route("revive", "", false), LifecycleRoute::NotFound);
        assert_eq!(lifecycle_route("revive", "parked", false), LifecycleRoute::InvalidState);
    }
}
