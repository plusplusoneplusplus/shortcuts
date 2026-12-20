//! Reconnect episodes and liveness decisions for the Dev Tunnel host.

use super::timing::compute_backoff_ms;

#[derive(Default)]
pub struct HostRecovery {
    episode_active: bool,
    attempts: u32,
    misses: u32,
}

impl HostRecovery {
    /// End the notification episode without changing the pending backoff index.
    pub fn end_episode(&mut self) {
        self.episode_active = false;
    }

    pub fn reset(&mut self) {
        self.episode_active = false;
        self.attempts = 0;
        self.misses = 0;
    }

    /// Start a silent episode with a fresh backoff, as on wake or unlock.
    pub fn nudge(&mut self) {
        self.episode_active = true;
        self.attempts = 0;
    }

    /// Record an attempt failure. Returns whether to notify the user.
    pub fn attempt_failed(&mut self, notify_on_new_episode: bool) -> bool {
        if self.episode_active {
            return false;
        }
        self.episode_active = true;
        self.attempts = 0;
        notify_on_new_episode
    }

    /// Record a lost established host. Returns whether to notify the user.
    pub fn disconnected(&mut self) -> bool {
        self.attempt_failed(true)
    }

    pub fn next_delay(&mut self, random: f64) -> (f64, u32) {
        let delay = compute_backoff_ms(f64::from(self.attempts), random);
        self.attempts = self.attempts.saturating_add(1);
        (delay, self.attempts)
    }

    /// Unknown probe results preserve the miss count; a known nonzero result
    /// clears it. Two zero results trigger a disconnect.
    pub fn probe_result(&mut self, hosts: Option<f64>) -> bool {
        match hosts {
            Some(0.0) => self.misses += 1,
            Some(_) => self.misses = 0,
            None => {}
        }
        if self.misses >= 2 {
            self.misses = 0;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::HostRecovery;

    #[test]
    fn episode_notifies_once_and_resets_backoff_after_recovery() {
        let mut recovery = HostRecovery::default();
        assert!(recovery.attempt_failed(true));
        assert_eq!(recovery.next_delay(0.5), (2_000.0, 1));
        assert!(!recovery.attempt_failed(true));
        assert_eq!(recovery.next_delay(0.5), (4_000.0, 2));
        recovery.nudge();
        assert_eq!(recovery.next_delay(0.5), (2_000.0, 1));
        recovery.reset();
        assert!(recovery.disconnected());
        assert!(!recovery.disconnected());
        assert_eq!(recovery.next_delay(0.5), (2_000.0, 1));
    }

    #[test]
    fn manual_failure_is_silent_and_new_episode_can_notify() {
        let mut recovery = HostRecovery::default();
        assert!(!recovery.attempt_failed(false));
        assert!(!recovery.disconnected());
        recovery.end_episode();
        assert!(recovery.attempt_failed(true));
        assert_eq!(recovery.next_delay(0.5), (2_000.0, 1));
    }

    #[test]
    fn unknown_liveness_preserves_misses_and_healthy_clears_them() {
        let mut recovery = HostRecovery::default();
        assert!(!recovery.probe_result(Some(0.0)));
        assert!(!recovery.probe_result(None));
        assert!(recovery.probe_result(Some(0.0)));
        assert!(!recovery.probe_result(Some(0.0)));
        assert!(!recovery.probe_result(Some(1.0)));
        assert!(!recovery.probe_result(Some(0.0)));
        recovery.reset();
        assert!(!recovery.probe_result(Some(0.0)));
    }
}
