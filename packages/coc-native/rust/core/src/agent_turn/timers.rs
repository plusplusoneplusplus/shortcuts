//! Turn timers: one state machine for the three timers every provider runs.
//!
//! - **Wall-clock cap** (`timeout_ms`): fires once, `timeout_ms` after
//!   [`TurnTimers::start`].
//! - **Idle window** (`idle_ms`): any provider event is activity and restarts
//!   it ([`TurnTimers::activity`]). When it runs out the caller says whether
//!   the agent is provably blocked (a long tool such as `ask_user`, pending
//!   background work); then it starts a fresh window instead of firing.
//! - **Turn-end grace** (`grace_ms`): armed on `turn_end`, cancelled by
//!   `turn_start`; firing means the turn really ended.
//!
//! A zero, negative or non-finite length turns that timer off. After
//! [`TurnTimers::dispose`] nothing arms or fires again. Times are
//! milliseconds on any monotonic or wall clock the caller likes, as `f64` so
//! JavaScript's `Date.now()` passes through unchanged.

/// Which timer is due.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimerKind {
    /// The wall-clock cap ran out.
    Timeout,
    /// The idle window ran out; ask the caller whether it is suppressed.
    Idle,
    /// The turn-end grace period ran out.
    Grace,
}

/// Timer lengths in milliseconds. Non-positive or non-finite = off.
#[derive(Debug, Clone, Copy, Default)]
pub struct TurnTimersConfig {
    pub timeout_ms: f64,
    pub idle_ms: f64,
    pub grace_ms: f64,
}

fn length(ms: f64) -> Option<f64> {
    (ms.is_finite() && ms > 0.0).then_some(ms)
}

/// The state of one turn's timers.
#[derive(Debug, Clone)]
pub struct TurnTimers {
    timeout_ms: Option<f64>,
    idle_ms: Option<f64>,
    grace_ms: Option<f64>,
    overall_at: Option<f64>,
    idle_at: Option<f64>,
    grace_at: Option<f64>,
    disposed: bool,
}

impl TurnTimers {
    pub fn new(config: TurnTimersConfig) -> Self {
        Self {
            timeout_ms: length(config.timeout_ms),
            idle_ms: length(config.idle_ms),
            grace_ms: length(config.grace_ms),
            overall_at: None,
            idle_at: None,
            grace_at: None,
            disposed: false,
        }
    }

    /// The idle window length, when the idle timer is on.
    pub fn idle_ms(&self) -> Option<f64> {
        self.idle_ms
    }

    /// The wall-clock cap, when it is on.
    pub fn timeout_ms(&self) -> Option<f64> {
        self.timeout_ms
    }

    pub fn is_disposed(&self) -> bool {
        self.disposed
    }

    /// Whether the turn-end grace timer is armed.
    pub fn grace_armed(&self) -> bool {
        self.grace_at.is_some()
    }

    /// Arm the wall-clock cap and the idle window. Starting again restarts both.
    pub fn start(&mut self, now: f64) {
        if self.disposed {
            return;
        }
        self.overall_at = self.timeout_ms.map(|ms| now + ms);
        self.activity(now);
    }

    /// Provider activity: restart the idle window.
    pub fn activity(&mut self, now: f64) {
        if self.disposed {
            return;
        }
        if let Some(ms) = self.idle_ms {
            self.idle_at = Some(now + ms);
        }
    }

    /// `turn_end`: arm the grace timer unless it is already armed.
    pub fn turn_end(&mut self, now: f64) {
        if self.disposed || self.grace_at.is_some() {
            return;
        }
        self.grace_at = self.grace_ms.map(|ms| now + ms);
    }

    /// `turn_start`: cancel the grace timer.
    pub fn turn_start(&mut self) {
        self.grace_at = None;
    }

    /// Clear every timer for good.
    pub fn dispose(&mut self) {
        self.disposed = true;
        self.overall_at = None;
        self.idle_at = None;
        self.grace_at = None;
    }

    /// The earliest armed deadline.
    pub fn next_deadline(&self) -> Option<f64> {
        [self.overall_at, self.idle_at, self.grace_at].into_iter().flatten().reduce(f64::min)
    }

    /// Take every timer due at `now`, earliest first (a tie goes wall-clock,
    /// idle, grace). Each is disarmed; an idle fire waits for
    /// [`TurnTimers::idle_fired`].
    pub fn take_due(&mut self, now: f64) -> Vec<TimerKind> {
        if self.disposed {
            return Vec::new();
        }
        let mut due: Vec<(f64, TimerKind)> = Vec::new();
        for (slot, kind) in [
            (&mut self.overall_at, TimerKind::Timeout),
            (&mut self.idle_at, TimerKind::Idle),
            (&mut self.grace_at, TimerKind::Grace),
        ] {
            if let Some(at) = *slot {
                if at <= now {
                    *slot = None;
                    due.push((at, kind));
                }
            }
        }
        due.sort_by(|a, b| a.0.total_cmp(&b.0));
        due.into_iter().map(|(_, kind)| kind).collect()
    }

    /// After an idle fire: when the agent is blocked (`suppressed`), start a
    /// fresh window and return `false`; otherwise the turn is idle: `true`.
    pub fn idle_fired(&mut self, now: f64, suppressed: bool) -> bool {
        if self.disposed {
            return false;
        }
        if suppressed {
            self.activity(now);
            return false;
        }
        true
    }
}

#[cfg(test)]
mod tests;
