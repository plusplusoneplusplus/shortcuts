//! N-API binding for the task queue's scheduling state and repository gates:
//! one `NativeTaskQueueStateHandle` per forge `TaskQueueManager`.
//!
//! Synchronous, like the TypeScript it replaced. Mutators answer whether
//! anything changed, so the manager emits its events only then. Queues are
//! the same projection the queue scheduler takes; instants are
//! epoch-millisecond `f64`s; a scope is `all` or `autopilot`. Gates cross as
//! [`RepoGateRecord`]s, whose `keys` carry the JavaScript object's own keys
//! in order; the TypeScript wrapper rebuilds the object from them.

use coc_native_core::queue_scheduler::{DelayScope, PickMode};
use coc_native_core::queue_state::{
    GateField, PrGateProgress, QueueStateSnapshot, RepoGate, RepoGateUpdate, TaskQueueState,
};
use napi::Result;
use napi_derive::napi;

use crate::queue_scheduler::{entries, invalid, QueueSchedulerEntry, QueueSchedulerSweep};

fn scope(name: &str) -> Result<DelayScope> {
    DelayScope::from_name(name).ok_or_else(|| invalid(format!("unknown task delay scope '{name}'")))
}

/// A conversation an execution owns until it settles.
#[napi(object)]
pub struct QueueStateReservation {
    pub task_id: String,
    pub process_id: String,
}

/// Everything the state holds.
#[napi(object, js_name = "QueueStateSnapshot")]
pub struct QueueStateSnapshotDto {
    pub paused: bool,
    /// When the queue pause ends; absent for a manual pause.
    pub paused_until: Option<f64>,
    pub autopilot_paused: bool,
    pub autopilot_paused_until: Option<f64>,
    /// Configured cooldown minutes per scope; absent when off.
    pub all_delay_minutes: Option<f64>,
    pub autopilot_delay_minutes: Option<f64>,
    /// When the last task in scope ended; absent when none has, or the wait
    /// was skipped.
    pub all_last_end_at: Option<f64>,
    pub autopilot_last_end_at: Option<f64>,
    pub draining: bool,
    /// In pause order.
    pub paused_repos: Vec<String>,
    /// Conversations of running tasks, in start order.
    pub running_process_ids: Vec<String>,
    pub execution_reservations: Vec<QueueStateReservation>,
}

impl From<QueueStateSnapshot> for QueueStateSnapshotDto {
    fn from(s: QueueStateSnapshot) -> Self {
        Self {
            paused: s.paused,
            paused_until: s.paused_until,
            autopilot_paused: s.autopilot_paused,
            autopilot_paused_until: s.autopilot_paused_until,
            all_delay_minutes: s.all_delay_minutes,
            autopilot_delay_minutes: s.autopilot_delay_minutes,
            all_last_end_at: s.all_last_end_at,
            autopilot_last_end_at: s.autopilot_last_end_at,
            draining: s.draining,
            paused_repos: s.paused_repos,
            running_process_ids: s.running_process_ids,
            execution_reservations: s
                .execution_reservations
                .into_iter()
                .map(|(task_id, process_id)| QueueStateReservation { task_id, process_id })
                .collect(),
        }
    }
}

impl From<QueueStateSnapshotDto> for QueueStateSnapshot {
    fn from(s: QueueStateSnapshotDto) -> Self {
        Self {
            paused: s.paused,
            paused_until: s.paused_until,
            autopilot_paused: s.autopilot_paused,
            autopilot_paused_until: s.autopilot_paused_until,
            all_delay_minutes: s.all_delay_minutes,
            autopilot_delay_minutes: s.autopilot_delay_minutes,
            all_last_end_at: s.all_last_end_at,
            autopilot_last_end_at: s.autopilot_last_end_at,
            draining: s.draining,
            paused_repos: s.paused_repos,
            running_process_ids: s.running_process_ids,
            execution_reservations: s
                .execution_reservations
                .into_iter()
                .map(|r| (r.task_id, r.process_id))
                .collect(),
        }
    }
}

/// Known key names, in the order given; unknown names are dropped.
fn gate_keys(keys: Vec<String>) -> Vec<GateField> {
    keys.iter().filter_map(|k| GateField::from_name(k)).collect()
}

/// A repository gate: forge's `RepoGateState` (`PrGateChainMetadata` plus
/// the implement task). `keys` lists the object's own keys in order; a key
/// may be listed without a value, as one assigned `undefined` is.
#[napi(object)]
pub struct RepoGateRecord {
    pub keys: Vec<String>,
    pub chain_id: String,
    /// The chain's first task, whose execution defines the PR commit range.
    pub implement_task_id: String,
    pub implement_process_id: Option<String>,
    /// `pr-submit` for the server-created PR-submit task.
    pub task_kind: Option<String>,
    pub baseline_sha: Option<String>,
    pub end_sha: Option<String>,
    pub commit_shas: Option<Vec<String>>,
    /// `commits-recorded` or `no-commits`.
    pub outcome: Option<String>,
    /// `pending`, `submitted` or `failed`.
    pub submission_status: Option<String>,
    pub pr_url: Option<String>,
    pub pr_number: Option<f64>,
    pub reason: Option<String>,
}

/// A partial gate merged like `Object.assign`: the keys it names, in order,
/// and their values; a named key without a value clears the field. The chain
/// and implement task are not updated.
#[napi(object)]
pub struct RepoGateUpdateRecord {
    pub keys: Vec<String>,
    pub implement_process_id: Option<String>,
    pub task_kind: Option<String>,
    pub baseline_sha: Option<String>,
    pub end_sha: Option<String>,
    pub commit_shas: Option<Vec<String>>,
    pub outcome: Option<String>,
    pub submission_status: Option<String>,
    pub pr_url: Option<String>,
    pub pr_number: Option<f64>,
    pub reason: Option<String>,
}

/// One repository's gate.
#[napi(object)]
pub struct RepoGateEntry {
    pub repo_id: String,
    pub gate: RepoGateRecord,
}

impl From<&RepoGate> for RepoGateRecord {
    fn from(g: &RepoGate) -> Self {
        let p = g.progress.clone();
        Self {
            keys: g.keys.iter().map(|k| k.name().to_owned()).collect(),
            chain_id: g.chain_id.clone(),
            implement_task_id: g.implement_task_id.clone(),
            implement_process_id: p.implement_process_id,
            task_kind: p.task_kind,
            baseline_sha: p.baseline_sha,
            end_sha: p.end_sha,
            commit_shas: p.commit_shas,
            outcome: p.outcome,
            submission_status: p.submission_status,
            pr_url: p.pr_url,
            pr_number: p.pr_number,
            reason: p.reason,
        }
    }
}

impl From<RepoGateRecord> for RepoGate {
    fn from(r: RepoGateRecord) -> Self {
        Self {
            chain_id: r.chain_id,
            implement_task_id: r.implement_task_id,
            progress: PrGateProgress {
                implement_process_id: r.implement_process_id,
                task_kind: r.task_kind,
                baseline_sha: r.baseline_sha,
                end_sha: r.end_sha,
                commit_shas: r.commit_shas,
                outcome: r.outcome,
                submission_status: r.submission_status,
                pr_url: r.pr_url,
                pr_number: r.pr_number,
                reason: r.reason,
            },
            keys: gate_keys(r.keys),
        }
    }
}

impl From<RepoGateUpdateRecord> for RepoGateUpdate {
    fn from(r: RepoGateUpdateRecord) -> Self {
        Self {
            progress: PrGateProgress {
                implement_process_id: r.implement_process_id,
                task_kind: r.task_kind,
                baseline_sha: r.baseline_sha,
                end_sha: r.end_sha,
                commit_shas: r.commit_shas,
                outcome: r.outcome,
                submission_status: r.submission_status,
                pr_url: r.pr_url,
                pr_number: r.pr_number,
                reason: r.reason,
            },
            keys: gate_keys(r.keys),
        }
    }
}

/// The scheduling state of one task queue: pauses, cooldowns, drain mode,
/// paused repositories, busy conversations and repository gates. Task
/// objects and pause reasons stay with the manager.
#[napi]
pub struct NativeTaskQueueStateHandle {
    inner: TaskQueueState,
}

impl Default for NativeTaskQueueStateHandle {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl NativeTaskQueueStateHandle {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { inner: TaskQueueState::new() }
    }

    /// Everything the state holds.
    #[napi]
    pub fn snapshot(&self) -> QueueStateSnapshotDto {
        self.inner.snapshot().into()
    }

    /// Replace the scheduling state with `snapshot`; the gates stay.
    #[napi]
    pub fn restore(&mut self, snapshot: QueueStateSnapshotDto) {
        self.inner.restore(snapshot.into());
    }

    /// Back to a fresh queue's state, gates included.
    #[napi]
    pub fn reset(&mut self) {
        self.inner.reset();
    }

    /// Pause the queue, until `until` when finite. Whether anything changed.
    #[napi]
    pub fn pause(&mut self, until: Option<f64>) -> bool {
        self.inner.pause(until)
    }

    #[napi]
    pub fn resume(&mut self) -> bool {
        self.inner.resume()
    }

    #[napi]
    pub fn is_paused(&self) -> bool {
        self.inner.is_paused()
    }

    #[napi]
    pub fn paused_until(&self) -> Option<f64> {
        self.inner.paused_until()
    }

    /// Pause autopilot work, until `until` when finite. Whether anything
    /// changed.
    #[napi]
    pub fn pause_autopilot(&mut self, until: Option<f64>) -> bool {
        self.inner.pause_autopilot(until)
    }

    #[napi]
    pub fn resume_autopilot(&mut self) -> bool {
        self.inner.resume_autopilot()
    }

    #[napi]
    pub fn is_autopilot_paused(&self) -> bool {
        self.inner.is_autopilot_paused()
    }

    #[napi]
    pub fn autopilot_paused_until(&self) -> Option<f64> {
        self.inner.autopilot_paused_until()
    }

    /// Whether a timed queue or autopilot pause is in force.
    #[napi]
    pub fn has_timed_pause(&self) -> bool {
        self.inner.has_timed_pause()
    }

    /// Set the scope's cooldown, or turn it off with `null`. The range is the
    /// caller's to check. Whether the setting changed.
    #[napi]
    pub fn set_task_delay_minutes(
        &mut self,
        scope_name: String,
        minutes: Option<f64>,
    ) -> Result<bool> {
        Ok(self.inner.set_task_delay_minutes(scope(&scope_name)?, minutes))
    }

    #[napi]
    pub fn task_delay_minutes(&self, scope_name: String) -> Result<Option<f64>> {
        Ok(self.inner.task_delay_minutes(scope(&scope_name)?))
    }

    /// Whether a cooldown is set and a task has ended since: only then can
    /// the scope hold anything back.
    #[napi]
    pub fn task_delay_armed(&self, scope_name: String) -> Result<bool> {
        Ok(self.inner.task_delay_armed(scope(&scope_name)?))
    }

    /// When the scope's cooldown elapses over `queue`, or `null`.
    #[napi]
    pub fn task_delay_until(
        &self,
        scope_name: String,
        queue: Vec<QueueSchedulerEntry>,
        now: f64,
    ) -> Result<Option<f64>> {
        Ok(self.inner.task_delay_until(&entries(queue), scope(&scope_name)?, now))
    }

    /// Release a pending cooldown. Whether one was pending.
    #[napi]
    pub fn skip_task_delay(
        &mut self,
        scope_name: String,
        queue: Vec<QueueSchedulerEntry>,
        now: f64,
    ) -> Result<bool> {
        let scope = scope(&scope_name)?;
        Ok(self.inner.skip_task_delay(&entries(queue), scope, now))
    }

    /// A task ended at `now`; `exclusive` also starts the autopilot clock.
    #[napi]
    pub fn record_task_end(&mut self, now: f64, exclusive: bool) {
        self.inner.record_task_end(now, exclusive);
    }

    /// Whether drain mode was entered (it was off).
    #[napi]
    pub fn enter_drain_mode(&mut self) -> bool {
        self.inner.enter_drain_mode()
    }

    /// Whether drain mode was left (it was on).
    #[napi]
    pub fn exit_drain_mode(&mut self) -> bool {
        self.inner.exit_drain_mode()
    }

    #[napi]
    pub fn is_draining(&self) -> bool {
        self.inner.is_draining()
    }

    /// Whether the repository was newly paused.
    #[napi]
    pub fn pause_repo(&mut self, repo_id: String) -> bool {
        self.inner.pause_repo(&repo_id)
    }

    /// Whether the repository was paused.
    #[napi]
    pub fn resume_repo(&mut self, repo_id: String) -> bool {
        self.inner.resume_repo(&repo_id)
    }

    #[napi]
    pub fn is_repo_paused(&self, repo_id: String) -> bool {
        self.inner.is_repo_paused(&repo_id)
    }

    /// In pause order.
    #[napi]
    pub fn paused_repos(&self) -> Vec<String> {
        self.inner.paused_repos().to_vec()
    }

    /// A task of conversation `processId` started running.
    #[napi]
    pub fn task_started(&mut self, process_id: String) {
        self.inner.task_started(&process_id);
    }

    /// A task of conversation `processId` stopped running.
    #[napi]
    pub fn task_ended(&mut self, process_id: String) {
        self.inner.task_ended(&process_id);
    }

    /// An execution of `taskId` owns conversation `processId` until it settles.
    #[napi]
    pub fn begin_execution(&mut self, task_id: String, process_id: String) {
        self.inner.begin_execution(&task_id, &process_id);
    }

    #[napi]
    pub fn end_execution(&mut self, task_id: String) {
        self.inner.end_execution(&task_id);
    }

    /// The index of the item that runs next, or `null`. `mode` is `peek` or
    /// `dequeue`; the state's gates hold back other chains' tasks.
    #[napi]
    pub fn pick_next(
        &self,
        queue: Vec<QueueSchedulerEntry>,
        mode: String,
        now: f64,
    ) -> Result<Option<u32>> {
        let mode = match mode.as_str() {
            "peek" => PickMode::Peek,
            "dequeue" => PickMode::Dequeue,
            other => return Err(invalid(format!("unknown pick mode '{other}'"))),
        };
        Ok(self.inner.pick_next(&entries(queue), mode, now).map(|i| i as u32))
    }

    /// A copy of the repository's gate, or `null`.
    #[napi]
    pub fn repo_gate(&self, repo_id: String) -> Option<RepoGateRecord> {
        self.inner.gates().get(&repo_id).map(Into::into)
    }

    #[napi]
    pub fn has_repo_gate(&self, repo_id: String) -> bool {
        self.inner.gates().get(&repo_id).is_some()
    }

    /// Every gate, in activation order.
    #[napi]
    pub fn repo_gates(&self) -> Vec<RepoGateEntry> {
        let entries = self.inner.gates().entries();
        entries
            .iter()
            .map(|(repo_id, g)| RepoGateEntry { repo_id: repo_id.clone(), gate: g.into() })
            .collect()
    }

    /// Put a persisted gate in place; a repository that has one keeps its
    /// position.
    #[napi]
    pub fn restore_repo_gate(&mut self, repo_id: String, gate: RepoGateRecord) {
        self.inner.gates_mut().restore(&repo_id, gate.into());
    }

    /// Gate the repository for `chainId`, unless it has a gate or an id is
    /// empty. The new gate, or `null`.
    #[napi]
    pub fn activate_repo_gate(
        &mut self,
        repo_id: String,
        chain_id: String,
        implement_task_id: String,
    ) -> Option<RepoGateRecord> {
        let gate = self.inner.gates_mut().activate(&repo_id, &chain_id, &implement_task_id);
        gate.as_ref().map(Into::into)
    }

    /// Merge `update` into the gate when it is `chainId`'s and, given
    /// `implementTaskId`, that task's. The merged gate, or `null` when none
    /// matched.
    #[napi]
    pub fn update_repo_gate(
        &mut self,
        repo_id: String,
        chain_id: String,
        implement_task_id: Option<String>,
        update: RepoGateUpdateRecord,
    ) -> Option<RepoGateRecord> {
        let gates = self.inner.gates_mut();
        let gate = gates.update(&repo_id, &chain_id, implement_task_id.as_deref(), &update.into());
        gate.as_ref().map(Into::into)
    }

    /// Remove the repository's gate if `chainId` (when given) is its chain.
    /// The released gate, or `null`.
    #[napi]
    pub fn release_repo_gate(
        &mut self,
        repo_id: String,
        chain_id: Option<String>,
    ) -> Option<RepoGateRecord> {
        let gate = self.inner.gates_mut().release(&repo_id, chain_id.as_deref());
        gate.as_ref().map(Into::into)
    }

    /// Which timed pauses and freezes expired by `now`. Nothing is applied.
    #[napi]
    pub fn sweep(&self, queue: Vec<QueueSchedulerEntry>, now: f64) -> QueueSchedulerSweep {
        let sweep = self.inner.sweep(&entries(queue), now);
        QueueSchedulerSweep {
            resume: sweep.resume,
            resume_autopilot: sweep.resume_autopilot,
            unfreeze: sweep.unfreeze.into_iter().map(|i| i as u32).collect(),
        }
    }
}
