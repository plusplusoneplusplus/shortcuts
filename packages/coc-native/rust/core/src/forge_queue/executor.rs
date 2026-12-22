//! What forge's `QueueExecutor` decides outside its async loop: the two
//! concurrency slots (shared and exclusive work) and the options that size
//! them, the cancel marks a cancelled task leaves, when a failed task is
//! retried, how long a task may run, and when a pause marker's pause ends.
//!
//! Numbers are JavaScript numbers (`f64`), compared as JavaScript compares
//! them: a `NaN` limit is never below 1 and never admits a task.

use std::collections::HashSet;

/// `DEFAULT_EXECUTOR_OPTIONS.maxConcurrency`.
pub const DEFAULT_MAX_CONCURRENCY: f64 = 1.0;
/// `DEFAULT_EXECUTOR_OPTIONS.sharedConcurrency`, and the limit of a slot
/// whose option was set to `undefined` (the limiter's default parameter).
pub const DEFAULT_SHARED_CONCURRENCY: f64 = 5.0;
/// `DEFAULT_EXECUTOR_OPTIONS.exclusiveConcurrency`.
pub const DEFAULT_EXCLUSIVE_CONCURRENCY: f64 = 1.0;
/// `DEFAULT_TASK_CONFIG.retryAttempts`.
pub const DEFAULT_RETRY_ATTEMPTS: f64 = 3.0;
/// `DEFAULT_TASK_CONFIG.retryDelayMs`.
pub const DEFAULT_RETRY_DELAY_MS: f64 = 1000.0;
/// `DEFAULT_TASK_CONFIG.timeoutMs` (`DEFAULT_AI_TIMEOUT_MS`, 8 hours).
pub const DEFAULT_TASK_TIMEOUT_MS: f64 = 8.0 * 60.0 * 60.0 * 1000.0;

/// One concurrency option as the executor's options object held it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ConcurrencyOption {
    /// The key is not there: the default applies.
    Absent,
    /// The key is there with `undefined`, which replaces the default.
    Undefined,
    Value(f64),
}

impl ConcurrencyOption {
    fn or_default(self, default: f64) -> Option<f64> {
        match self {
            ConcurrencyOption::Absent => Some(default),
            ConcurrencyOption::Undefined => None,
            ConcurrencyOption::Value(v) => Some(v),
        }
    }

    fn is_set(self) -> bool {
        matches!(self, ConcurrencyOption::Value(_))
    }
}

/// The executor's options: `maxConcurrency`, `sharedConcurrency`,
/// `exclusiveConcurrency`.
#[derive(Clone, Copy, Debug)]
pub struct ConcurrencyOptions {
    pub max: ConcurrencyOption,
    pub shared: ConcurrencyOption,
    pub exclusive: ConcurrencyOption,
}

#[derive(Clone, Copy, Debug)]
struct Slot {
    limit: f64,
    running: i64,
    /// Which limiter this is: setting a concurrency replaces the limiter,
    /// and a slot taken from the one it replaced no longer counts.
    generation: u32,
}

/// What the two slots hold: each limit and how many tasks hold it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SlotCounts {
    pub shared_limit: f64,
    pub shared_running: f64,
    pub exclusive_limit: f64,
    pub exclusive_running: f64,
}

/// A held slot, released with [`ExecutorState::release`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SlotToken {
    pub exclusive: bool,
    pub generation: u32,
}

/// One executor's concurrency settings, slots and cancel marks.
#[derive(Debug)]
pub struct ExecutorState {
    max: Option<f64>,
    shared_option: Option<f64>,
    exclusive_option: Option<f64>,
    shared: Slot,
    exclusive: Slot,
    generations: u32,
    cancelled: HashSet<String>,
}

fn at_least_one(value: Option<f64>, name: &str) -> Result<(), String> {
    match value {
        Some(v) if v < 1.0 => Err(format!("{name} must be at least 1")),
        _ => Ok(()),
    }
}

impl ExecutorState {
    /// Sizes the slots as the constructor did: a given `maxConcurrency`
    /// sizes whichever of the other two is not given. Errors with the
    /// message the constructor threw.
    pub fn new(options: ConcurrencyOptions) -> Result<Self, String> {
        let max = options.max.or_default(DEFAULT_MAX_CONCURRENCY);
        let mut shared = options.shared.or_default(DEFAULT_SHARED_CONCURRENCY);
        let mut exclusive = options.exclusive.or_default(DEFAULT_EXCLUSIVE_CONCURRENCY);
        if options.max.is_set() && !options.exclusive.is_set() {
            exclusive = max;
        }
        if options.max.is_set() && !options.shared.is_set() {
            shared = max;
        }
        // The limiter's own check, worded for either limiter.
        at_least_one(shared, "maxConcurrency")?;
        at_least_one(exclusive, "maxConcurrency")?;
        let mut state = ExecutorState {
            max,
            shared_option: shared,
            exclusive_option: exclusive,
            shared: Slot { limit: 0.0, running: 0, generation: 0 },
            exclusive: Slot { limit: 0.0, running: 0, generation: 0 },
            generations: 0,
            cancelled: HashSet::new(),
        };
        state.shared = state.fresh_slot(shared);
        state.exclusive = state.fresh_slot(exclusive);
        Ok(state)
    }

    fn fresh_slot(&mut self, limit: Option<f64>) -> Slot {
        self.generations = self.generations.wrapping_add(1);
        Slot {
            limit: limit.unwrap_or(DEFAULT_SHARED_CONCURRENCY),
            running: 0,
            generation: self.generations,
        }
    }

    /// `getMaxConcurrency()`; `None` is `undefined`.
    pub fn max_concurrency(&self) -> Option<f64> {
        self.max
    }

    pub fn shared_concurrency(&self) -> Option<f64> {
        self.shared_option
    }

    pub fn exclusive_concurrency(&self) -> Option<f64> {
        self.exclusive_option
    }

    /// Sets all three and replaces both slots.
    pub fn set_max_concurrency(&mut self, n: Option<f64>) -> Result<(), String> {
        at_least_one(n, "maxConcurrency")?;
        self.max = n;
        self.shared_option = n;
        self.exclusive_option = n;
        self.shared = self.fresh_slot(n);
        self.exclusive = self.fresh_slot(n);
        Ok(())
    }

    pub fn set_shared_concurrency(&mut self, n: Option<f64>) -> Result<(), String> {
        at_least_one(n, "sharedConcurrency")?;
        self.shared_option = n;
        self.shared = self.fresh_slot(n);
        Ok(())
    }

    pub fn set_exclusive_concurrency(&mut self, n: Option<f64>) -> Result<(), String> {
        at_least_one(n, "exclusiveConcurrency")?;
        self.exclusive_option = n;
        self.exclusive = self.fresh_slot(n);
        Ok(())
    }

    /// Takes a slot of the kind, when one is free.
    pub fn try_acquire(&mut self, exclusive: bool) -> Option<SlotToken> {
        let slot = if exclusive { &mut self.exclusive } else { &mut self.shared };
        if (slot.running as f64) < slot.limit {
            slot.running += 1;
            Some(SlotToken { exclusive, generation: slot.generation })
        } else {
            None
        }
    }

    /// Gives a slot back. A slot of a limiter since replaced is dropped.
    pub fn release(&mut self, token: SlotToken) {
        let slot = if token.exclusive { &mut self.exclusive } else { &mut self.shared };
        if slot.generation == token.generation {
            slot.running -= 1;
        }
    }

    pub fn counts(&self) -> SlotCounts {
        SlotCounts {
            shared_limit: self.shared.limit,
            shared_running: self.shared.running as f64,
            exclusive_limit: self.exclusive.limit,
            exclusive_running: self.exclusive.running as f64,
        }
    }

    /// Marks a task cancelled when it may be: only a queued or running
    /// task, and a running one only unless its config says
    /// `cancelRunning: false`. Answers whether it was marked.
    pub fn request_cancel(
        &mut self,
        task_id: &str,
        status: Option<&str>,
        keep_running: bool,
    ) -> bool {
        match status {
            Some("queued") => {}
            Some("running") if !keep_running => {}
            _ => return false,
        }
        self.cancelled.insert(task_id.to_owned());
        true
    }

    pub fn is_cancelled(&self, task_id: &str) -> bool {
        self.cancelled.contains(task_id)
    }

    /// Drops a task's mark; answers whether it had one.
    pub fn forget_cancelled(&mut self, task_id: &str) -> bool {
        self.cancelled.remove(task_id)
    }

    pub fn clear_cancelled(&mut self) {
        self.cancelled.clear();
    }
}

/// What to do with a failed task.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FailurePlan {
    /// Wait `delay_ms`, requeue, and report attempt `attempt`.
    Retry {
        delay_ms: f64,
        attempt: f64,
    },
    Fail,
}

/// `retryOnFailure && (retryCount || 0) < (retryAttempts ?? 3)`, waiting
/// `retryDelayMs ?? 1000` first.
pub fn failure_plan(
    retry_on_failure: bool,
    retry_count: Option<f64>,
    retry_attempts: Option<f64>,
    retry_delay_ms: Option<f64>,
) -> FailurePlan {
    let count = retry_count.filter(|c| *c != 0.0 && !c.is_nan()).unwrap_or(0.0);
    let attempts = retry_attempts.unwrap_or(DEFAULT_RETRY_ATTEMPTS);
    if retry_on_failure && count < attempts {
        FailurePlan::Retry {
            delay_ms: retry_delay_ms.unwrap_or(DEFAULT_RETRY_DELAY_MS),
            attempt: count + 1.0,
        }
    } else {
        FailurePlan::Fail
    }
}

/// How long a task may run (`timeoutMs ?? 8h`); `None` when `0`, which
/// means no limit.
pub fn task_timeout_ms(timeout_ms: Option<f64>) -> Option<f64> {
    let timeout = timeout_ms.unwrap_or(DEFAULT_TASK_TIMEOUT_MS);
    (timeout != 0.0).then_some(timeout)
}

/// When a pause marker's pause ends: `now + hours * 60 * 60 * 1000`, or
/// `None` (until resumed) without a duration.
pub fn marker_pause_until(duration_hours: Option<f64>, now: f64) -> Option<f64> {
    duration_hours.map(|h| now + h * 60.0 * 60.0 * 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(max: ConcurrencyOption) -> ConcurrencyOptions {
        ConcurrencyOptions {
            max,
            shared: ConcurrencyOption::Absent,
            exclusive: ConcurrencyOption::Absent,
        }
    }

    #[test]
    fn a_replaced_limiter_does_not_take_back_its_slots() {
        let mut state = ExecutorState::new(opts(ConcurrencyOption::Absent)).unwrap();
        let held = state.try_acquire(true).unwrap();
        assert_eq!(state.try_acquire(true), None);
        state.set_max_concurrency(Some(2.0)).unwrap();
        assert_eq!(state.counts().exclusive_running, 0.0);
        let a = state.try_acquire(true).unwrap();
        state.release(held);
        assert_eq!(state.counts().exclusive_running, 1.0);
        state.release(a);
        assert_eq!(state.counts().exclusive_running, 0.0);
    }

    #[test]
    fn nan_limits_admit_nothing() {
        let mut state = ExecutorState::new(opts(ConcurrencyOption::Value(f64::NAN))).unwrap();
        assert_eq!(state.try_acquire(false), None);
    }

    #[test]
    fn cancel_marks_follow_status() {
        let mut state = ExecutorState::new(opts(ConcurrencyOption::Absent)).unwrap();
        assert!(!state.request_cancel("a", None, false));
        assert!(!state.request_cancel("a", Some("completed"), false));
        assert!(!state.request_cancel("a", Some("running"), true));
        assert!(state.request_cancel("a", Some("queued"), true));
        assert!(state.is_cancelled("a"));
        assert!(state.forget_cancelled("a"));
        assert!(!state.forget_cancelled("a"));
    }

    #[test]
    fn failure_plans() {
        assert_eq!(failure_plan(false, None, None, None), FailurePlan::Fail);
        assert_eq!(
            failure_plan(true, None, None, None),
            FailurePlan::Retry { delay_ms: 1000.0, attempt: 1.0 }
        );
        assert_eq!(failure_plan(true, Some(3.0), None, None), FailurePlan::Fail);
        assert_eq!(
            failure_plan(true, Some(f64::NAN), Some(1.0), Some(0.0)),
            FailurePlan::Retry { delay_ms: 0.0, attempt: 1.0 }
        );
        assert_eq!(failure_plan(true, Some(0.0), Some(0.0), None), FailurePlan::Fail);
    }

    #[test]
    fn timeouts_and_marker_deadlines() {
        assert_eq!(task_timeout_ms(None), Some(28_800_000.0));
        assert_eq!(task_timeout_ms(Some(0.0)), None);
        assert_eq!(task_timeout_ms(Some(-0.0)), None);
        assert_eq!(task_timeout_ms(Some(5.0)), Some(5.0));
        assert_eq!(marker_pause_until(None, 10.0), None);
        assert_eq!(marker_pause_until(Some(0.5), 10.0), Some(1_800_010.0));
    }
}
