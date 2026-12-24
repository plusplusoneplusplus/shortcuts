//! The task queue's scheduling state: the queue-wide and autopilot pauses and
//! their deadlines, the cooldowns between tasks, drain mode, paused
//! repositories and why each was paused, and which conversations running or
//! still-settling tasks own.
//!
//! It also holds the repository gates ([`RepoGates`], in [`gates`]): which
//! implement-plan chain each repository lets through, with the chain's PR
//! progress; the queue order and running set ([`QueueOrder`], in [`order`]):
//! each queued and running task's scheduling fields and status; and the
//! history ([`QueueHistory`], in [`history`]): finished tasks' ids and
//! statuses, newest first, trimmed to the manager's cap. How a task moves
//! between them, cancel relinking, admission rollback and the stats are in
//! [`tasks`].
//!
//! forge's `TaskQueueManager` holds one [`TaskQueueState`] per queue. The
//! manager keeps the task objects (callers hold and mutate them by
//! reference) keyed by the order's and history's keys, and the change
//! events; it re-syncs an item here whenever it changes a field the
//! scheduler reads, and asks this state whether a call changed anything
//! before emitting. The decisions ([`pick_next`], [`task_delay_until`],
//! [`sweep_expiries`], admission links, insertion and gate promotion) read
//! the stored order and their context from here. Pinned to the TypeScript
//! it replaced by `tests/fixtures/queue_state/golden.json`,
//! `tests/fixtures/queue_gates/golden.json`,
//! `tests/fixtures/queue_order/golden.json` and
//! `tests/fixtures/queue_history/golden.json` and
//! `tests/fixtures/queue_taskstore/golden.json`.
//!
//! Collections keep JavaScript's `Set` and `Map` insertion order: a re-added
//! repository goes last, a re-reserved task keeps its place.
//!
//! [`pick_next`]: crate::queue_scheduler::pick_next
//! [`task_delay_until`]: crate::queue_scheduler::task_delay_until
//! [`sweep_expiries`]: crate::queue_scheduler::sweep_expiries

pub mod gates;
pub mod history;
pub mod order;
pub mod tasks;

pub use gates::{GateField, PrGateProgress, RepoGate, RepoGateUpdate, RepoGates};
pub use history::{HistoryAdd, HistoryEntry, QueueHistory};
pub use order::{ItemKind, QueueMove, QueueOrder};
pub use tasks::QueueStats;

use crate::queue_scheduler::{
    gate_successor, pick_next, plan_process_admission, sweep_expiries, task_delay_until,
    AdmissionPlan, DelayScope, ExpirySweep, PickContext, PickMode, QueueEntry, TaskDelay,
    TimedPauses,
};

/// Everything the state holds, in a plain form for tests and introspection.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QueueStateSnapshot {
    pub paused: bool,
    /// Epoch ms when the queue pause ends; `None` is a manual pause.
    pub paused_until: Option<f64>,
    pub autopilot_paused: bool,
    pub autopilot_paused_until: Option<f64>,
    /// Configured cooldown minutes for `all`, then `autopilot`.
    pub all_delay_minutes: Option<f64>,
    pub autopilot_delay_minutes: Option<f64>,
    /// When the last task in scope ended, for `all`, then `autopilot`.
    pub all_last_end_at: Option<f64>,
    pub autopilot_last_end_at: Option<f64>,
    pub draining: bool,
    /// In pause order.
    pub paused_repos: Vec<String>,
    /// Conversations of running tasks, in start order.
    pub running_process_ids: Vec<String>,
    /// `(taskId, processId)`: conversations an execution still owns until it
    /// settles, cancellation included.
    pub execution_reservations: Vec<(String, String)>,
}

/// The queue's scheduling state, repository gates, order and history. See
/// the module docs.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TaskQueueState {
    s: QueueStateSnapshot,
    gates: RepoGates,
    order: QueueOrder,
    /// `(repoId, reason)` in `Map` order; the reason is the caller's JSON.
    pause_reasons: Vec<(String, String)>,
}

/// A finite instant, or `None`: a non-finite deadline means a manual pause.
fn finite(until: Option<f64>) -> Option<f64> {
    until.filter(|v| v.is_finite())
}

impl TaskQueueState {
    pub fn new() -> Self {
        Self::default()
    }

    /// A state holding `snapshot`, without gates or queued work.
    pub fn from_snapshot(snapshot: QueueStateSnapshot) -> Self {
        Self { s: snapshot, ..Self::default() }
    }

    /// The scheduling state; the gates have their own accessors.
    pub fn snapshot(&self) -> QueueStateSnapshot {
        self.s.clone()
    }

    /// Replace the scheduling state with `snapshot`; the gates and the
    /// order stay.
    pub fn restore(&mut self, snapshot: QueueStateSnapshot) {
        self.s = snapshot;
    }

    /// Back to a fresh queue's state, gates, order and history included.
    /// The history's cap and the pause reasons stay, as the manager's
    /// `reset()` left them.
    pub fn reset(&mut self) {
        let (keep, max_size) = self.order.history().limits();
        let pause_reasons = std::mem::take(&mut self.pause_reasons);
        *self = Self { pause_reasons, ..Self::default() };
        self.order.history_mut().configure(keep, max_size);
    }

    pub fn gates(&self) -> &RepoGates {
        &self.gates
    }

    pub fn gates_mut(&mut self) -> &mut RepoGates {
        &mut self.gates
    }

    pub fn order(&self) -> &QueueOrder {
        &self.order
    }

    pub fn order_mut(&mut self) -> &mut QueueOrder {
        &mut self.order
    }

    pub fn history(&self) -> &QueueHistory {
        self.order.history()
    }

    pub fn history_mut(&mut self) -> &mut QueueHistory {
        self.order.history_mut()
    }

    // ---- queue-wide pause ----------------------------------------------

    /// Pause, until `until` when finite. Whether anything changed: pausing
    /// again with the same deadline does not.
    pub fn pause(&mut self, until: Option<f64>) -> bool {
        let until = finite(until);
        let changed = !self.s.paused || self.s.paused_until != until;
        self.s.paused = true;
        self.s.paused_until = until;
        changed
    }

    /// Resume. Whether anything changed.
    pub fn resume(&mut self) -> bool {
        let changed = self.s.paused || self.s.paused_until.is_some();
        self.s.paused = false;
        self.s.paused_until = None;
        changed
    }

    pub fn is_paused(&self) -> bool {
        self.s.paused
    }

    pub fn paused_until(&self) -> Option<f64> {
        self.s.paused_until
    }

    // ---- autopilot pause -----------------------------------------------

    /// Pause autopilot work, until `until` when finite. Whether anything
    /// changed.
    pub fn pause_autopilot(&mut self, until: Option<f64>) -> bool {
        let until = finite(until);
        let changed = !self.s.autopilot_paused || self.s.autopilot_paused_until != until;
        self.s.autopilot_paused = true;
        self.s.autopilot_paused_until = until;
        changed
    }

    /// Resume autopilot work. Whether anything changed; the manager clears
    /// queued tasks' admissions when it did.
    pub fn resume_autopilot(&mut self) -> bool {
        let changed = self.s.autopilot_paused || self.s.autopilot_paused_until.is_some();
        self.s.autopilot_paused = false;
        self.s.autopilot_paused_until = None;
        changed
    }

    pub fn is_autopilot_paused(&self) -> bool {
        self.s.autopilot_paused
    }

    pub fn autopilot_paused_until(&self) -> Option<f64> {
        self.s.autopilot_paused_until
    }

    /// Whether a timed pause is in force, so a sweep may have something to do.
    pub fn has_timed_pause(&self) -> bool {
        (self.s.paused && self.s.paused_until.is_some())
            || (self.s.autopilot_paused && self.s.autopilot_paused_until.is_some())
    }

    // ---- cooldowns between tasks -----------------------------------------

    fn delay_minutes_mut(&mut self, scope: DelayScope) -> &mut Option<f64> {
        match scope {
            DelayScope::All => &mut self.s.all_delay_minutes,
            DelayScope::Autopilot => &mut self.s.autopilot_delay_minutes,
        }
    }

    fn last_end_mut(&mut self, scope: DelayScope) -> &mut Option<f64> {
        match scope {
            DelayScope::All => &mut self.s.all_last_end_at,
            DelayScope::Autopilot => &mut self.s.autopilot_last_end_at,
        }
    }

    /// The scope's cooldown and the end of the last task that started it.
    pub fn task_delay(&self, scope: DelayScope) -> TaskDelay {
        match scope {
            DelayScope::All => {
                TaskDelay { minutes: self.s.all_delay_minutes, last_end_at: self.s.all_last_end_at }
            }
            DelayScope::Autopilot => TaskDelay {
                minutes: self.s.autopilot_delay_minutes,
                last_end_at: self.s.autopilot_last_end_at,
            },
        }
    }

    /// Set (`Some`) or turn off (`None`) a scope's cooldown. The caller
    /// validates the range. Whether the setting changed.
    pub fn set_task_delay_minutes(&mut self, scope: DelayScope, minutes: Option<f64>) -> bool {
        let slot = self.delay_minutes_mut(scope);
        let changed = *slot != minutes;
        *slot = minutes;
        changed
    }

    pub fn task_delay_minutes(&self, scope: DelayScope) -> Option<f64> {
        self.task_delay(scope).minutes
    }

    /// Whether a cooldown is configured and a task has ended since, so the
    /// scope may be holding work back (which also needs the queue to say).
    pub fn task_delay_armed(&self, scope: DelayScope) -> bool {
        let delay = self.task_delay(scope);
        delay.minutes.is_some() && delay.last_end_at.is_some()
    }

    /// When the scope's cooldown elapses over `queue`, or `None` when nothing
    /// is held back.
    pub fn task_delay_until(
        &self,
        queue: &[QueueEntry],
        scope: DelayScope,
        now: f64,
    ) -> Option<f64> {
        if !self.task_delay_armed(scope) {
            return None;
        }
        task_delay_until(queue, scope, self.task_delay(scope), now)
    }

    /// Release a pending cooldown so the next task starts now; the setting
    /// stays and applies again after the next task ends. Whether one was
    /// pending.
    pub fn skip_task_delay(&mut self, queue: &[QueueEntry], scope: DelayScope, now: f64) -> bool {
        if self.task_delay_until(queue, scope, now).is_none() {
            return false;
        }
        *self.last_end_mut(scope) = None;
        true
    }

    /// Start the cooldown clocks for a task that ended at `now`, whatever its
    /// outcome. The autopilot clock moves only for exclusive work, which is
    /// what an autopilot cooldown holds.
    pub fn record_task_end(&mut self, now: f64, exclusive: bool) {
        self.s.all_last_end_at = Some(now);
        if exclusive {
            self.s.autopilot_last_end_at = Some(now);
        }
    }

    // ---- drain mode ------------------------------------------------------

    /// Stop accepting tasks. Whether it was not draining already.
    pub fn enter_drain_mode(&mut self) -> bool {
        !std::mem::replace(&mut self.s.draining, true)
    }

    /// Accept tasks again. Whether it was draining.
    pub fn exit_drain_mode(&mut self) -> bool {
        std::mem::replace(&mut self.s.draining, false)
    }

    pub fn is_draining(&self) -> bool {
        self.s.draining
    }

    // ---- paused repositories ---------------------------------------------

    /// Hold a repository's tasks, recording `reason` (JSON) when it was not
    /// paused already. Whether it was not paused already: pausing again
    /// keeps the first reason.
    pub fn pause_repo(&mut self, repo_id: &str, reason: Option<&str>) -> bool {
        if self.is_repo_paused(repo_id) {
            return false;
        }
        self.s.paused_repos.push(repo_id.to_owned());
        if let Some(reason) = reason {
            match self.pause_reasons.iter_mut().find(|(r, _)| r == repo_id) {
                Some((_, slot)) => *slot = reason.to_owned(),
                None => self.pause_reasons.push((repo_id.to_owned(), reason.to_owned())),
            }
        }
        true
    }

    /// Release a repository and drop its pause reason. Whether it was
    /// paused; a reason outliving its pause (after [`Self::reset`]) stays
    /// until the repository is paused and resumed again.
    pub fn resume_repo(&mut self, repo_id: &str) -> bool {
        let before = self.s.paused_repos.len();
        self.s.paused_repos.retain(|r| r != repo_id);
        let changed = self.s.paused_repos.len() != before;
        if changed {
            self.pause_reasons.retain(|(r, _)| r != repo_id);
        }
        changed
    }

    /// Why the repository was paused, as the caller's JSON.
    pub fn pause_reason(&self, repo_id: &str) -> Option<&str> {
        self.pause_reasons.iter().find(|(r, _)| r == repo_id).map(|(_, reason)| reason.as_str())
    }

    /// Every pause reason, in `Map` order: the first is the one `getStats()`
    /// reports.
    pub fn pause_reasons(&self) -> &[(String, String)] {
        &self.pause_reasons
    }

    pub fn is_repo_paused(&self, repo_id: &str) -> bool {
        self.s.paused_repos.iter().any(|r| r == repo_id)
    }

    pub fn paused_repos(&self) -> &[String] {
        &self.s.paused_repos
    }

    // ---- busy conversations ----------------------------------------------

    /// A task of conversation `process_id` started (or was re-activated).
    pub fn task_started(&mut self, process_id: &str) {
        if !self.s.running_process_ids.iter().any(|p| p == process_id) {
            self.s.running_process_ids.push(process_id.to_owned());
        }
    }

    /// A task of conversation `process_id` left the running set. The
    /// conversation is free even if another running task shares it, as
    /// before the port.
    pub fn task_ended(&mut self, process_id: &str) {
        self.s.running_process_ids.retain(|p| p != process_id);
    }

    /// An execution of `task_id` in conversation `process_id` began; it owns
    /// the conversation until [`Self::end_execution`].
    pub fn begin_execution(&mut self, task_id: &str, process_id: &str) {
        let reservations = &mut self.s.execution_reservations;
        match reservations.iter_mut().find(|(t, _)| t == task_id) {
            Some((_, p)) => *p = process_id.to_owned(),
            None => reservations.push((task_id.to_owned(), process_id.to_owned())),
        }
    }

    pub fn end_execution(&mut self, task_id: &str) {
        self.s.execution_reservations.retain(|(t, _)| t != task_id);
    }

    /// Conversations a running task or an unsettled execution owns.
    pub fn busy_process_ids(&self) -> Vec<String> {
        self.s
            .running_process_ids
            .iter()
            .cloned()
            .chain(self.s.execution_reservations.iter().map(|(_, p)| p.clone()))
            .collect()
    }

    // ---- decisions over the state ----------------------------------------

    /// The context a pick reads: this state, its gates, and `now`.
    pub fn pick_context(&self, now: f64) -> PickContext {
        PickContext {
            busy_process_ids: self.busy_process_ids(),
            paused_repos: self.s.paused_repos.clone(),
            repo_gates: self.gates.chains(),
            autopilot_paused: self.s.autopilot_paused,
            all_delay: self.task_delay(DelayScope::All),
            autopilot_delay: self.task_delay(DelayScope::Autopilot),
            now,
        }
    }

    /// The index of the item that runs next; see [`pick_next`].
    pub fn pick_next(&self, queue: &[QueueEntry], mode: PickMode, now: f64) -> Option<usize> {
        pick_next(queue, &self.pick_context(now), mode)
    }

    /// Which timed pauses and freezes expired by `now`. Nothing is applied:
    /// the manager resumes through [`Self::resume`] and
    /// [`Self::resume_autopilot`] so it can emit the events.
    pub fn sweep(&self, queue: &[QueueEntry], now: f64) -> ExpirySweep {
        sweep_expiries(queue, self.timed_pauses(), now)
    }

    fn timed_pauses(&self) -> TimedPauses {
        TimedPauses {
            paused: self.s.paused,
            paused_until: self.s.paused_until,
            autopilot_paused: self.s.autopilot_paused,
            autopilot_paused_until: self.s.autopilot_paused_until,
        }
    }

    // ---- decisions over the stored order ---------------------------------

    /// The index of the queued item that runs next; predecessor statuses
    /// come from the order.
    pub fn pick_queued(&mut self, mode: PickMode, now: f64) -> Option<usize> {
        self.order.resolve_predecessors();
        pick_next(self.order.entries(), &self.pick_context(now), mode)
    }

    /// Which timed pauses and freezes (queue indexes) expired by `now`.
    pub fn sweep_queued(&self, now: f64) -> ExpirySweep {
        sweep_expiries(self.order.entries(), self.timed_pauses(), now)
    }

    /// When the scope's cooldown elapses over the queue, or `None`.
    pub fn queued_task_delay_until(&self, scope: DelayScope, now: f64) -> Option<f64> {
        self.task_delay_until(self.order.entries(), scope, now)
    }

    /// Release the scope's pending cooldown over the queue. Whether one was
    /// pending.
    pub fn skip_queued_task_delay(&mut self, scope: DelayScope, now: f64) -> bool {
        if self.queued_task_delay_until(scope, now).is_none() {
            return false;
        }
        *self.last_end_mut(scope) = None;
        true
    }

    /// The dependency links for the task `task_id` joining conversation `process_id`
    /// (heads are queue indexes), read from the queue and the running set.
    pub fn plan_queued_admission(
        &self,
        process_id: &str,
        has_predecessor_key: bool,
        before_queued: bool,
        task_id: &str,
    ) -> AdmissionPlan {
        plan_process_admission(
            self.order.entries(),
            &self.order.running_entries(),
            process_id,
            has_predecessor_key,
            before_queued,
            task_id,
        )
    }

    /// The queue index of the task whose chain takes `repo_id`'s released
    /// gate.
    pub fn queued_gate_successor(&self, repo_id: &str, released_chain: &str) -> Option<usize> {
        gate_successor(self.order.entries(), repo_id, released_chain)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pause_reports_changes_and_drops_non_finite_deadlines() {
        let mut s = TaskQueueState::new();
        assert!(s.pause(Some(f64::INFINITY)));
        assert_eq!(s.paused_until(), None);
        assert!(!s.pause(None));
        assert!(s.pause(Some(5.0)));
        assert!(!s.pause(Some(5.0)));
        assert!(s.has_timed_pause());
        assert!(s.resume());
        assert!(!s.resume());
    }

    #[test]
    fn collections_keep_javascript_insertion_order() {
        let mut s = TaskQueueState::new();
        assert!(s.pause_repo("b", None));
        assert!(s.pause_repo("a", None));
        assert!(!s.pause_repo("b", None));
        assert!(s.resume_repo("b"));
        assert!(s.pause_repo("b", None));
        assert_eq!(s.paused_repos(), ["a", "b"]);
        s.begin_execution("t1", "p1");
        s.begin_execution("t2", "p2");
        s.begin_execution("t1", "p3");
        s.task_started("p0");
        s.task_started("p0");
        assert_eq!(s.busy_process_ids(), ["p0", "p3", "p2"]);
        s.task_ended("p0");
        s.end_execution("t1");
        assert_eq!(s.busy_process_ids(), ["p2"]);
    }

    #[test]
    fn skip_releases_only_a_pending_cooldown() {
        let queued = [QueueEntry { id: "a".into(), exclusive: Some(false), ..Default::default() }];
        let mut s = TaskQueueState::new();
        assert!(s.set_task_delay_minutes(DelayScope::Autopilot, Some(1.0)));
        assert!(!s.set_task_delay_minutes(DelayScope::Autopilot, Some(1.0)));
        s.record_task_end(0.0, true);
        // Nothing exclusive is queued, so nothing is held.
        assert!(!s.skip_task_delay(&queued, DelayScope::Autopilot, 10.0));
        assert!(s.set_task_delay_minutes(DelayScope::All, Some(1.0)));
        assert_eq!(s.task_delay_until(&queued, DelayScope::All, 10.0), Some(60_000.0));
        assert!(s.skip_task_delay(&queued, DelayScope::All, 10.0));
        assert_eq!(s.task_delay_minutes(DelayScope::All), Some(1.0));
        assert!(!s.task_delay_armed(DelayScope::All));
    }

    #[test]
    fn drain_and_reset() {
        let mut s = TaskQueueState::new();
        assert!(s.enter_drain_mode());
        assert!(!s.enter_drain_mode());
        assert!(s.exit_drain_mode());
        assert!(!s.exit_drain_mode());
        s.pause_autopilot(Some(1.0));
        s.gates_mut().activate("r", "c", "t");
        s.reset();
        assert_eq!(s, TaskQueueState::new());
    }

    #[test]
    fn pause_reasons_keep_the_first_and_survive_reset() {
        let mut s = TaskQueueState::new();
        s.history_mut().configure(true, 2.0);
        assert!(s.pause_repo("r1", Some("1")));
        assert!(!s.pause_repo("r1", Some("ignored")));
        assert!(s.pause_repo("r2", Some("2")));
        assert_eq!(s.pause_reason("r1"), Some("1"));
        s.history_mut().add("t", None);
        s.reset();
        assert!(s.paused_repos().is_empty());
        assert!(s.history().is_empty());
        assert_eq!(s.history().limits(), (true, 2.0));
        assert_eq!(s.pause_reasons().len(), 2);
        // Not paused, so nothing is resumed and the reason stays.
        assert!(!s.resume_repo("r1"));
        assert!(s.pause_repo("r1", None));
        assert!(s.resume_repo("r1"));
        assert_eq!(s.pause_reasons(), [("r2".to_owned(), "2".to_owned())]);
    }
}
