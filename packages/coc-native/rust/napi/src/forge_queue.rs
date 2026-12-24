//! N-API bindings for forge's queue rules, the `QueueExecutor`'s
//! concurrency slots and cancel marks, and the `RepoQueueRegistry`'s keys.

use coc_native_core::forge_queue::{
    self,
    executor::{
        self, ConcurrencyOption, ConcurrencyOptions, ExecutorState, FailurePlan, SlotToken,
    },
    registry::{QueueTotals, RepoKey, RepoQueueKeys},
};
use napi_derive::napi;

#[napi]
pub fn forge_queue_is_valid_pause_hours(value: f64) -> bool {
    forge_queue::is_valid_pause_duration_hours(value)
}

#[napi]
pub fn forge_queue_is_valid_task_delay(value: f64) -> bool {
    forge_queue::is_valid_task_delay_minutes(value)
}

/// A timed freeze's deadline, or the `RangeError` message for its hours.
#[napi(object)]
pub struct QueueFreezeUntil {
    pub until: Option<f64>,
    pub error: Option<String>,
}

/// `hours` is `undefined` for an indefinite freeze; the wrapper passes any
/// other value that is not a number as `NaN`.
#[napi]
pub fn forge_queue_freeze_until(hours: Option<f64>, now: f64) -> QueueFreezeUntil {
    match forge_queue::freeze_until(hours, now) {
        Ok(until) => QueueFreezeUntil { until, error: None },
        Err(error) => QueueFreezeUntil { until: None, error: Some(error) },
    }
}

/// The `RangeError` message for a cooldown setting, if it is invalid;
/// `minutes` is `null` for off, `NaN` for any value that is not a number.
#[napi]
pub fn forge_queue_task_delay_error(minutes: Option<f64>) -> Option<String> {
    forge_queue::check_task_delay_minutes(minutes).err()
}

#[napi]
pub fn forge_queue_to_process_id(task_id: String) -> String {
    forge_queue::to_queue_process_id(&task_id)
}

#[napi]
pub fn forge_queue_to_task_id(process_id: String) -> Option<String> {
    forge_queue::to_task_id(&process_id)
}

#[napi]
pub fn forge_queue_is_process_id(id: String) -> bool {
    forge_queue::is_queue_process_id(&id)
}

#[napi]
pub fn forge_queue_ensure_process_id(id: String) -> String {
    forge_queue::ensure_queue_process_id(&id)
}

// ---------------------------------------------------------------------------
// Executor: concurrency slots, cancel marks, failure rules
// ---------------------------------------------------------------------------

/// One concurrency option: `present` says whether the options object had
/// the key at all (`value` absent with `present` is `undefined`).
#[napi(object)]
pub struct QueueExecutorConcurrencyOption {
    pub present: bool,
    pub value: Option<f64>,
}

#[napi(object)]
pub struct QueueExecutorConcurrencyOptions {
    pub max: QueueExecutorConcurrencyOption,
    pub shared: QueueExecutorConcurrencyOption,
    pub exclusive: QueueExecutorConcurrencyOption,
}

fn option(o: QueueExecutorConcurrencyOption) -> ConcurrencyOption {
    match (o.present, o.value) {
        (false, _) => ConcurrencyOption::Absent,
        (true, None) => ConcurrencyOption::Undefined,
        (true, Some(v)) => ConcurrencyOption::Value(v),
    }
}

/// What the shared and exclusive slots hold.
#[napi(object)]
pub struct QueueExecutorSlotCounts {
    pub shared_limit: f64,
    pub shared_running: f64,
    pub exclusive_limit: f64,
    pub exclusive_running: f64,
}

/// A failed task's fate: `retry` with the wait and the attempt it reports.
#[napi(object)]
pub struct QueueExecutorFailurePlan {
    pub retry: bool,
    pub delay_ms: Option<f64>,
    pub attempt: Option<f64>,
}

fn reason(message: String) -> napi::Error {
    napi::Error::from_reason(message)
}

/// Slot tokens cross as `generation * 2 + exclusive`.
fn token_to_js(token: SlotToken) -> f64 {
    f64::from(token.generation) * 2.0 + f64::from(u8::from(token.exclusive))
}

fn token_from_js(token: f64) -> SlotToken {
    let raw = token as u64;
    SlotToken { exclusive: raw % 2 == 1, generation: (raw / 2) as u32 }
}

/// One forge `QueueExecutor`'s concurrency slots and cancel marks.
#[napi]
pub struct NativeQueueExecutorStateHandle {
    inner: ExecutorState,
}

#[napi]
impl NativeQueueExecutorStateHandle {
    /// Throws the message the executor's constructor threw.
    #[napi(constructor)]
    pub fn new(options: QueueExecutorConcurrencyOptions) -> napi::Result<Self> {
        let inner = ExecutorState::new(ConcurrencyOptions {
            max: option(options.max),
            shared: option(options.shared),
            exclusive: option(options.exclusive),
        })
        .map_err(reason)?;
        Ok(Self { inner })
    }

    #[napi]
    pub fn max_concurrency(&self) -> Option<f64> {
        self.inner.max_concurrency()
    }

    #[napi]
    pub fn shared_concurrency(&self) -> Option<f64> {
        self.inner.shared_concurrency()
    }

    #[napi]
    pub fn exclusive_concurrency(&self) -> Option<f64> {
        self.inner.exclusive_concurrency()
    }

    #[napi]
    pub fn set_max_concurrency(&mut self, n: Option<f64>) -> napi::Result<()> {
        self.inner.set_max_concurrency(n).map_err(reason)
    }

    #[napi]
    pub fn set_shared_concurrency(&mut self, n: Option<f64>) -> napi::Result<()> {
        self.inner.set_shared_concurrency(n).map_err(reason)
    }

    #[napi]
    pub fn set_exclusive_concurrency(&mut self, n: Option<f64>) -> napi::Result<()> {
        self.inner.set_exclusive_concurrency(n).map_err(reason)
    }

    /// A token for the slot taken, or nothing when none is free.
    #[napi]
    pub fn try_acquire(&mut self, exclusive: bool) -> Option<f64> {
        self.inner.try_acquire(exclusive).map(token_to_js)
    }

    #[napi]
    pub fn release(&mut self, token: f64) {
        self.inner.release(token_from_js(token));
    }

    #[napi]
    pub fn counts(&self) -> QueueExecutorSlotCounts {
        let c = self.inner.counts();
        QueueExecutorSlotCounts {
            shared_limit: c.shared_limit,
            shared_running: c.shared_running,
            exclusive_limit: c.exclusive_limit,
            exclusive_running: c.exclusive_running,
        }
    }

    /// `keepRunning` is `config.cancelRunning === false`.
    #[napi]
    pub fn request_cancel(
        &mut self,
        task_id: String,
        status: Option<String>,
        keep_running: bool,
    ) -> bool {
        self.inner.request_cancel(&task_id, status.as_deref(), keep_running)
    }

    #[napi]
    pub fn is_cancelled(&self, task_id: String) -> bool {
        self.inner.is_cancelled(&task_id)
    }

    #[napi]
    pub fn forget_cancelled(&mut self, task_id: String) -> bool {
        self.inner.forget_cancelled(&task_id)
    }

    #[napi]
    pub fn clear_cancelled(&mut self) {
        self.inner.clear_cancelled();
    }
}

#[napi]
pub fn forge_queue_failure_plan(
    retry_on_failure: bool,
    retry_count: Option<f64>,
    retry_attempts: Option<f64>,
    retry_delay_ms: Option<f64>,
) -> QueueExecutorFailurePlan {
    match executor::failure_plan(retry_on_failure, retry_count, retry_attempts, retry_delay_ms) {
        FailurePlan::Retry { delay_ms, attempt } => QueueExecutorFailurePlan {
            retry: true,
            delay_ms: Some(delay_ms),
            attempt: Some(attempt),
        },
        FailurePlan::Fail => {
            QueueExecutorFailurePlan { retry: false, delay_ms: None, attempt: None }
        }
    }
}

#[napi]
pub fn forge_queue_task_timeout(timeout_ms: Option<f64>) -> Option<f64> {
    executor::task_timeout_ms(timeout_ms)
}

#[napi]
pub fn forge_queue_marker_pause_until(duration_hours: Option<f64>, now: f64) -> Option<f64> {
    executor::marker_pause_until(duration_hours, now)
}

// ---------------------------------------------------------------------------
// Registry keys
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct QueueRegistryKey {
    pub path: String,
    pub slot: u32,
}

#[napi(object)]
pub struct QueueRegistryAdmission {
    pub path: String,
    pub slot: u32,
    pub added: bool,
}

#[napi(object)]
pub struct QueueRegistryRelocation {
    pub slot: u32,
    pub previous: String,
    pub next: String,
}

#[napi(object)]
pub struct QueueRegistryTotals {
    pub queued: f64,
    pub running: f64,
    pub completed: f64,
    pub failed: f64,
    pub cancelled: f64,
    pub total: f64,
}

fn key(k: RepoKey) -> QueueRegistryKey {
    QueueRegistryKey { path: k.path, slot: k.slot }
}

/// One forge `RepoQueueRegistry`'s repository keys. `cwd` is Node's
/// `process.cwd()` at the call.
#[napi]
pub struct NativeRepoQueueKeysHandle {
    inner: RepoQueueKeys,
}

impl Default for NativeRepoQueueKeysHandle {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl NativeRepoQueueKeysHandle {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { inner: RepoQueueKeys::new() }
    }

    #[napi]
    pub fn get_or_insert(&mut self, cwd: String, repo_path: String) -> QueueRegistryAdmission {
        let (k, added) = self.inner.get_or_insert(&cwd, &repo_path);
        QueueRegistryAdmission { path: k.path, slot: k.slot, added }
    }

    #[napi]
    pub fn find(&self, cwd: String, repo_path: String) -> Option<QueueRegistryKey> {
        self.inner.find(&cwd, &repo_path).map(key)
    }

    /// Nothing when nothing moved; throws when the new path has a queue.
    #[napi]
    pub fn relocate(
        &mut self,
        cwd: String,
        previous: String,
        next: String,
    ) -> napi::Result<Option<QueueRegistryRelocation>> {
        let moved =
            self.inner.relocate(&cwd, &previous, &next).map_err(|m| reason(m.to_owned()))?;
        Ok(moved.map(|r| QueueRegistryRelocation {
            slot: r.slot,
            previous: r.previous,
            next: r.next,
        }))
    }

    #[napi]
    pub fn remove(&mut self, cwd: String, repo_path: String) -> Option<QueueRegistryKey> {
        self.inner.remove(&cwd, &repo_path).map(key)
    }

    #[napi]
    pub fn entries(&self) -> Vec<QueueRegistryKey> {
        self.inner.entries().iter().cloned().map(key).collect()
    }

    #[napi]
    pub fn clear(&mut self) -> Vec<QueueRegistryKey> {
        self.inner.clear().into_iter().map(key).collect()
    }
}

/// Sums per-repository counts in order, as `getStats().totals`.
#[napi]
pub fn forge_queue_registry_totals(stats: Vec<QueueRegistryTotals>) -> QueueRegistryTotals {
    let mut totals = QueueTotals::default();
    for s in stats {
        totals.add(&QueueTotals {
            queued: s.queued,
            running: s.running,
            completed: s.completed,
            failed: s.failed,
            cancelled: s.cancelled,
            total: s.total,
        });
    }
    QueueRegistryTotals {
        queued: totals.queued,
        running: totals.running,
        completed: totals.completed,
        failed: totals.failed,
        cancelled: totals.cancelled,
        total: totals.total,
    }
}
