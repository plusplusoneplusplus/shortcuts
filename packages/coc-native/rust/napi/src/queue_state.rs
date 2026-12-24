//! N-API binding for the task queue's scheduling state, repository gates,
//! order, history and pause reasons: one `NativeTaskQueueStateHandle` per
//! forge `TaskQueueManager`.
//!
//! Synchronous, like the TypeScript it replaced. Mutators answer whether
//! anything changed, so the manager emits its events only then. Entries are
//! the fields the queue's decisions read; instants are epoch-millisecond
//! `f64`s; a scope is `all` or `autopilot`. Gates cross as
//! [`RepoGateRecord`]s, whose `keys` carry the JavaScript object's own keys
//! in order; the TypeScript wrapper rebuilds the object from them. Queued
//! items and history entries are named by the key the order or history gave
//! them (`u32`), queue positions by their index in the queue, markers
//! included. Pause reasons cross as the caller's JSON text.

use coc_native_core::queue_scheduler::{DelayScope, PickMode};
use coc_native_core::queue_state::{
    GateField, ItemKind, PrGateProgress, QueueOrder, QueueStateSnapshot, RepoGate, RepoGateUpdate,
    TaskQueueState,
};
use napi::Result;
use napi_derive::napi;

use crate::queue_scheduler::{dto, entry, invalid, QueueSchedulerEntry};

fn scope(name: &str) -> Result<DelayScope> {
    DelayScope::from_name(name).ok_or_else(|| invalid(format!("unknown task delay scope '{name}'")))
}

fn pick_mode(name: &str) -> Result<PickMode> {
    match name {
        "peek" => Ok(PickMode::Peek),
        "dequeue" => Ok(PickMode::Dequeue),
        other => Err(invalid(format!("unknown pick mode '{other}'"))),
    }
}

fn item_kind(name: &str) -> Result<ItemKind> {
    ItemKind::from_name(name).ok_or_else(|| invalid(format!("unknown queue item kind '{name}'")))
}

/// A queued item: its key and its index in the queue.
#[napi(object)]
pub struct QueueOrderSlot {
    pub key: u32,
    pub index: u32,
}

/// A queued task an edit by id found: its key and whether it moved.
#[napi(object)]
pub struct QueueOrderMove {
    pub key: u32,
    pub moved: bool,
}

/// A queued task moved to the top: its key and, when it moved, the key of
/// the item that headed the queue.
#[napi(object)]
pub struct QueueOrderTopMove {
    pub key: u32,
    pub head_key: Option<u32>,
}

/// A queued or running item as the order holds it. `key` is absent for a
/// running task (running tasks are named by id).
#[napi(object)]
pub struct QueueOrderItem {
    pub key: Option<u32>,
    pub status: Option<String>,
    pub entry: QueueSchedulerEntry,
}

/// A history task's status that can hold a successor back.
#[napi(object)]
pub struct QueueHistoryStatus {
    pub id: String,
    pub status: String,
}

/// A history entry: its key, the task's id and its status.
#[napi(object)]
pub struct QueueHistoryItem {
    pub key: u32,
    pub id: String,
    pub status: Option<String>,
}

/// What adding a finished task did: its key, and the keys trimmed off the
/// oldest end (the new key among them when the cap keeps nothing).
#[napi(object)]
pub struct QueueHistoryAdd {
    pub key: u32,
    pub trimmed: Vec<u32>,
}

/// Why a repository was paused: the caller's JSON.
#[napi(object)]
pub struct QueuePauseReason {
    pub repo_id: String,
    pub reason: String,
}

/// Which same-conversation task a newly admitted one waits for.
#[napi(object)]
pub struct QueueOrderAdmission {
    /// Whether `config.processPredecessorId` is written (to `predecessorId`,
    /// `undefined` when absent).
    pub set_predecessor: bool,
    pub predecessor_id: Option<String>,
    /// Keys of queued tasks that now wait for the new task, in queue order.
    pub heads: Vec<u32>,
}

/// What expired by `now`; nothing is applied.
#[napi(object)]
pub struct QueueOrderSweep {
    pub resume: bool,
    pub resume_autopilot: bool,
    /// Keys of queued tasks whose timed freeze ended, in queue order.
    pub unfreeze: Vec<u32>,
}

fn slot(order: &QueueOrder, index: Option<usize>) -> Option<QueueOrderSlot> {
    let index = index?;
    Some(QueueOrderSlot { key: order.key_at(index)?, index: index as u32 })
}

fn keys_at(order: &QueueOrder, indexes: Vec<usize>) -> Vec<u32> {
    indexes.into_iter().filter_map(|i| order.key_at(i)).collect()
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

/// `getStats()`: counts, pauses, cooldowns and the first pause reason.
#[napi(object, js_name = "QueueStateStats")]
pub struct QueueStatsDto {
    pub queued: u32,
    pub running: u32,
    pub completed: u32,
    pub failed: u32,
    pub cancelled: u32,
    pub total: u32,
    pub is_paused: bool,
    pub paused_until: Option<f64>,
    pub is_draining: bool,
    pub paused_repos: Vec<String>,
    pub is_autopilot_paused: bool,
    pub autopilot_paused_until: Option<f64>,
    /// The `all` cooldown when one is set.
    pub task_delay_minutes: Option<f64>,
    /// When it elapses, when it holds anything back.
    pub task_delay_until: Option<f64>,
    pub autopilot_task_delay_minutes: Option<f64>,
    pub autopilot_task_delay_until: Option<f64>,
    /// The first pause reason, as the caller's JSON.
    pub pause_reason: Option<String>,
}

/// The scheduling state of one task queue: pauses, cooldowns, drain mode,
/// paused repositories and their pause reasons, busy conversations,
/// repository gates, the queue order and running set, and the history.
/// Task objects stay with the manager.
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

    /// Replace the scheduling state with `snapshot`; the gates and the order
    /// stay.
    #[napi]
    pub fn restore(&mut self, snapshot: QueueStateSnapshotDto) {
        self.inner.restore(snapshot.into());
    }

    /// Back to a fresh queue's state, gates, order and history included;
    /// the history's cap and the pause reasons stay.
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

    /// Whether the repository was newly paused; only then is `reason` (JSON)
    /// recorded.
    #[napi]
    pub fn pause_repo(&mut self, repo_id: String, reason: Option<String>) -> bool {
        self.inner.pause_repo(&repo_id, reason.as_deref())
    }

    /// Whether the repository was paused; only then is its reason dropped.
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

    /// Why the repository was paused (JSON), or `null`.
    #[napi]
    pub fn pause_reason(&self, repo_id: String) -> Option<String> {
        self.inner.pause_reason(&repo_id).map(str::to_owned)
    }

    /// Every pause reason, in `Map` order.
    #[napi]
    pub fn pause_reasons(&self) -> Vec<QueuePauseReason> {
        let reasons = self.inner.pause_reasons().iter();
        reasons
            .map(|(repo_id, reason)| QueuePauseReason {
                repo_id: repo_id.clone(),
                reason: reason.clone(),
            })
            .collect()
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

    // ---- queue order -----------------------------------------------------

    /// Every queued item's key, in order.
    #[napi]
    pub fn queued_keys(&self) -> Vec<u32> {
        self.inner.order().keys()
    }

    /// Queued items, pause markers included.
    #[napi]
    pub fn queued_length(&self) -> u32 {
        self.inner.order().len() as u32
    }

    /// Queued tasks, pause markers excluded.
    #[napi]
    pub fn queued_task_count(&self) -> u32 {
        self.inner.order().task_count() as u32
    }

    /// The first queued item with `id`; `kind` is `task`, `marker` or `any`.
    #[napi]
    pub fn find_queued(&self, id: String, kind: String) -> Result<Option<QueueOrderSlot>> {
        let order = self.inner.order();
        Ok(slot(order, order.find(&id, item_kind(&kind)?)))
    }

    /// Append an item; its key.
    #[napi]
    pub fn push_queued(&mut self, item: QueueSchedulerEntry, status: Option<String>) -> u32 {
        self.inner.order_mut().push(entry(item), status)
    }

    /// Insert a task where the scheduler puts it: admission routing
    /// (`route`) or priority order alone. Its key.
    #[napi]
    pub fn insert_queued(
        &mut self,
        item: QueueSchedulerEntry,
        status: Option<String>,
        route: bool,
    ) -> u32 {
        self.inner.order_mut().insert(entry(item), status, route)
    }

    /// Insert an item at `index`, clamped to the end; its key.
    #[napi]
    pub fn insert_queued_at(
        &mut self,
        index: u32,
        item: QueueSchedulerEntry,
        status: Option<String>,
    ) -> u32 {
        self.inner.order_mut().insert_at(index as usize, entry(item), status)
    }

    /// Whether the item with `key` was queued and is now removed.
    #[napi]
    pub fn remove_queued(&mut self, key: u32) -> bool {
        self.inner.order_mut().remove(key)
    }

    /// Move the item at `from` to `to`, clamped to the end. Whether `from`
    /// was in range.
    #[napi]
    pub fn move_queued(&mut self, from: u32, to: u32) -> bool {
        self.inner.order_mut().move_item(from as usize, to as usize)
    }

    /// The first queued task with `id` swaps with the item before it. Its
    /// key, when it moved.
    #[napi]
    pub fn move_queued_up(&mut self, id: String) -> Option<u32> {
        self.inner.order_mut().move_up(&id)
    }

    /// The first queued task with `id` swaps with the item after it. Its
    /// key, when it moved.
    #[napi]
    pub fn move_queued_down(&mut self, id: String) -> Option<u32> {
        self.inner.order_mut().move_down(&id)
    }

    /// The first queued task with `id` goes to the head.
    #[napi]
    pub fn move_queued_to_top(&mut self, id: String) -> Option<QueueOrderTopMove> {
        let (key, head_key) = self.inner.order_mut().move_to_top(&id)?;
        Some(QueueOrderTopMove { key, head_key })
    }

    /// The first queued task with `id` goes to `target`, clamped to the
    /// queue (`NaN` is the head, a fraction truncates).
    #[napi]
    pub fn move_queued_to_position(&mut self, id: String, target: f64) -> Option<QueueOrderMove> {
        let moved = self.inner.order_mut().move_to_position(&id, target)?;
        Some(QueueOrderMove { key: moved.key, moved: moved.moved })
    }

    /// Insert an item at `index`, clamped to the queue as `Math.max(0,
    /// Math.min(index, length))` and truncated (`NaN` is the head); its key.
    #[napi]
    pub fn insert_queued_clamped(
        &mut self,
        index: f64,
        item: QueueSchedulerEntry,
        status: Option<String>,
    ) -> u32 {
        self.inner.order_mut().insert_clamped(index, entry(item), status)
    }

    /// The 1-based place of the first queued item with `id`, or -1.
    #[napi]
    pub fn queued_position(&self, id: String) -> i64 {
        self.inner.order().position(&id)
    }

    /// Why `enqueue` may not admit a task (draining, or `max_queue_size`
    /// queued tasks when it is positive), as the message it throws.
    #[napi]
    pub fn check_admission(&self, max_queue_size: f64) -> Option<String> {
        self.inner.check_admission(max_queue_size).err()
    }

    /// Replace the fields and status of the item with `key`, which keeps its
    /// place. Whether it was queued.
    #[napi]
    pub fn sync_queued(
        &mut self,
        key: u32,
        item: QueueSchedulerEntry,
        status: Option<String>,
    ) -> bool {
        self.inner.order_mut().sync(key, entry(item), status)
    }

    /// Empty the queue; the keys it held, in order.
    #[napi]
    pub fn clear_queued(&mut self) -> Vec<u32> {
        self.inner.order_mut().clear()
    }

    /// Every queued task loses its admission.
    #[napi]
    pub fn clear_queued_admissions(&mut self) {
        self.inner.order_mut().clear_admissions();
    }

    /// The queued items in order, with keys and statuses.
    #[napi]
    pub fn queued_items(&self) -> Vec<QueueOrderItem> {
        let order = self.inner.order();
        order
            .entries()
            .iter()
            .enumerate()
            .map(|(i, e)| QueueOrderItem {
                key: order.key_at(i),
                status: order.status_at(i).map(str::to_owned),
                entry: dto(e),
            })
            .collect()
    }

    /// Set a running task by id; one that runs already is replaced in place.
    #[napi]
    pub fn set_running(&mut self, item: QueueSchedulerEntry, status: Option<String>) {
        self.inner.order_mut().set_running(entry(item), status);
    }

    /// Whether a task with `id` was running and is now removed.
    #[napi]
    pub fn delete_running(&mut self, id: String) -> bool {
        self.inner.order_mut().delete_running(&id)
    }

    /// The running tasks in start order, with statuses.
    #[napi]
    pub fn running_items(&self) -> Vec<QueueOrderItem> {
        let order = self.inner.order();
        order
            .running()
            .iter()
            .map(|(e, status)| QueueOrderItem { key: None, status: status.clone(), entry: dto(e) })
            .collect()
    }

    // ---- history -----------------------------------------------------------

    /// Whether finished tasks are kept, and the cap (`Number(maxHistorySize)`:
    /// `NaN` never trims, anything else trims as `slice(0, maxSize)`).
    #[napi]
    pub fn configure_history(&mut self, keep: bool, max_size: f64) {
        self.inner.history_mut().configure(keep, max_size);
    }

    /// Record a finished task as the newest entry and trim to the cap; `null`
    /// when history is off.
    #[napi]
    pub fn add_history(&mut self, id: String, status: Option<String>) -> Option<QueueHistoryAdd> {
        let added = self.inner.history_mut().add(&id, status)?;
        Some(QueueHistoryAdd { key: added.key, trimmed: added.trimmed })
    }

    /// The key of the newest entry with `id`, or `null`.
    #[napi]
    pub fn find_history(&self, id: String) -> Option<u32> {
        self.inner.history().find(&id)
    }

    /// Whether the entry with `key` was in history and is now removed.
    #[napi]
    pub fn remove_history(&mut self, key: u32) -> bool {
        self.inner.history_mut().remove(key)
    }

    /// Replace an entry's id and status in place. Whether it was there.
    #[napi]
    pub fn sync_history(&mut self, key: u32, id: String, status: Option<String>) -> bool {
        self.inner.history_mut().sync(key, &id, status)
    }

    /// Empty the history; the keys it held, newest first.
    #[napi]
    pub fn clear_history(&mut self) -> Vec<u32> {
        self.inner.history_mut().clear()
    }

    /// The keys of the entries with `status` (all when absent), newest first.
    #[napi]
    pub fn history_keys(&self, status: Option<String>) -> Vec<u32> {
        self.inner.history().keys(status.as_deref())
    }

    /// How many entries have `status` (all when absent).
    #[napi]
    pub fn history_count(&self, status: Option<String>) -> u32 {
        self.inner.history().count(status.as_deref()) as u32
    }

    /// The entries, newest first.
    #[napi]
    pub fn history_items(&self) -> Vec<QueueHistoryItem> {
        let entries = self.inner.history().entries().iter();
        entries
            .map(|e| QueueHistoryItem { key: e.key, id: e.id.clone(), status: e.status.clone() })
            .collect()
    }

    /// History statuses that can hold a successor back: per id, the newest
    /// entry's status when it is `queued` or `running`.
    #[napi]
    pub fn history_statuses(&self) -> Vec<QueueHistoryStatus> {
        let statuses = self.inner.history().reachable_statuses().into_iter();
        statuses.map(|(id, status)| QueueHistoryStatus { id, status }).collect()
    }

    /// The queued item that runs next, or `null`. `mode` is `peek` or
    /// `dequeue`; nothing is removed.
    #[napi]
    pub fn pick_queued(&mut self, mode: String, now: f64) -> Result<Option<QueueOrderSlot>> {
        let index = self.inner.pick_queued(pick_mode(&mode)?, now);
        Ok(slot(self.inner.order(), index))
    }

    /// Which timed pauses and freezes of queued tasks expired by `now`.
    /// Nothing is applied.
    #[napi]
    pub fn sweep_queued(&self, now: f64) -> QueueOrderSweep {
        let sweep = self.inner.sweep_queued(now);
        QueueOrderSweep {
            resume: sweep.resume,
            resume_autopilot: sweep.resume_autopilot,
            unfreeze: keys_at(self.inner.order(), sweep.unfreeze),
        }
    }

    /// When the scope's cooldown elapses over the queue, or `null`.
    #[napi]
    pub fn queued_task_delay_until(&self, scope_name: String, now: f64) -> Result<Option<f64>> {
        Ok(self.inner.queued_task_delay_until(scope(&scope_name)?, now))
    }

    /// Release the scope's pending cooldown over the queue. Whether one was
    /// pending.
    #[napi]
    pub fn skip_queued_task_delay(&mut self, scope_name: String, now: f64) -> Result<bool> {
        Ok(self.inner.skip_queued_task_delay(scope(&scope_name)?, now))
    }

    /// The dependency links for the task `taskId` joining conversation `processId`.
    #[napi]
    pub fn plan_queued_admission(
        &self,
        process_id: String,
        has_predecessor_key: bool,
        before_queued: bool,
        task_id: String,
    ) -> QueueOrderAdmission {
        let plan = self.inner.plan_queued_admission(
            &process_id,
            has_predecessor_key,
            before_queued,
            &task_id,
        );
        QueueOrderAdmission {
            set_predecessor: plan.set_predecessor,
            predecessor_id: plan.predecessor_id,
            heads: keys_at(self.inner.order(), plan.heads),
        }
    }

    /// The key of the queued task whose chain takes `repoId`'s released gate.
    #[napi]
    pub fn queued_gate_successor(&self, repo_id: String, released_chain: String) -> Option<u32> {
        let index = self.inner.queued_gate_successor(&repo_id, &released_chain)?;
        self.inner.order().key_at(index)
    }

    // ---- moves between the queue, the running set and the history --------

    /// Whether nothing is queued (markers aside) or running.
    #[napi]
    pub fn is_idle(&self) -> bool {
        self.inner.is_idle()
    }

    /// The queued item with `key` starts running with `item` (its current
    /// fields), marking its conversation busy. Whether it was queued.
    #[napi]
    pub fn start_queued(&mut self, key: u32, item: QueueSchedulerEntry) -> bool {
        self.inner.start_queued(key, entry(item))
    }

    /// The history entry with `key` runs again with `item`. Whether it was
    /// in the history.
    #[napi]
    pub fn start_from_history(&mut self, key: u32, item: QueueSchedulerEntry) -> bool {
        self.inner.start_from_history(key, entry(item))
    }

    /// Running task `id`, of conversation `processId` (the task's current
    /// one), ended at `now` with `status`: it leaves the running set, frees
    /// the conversation, goes to the history and starts the cooldown clocks
    /// (the autopilot one only for `exclusive` work). The history entry, or
    /// `null` when history is off.
    #[napi]
    pub fn finish_running(
        &mut self,
        id: String,
        process_id: Option<String>,
        status: String,
        now: f64,
        exclusive: bool,
    ) -> Option<QueueHistoryAdd> {
        let added =
            self.inner.finish_running(&id, process_id.as_deref(), &status, now, exclusive)?;
        Some(QueueHistoryAdd { key: added.key, trimmed: added.trimmed })
    }

    /// Running task `id` goes back to the queue in priority order with
    /// `item`, freeing conversation `processId`. Its queue key.
    #[napi]
    pub fn requeue_running(
        &mut self,
        id: String,
        process_id: Option<String>,
        item: QueueSchedulerEntry,
    ) -> u32 {
        self.inner.requeue_running(&id, process_id.as_deref(), entry(item))
    }

    /// The history entry with `key` is queued again with `item`, routed as
    /// an admission. Its queue key, or `null` when it was not in history.
    #[napi]
    pub fn requeue_from_history(&mut self, key: u32, item: QueueSchedulerEntry) -> Option<u32> {
        self.inner.requeue_from_history(key, entry(item))
    }

    /// The queued item with `key` (task `id`) goes to the history with
    /// `status`. The history entry, or `null` when it was not queued or
    /// history is off.
    #[napi]
    pub fn finish_queued(
        &mut self,
        key: u32,
        id: String,
        status: String,
    ) -> Option<QueueHistoryAdd> {
        let added = self.inner.finish_queued(key, &id, &status)?;
        Some(QueueHistoryAdd { key: added.key, trimmed: added.trimmed })
    }

    /// The keys of queued tasks that wait for task `id`, in queue order.
    #[napi]
    pub fn queued_successors(&self, id: String) -> Vec<u32> {
        self.inner.queued_successors(&id)
    }

    /// Undo a failed admission: the queued item with `key` (if still queued) leaves, and
    /// `repoId`'s gate goes when that admission of `taskId` opened it.
    /// Whether the gate was released.
    #[napi]
    pub fn rollback_admission(
        &mut self,
        key: Option<u32>,
        repo_id: Option<String>,
        task_id: String,
        had_gate: bool,
    ) -> bool {
        self.inner.rollback_admission(key, repo_id.as_deref(), &task_id, had_gate)
    }

    /// What `getStats()` reports at `now`; sweep expiries first.
    #[napi]
    pub fn stats(&self, now: f64) -> QueueStatsDto {
        let s = self.inner.stats(now);
        let split = |delay: Option<(f64, Option<f64>)>| match delay {
            Some((minutes, until)) => (Some(minutes), until),
            None => (None, None),
        };
        let (task_delay_minutes, task_delay_until) = split(s.task_delay);
        let (autopilot_task_delay_minutes, autopilot_task_delay_until) =
            split(s.autopilot_task_delay);
        QueueStatsDto {
            queued: s.queued as u32,
            running: s.running as u32,
            completed: s.completed as u32,
            failed: s.failed as u32,
            cancelled: s.cancelled as u32,
            total: s.total as u32,
            is_paused: s.paused,
            paused_until: s.paused_until,
            is_draining: s.draining,
            paused_repos: s.paused_repos,
            is_autopilot_paused: s.autopilot_paused,
            autopilot_paused_until: s.autopilot_paused_until,
            task_delay_minutes,
            task_delay_until,
            autopilot_task_delay_minutes,
            autopilot_task_delay_until,
            pause_reason: s.pause_reason,
        }
    }
}
