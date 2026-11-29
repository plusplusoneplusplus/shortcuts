use std::time::{Duration, Instant};

pub const MAX_PENDING: usize = 8;
pub const MAX_ACTIVE: usize = 20;
pub const PENDING_TTL: Duration = Duration::from_secs(60);
pub const MAX_URI_BYTES: usize = 16_384;

pub fn allowed_uri(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_URI_BYTES
        && !value.chars().any(char::is_control)
        && url::Url::parse(value).is_ok_and(|url| {
            matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
                || url.scheme() == "blob" && !url.path().is_empty()
        })
}

pub fn bounded_uri(value: &str) -> String {
    let mut end = value.len().min(MAX_URI_BYTES);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

pub fn proposed_filename(value: &str) -> String {
    value.rsplit(['\\', '/']).next().unwrap_or_default().chars().take(255).collect()
}

pub fn has_capacity(pending: usize, active: usize) -> bool {
    pending < MAX_PENDING && active < MAX_ACTIVE
}

pub struct Lifecycle {
    pub owner: String,
    pub deadline: Option<Instant>,
    pub explicitly_paused: bool,
    pub resuming: bool,
}

impl Lifecycle {
    pub fn new(owner: &str, now: Instant) -> Self {
        Self {
            owner: owner.to_string(),
            deadline: Some(now + PENDING_TTL),
            explicitly_paused: false,
            resuming: false,
        }
    }

    pub fn pending(&self) -> bool {
        self.deadline.is_some()
    }

    pub fn expired(&self, now: Instant) -> bool {
        self.deadline.is_some_and(|deadline| now >= deadline)
    }

    pub fn may_decide(&self, owner: &str, live: bool, now: Instant) -> bool {
        self.owner == owner && live && self.pending() && !self.expired(now)
    }

    pub fn may_action(&self, owner: &str, action: &str, state: Progress) -> bool {
        self.owner == owner
            && !self.pending()
            && match action {
                "pause" => state.can_pause,
                "resume" => self.explicitly_paused && !self.resuming && state.can_resume,
                _ => false,
            }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Progress {
    pub state: &'static str,
    pub received: i64,
    pub total: i64,
    pub can_pause: bool,
    pub can_resume: bool,
    pub final_state: bool,
}

#[derive(Clone, Copy)]
pub enum NativeState {
    InProgress,
    Completed,
    Interrupted { user_cancelled: bool, user_paused: bool },
    Failed,
}

impl Progress {
    pub fn sample(
        native: NativeState,
        received: i64,
        total: i64,
        paused: bool,
        can_resume: bool,
    ) -> Self {
        let state = match native {
            NativeState::InProgress => "downloading",
            NativeState::Completed => "completed",
            NativeState::Interrupted { user_cancelled: true, .. } => "cancelled",
            NativeState::Interrupted { user_paused: true, .. } if paused => "paused",
            NativeState::Interrupted { .. } => "interrupted",
            NativeState::Failed => "failed",
        };
        Self {
            state,
            received: received.max(0),
            total: total.max(0),
            can_pause: state == "downloading" && !paused,
            can_resume: state == "paused" && can_resume,
            final_state: !matches!(state, "downloading" | "paused"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_native_uri_policy_does_not_expand_navigation() {
        for uri in [
            "https://example.test/file",
            "http://example.test/file",
            "blob:https://example.test/id",
            "blob:null/id",
        ] {
            assert!(allowed_uri(uri));
        }
        for uri in [
            "file:///C:/file",
            "data:text/plain,x",
            "javascript:x",
            "ftp://example.test/file",
            "about:blank",
            "blob:",
            "https://example.test/\0",
        ] {
            assert!(!allowed_uri(uri));
        }
        assert!(!allowed_uri(&format!("https://example.test/{}", "x".repeat(MAX_URI_BYTES))));
        assert!(bounded_uri(&"🦀".repeat(MAX_URI_BYTES)).len() <= MAX_URI_BYTES);
    }

    #[test]
    fn wire_filename_is_only_a_bounded_basename() {
        assert_eq!(proposed_filename(r"C:\private\download.zip"), "download.zip");
        assert_eq!(proposed_filename("/private/file.txt"), "file.txt");
        assert_eq!(proposed_filename(&"🦀".repeat(300)).chars().count(), 255);
    }

    #[test]
    fn approval_is_live_owner_bound_single_use_and_expires_at_deadline() {
        let now = Instant::now();
        let mut lifecycle = Lifecycle::new("popup", now);
        assert!(!lifecycle.may_decide("root", true, now));
        assert!(!lifecycle.may_decide("popup", false, now));
        assert!(lifecycle.may_decide("popup", true, now + PENDING_TTL - Duration::from_millis(1)));
        assert!(!lifecycle.may_decide("popup", true, now + PENDING_TTL));
        lifecycle.deadline = None;
        assert!(!lifecycle.may_decide("popup", true, now));
    }

    #[test]
    fn admission_counts_pending_in_the_active_limit() {
        assert!(has_capacity(MAX_PENDING - 1, MAX_ACTIVE - 1));
        assert!(!has_capacity(MAX_PENDING, MAX_PENDING));
        assert!(!has_capacity(0, MAX_ACTIVE));
    }

    #[test]
    fn only_native_completion_is_complete_and_interruptions_do_not_resume() {
        let now = Instant::now();
        let mut lifecycle = Lifecycle::new("tab", now);
        let active = Progress::sample(NativeState::InProgress, 4, 10, false, true);
        assert_eq!(active.state, "downloading");
        assert!(!active.final_state);
        assert!(!lifecycle.may_action("tab", "pause", active));
        lifecycle.deadline = None;
        assert!(lifecycle.may_action("tab", "pause", active));
        assert!(!lifecycle.may_action("other", "pause", active));
        lifecycle.explicitly_paused = true;
        let paused = Progress::sample(
            NativeState::Interrupted { user_cancelled: false, user_paused: true },
            4,
            10,
            true,
            true,
        );
        assert!(lifecycle.may_action("tab", "resume", paused));
        assert!(!lifecycle.may_action("other", "resume", paused));
        let interrupted = Progress::sample(
            NativeState::Interrupted { user_cancelled: false, user_paused: false },
            4,
            10,
            true,
            true,
        );
        assert_eq!(interrupted.state, "interrupted");
        assert!(interrupted.final_state);
        assert!(!lifecycle.may_action("tab", "resume", interrupted));
        let cancelled = Progress::sample(
            NativeState::Interrupted { user_cancelled: true, user_paused: false },
            4,
            10,
            false,
            true,
        );
        assert_eq!(cancelled.state, "cancelled");
        let completed = Progress::sample(NativeState::Completed, 10, 10, false, false);
        assert_eq!(completed.state, "completed");
        assert!(completed.final_state);
        assert!(!lifecycle.may_action("tab", "pause", completed));
        assert!(!lifecycle.may_action("tab", "resume", completed));
        assert_eq!(Progress::sample(NativeState::Failed, -1, -1, false, false).total, 0);
    }

    #[test]
    fn pause_and_resume_require_approved_owner_and_native_capability() {
        let mut lifecycle = Lifecycle::new("tab", Instant::now());
        let active = Progress::sample(NativeState::InProgress, 4, 10, false, true);
        let paused = Progress::sample(
            NativeState::Interrupted { user_cancelled: false, user_paused: true },
            4,
            10,
            true,
            true,
        );
        lifecycle.explicitly_paused = true;
        assert!(!lifecycle.may_action("tab", "pause", active));
        assert!(!lifecycle.may_action("tab", "resume", paused));
        lifecycle.deadline = None;
        assert!(lifecycle.may_action("tab", "resume", paused));
        assert!(!lifecycle.may_action("other", "resume", paused));
        assert!(!lifecycle.may_action("tab", "pause", paused));
        assert!(!lifecycle.may_action("tab", "resume", active));
        assert!(!lifecycle.may_action("tab", "retry", active));
        lifecycle.resuming = true;
        assert!(!lifecycle.may_action("tab", "resume", paused));
        lifecycle.resuming = false;
        lifecycle.explicitly_paused = false;
        assert!(!lifecycle.may_action("tab", "resume", paused));
        assert!(lifecycle.may_action("tab", "pause", active));
        assert!(!lifecycle.may_action("other", "pause", active));
    }
}
