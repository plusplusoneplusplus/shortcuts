//! The queue in the database: `queue_tasks` and `queue_repo_state`, through
//! [`QueuePersistence`], which says what each change stores.

use super::{Change, TaskQueue};
use crate::queue_scheduler::DelayScope;
use crate::queue_state::RepoGate;
use crate::ralph::json::Js;
use crate::sqlite::{Error, Result, Value};
use crate::store::queue::QueueControlState;
use crate::store::queue_persistence::{ChangeSnapshot, QueuePersistence, RepoControlRestore};

impl TaskQueue {
    /// Store the noted changes, all or none, as the queue of `repo_id` at
    /// `root_path`. The changes, now to be announced. After an error they
    /// stay noted, for the next save.
    pub fn save(
        &mut self,
        store: &mut QueuePersistence,
        repo_id: &str,
        root_path: &str,
    ) -> Result<Vec<Change>> {
        let mut changes = self.take_changes();
        if changes.is_empty() {
            return Ok(changes);
        }
        let kept = changes.len();
        let noted = |kind: &str| changes.iter().any(|change| change.kind == kind);
        let cleared = noted("cleared");
        // Resuming autopilot takes back what was admitted.
        let items_changed = cleared || noted("autopilot-resumed");
        if cleared {
            // It deletes all rows; what is still there gets its own back.
            let running = self.running().cloned().map(Some);
            changes.extend(running.map(|item| Change { kind: "updated", item }));
        }
        if items_changed {
            changes.push(Change { kind: "reordered", item: None });
        }
        let stored = self.store_changes(store, repo_id, root_path, &changes);
        changes.truncate(kept);
        match stored {
            Ok(()) => Ok(changes),
            Err(error) => {
                self.changes = changes;
                Err(error)
            }
        }
    }

    /// Whether there are changes no save has stored yet.
    pub fn is_saved(&self) -> bool {
        self.changes.is_empty()
    }

    fn store_changes(
        &self,
        store: &mut QueuePersistence,
        repo_id: &str,
        root_path: &str,
        changes: &[Change],
    ) -> Result<()> {
        if store.repo_path(repo_id) != Some(root_path) {
            store.repo_path_changed(repo_id, root_path)?;
        }
        let snapshot = self.snapshot(repo_id);
        let database = store.database().clone();
        database.transaction(|| {
            changes.iter().try_for_each(|change| {
                store.handle_change(repo_id, root_path, &change.to_event().to_json(), &snapshot)
            })
        })
    }

    /// Put back what the repository's stored state holds: pauses, cooldowns
    /// and the gate. No change is noted.
    pub fn restore_control(&mut self, plan: &RepoControlRestore) -> Result<()> {
        if plan.pause_repo {
            self.state.pause_repo(&plan.repo_id, plan.pause_reason_json.as_deref());
        }
        if plan.queue_pause_active {
            self.state.pause(plan.queue_paused_until);
        }
        if plan.autopilot_pause_active {
            self.state.pause_autopilot(plan.autopilot_paused_until);
        }
        for (scope, minutes) in [
            (DelayScope::All, plan.task_delay_minutes),
            (DelayScope::Autopilot, plan.autopilot_task_delay_minutes),
        ] {
            if minutes.is_some() {
                self.state.set_task_delay_minutes(scope, minutes);
            }
        }
        if let Some(gate) = &plan.pr_gate_json {
            let gate =
                Js::parse(gate).as_ref().and_then(RepoGate::from_record).ok_or_else(|| {
                    Error::InvalidArgument(format!(
                        "the stored gate of {} is not one",
                        plan.repo_id
                    ))
                })?;
            self.restore_gate(&plan.repo_id, gate);
        }
        Ok(())
    }

    fn snapshot(&self, repo_id: &str) -> ChangeSnapshot {
        let state = &self.state;
        let number = |number: Option<f64>| number.map_or(Value::Null, Value::Real);
        ChangeSnapshot {
            has_manager: true,
            items_json: Js::Arr(self.items().cloned().collect()).stringify(),
            control: Some(QueueControlState {
                queue_paused: state.is_paused(),
                queue_paused_until: number(state.paused_until()),
                autopilot_paused: state.is_autopilot_paused(),
                autopilot_paused_until: number(state.autopilot_paused_until()),
                task_delay_minutes: number(state.task_delay_minutes(DelayScope::All)),
                autopilot_task_delay_minutes: number(
                    state.task_delay_minutes(DelayScope::Autopilot),
                ),
            }),
            gate_json: state.gates().get(repo_id).and_then(|gate| gate.to_record().stringify()),
            repo_paused: state.is_repo_paused(repo_id),
            pause_reason_json: state.pause_reason(repo_id).map(str::to_owned),
        }
    }
}

impl Change {
    /// The change as [`QueuePersistence::handle_change`] reads it.
    fn to_event(&self) -> Js {
        let mut event = Js::obj(vec![("type", Js::str(self.kind))]);
        if let Some(item) = &self.item {
            event.set("taskId", item.prop("id"));
            if !super::is_marker(item) {
                event.set("task", item.clone());
            }
        }
        event
    }
}
