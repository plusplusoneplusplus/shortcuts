//! A repository's task queue with the tasks in it: queued tasks and pause
//! markers, the running set and the history, as records.
//!
//! The rules (order, pauses, cooldowns, gates, limits) are
//! [`TaskQueueState`]'s. This keeps each task's record in step with them and
//! notes every change, in the order it happened, for the owner to store and
//! announce ([`TaskQueue::take_changes`]). It is forge's `TaskQueueManager`
//! for a queue one owner holds: nobody else has a reference to a task, so a
//! caller changes one with [`TaskQueue::update`]. Pinned to that class by
//! `tests/fixtures/task_queue/golden.json`.
//!
//! Nothing here reads the clock, makes an id or does IO: `now` (epoch ms) and
//! new ids come from the caller. [`TaskQueue::save`] (`saved.rs`) writes the
//! noted changes to the database, and keeps them for the next save when it
//! fails. [`TaskQueue::apply`] (`wire.rs`) runs an operation named as the
//! manager's method.

mod saved;
mod wire;

pub use wire::default_is_exclusive;

use crate::forge_queue::{check_task_delay_minutes, freeze_until};
use crate::queue_scheduler::{DelayScope, PickMode, QueueEntry};
use crate::queue_state::{
    HistoryAdd, ItemKind, QueueStats, RepoGate, RepoGateUpdate, TaskQueueState,
};
use crate::ralph::json::Js;
use std::collections::HashMap;

/// Whether a task is exclusive (write) work.
pub type IsExclusive = Box<dyn Fn(&Js) -> bool + Send + Sync>;
/// The repository a task's payload names, ahead of the task's own `repoId`.
pub type RepoOf = Box<dyn Fn(&Js) -> Option<String> + Send + Sync>;

pub struct Options {
    /// Most queued tasks; 0 is no cap.
    pub max_queue_size: f64,
    pub keep_history: bool,
    pub max_history_size: f64,
    pub is_exclusive: Option<IsExclusive>,
    pub repo_of: Option<RepoOf>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            max_queue_size: 0.0,
            keep_history: true,
            max_history_size: 100.0,
            is_exclusive: None,
            repo_of: None,
        }
    }
}

/// One change of the queue, with forge's `QueueChangeType` name.
#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    pub kind: &'static str,
    /// The task or marker it is about, as it is after the change.
    pub item: Option<Js>,
}

/// How a running task ended.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    /// With its result; `Js::Undef` for none.
    Completed(Js),
    Failed(String),
    Cancelled,
}

impl Outcome {
    fn status(&self) -> &'static str {
        match self {
            Outcome::Completed(_) => "completed",
            Outcome::Failed(_) => "failed",
            Outcome::Cancelled => "cancelled",
        }
    }
}

#[derive(Default)]
pub struct TaskQueue {
    options: Options,
    state: TaskQueueState,
    /// Queued tasks and pause markers, by their key in the state's order.
    items: HashMap<u32, Js>,
    /// Running tasks by id, in start order.
    running: Vec<(String, Js)>,
    /// Finished tasks, by their key in the state's history.
    history: HashMap<u32, Js>,
    changes: Vec<Change>,
}

fn text(record: &Js, key: &str) -> Option<String> {
    match record.get(key) {
        Some(Js::Str(text)) => Some(text.clone()),
        _ => None,
    }
}

fn filled(record: &Js, key: &str) -> Option<String> {
    text(record, key).filter(|text| !text.is_empty())
}

fn number(record: &Js, key: &str) -> Option<f64> {
    match record.get(key) {
        Some(Js::Num(number)) => Some(*number),
        _ => None,
    }
}

fn is_marker(item: &Js) -> bool {
    text(item, "kind").as_deref() == Some("pause-marker")
}

fn id_of(item: &Js) -> String {
    text(item, "id").unwrap_or_default()
}

/// `processId ?? payload.processId ?? queue_<id>` of a chat task: the
/// conversation it runs in.
fn owner_process(task: &Js) -> Option<String> {
    let own = task.prop("processId");
    let own = if own.is_nullish() { task.prop("payload").prop("processId") } else { own };
    match own {
        Js::Str(own) => Some(own),
        Js::Undef | Js::Null if text(task, "type").as_deref() == Some("chat") => {
            Some(format!("queue_{}", id_of(task)))
        }
        _ => None,
    }
}

fn set_config(task: &mut Js, key: &str, value: Option<&str>) {
    let mut config = Js::Obj(task.prop("config").spread_entries());
    match value {
        Some(value) => config.set(key, Js::str(value)),
        None => config.remove(key),
    }
    task.set("config", config);
}

impl TaskQueue {
    pub fn new(options: Options) -> Self {
        let mut state = TaskQueueState::new();
        state.history_mut().configure(options.keep_history, options.max_history_size);
        Self { options, state, ..Default::default() }
    }

    /// The changes since the last call, oldest first.
    pub fn take_changes(&mut self) -> Vec<Change> {
        std::mem::take(&mut self.changes)
    }

    // ---- reads -----------------------------------------------------------

    /// Pauses, cooldowns, gates and drain mode. Timed ones that ended are
    /// still set until [`Self::sweep`].
    pub fn state(&self) -> &TaskQueueState {
        &self.state
    }

    /// Queued tasks and pause markers, in order.
    pub fn items(&self) -> impl Iterator<Item = &Js> {
        self.state.order().keys().into_iter().filter_map(|key| self.items.get(&key))
    }

    /// Running tasks, in start order.
    pub fn running(&self) -> impl Iterator<Item = &Js> {
        self.running.iter().map(|(_, task)| task)
    }

    /// Finished tasks with `status` (all for `None`), newest first.
    pub fn history(&self, status: Option<&str>) -> impl Iterator<Item = &Js> {
        let keys = self.state.history().keys(status);
        keys.into_iter().filter_map(|key| self.history.get(&key))
    }

    /// A task by id: queued first, then running, then the newest finished.
    pub fn task(&self, id: &str) -> Option<&Js> {
        if let Some(key) = self.queued_key(id) {
            return self.items.get(&key);
        }
        if let Some((_, task)) = self.running.iter().find(|(running, _)| running == id) {
            return Some(task);
        }
        self.history.get(&self.state.history().find(id)?)
    }

    pub fn stats(&mut self, now: f64) -> QueueStats {
        self.sweep(now);
        self.state.stats(now)
    }

    // ---- admission and picking -------------------------------------------

    /// Queue a new task: `input` with its `id`, as `CreateTaskInput`.
    /// `before_queued`: ahead of the queued tasks of its conversation, which
    /// then wait for it. `Err` is why the queue takes no task now.
    pub fn enqueue(&mut self, input: Js, before_queued: bool, now: f64) -> Result<(), String> {
        self.state.check_admission(self.options.max_queue_size)?;
        let mut task = input;
        if task.prop("config").is_nullish() {
            task.set("config", Js::obj(vec![]));
        }
        task.set("status", Js::str("queued"));
        task.set("createdAt", Js::Num(now));
        task.set("retryCount", Js::Num(0.0));
        let id = id_of(&task);
        // Links keep admission order when priority or a move changes places.
        let linked = task.prop("config").get("processPredecessorId").is_some();
        let process = filled(&task, "processId").filter(|_| before_queued || !linked);
        if let Some(process) = process {
            self.sweep(now);
            let plan = self.state.plan_queued_admission(&process, linked, before_queued, &id);
            if plan.set_predecessor {
                set_config(&mut task, "processPredecessorId", plan.predecessor_id.as_deref());
            }
            let order = self.state.order();
            let heads: Vec<u32> = plan.heads.iter().filter_map(|at| order.key_at(*at)).collect();
            for key in heads {
                self.edit_queued(key, |head| set_config(head, "processPredecessorId", Some(&id)));
            }
        }
        self.insert(task.clone(), true);
        self.activate_gate(&task);
        self.note("added", Some(task));
        Ok(())
    }

    /// Put stored items back in their order, at startup. No change is noted.
    pub fn restore(&mut self, items: Vec<Js>) {
        for mut item in items {
            if !is_marker(&item) {
                item.set("status", Js::str("queued"));
            }
            let status = text(&item, "status");
            let entry = self.entry(&item);
            let key = self.state.order_mut().push(entry, status);
            self.items.insert(key, item);
        }
    }

    /// The task or marker that runs next, if any may start now.
    pub fn peek(&mut self, now: f64) -> Option<&Js> {
        self.sweep(now);
        let at = self.state.pick_queued(PickMode::Peek, now)?;
        self.items.get(&self.state.order().key_at(at)?)
    }

    /// Take the next task or marker out of the queue.
    pub fn dequeue(&mut self, now: f64) -> Option<Js> {
        self.sweep(now);
        let at = self.state.pick_queued(PickMode::Dequeue, now)?;
        let item = self.take_queued(self.state.order().key_at(at)?)?;
        if is_marker(&item) {
            self.note("pause-marker-removed", Some(item.clone()));
        }
        Some(item)
    }

    /// Hold the task's conversation until [`Self::end_execution`], also after
    /// it was cancelled.
    pub fn begin_execution(&mut self, task: &Js) {
        if let Some(process) = owner_process(task) {
            self.state.begin_execution(&id_of(task), &process);
        }
    }

    pub fn end_execution(&mut self, id: &str) {
        self.state.end_execution(id);
    }

    // ---- a task's moves --------------------------------------------------

    /// Assign `updates` to a task wherever it is; an `Undef` value removes the
    /// field. Whether there is such a task.
    pub fn update(&mut self, id: &str, updates: &[(String, Js)]) -> bool {
        let task = self.assign(id, updates);
        let found = task.is_some();
        if found {
            self.note("updated", task);
        }
        found
    }

    /// [`Self::update`] for what a run learned about its own task (its
    /// conversation, provider and model). No change is noted: it is stored
    /// with the task's next one.
    pub fn amend(&mut self, id: &str, updates: &[(String, Js)]) -> bool {
        self.assign(id, updates).is_some()
    }

    fn assign(&mut self, id: &str, updates: &[(String, Js)]) -> Option<Js> {
        let assign = |task: &mut Js| {
            for (key, value) in updates {
                match value {
                    Js::Undef => task.remove(key),
                    value => task.set(key, value.clone()),
                }
            }
        };
        if let Some(key) = self.queued_key(id) {
            let priority =
                updates.iter().any(|(key, value)| key == "priority" && *value != Js::Undef);
            if priority {
                let mut task = self.take_queued(key)?;
                assign(&mut task);
                self.insert(task.clone(), false);
                Some(task)
            } else {
                self.edit_queued(key, assign)
            }
        } else if let Some(at) = self.running_at(id) {
            assign(&mut self.running[at].1);
            let task = self.running[at].1.clone();
            let entry = self.entry(&task);
            self.state.order_mut().set_running(entry, text(&task, "status"));
            Some(task)
        } else {
            let key = self.state.history().find(id)?;
            let task = self.history.get_mut(&key)?;
            assign(task);
            let task = task.clone();
            let status = text(&task, "status");
            self.state.history_mut().sync(key, &id_of(&task), status);
            Some(task)
        }
    }

    /// Drop a queued task. Whether it was queued.
    pub fn remove(&mut self, id: &str) -> bool {
        let Some(task) = self.queued_key(id).and_then(|key| self.take_queued(key)) else {
            return false;
        };
        self.note("removed", Some(task));
        true
    }

    /// Cancel a queued or running task. A queued one's successors wait for
    /// what it waited for. False for a running task that can't be cancelled.
    pub fn cancel(&mut self, id: &str, now: f64) -> bool {
        if let Some(mut task) = self.queued_key(id).and_then(|key| self.take_queued(key)) {
            self.sweep(now);
            let predecessor = text(&task.prop("config"), "processPredecessorId");
            for key in self.state.queued_successors(&id_of(&task)) {
                let successor = self.edit_queued(key, |successor| {
                    set_config(successor, "processPredecessorId", predecessor.as_deref());
                });
                self.note("updated", successor);
            }
            self.cancelled(&mut task, now);
            self.note("removed", Some(task));
            return true;
        }
        let Some(at) = self.running_at(id) else { return false };
        if self.running[at].1.prop("config").get("cancelRunning") == Some(&Js::Bool(false)) {
            return false;
        }
        self.finish(id, Outcome::Cancelled, now).is_some()
    }

    /// A queued task starts running. The task, if it was queued.
    pub fn start(&mut self, id: &str, now: f64) -> Option<Js> {
        let key = self.queued_key(id)?;
        let mut task = self.items.remove(&key)?;
        task.set("status", Js::str("running"));
        task.set("startedAt", Js::Num(now));
        let entry = self.entry(&task);
        self.state.start_queued(key, entry);
        self.run(id, task.clone());
        self.note("updated", Some(task.clone()));
        Some(task)
    }

    /// A running task ends and goes to the history. The task, if it ran.
    pub fn finish(&mut self, id: &str, outcome: Outcome, now: f64) -> Option<Js> {
        let mut task = self.running.remove(self.running_at(id)?).1;
        let status = outcome.status();
        task.set("status", Js::str(status));
        task.set("completedAt", Js::Num(now));
        match outcome {
            Outcome::Completed(Js::Undef) => task.remove("result"),
            Outcome::Completed(result) => task.set("result", result),
            Outcome::Failed(error) => task.set("error", Js::Str(error)),
            Outcome::Cancelled => {}
        }
        let exclusive = self.options.is_exclusive.as_ref().is_some_and(|is| is(&task));
        let process = filled(&task, "processId");
        let id = id_of(&task);
        let added = self.state.finish_running(&id, process.as_deref(), status, now, exclusive);
        self.keep(added, task.clone());
        self.note("updated", Some(task.clone()));
        Some(task)
    }

    /// Fail every running task; how many there were.
    pub fn fail_running(&mut self, error: &str, now: f64) -> usize {
        let ids: Vec<String> = self.running.iter().map(|(id, _)| id.clone()).collect();
        for id in &ids {
            self.finish(id, Outcome::Failed(error.to_owned()), now);
        }
        ids.len()
    }

    /// Count a retry of a running task and, with `requeue`, queue it again.
    pub fn retry(&mut self, id: &str, requeue: bool) -> Option<Js> {
        let at = self.running_at(id)?;
        let task = &mut self.running[at].1;
        let count = number(task, "retryCount").filter(|count| !count.is_nan()).unwrap_or(0.0);
        task.set("retryCount", Js::Num(count + 1.0));
        if !requeue {
            return Some(task.clone());
        }
        let mut task = self.running.remove(at).1;
        task.set("status", Js::str("queued"));
        task.remove("startedAt");
        let entry = self.entry(&task);
        let process = filled(&task, "processId");
        let key = self.state.requeue_running(id, process.as_deref(), entry);
        self.items.insert(key, task.clone());
        self.note("reordered", Some(task.clone()));
        Some(task)
    }

    /// Queue a finished task again, as when a follow-up waits for its chat.
    pub fn requeue_finished(&mut self, id: &str) -> bool {
        let Some((key, mut task)) = self.take_finished(id) else { return false };
        task.set("status", Js::str("queued"));
        for field in ["startedAt", "completedAt", "result", "error"] {
            task.remove(field);
        }
        let entry = self.entry(&task);
        if let Some(key) = self.state.requeue_from_history(key, entry) {
            self.items.insert(key, task.clone());
        }
        self.note("updated", Some(task));
        true
    }

    /// The reverse of [`Self::requeue_finished`]: a queued task counts as
    /// completed.
    pub fn return_finished(&mut self, id: &str, now: f64) -> bool {
        let Some(key) = self.queued_key(id) else { return false };
        let Some(mut task) = self.items.remove(&key) else { return false };
        task.set("status", Js::str("completed"));
        task.set("completedAt", Js::Num(now));
        let added = self.state.finish_queued(key, &id_of(&task), "completed");
        self.keep(added, task.clone());
        self.note("updated", Some(task));
        true
    }

    /// Run a finished (or requeued) task again, for a follow-up in its chat.
    pub fn reactivate(&mut self, id: &str, now: f64) -> bool {
        let Some((key, mut task)) = self.take_finished(id) else {
            return self.start(id, now).is_some();
        };
        task.set("status", Js::str("running"));
        task.set("startedAt", Js::Num(now));
        for field in ["completedAt", "result", "error"] {
            task.remove(field);
        }
        let entry = self.entry(&task);
        self.state.start_from_history(key, entry);
        self.run(id, task.clone());
        self.note("updated", Some(task));
        true
    }

    // ---- freeze, admission, markers, moves --------------------------------

    /// Hold a queued task, for `hours` or until it is thawed. Whether it was
    /// queued; `Err` for hours out of range.
    pub fn freeze(&mut self, id: &str, hours: Option<f64>, now: f64) -> Result<bool, String> {
        let until = freeze_until(hours, now)?;
        let Some(key) = self.queued_key(id) else { return Ok(false) };
        let task = self.edit_queued(key, |task| {
            task.set("frozen", Js::Bool(true));
            match until {
                Some(until) => task.set("frozenUntil", Js::Num(until)),
                None => task.remove("frozenUntil"),
            }
        });
        self.note("frozen", task);
        Ok(true)
    }

    pub fn unfreeze(&mut self, id: &str) -> bool {
        let Some(key) = self.queued_key(id) else { return false };
        if !self.items[&key].prop("frozen").truthy() {
            return false;
        }
        self.thaw(key);
        true
    }

    /// Let a queued task run although autopilot is paused, or hold it again.
    /// Whether that changed the task; admitting always does.
    pub fn admit(&mut self, id: &str, admitted: bool) -> bool {
        let Some(key) = self.queued_key(id) else { return false };
        if !admitted && !self.items[&key].prop("admitted").truthy() {
            return false;
        }
        let task = self.edit_queued(key, |task| task.set("admitted", Js::Bool(admitted)));
        self.note(if admitted { "admitted" } else { "unadmitted" }, task);
        true
    }

    /// Put a pause marker after the item at `after` (-1 for the head).
    /// `marker` has its `kind`, `id` and `createdAt`, and what it pauses.
    pub fn insert_marker(&mut self, after: f64, marker: Js) {
        let entry = self.entry(&marker);
        let key = self.state.order_mut().insert_clamped(after + 1.0, entry, None);
        self.items.insert(key, marker.clone());
        self.note("pause-marker-added", Some(marker));
    }

    pub fn remove_marker(&mut self, id: &str) -> bool {
        let order = self.state.order();
        let key = order.find(id, ItemKind::Marker).and_then(|at| order.key_at(at));
        let Some(marker) = key.and_then(|key| self.take_queued(key)) else { return false };
        self.note("pause-marker-removed", Some(marker));
        true
    }

    /// Move a queued task to the head, ranked just ahead of what was there.
    pub fn move_to_top(&mut self, id: &str) -> bool {
        let Some((key, head)) = self.state.order_mut().move_to_top(id) else { return false };
        let Some(head) = head else { return true };
        let created = number(&self.items[&head], "createdAt").unwrap_or(f64::NAN);
        let task = self.edit_queued(key, |task| {
            task.set("priority", Js::str("high"));
            task.set("createdAt", Js::Num(created - 1.0));
        });
        self.note("reordered", task);
        true
    }

    pub fn move_up(&mut self, id: &str) -> bool {
        let moved = self.state.order_mut().move_up(id);
        self.reordered(moved)
    }

    pub fn move_down(&mut self, id: &str) -> bool {
        let moved = self.state.order_mut().move_down(id);
        self.reordered(moved)
    }

    /// Move a queued task to `target` (0-based, clamped). Whether it is
    /// queued.
    pub fn move_to(&mut self, id: &str, target: f64) -> bool {
        let Some(moved) = self.state.order_mut().move_to_position(id, target) else {
            return false;
        };
        self.reordered(moved.moved.then_some(moved.key));
        true
    }

    // ---- the whole queue --------------------------------------------------

    pub fn pause(&mut self, until: Option<f64>) {
        let changed = self.state.pause(until);
        self.note_if(changed, "paused");
    }

    pub fn resume(&mut self) {
        let changed = self.state.resume();
        self.note_if(changed, "resumed");
    }

    /// Hold autopilot and Ralph work; the rest runs on.
    pub fn pause_autopilot(&mut self, until: Option<f64>) {
        let changed = self.state.pause_autopilot(until);
        self.note_if(changed, "autopilot-paused");
    }

    /// Also takes back what [`Self::admit`] let through.
    pub fn resume_autopilot(&mut self) {
        if !self.state.resume_autopilot() {
            return;
        }
        for item in self.items.values_mut().filter(|item| !is_marker(item)) {
            item.set("admitted", Js::Bool(false));
        }
        self.state.order_mut().clear_admissions();
        self.note("autopilot-resumed", None);
    }

    /// Wait `minutes` between tasks of the scope; `None` turns that off.
    pub fn set_task_delay(
        &mut self,
        scope: DelayScope,
        minutes: Option<f64>,
    ) -> Result<(), String> {
        check_task_delay_minutes(minutes)?;
        let changed = self.state.set_task_delay_minutes(scope, minutes);
        self.note_if(changed, "task-delay-changed");
        Ok(())
    }

    /// Start the next task now; the delay applies again after it.
    pub fn skip_task_delay(&mut self, scope: DelayScope, now: f64) {
        let changed = self.state.skip_queued_task_delay(scope, now);
        self.note_if(changed, "task-delay-skipped");
    }

    /// Hold a repository's tasks. `reason` is JSON.
    pub fn pause_repo(&mut self, repo: &str, reason: Option<&str>) {
        let changed = self.state.pause_repo(repo, reason);
        self.note_if(changed, "repo-paused");
    }

    pub fn resume_repo(&mut self, repo: &str) {
        let changed = self.state.resume_repo(repo);
        self.note_if(changed, "repo-resumed");
    }

    pub fn set_draining(&mut self, draining: bool) {
        if draining {
            let changed = self.state.enter_drain_mode();
            self.note_if(changed, "drain-started");
        } else {
            let changed = self.state.exit_drain_mode();
            self.note_if(changed, "drain-cancelled");
        }
    }

    /// Cancel every queued task and drop the markers.
    pub fn clear(&mut self, now: f64) {
        for key in self.state.order_mut().clear() {
            let Some(mut task) = self.items.remove(&key).filter(|item| !is_marker(item)) else {
                continue;
            };
            self.cancelled(&mut task, now);
            self.note("removed", Some(task));
        }
        self.note("cleared", None);
    }

    pub fn clear_history(&mut self) {
        self.state.history_mut().clear();
        self.history.clear();
        self.note("cleared", None);
    }

    /// Forget the newest finished task with `id`.
    pub fn remove_finished(&mut self, id: &str) -> bool {
        let Some((key, task)) = self.take_finished(id) else { return false };
        self.state.history_mut().remove(key);
        self.note("removed", Some(task));
        true
    }

    /// Forget every task, pause, delay and gate.
    pub fn reset(&mut self) {
        self.items.clear();
        self.running.clear();
        self.history.clear();
        self.state.reset();
        self.note("cleared", None);
    }

    /// End the timed pauses and freezes whose time has come.
    pub fn sweep(&mut self, now: f64) {
        let sweep = self.state.sweep_queued(now);
        let order = self.state.order();
        let thawed: Vec<u32> = sweep.unfreeze.iter().filter_map(|at| order.key_at(*at)).collect();
        if sweep.resume {
            self.resume();
        }
        if sweep.resume_autopilot {
            self.resume_autopilot();
        }
        for key in thawed {
            self.thaw(key);
        }
    }

    // ---- gates -------------------------------------------------------------

    /// Put a stored gate back, at startup. No change is noted.
    pub fn restore_gate(&mut self, repo: &str, gate: RepoGate) {
        self.state.gates_mut().restore(repo, gate);
    }

    /// Record progress of the chain that holds the repository. Whether the
    /// gate is that chain's and, when given, that task's.
    pub fn update_gate(
        &mut self,
        repo: &str,
        chain: &str,
        implement_task: Option<&str>,
        update: &RepoGateUpdate,
    ) -> bool {
        let updated = self.state.gates_mut().update(repo, chain, implement_task, update).is_some();
        self.note_if(updated, "repo-gate-updated");
        updated
    }

    /// Open a repository's gate, for `chain` only when given; the next queued
    /// chain takes it.
    pub fn release_gate(&mut self, repo: &str, chain: Option<&str>) -> bool {
        let Some(released) = self.state.gates_mut().release(repo, chain) else { return false };
        self.note("repo-gate-released", None);
        let next = self.state.queued_gate_successor(repo, &released.chain_id);
        let next = next.and_then(|at| self.state.order().key_at(at));
        if let Some(task) = next.and_then(|key| self.items.get(&key).cloned()) {
            self.activate_gate(&task);
        }
        true
    }

    fn activate_gate(&mut self, task: &Js) {
        let chain = text(&task.prop("config").prop("prGate"), "chainId");
        let (Some(chain), Some(repo)) = (chain, self.repo_of(task)) else { return };
        let gate = self.state.gates_mut().activate(&repo, &chain, &id_of(task));
        self.note_if(gate.is_some(), "repo-gate-activated");
    }

    // ---- bookkeeping --------------------------------------------------------

    fn note(&mut self, kind: &'static str, item: Option<Js>) {
        self.changes.push(Change { kind, item });
    }

    fn note_if(&mut self, changed: bool, kind: &'static str) {
        if changed {
            self.note(kind, None);
        }
    }

    fn reordered(&mut self, key: Option<u32>) -> bool {
        let Some(key) = key else { return false };
        let task = self.items.get(&key).cloned();
        self.note("reordered", task);
        true
    }

    fn repo_of(&self, task: &Js) -> Option<String> {
        let named = self.options.repo_of.as_ref().and_then(|repo_of| repo_of(task));
        named.or_else(|| text(task, "repoId"))
    }

    fn queued_key(&self, id: &str) -> Option<u32> {
        let order = self.state.order();
        order.key_at(order.find(id, ItemKind::Task)?)
    }

    fn running_at(&self, id: &str) -> Option<usize> {
        self.running.iter().position(|(running, _)| running == id)
    }

    fn run(&mut self, id: &str, task: Js) {
        match self.running_at(id) {
            Some(at) => self.running[at].1 = task,
            None => self.running.push((id.to_owned(), task)),
        }
    }

    /// Queue `task` where the rules put it: `route` as an admission, else by
    /// priority alone.
    fn insert(&mut self, task: Js, route: bool) {
        let entry = self.entry(&task);
        let key = self.state.order_mut().insert(entry, text(&task, "status"), route);
        self.items.insert(key, task);
    }

    fn take_queued(&mut self, key: u32) -> Option<Js> {
        self.state.order_mut().remove(key);
        self.items.remove(&key)
    }

    /// Change a queued item in its place; the item after it.
    fn edit_queued(&mut self, key: u32, edit: impl FnOnce(&mut Js)) -> Option<Js> {
        let item = self.items.get_mut(&key)?;
        edit(item);
        let item = item.clone();
        let entry = self.entry(&item);
        self.state.order_mut().sync(key, entry, text(&item, "status"));
        Some(item)
    }

    fn thaw(&mut self, key: u32) {
        let task = self.edit_queued(key, |task| {
            task.set("frozen", Js::Bool(false));
            task.remove("frozenUntil");
        });
        self.note("unfrozen", task);
    }

    /// The newest finished task with `id`, out of the records; its key is
    /// still in the state's history.
    fn take_finished(&mut self, id: &str) -> Option<(u32, Js)> {
        let key = self.state.history().find(id)?;
        Some((key, self.history.remove(&key)?))
    }

    fn cancelled(&mut self, task: &mut Js, now: f64) {
        task.set("status", Js::str("cancelled"));
        task.set("completedAt", Js::Num(now));
        let history = self.state.history_mut();
        let added = history.add(&id_of(task), Some("cancelled".to_owned()));
        self.keep(added, task.clone());
    }

    fn keep(&mut self, added: Option<HistoryAdd>, task: Js) {
        let Some(added) = added else { return };
        self.history.insert(added.key, task);
        for key in added.trimmed {
            self.history.remove(&key);
        }
    }

    /// What the scheduler reads of an item.
    fn entry(&self, item: &Js) -> QueueEntry {
        if is_marker(item) {
            return QueueEntry { marker: true, id: id_of(item), ..Default::default() };
        }
        let config = item.prop("config");
        let named = self.options.repo_of.as_ref().and_then(|repo_of| repo_of(item));
        QueueEntry {
            marker: false,
            id: id_of(item),
            priority: text(item, "priority"),
            created_at: number(item, "createdAt"),
            process_id: filled(item, "processId"),
            owner_process_id: owner_process(item),
            predecessor_id: text(&config, "processPredecessorId"),
            predecessor_status: None,
            frozen: item.prop("frozen").truthy(),
            frozen_until: number(item, "frozenUntil"),
            admitted: item.prop("admitted").truthy(),
            exclusive: self.options.is_exclusive.as_ref().map(|is| is(item)),
            repo_id: named.clone().or_else(|| text(item, "repoId")).filter(|id| !id.is_empty()),
            paused_repo_id: named.filter(|id| !id.is_empty()),
            chain_id: text(&config.prop("prGate"), "chainId"),
            continuation_of: filled(item, "continuationOfSessionId"),
            respect_barriers: config.prop("respectQueueBarriers").truthy(),
        }
    }
}
