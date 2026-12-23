//! How a task moves between the queue, the running set and the history, and
//! what the queue reports about itself.
//!
//! forge's `TaskQueueManager` keeps the task objects and sets their fields
//! (status, timestamps, result, error); each transition here does the
//! bookkeeping that goes with the move in one call: the order, the running
//! set, the busy conversations, the history and the cooldown clocks. It also
//! picks the queued successors a cancelled task's dependants are relinked
//! from, rolls a failed admission back, and assembles `getStats()`. Pinned
//! to the TypeScript it replaced by `tests/fixtures/queue_taskstore/golden.json`.

use super::history::HistoryAdd;
use super::TaskQueueState;
use crate::queue_scheduler::{DelayScope, QueueEntry};
use crate::storage_snapshot::json::number_to_string;

/// `getStats()`, before the pause reason is parsed: counts, pauses, delays.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QueueStats {
    pub queued: usize,
    pub running: usize,
    pub completed: usize,
    pub failed: usize,
    pub cancelled: usize,
    pub total: usize,
    pub paused: bool,
    pub paused_until: Option<f64>,
    pub draining: bool,
    pub paused_repos: Vec<String>,
    pub autopilot_paused: bool,
    pub autopilot_paused_until: Option<f64>,
    /// The `all` cooldown when one is set, with when it elapses (if it
    /// holds anything back at `now`).
    pub task_delay: Option<(f64, Option<f64>)>,
    pub autopilot_task_delay: Option<(f64, Option<f64>)>,
    /// The first pause reason, as the caller's JSON.
    pub pause_reason: Option<String>,
}

const RUNNING: &str = "running";
const QUEUED: &str = "queued";

impl TaskQueueState {
    /// Whether `enqueue` may admit another task: not while draining, nor
    /// when a positive `max_queue_size` is reached by the queued tasks
    /// (markers aside). `Err` is the message the manager throws. Pinned by
    /// `tests/fixtures/queue_edits/golden.json`.
    pub fn check_admission(&self, max_queue_size: f64) -> Result<(), String> {
        if self.is_draining() {
            return Err("Queue is draining — no new tasks accepted".to_owned());
        }
        if max_queue_size > 0.0 && self.order.task_count() as f64 >= max_queue_size {
            return Err(format!("Queue is full (max size: {})", number_to_string(max_queue_size)));
        }
        Ok(())
    }

    /// Whether nothing is queued (markers aside) or running.
    pub fn is_idle(&self) -> bool {
        self.order.task_count() == 0 && self.order.running().is_empty()
    }

    /// A conversation's task joined the running set.
    fn run(&mut self, entry: QueueEntry) {
        let process_id = entry.process_id.clone();
        self.order.set_running(entry, Some(RUNNING.to_owned()));
        if let Some(process_id) = process_id.as_deref() {
            self.task_started(process_id);
        }
    }

    /// A running task left the running set: its conversation is free.
    fn stop(&mut self, id: &str, process_id: Option<&str>) {
        self.order.delete_running(id);
        if let Some(process_id) = process_id.filter(|p| !p.is_empty()) {
            self.task_ended(process_id);
        }
    }

    /// The queued item with `key` starts running with `entry` (its current
    /// fields): `markStarted`, and `reActivate` of a queued task. Whether it
    /// was queued.
    pub fn start_queued(&mut self, key: u32, entry: QueueEntry) -> bool {
        if !self.order.remove(key) {
            return false;
        }
        self.run(entry);
        true
    }

    /// The history entry with `key` runs again with `entry`: `reActivate`.
    /// Whether it was in the history.
    pub fn start_from_history(&mut self, key: u32, entry: QueueEntry) -> bool {
        if !self.order.history_mut().remove(key) {
            return false;
        }
        self.run(entry);
        true
    }

    /// Running task `id`, of conversation `process_id` (the task's current
    /// one), ended at `now` with `status`: it goes to the history and starts
    /// the cooldown clocks (the autopilot one only for `exclusive` work).
    /// The history entry, `None` when history is off.
    pub fn finish_running(
        &mut self,
        id: &str,
        process_id: Option<&str>,
        status: &str,
        now: f64,
        exclusive: bool,
    ) -> Option<HistoryAdd> {
        self.stop(id, process_id);
        let added = self.order.history_mut().add(id, Some(status.to_owned()));
        self.record_task_end(now, exclusive);
        added
    }

    /// Running task `id` goes back to the queue in priority order with
    /// `entry` (`markRetry`). The new queue key.
    pub fn requeue_running(
        &mut self,
        id: &str,
        process_id: Option<&str>,
        entry: QueueEntry,
    ) -> u32 {
        self.stop(id, process_id);
        self.order.insert(entry, Some(QUEUED.to_owned()), false)
    }

    /// The history entry with `key` is queued again with `entry`, routed as
    /// an admission (`requeueFromHistory`). The new queue key, `None` when
    /// it was not in the history.
    pub fn requeue_from_history(&mut self, key: u32, entry: QueueEntry) -> Option<u32> {
        if !self.order.history_mut().remove(key) {
            return None;
        }
        Some(self.order.insert(entry, Some(QUEUED.to_owned()), true))
    }

    /// The queued item with `key` (task `id`) goes to the history with
    /// `status` without running (`returnToHistory`). `None` when it was not
    /// queued or history is off.
    pub fn finish_queued(&mut self, key: u32, id: &str, status: &str) -> Option<HistoryAdd> {
        if !self.order.remove(key) {
            return None;
        }
        self.order.history_mut().add(id, Some(status.to_owned()))
    }

    /// The keys of queued tasks that wait for task `id`, in queue order: a
    /// cancelled task's dependants, relinked to its own predecessor.
    pub fn queued_successors(&self, id: &str) -> Vec<u32> {
        let order = &self.order;
        let entries = order.entries().iter().enumerate();
        entries
            .filter(|(_, e)| !e.marker && e.predecessor_id.as_deref() == Some(id))
            .filter_map(|(index, _)| order.key_at(index))
            .collect()
    }

    /// Undo an admission whose `added` event failed: the queued item with
    /// `key` leaves (when it is still queued), and the gate of `repo_id` goes when the admission of
    /// `task_id` opened it (there was none before, `had_gate` false, and it
    /// names that task). Whether the gate was released.
    pub fn rollback_admission(
        &mut self,
        key: Option<u32>,
        repo_id: Option<&str>,
        task_id: &str,
        had_gate: bool,
    ) -> bool {
        if let Some(key) = key {
            self.order.remove(key);
        }
        let Some(repo_id) = repo_id.filter(|_| !had_gate) else {
            return false;
        };
        let opened = self.gates.get(repo_id).is_some_and(|gate| gate.implement_task_id == task_id);
        if opened {
            self.gates.release(repo_id, None);
        }
        opened
    }

    /// What `getStats()` reports at `now`; the caller sweeps expiries first.
    pub fn stats(&self, now: f64) -> QueueStats {
        let history = self.order.history();
        let queued = self.order.task_count();
        let running = self.order.running().len();
        let delay = |scope| {
            self.task_delay_minutes(scope)
                .map(|minutes| (minutes, self.queued_task_delay_until(scope, now)))
        };
        QueueStats {
            queued,
            running,
            completed: history.count(Some("completed")),
            failed: history.count(Some("failed")),
            cancelled: history.count(Some("cancelled")),
            total: queued + running + history.count(None),
            paused: self.s.paused,
            paused_until: self.s.paused_until,
            draining: self.s.draining,
            paused_repos: self.s.paused_repos.clone(),
            autopilot_paused: self.s.autopilot_paused,
            autopilot_paused_until: self.s.autopilot_paused_until,
            task_delay: delay(DelayScope::All),
            autopilot_task_delay: delay(DelayScope::Autopilot),
            pause_reason: self.pause_reasons.first().map(|(_, reason)| reason.clone()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(id: &str) -> QueueEntry {
        QueueEntry { id: id.to_owned(), ..QueueEntry::default() }
    }

    fn linked(id: &str, predecessor: &str) -> QueueEntry {
        QueueEntry { predecessor_id: Some(predecessor.to_owned()), ..task(id) }
    }

    #[test]
    fn a_task_runs_finishes_and_frees_its_conversation() {
        let mut state = TaskQueueState::new();
        let key = state.order_mut().push(task("a"), Some(QUEUED.to_owned()));
        let running = QueueEntry { process_id: Some("p".to_owned()), ..task("a") };
        assert!(state.start_queued(key, running));
        assert!(!state.start_queued(key, task("a")));
        assert_eq!(state.busy_process_ids(), ["p"]);
        assert!(!state.is_idle());
        let added = state.finish_running("a", Some("p"), "completed", 5.0, true).unwrap();
        assert_eq!(added.trimmed, Vec::<u32>::new());
        assert!(state.busy_process_ids().is_empty());
        assert!(state.is_idle());
        assert_eq!(state.snapshot().autopilot_last_end_at, Some(5.0));
        let stats = state.stats(5.0);
        assert_eq!((stats.completed, stats.total), (1, 1));
    }

    #[test]
    fn successors_are_queued_tasks_waiting_for_the_id() {
        let mut state = TaskQueueState::new();
        let o = state.order_mut();
        o.push(linked("b", "a"), None);
        o.push(QueueEntry { marker: true, ..linked("m", "a") }, None);
        let c = o.push(linked("c", "a"), None);
        o.push(linked("d", "b"), None);
        let keys = state.queued_successors("a");
        assert_eq!(keys.len(), 2);
        assert_eq!(keys[1], c);
    }

    #[test]
    fn a_rollback_releases_only_the_gate_its_admission_opened() {
        let mut state = TaskQueueState::new();
        let key = state.order_mut().push(task("g"), None);
        state.gates_mut().activate("r", "ch", "g");
        assert!(!state.rollback_admission(Some(key), Some("r"), "g", true));
        assert!(state.gates().get("r").is_some());
        assert!(!state.rollback_admission(Some(key), Some("r"), "other", false));
        assert!(state.rollback_admission(Some(key), Some("r"), "g", false));
        assert!(state.gates().get("r").is_none());
        assert_eq!(state.order().len(), 0);
    }

    #[test]
    fn admission_stops_while_draining_or_at_the_cap() {
        let mut state = TaskQueueState::new();
        assert_eq!(state.check_admission(1.0), Ok(()));
        state.order_mut().push(QueueEntry { marker: true, ..task("m") }, None);
        assert_eq!(state.check_admission(1.0), Ok(()));
        state.order_mut().push(task("a"), Some(QUEUED.to_owned()));
        assert_eq!(state.check_admission(1.5), Ok(()));
        assert_eq!(state.check_admission(1.0), Err("Queue is full (max size: 1)".to_owned()));
        assert_eq!(state.check_admission(0.0), Ok(()));
        assert_eq!(state.check_admission(f64::NAN), Ok(()));
        state.enter_drain_mode();
        assert_eq!(
            state.check_admission(0.0),
            Err("Queue is draining — no new tasks accepted".to_owned())
        );
    }
}
