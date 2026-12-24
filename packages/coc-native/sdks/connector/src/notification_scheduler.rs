//! Teams notification read scheduler: a bounded wake mailbox. Reads are
//! single-flight and the fallback poll is measured from completion.
//!
//! `Machine` holds every rule and takes the clock as an argument. Its owner has
//! the timer and runs the scan: coc-server's `teams_connection`, and for Node
//! the N-API class in `native_scheduler`.

const MAX_ROOTS: usize = 64;
const RETRY_MS: i64 = 2_000;
const POLL_MS: i64 = 60_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hints {
    pub roots: Vec<String>,
    pub reconcile: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct Scan {
    pub success: bool,
    pub retry_at: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Begin {
    Skip,
    Rearm(i64),
    Run(Hints),
}

#[derive(Default)]
pub struct Machine {
    roots: Vec<String>,
    pending: bool,
    reconcile: bool,
    running: bool,
    retry_at: i64,
    stopped: bool,
}

impl Machine {
    fn add_root(&mut self, root: String) {
        if !self.roots.contains(&root) {
            self.roots.push(root);
        }
    }

    fn cap_roots(&mut self) {
        if self.roots.len() > MAX_ROOTS {
            self.reconcile = true;
            self.roots.clear();
        }
    }

    pub fn stop(&mut self) {
        self.stopped = true;
        self.roots.clear();
        self.pending = false;
    }

    /// Returns the delay to arm the timer with, if it needs arming.
    pub fn wake(&mut self, message: bool, root: Option<String>, now: i64) -> Option<i64> {
        if self.stopped {
            return None;
        }
        self.pending = true;
        if !message || root.is_none() {
            self.reconcile = true;
        }
        if let Some(root) = root {
            self.add_root(root);
            self.cap_roots();
        }
        (!self.running).then(|| (self.retry_at - now).max(0))
    }

    pub fn begin(&mut self, now: i64) -> Begin {
        if self.running || self.stopped {
            return Begin::Skip;
        }
        if self.retry_at > now {
            return Begin::Rearm(self.retry_at - now);
        }
        self.running = true;
        let hints = Hints {
            roots: std::mem::take(&mut self.roots),
            reconcile: self.reconcile || !self.pending,
        };
        self.pending = false;
        self.reconcile = false;
        Begin::Run(hints)
    }

    /// A failed or throwing scan is `None`. Returns the next timer delay.
    pub fn finish(&mut self, hints: &Hints, result: Option<Scan>, now: i64) -> Option<i64> {
        self.running = false;
        if self.stopped {
            return None;
        }
        let result = result.unwrap_or(Scan {
            success: false,
            retry_at: 0,
        });
        self.retry_at = result.retry_at;
        if !result.success {
            self.pending = true;
            self.reconcile |= hints.reconcile;
            for root in &hints.roots {
                self.add_root(root.clone());
            }
            self.cap_roots();
            let backoff = if result.retry_at > now { 0 } else { RETRY_MS };
            self.retry_at = self.retry_at.max(now + backoff);
        }
        let floor = if self.pending { 0 } else { POLL_MS };
        Some(floor.max(self.retry_at - now))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(machine: &mut Machine, now: i64) -> Hints {
        match machine.begin(now) {
            Begin::Run(hints) => hints,
            other => panic!("expected a run, got {other:?}"),
        }
    }

    #[test]
    fn startup_reconciles_then_polls_sixty_seconds_after_completion() {
        let mut m = Machine::default();
        assert_eq!(m.wake(false, None, 0), Some(0));
        let hints = run(&mut m, 0);
        assert!(hints.reconcile && hints.roots.is_empty());
        let ok = Scan {
            success: true,
            retry_at: 0,
        };
        assert_eq!(m.finish(&hints, Some(ok), 500), Some(POLL_MS));
    }

    #[test]
    fn failed_read_retries_in_two_seconds_and_keeps_targeted_hints() {
        let mut m = Machine::default();
        m.wake(true, Some("first".into()), 0);
        let hints = run(&mut m, 0);
        assert!(!hints.reconcile);
        m.wake(true, Some("second".into()), 0);
        assert_eq!(m.wake(true, Some("second".into()), 1), None);
        let fail = Scan {
            success: false,
            retry_at: 0,
        };
        assert_eq!(m.finish(&hints, Some(fail), 10), Some(RETRY_MS));
        let retry = run(&mut m, 10 + RETRY_MS);
        assert!(!retry.reconcile);
        assert_eq!(retry.roots, vec!["second", "first"]);
    }

    #[test]
    fn wake_during_a_scan_does_not_arm_and_follows_up() {
        let mut m = Machine::default();
        m.wake(false, None, 0);
        let hints = run(&mut m, 0);
        assert_eq!(m.wake(true, Some("root".into()), 5), None);
        let ok = Scan {
            success: true,
            retry_at: 0,
        };
        assert_eq!(m.finish(&hints, Some(ok), 10), Some(0));
        assert_eq!(run(&mut m, 10).roots, vec!["root"]);
    }

    #[test]
    fn overflow_collapses_roots_into_a_reconcile() {
        let mut m = Machine::default();
        for i in 0..=MAX_ROOTS {
            m.wake(true, Some(format!("r{i}")), 0);
        }
        let hints = run(&mut m, 0);
        assert!(hints.reconcile && hints.roots.is_empty());
    }

    #[test]
    fn server_retry_at_defers_the_next_read() {
        let mut m = Machine::default();
        m.wake(false, None, 0);
        let hints = run(&mut m, 0);
        let limited = Scan {
            success: false,
            retry_at: 30_000,
        };
        assert_eq!(m.finish(&hints, Some(limited), 100), Some(29_900));
        assert_eq!(m.begin(1_000), Begin::Rearm(29_000));
    }

    #[test]
    fn a_throwing_scan_is_a_failed_read_and_stop_silences_everything() {
        let mut m = Machine::default();
        m.wake(false, None, 0);
        let hints = run(&mut m, 0);
        assert_eq!(m.finish(&hints, None, 0), Some(RETRY_MS));
        m.stop();
        assert_eq!(m.wake(false, None, 0), None);
        assert_eq!(m.begin(RETRY_MS), Begin::Skip);
    }
}
