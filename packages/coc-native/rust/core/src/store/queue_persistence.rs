//! The queue's persistence decisions over the shared SQLite database: the
//! `queue_repo_paths` table, how each queue change event lands in
//! `queue_tasks`/`queue_repo_state`, and what a restart restores (pause
//! states, queued items with their compaction metadata, interrupted running
//! tasks under the restart policy, and terminal-row cleanup).
//!
//! Ported from coc's `server/queue/sqlite-queue-persistence.ts`. coc keeps
//! the glue: subscribing to the router's events, reading the queue managers'
//! state into a [`ChangeSnapshot`], and applying restore plans to the queue
//! managers (pause, restore items, re-enqueue). Tasks cross as the
//! `JSON.stringify` text forge writes and are mapped to rows by
//! [`super::queue_domain`]; values are copied as raw JSON text so nested key
//! order and number spellings survive.
//!
//! `tests/fixtures/queue_persistence/golden.json` pins the TypeScript this
//! replaced.

use std::collections::{HashMap, HashSet};

use super::queue::{self, QueueControlState};
use super::queue_domain::{self, row_to_queue_item, row_to_repo_state, row_to_task};
use super::raw_json::{array, decode_string, raw_truthy, Object};
use super::sql::{positional, text};
use crate::forge_queue::to_queue_process_id;
use crate::notes_fs::timestamp::format_iso_instant;
use crate::sqlite::{Database, Error, Result, Row, Value};

/// The `queue_repo_paths` DDL, byte for byte as coc created it.
pub const REPO_PATHS_TABLE_SQL: &str = "
            CREATE TABLE IF NOT EXISTS queue_repo_paths (
                repo_id   TEXT PRIMARY KEY,
                root_path TEXT NOT NULL
            )
        ";

const TERMINAL_STATUSES: [&str; 3] = ["completed", "failed", "cancelled"];
const COMPACTION_INTERRUPTED: &str = "Compaction interrupted by server restart";
const CANCELLED_BEFORE_RESTART: &str = "Task cancelled before server restart";
/// The error of a task that ran when the server stopped and does not run again.
pub const INTERRUPTED_BY_RESTART: &str = "Task interrupted by server restart";

/// What the error of a task and chat starts with whose records contradict each
/// other. Nothing goes on with them by itself.
pub const NOT_CONTINUED: &str = "Not continued after the restart";

/// What to do with tasks that were running when the server last stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RestartPolicy {
    /// Mark them failed.
    Fail,
    /// Re-enqueue them at high priority.
    Requeue,
    /// Requeue only while `retryCount < config.retryAttempts`; else fail.
    RequeueIfRetriable,
}

impl RestartPolicy {
    /// `'fail' | 'requeue' | 'requeue-if-retriable'`; anything else is `None`.
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "fail" => Some(Self::Fail),
            "requeue" => Some(Self::Requeue),
            "requeue-if-retriable" => Some(Self::RequeueIfRetriable),
            _ => None,
        }
    }
}

/// Which queue-manager state a change event needs persisted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChangeKind {
    /// The queued items in order (task and marker events, reorders).
    Items,
    /// The queue and autopilot pause state and task delays.
    Control,
    /// The repo's implement-plan chain gate.
    Gate,
    /// The repo's legacy pause flag and reason.
    Repo,
    /// Nothing from the manager (`cleared`, `task-delay-skipped`, unknown).
    None,
}

/// The persisted effect of every queue change event type, by event type.
pub const CHANGE_KINDS: [(&str, ChangeKind); 22] = [
    ("added", ChangeKind::Items),
    ("updated", ChangeKind::Items),
    ("frozen", ChangeKind::Items),
    ("unfrozen", ChangeKind::Items),
    ("admitted", ChangeKind::Items),
    ("unadmitted", ChangeKind::Items),
    ("pause-marker-added", ChangeKind::Items),
    ("pause-marker-removed", ChangeKind::Items),
    ("removed", ChangeKind::Items),
    ("reordered", ChangeKind::Items),
    ("cleared", ChangeKind::None),
    ("paused", ChangeKind::Control),
    ("resumed", ChangeKind::Control),
    ("autopilot-paused", ChangeKind::Control),
    ("autopilot-resumed", ChangeKind::Control),
    ("task-delay-changed", ChangeKind::Control),
    ("task-delay-skipped", ChangeKind::None),
    ("repo-gate-activated", ChangeKind::Gate),
    ("repo-gate-updated", ChangeKind::Gate),
    ("repo-gate-released", ChangeKind::Gate),
    ("repo-paused", ChangeKind::Repo),
    ("repo-resumed", ChangeKind::Repo),
];

/// Drain events persist the repo's pause flag in case it changed.
const DRAIN_EVENTS: [&str; 2] = ["drain-started", "drain-cancelled"];

/// The persisted effect of a change event type.
pub fn change_kind(event_type: &str) -> ChangeKind {
    if DRAIN_EVENTS.contains(&event_type) {
        return ChangeKind::Repo;
    }
    CHANGE_KINDS
        .iter()
        .find(|(name, _)| *name == event_type)
        .map_or(ChangeKind::None, |(_, kind)| *kind)
}

/// Every event type with its [`ChangeKind`] name, for the glue's lookup.
pub fn change_kind_table() -> Vec<(&'static str, &'static str)> {
    CHANGE_KINDS
        .iter()
        .map(|(name, kind)| (*name, kind_name(*kind)))
        .chain(DRAIN_EVENTS.iter().map(|name| (*name, "repo")))
        .collect()
}

fn kind_name(kind: ChangeKind) -> &'static str {
    match kind {
        ChangeKind::Items => "items",
        ChangeKind::Control => "control",
        ChangeKind::Gate => "gate",
        ChangeKind::Repo => "repo",
        ChangeKind::None => "none",
    }
}

/// The queue manager's state a change needs, read by the glue. `has_manager`
/// false means the repo has no queue manager: item, control and repo writes
/// are skipped and a gate event clears the stored gate.
#[derive(Clone, Debug, Default)]
pub struct ChangeSnapshot {
    pub has_manager: bool,
    /// `JSON.stringify(queueManager.getQueueItems())`.
    pub items_json: Option<String>,
    pub control: Option<QueueControlState>,
    /// `JSON.stringify(getRepoGate(repoId))`; `None` when there is no gate.
    pub gate_json: Option<String>,
    pub repo_paused: bool,
    /// `JSON.stringify(getPauseReason(repoId))`; `None` when undefined.
    pub pause_reason_json: Option<String>,
}

/// One repo's pause state to put back on its queue manager.
#[derive(Clone, Debug, PartialEq)]
pub struct RepoControlRestore {
    pub repo_id: String,
    pub root_path: String,
    /// Whether the queue manager needs any of the state below.
    pub apply: bool,
    /// `pauseRepo(repoId, reason)`: the reason's raw JSON when present.
    pub pause_repo: bool,
    pub pause_reason_json: Option<String>,
    /// `pause(until)` when the stored queue pause is still active.
    pub queue_pause_active: bool,
    pub queue_paused_until: Option<f64>,
    pub autopilot_pause_active: bool,
    pub autopilot_paused_until: Option<f64>,
    pub task_delay_minutes: Option<f64>,
    pub autopilot_task_delay_minutes: Option<f64>,
    /// `restoreRepoGate(repoId, gate)`: the gate's raw JSON.
    pub pr_gate_json: Option<String>,
    /// The control state to write back once an expired pause is dropped.
    pub expired_fix: Option<QueueControlState>,
}

/// Restored rows of one repo, in first-appearance order.
#[derive(Clone, Debug, PartialEq)]
pub struct RestoreGroup {
    pub repo_id: String,
    /// `None` when `queue_repo_paths` has no root for the repo: skipped.
    pub root_path: Option<String>,
    pub count: u32,
    /// A JSON array of the group's items (tasks or pause markers).
    pub items_json: String,
}

/// What restart does with one interrupted running task.
#[derive(Clone, Debug, PartialEq)]
pub enum RunningRestore {
    /// An interrupted compaction: failed, never replayed.
    CompactionFailed,
    /// The decision needs to know whether a remote request retains the
    /// task's terminal row; ask again with it. Nothing was written.
    NeedRetention,
    /// Removed, or kept as a terminal row when retained.
    Settled,
    /// Re-enqueue at high priority. A chat keeps its id and process id, and
    /// resumes from `history_cutoff_turn_index` when its process exists.
    Requeue { chat: bool, process_id: Option<String>, history_cutoff_turn_index: Option<f64> },
}

/// The persistence state of one database: the repo id → root path map.
pub struct QueuePersistence {
    database: Database,
    repo_paths: HashMap<String, String>,
}

impl QueuePersistence {
    /// Creates `queue_repo_paths` when missing.
    pub fn new(database: Database) -> Result<Self> {
        database.exec(REPO_PATHS_TABLE_SQL)?;
        Ok(Self { database, repo_paths: HashMap::new() })
    }

    pub fn database(&self) -> &Database {
        &self.database
    }

    /// The known root path of a repo.
    pub fn repo_path(&self, repo_id: &str) -> Option<&str> {
        self.repo_paths.get(repo_id).map(String::as_str)
    }

    /// Store a repo's root path unless it is already the remembered one.
    pub fn track_repo_path(&self, repo_id: &str, root_path: &str) -> Result<()> {
        if self.repo_path(repo_id) == Some(root_path) {
            return Ok(());
        }
        self.database
            .prepare(
                "INSERT INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?) \
                 ON CONFLICT (repo_id) DO UPDATE SET root_path = excluded.root_path",
            )
            .run(&positional(vec![text(repo_id), text(root_path)]))?;
        Ok(())
    }

    /// A repo was re-rooted (`repoPathChanged`): store and remember it.
    pub fn repo_path_changed(&mut self, repo_id: &str, root_path: &str) -> Result<()> {
        self.track_repo_path(repo_id, root_path)?;
        self.repo_paths.insert(repo_id.to_owned(), root_path.to_owned());
        Ok(())
    }

    /// Persist one queue change event of a repo, in one transaction with
    /// tracking its root path; the path is remembered once it committed.
    pub fn handle_change(
        &mut self,
        repo_id: &str,
        root_path: &str,
        event_json: &str,
        snapshot: &ChangeSnapshot,
    ) -> Result<()> {
        let event = Object::parse(event_json).ok_or_else(|| {
            Error::InvalidArgument("queue change event must be a JSON object".into())
        })?;
        self.database.transaction(|| {
            self.track_repo_path(repo_id, root_path)?;
            apply_change(&self.database, repo_id, &event, snapshot)
        })?;
        self.repo_paths.insert(repo_id.to_owned(), root_path.to_owned());
        Ok(())
    }

    /// Load and remember every stored repo path, in table order, for the
    /// glue to register with the router.
    pub fn load_repo_paths(&mut self) -> Result<Vec<(String, String)>> {
        let rows = self
            .database
            .prepare("SELECT repo_id, root_path FROM queue_repo_paths")
            .all(&positional(Vec::new()))?;
        let mut pairs = Vec::with_capacity(rows.len());
        for row in rows {
            let repo_id = js_text(row.get("repo_id"));
            let root_path = js_text(row.get("root_path"));
            self.repo_paths.insert(repo_id.clone(), root_path.clone());
            pairs.push((repo_id, root_path));
        }
        Ok(pairs)
    }

    /// The pause state of every repo with a known root, as of `now` (epoch
    /// ms). Pauses whose time has passed are dropped: the plan's
    /// `expired_fix` is the state to write back.
    pub fn repo_control_plans(&self, now: f64) -> Result<Vec<RepoControlRestore>> {
        let mut plans = Vec::new();
        for row in queue::get_all_queue_repo_state_rows(&self.database)? {
            let repo_id = js_text(row.get("repo_id"));
            let Some(root_path) = self.repo_path(&repo_id) else {
                continue;
            };
            let state = Object::parse(&row_to_repo_state(&row)?).unwrap_or_default();
            let is_true = |key: &str| state.get(key) == Some("true");
            let number = |key: &str| state.get(key).and_then(|raw| raw.parse::<f64>().ok());
            let present = |key: &str| state.get(key).is_some();

            let queue_paused = is_true("queuePaused");
            let autopilot_paused = is_true("autopilotPaused");
            let queue_until = number("queuePausedUntil");
            let autopilot_until = number("autopilotPausedUntil");
            let queue_pause_active = queue_paused
                && (!present("queuePausedUntil") || queue_until.is_some_and(|until| until > now));
            let autopilot_pause_active = autopilot_paused
                && (!present("autopilotPausedUntil")
                    || autopilot_until.is_some_and(|until| until > now));
            let task_delay = number("taskDelayMinutes");
            let autopilot_task_delay = number("autopilotTaskDelayMinutes");
            let has_task_delay =
                present("taskDelayMinutes") || present("autopilotTaskDelayMinutes");
            let is_paused = is_true("isPaused");
            let pr_gate = state.get("prGate").map(str::to_owned);
            let gate_truthy = pr_gate.as_deref().is_some_and(raw_truthy);

            let expired_fix = ((queue_paused && !queue_pause_active)
                || (autopilot_paused && !autopilot_pause_active))
                .then(|| QueueControlState {
                    queue_paused: queue_pause_active,
                    queue_paused_until: stored(&row, "queue_paused_until", queue_pause_active),
                    autopilot_paused: autopilot_pause_active,
                    autopilot_paused_until: stored(
                        &row,
                        "autopilot_paused_until",
                        autopilot_pause_active,
                    ),
                    task_delay_minutes: stored(&row, "task_delay_minutes", true),
                    autopilot_task_delay_minutes: stored(
                        &row,
                        "autopilot_task_delay_minutes",
                        true,
                    ),
                });

            plans.push(RepoControlRestore {
                repo_id: repo_id.clone(),
                root_path: root_path.to_owned(),
                apply: is_paused
                    || queue_pause_active
                    || autopilot_pause_active
                    || has_task_delay
                    || gate_truthy,
                pause_repo: is_paused,
                pause_reason_json: state.get("pauseReason").map(str::to_owned),
                queue_pause_active,
                queue_paused_until: queue_until,
                autopilot_pause_active,
                autopilot_paused_until: autopilot_until,
                task_delay_minutes: task_delay,
                autopilot_task_delay_minutes: autopilot_task_delay,
                pr_gate_json: pr_gate.filter(|_| gate_truthy),
                expired_fix,
            });
        }
        Ok(plans)
    }

    /// The queued items (tasks and pause markers) grouped by repo. A queued
    /// compaction of a repo with a known root marks its process's
    /// `metadata.compaction` queued again.
    pub fn queued_groups(&self) -> Result<Vec<RestoreGroup>> {
        let rows = queue::get_queue_task_rows(&self.database, None, &["queued".to_owned()], false)?;
        let mut items = Vec::with_capacity(rows.len());
        for row in &rows {
            items.push(row_to_queue_item(row)?);
        }
        let groups = self.group(items)?;
        for group in &groups {
            if group.root_path.is_none() {
                continue;
            }
            for item in super::raw_json::parse_array(&group.items_json).unwrap_or_default() {
                let Some(item) = Object::parse(item) else { continue };
                self.mark_compaction_queued(&item, &group.repo_id)?;
            }
        }
        Ok(groups)
    }

    /// The tasks that were running, grouped by repo.
    pub fn running_groups(&self) -> Result<Vec<RestoreGroup>> {
        let rows = queue::get_queue_task_rows(&self.database, None, &["running".to_owned()], true)?;
        let mut tasks = Vec::with_capacity(rows.len());
        for row in &rows {
            tasks.push(row_to_task(row)?);
        }
        self.group(tasks)
    }

    fn group(&self, items: Vec<String>) -> Result<Vec<RestoreGroup>> {
        let mut groups: Vec<(String, Vec<String>)> = Vec::new();
        for item in items {
            let object = Object::parse(&item).unwrap_or_default();
            let repo_id = nullish_string(object.get("repoId")).unwrap_or_default();
            match groups.iter_mut().find(|(id, _)| *id == repo_id) {
                Some((_, members)) => members.push(item),
                None => groups.push((repo_id, vec![item])),
            }
        }
        Ok(groups
            .into_iter()
            .map(|(repo_id, members)| RestoreGroup {
                root_path: self.repo_path(&repo_id).map(str::to_owned),
                count: members.len() as u32,
                items_json: array(members),
                repo_id,
            })
            .collect())
    }

    fn mark_compaction_queued(&self, item: &Object, repo_id: &str) -> Result<()> {
        if item.get("kind") == Some("\"pause-marker\"") {
            return Ok(());
        }
        let payload = item.get("payload").and_then(Object::parse).unwrap_or_default();
        if payload.get("kind") != Some("\"compact\"") {
            return Ok(());
        }
        let created_at = item.get("createdAt").and_then(|raw| raw.parse::<f64>().ok());
        let started_at = created_at
            .filter(|ms| ms.is_finite() && ms.abs() <= 8.64e15)
            .map(|ms| format_iso_instant(ms.trunc() as i64))
            .ok_or_else(|| Error::InvalidArgument("Invalid time value".into()))?;
        let mut compaction = Object::default();
        compaction.set("state", "\"queued\"".into());
        compaction.set("taskId", item.get("id").unwrap_or("null").to_owned());
        compaction.set("priorStatus", "\"completed\"".into());
        compaction.set("startedAt", json_string(&started_at));
        if let Some(instructions) = payload.get("customInstructions") {
            compaction.set("customInstructions", instructions.to_owned());
        }
        self.database
            .prepare(
                "UPDATE processes SET metadata = json_set(COALESCE(metadata, '{}'), '$.compaction', json(?))
                    WHERE id = ? AND workspace_id = ?",
            )
            .run(&positional(vec![
                text(&object_json(&compaction)),
                bind(item.get("processId")),
                text(repo_id),
            ]))?;
        Ok(())
    }

    /// Decide (and for a settle or failed compaction, write) what restart
    /// does with one interrupted running task of `repo_id`. `retained` is
    /// whether a remote request still needs the task's terminal row (`None`
    /// until asked for; true when the policy cannot be read).
    pub fn plan_running_restore(
        &self,
        task_json: &str,
        repo_id: &str,
        policy: RestartPolicy,
        retained: Option<bool>,
        now: f64,
    ) -> Result<RunningRestore> {
        let task = Object::parse(task_json)
            .ok_or_else(|| Error::InvalidArgument("queued task must be a JSON object".into()))?;
        let payload = task.get("payload").and_then(Object::parse).unwrap_or_default();
        if payload.get("kind") == Some("\"compact\"") {
            self.fail_compaction(&task, repo_id, now)?;
            return Ok(RunningRestore::CompactionFailed);
        }
        let chat = task.get("type") == Some("\"chat\"") && payload.get("kind") == Some("\"chat\"");
        let has_process = payload.get("processId").is_some_and(raw_truthy);
        let task_id = nullish_string(task.get("id")).unwrap_or_default();
        let queue_process_id = to_queue_process_id(&task_id);

        let never_started = if chat && !has_process {
            let Some(retained) = retained else {
                return Ok(RunningRestore::NeedRetention);
            };
            !retained && !self.has_begun(&queue_process_id)?
        } else {
            false
        };
        let should_requeue = never_started
            || policy == RestartPolicy::Requeue
            || (policy == RestartPolicy::RequeueIfRetriable
                && js_number_or_zero(task.get("retryCount"))
                    < js_number_or_zero(
                        task.get("config")
                            .and_then(Object::parse)
                            .unwrap_or_default()
                            .get("retryAttempts"),
                    ));

        if !should_requeue {
            return self.settle(task, "failed", retained, now);
        }
        let task_process_id = task.get("processId").and_then(decode_string);
        if !(chat && !has_process) {
            return Ok(RunningRestore::Requeue {
                chat,
                process_id: task_process_id,
                history_cutoff_turn_index: None,
            });
        }
        if task.get("processId").is_some_and(raw_truthy)
            && task_process_id.as_deref() != Some(queue_process_id.as_str())
        {
            return self.refuse(&task, repo_id, "its queue entry names another chat", now);
        }
        let existing = self
            .database
            .prepare(
                "SELECT workspace_id, json_extract(metadata, '$.queueTaskId') AS queue_task_id, status FROM processes WHERE id = ?",
            )
            .get(&positional(vec![text(&queue_process_id)]))?;
        let mut cutoff = None;
        if let Some(existing) = existing {
            let workspace_matches = is_text(existing.get("workspace_id"), repo_id);
            let payload_workspace = payload.get("workspaceId").and_then(decode_string);
            if !workspace_matches || payload_workspace.is_some_and(|workspace| workspace != repo_id)
            {
                let why = "its queue entry and its chat belong to different repos";
                return self.refuse(&task, repo_id, why, now);
            }
            if !is_text(existing.get("queue_task_id"), &task_id) {
                let why = "its chat was started by another queue entry";
                return self.refuse(&task, repo_id, why, now);
            }
            if is_text(existing.get("status"), "cancelling")
                || is_text(existing.get("status"), "cancelled")
            {
                return self.settle(task, "cancelled", retained, now);
            }
            let first_user = self
                .database
                .prepare(
                    "SELECT turn_index FROM conversation_turns WHERE process_id = ? AND role = 'user' ORDER BY turn_index LIMIT 1",
                )
                .get(&positional(vec![text(&queue_process_id)]))?;
            cutoff = match first_user {
                Some(first_user) => Some(match first_user.get("turn_index") {
                    Some(Value::Integer(n)) => *n as f64,
                    Some(Value::Real(n)) => *n,
                    _ => f64::NAN,
                }),
                None if self.has_begun(&queue_process_id)? => {
                    return self.refuse(&task, repo_id, "its first message is missing", now);
                }
                None => None,
            };
        }
        Ok(RunningRestore::Requeue {
            chat: true,
            process_id: Some(queue_process_id),
            history_cutoff_turn_index: cutoff,
        })
    }

    /// Fail a task whose records contradict each other, and its chat, so that
    /// the rest of the queues can start. `why` goes into both and into the log.
    fn refuse(&self, task: &Object, repo_id: &str, why: &str, now: f64) -> Result<RunningRestore> {
        let task_id = nullish_string(task.get("id")).unwrap_or_default();
        let error = format!("{NOT_CONTINUED}: {why}");
        eprintln!("[Queue] task '{task_id}' of the repo '{repo_id}' failed. {error}");
        let chat = to_queue_process_id(&task_id);
        let now_iso = iso(now)?;
        self.database.transaction(|| {
            let mut failed = task.clone();
            failed.set("status", "\"failed\"".into());
            failed.set("error", json_string(&error));
            failed.set("completedAt", js_number(now));
            queue_domain::upsert_queue_task_json(&self.database, &object_json(&failed), None)?;
            self.database
                .prepare(
                    "UPDATE processes SET status = 'failed', error = ?, end_time = ?
                    WHERE id = ? AND status NOT IN ('completed', 'failed', 'cancelled')",
                )
                .run(&positional(vec![text(&error), text(&now_iso), text(&chat)]))?;
            self.database
                .prepare("UPDATE conversation_turns SET streaming = 0 WHERE process_id = ? AND streaming = 1")
                .run(&positional(vec![text(&chat)]))?;
            Ok(())
        })?;
        Ok(RunningRestore::Settled)
    }

    /// Whether the chat got as far as its first message. A new chat is stored
    /// when it is queued, and is marked until then.
    fn has_begun(&self, process_id: &str) -> Result<bool> {
        Ok(self
            .database
            .prepare(
                "SELECT 1 FROM processes WHERE id = ?
                    AND COALESCE(json_type(metadata, '$.initialTurnPending'), '') <> 'true'",
            )
            .get(&positional(vec![text(process_id)]))?
            .is_some())
    }

    /// Provider mutation may already have succeeded: never replay an
    /// interrupted compaction; fail it and put the process's prior status back.
    fn fail_compaction(&self, task: &Object, repo_id: &str, now: f64) -> Result<()> {
        let now_iso = iso(now)?;
        self.database.transaction(|| {
            let mut failed = task.clone();
            failed.set("status", "\"failed\"".into());
            failed.set("error", json_string(COMPACTION_INTERRUPTED));
            failed.set("completedAt", js_number(now));
            queue_domain::upsert_queue_task_json(&self.database, &object_json(&failed), None)?;
            self.database
                .prepare(
                    "UPDATE processes SET
                    status = CASE WHEN json_extract(metadata, '$.compaction.priorStatus') IN ('completed','failed','cancelled')
                        THEN json_extract(metadata, '$.compaction.priorStatus') ELSE 'completed' END,
                    metadata = json_set(metadata, '$.compaction.state', 'failed', '$.compaction.error', ?, '$.compaction.completedAt', ?)
                    WHERE id = ? AND workspace_id = ? AND json_extract(metadata, '$.compaction.taskId') = ?",
                )
                .run(&positional(vec![
                    text(COMPACTION_INTERRUPTED),
                    text(&now_iso),
                    bind(task.get("processId")),
                    text(repo_id),
                    bind(task.get("id")),
                ]))?;
            Ok(())
        })
    }

    /// Keep the task as a terminal row when a remote request still needs it,
    /// else drop it.
    fn settle(
        &self,
        task: Object,
        status: &str,
        retained: Option<bool>,
        now: f64,
    ) -> Result<RunningRestore> {
        let Some(retained) = retained else {
            return Ok(RunningRestore::NeedRetention);
        };
        if retained {
            let mut settled = task;
            settled.set("status", json_string(status));
            settled.set("completedAt", js_number(now));
            let error = if status == "cancelled" {
                CANCELLED_BEFORE_RESTART
            } else {
                INTERRUPTED_BY_RESTART
            };
            settled.set("error", json_string(error));
            queue_domain::upsert_queue_task_json(&self.database, &object_json(&settled), None)?;
        } else {
            let id = nullish_string(task.get("id")).unwrap_or_default();
            queue::remove_queue_task(&self.database, &id)?;
        }
        Ok(RunningRestore::Settled)
    }

    /// The workspaces (repo ids, `''` for none) of the stored terminal tasks,
    /// in first-appearance order: the glue reads each one's retention set.
    pub fn terminal_workspaces(&self) -> Result<Vec<String>> {
        let mut workspaces: Vec<String> = Vec::new();
        for row in self.terminal_rows()? {
            let workspace = repo_of(&row);
            if !workspaces.contains(&workspace) {
                workspaces.push(workspace);
            }
        }
        Ok(workspaces)
    }

    /// Delete the terminal tasks no remote request retains. A workspace
    /// missing from `retained` (its ledger could not be read) keeps all of
    /// its rows. Returns the number deleted.
    pub fn clean_terminal_tasks(&self, retained: &HashMap<String, HashSet<String>>) -> Result<u32> {
        let mut cleaned = 0;
        for row in self.terminal_rows()? {
            let Some(keep) = retained.get(&repo_of(&row)) else {
                continue;
            };
            let id = js_text(row.get("id"));
            if keep.contains(&id) {
                continue;
            }
            queue::remove_queue_task(&self.database, &id)?;
            cleaned += 1;
        }
        Ok(cleaned)
    }

    fn terminal_rows(&self) -> Result<Vec<Row>> {
        let statuses: Vec<String> = TERMINAL_STATUSES.iter().map(|s| (*s).to_owned()).collect();
        queue::get_queue_task_rows(&self.database, None, &statuses, true)
    }
}

/// `task.repoId ?? ''` of a stored row.
fn repo_of(row: &Row) -> String {
    match row.get("repo_id") {
        None | Some(Value::Null) => String::new(),
        value => js_text(value),
    }
}

/// Apply one change event's persisted effect.
fn apply_change(
    database: &Database,
    repo_id: &str,
    event: &Object,
    snapshot: &ChangeSnapshot,
) -> Result<()> {
    let event_type = event.get("type").and_then(decode_string).unwrap_or_default();
    // Safety net: a task without a repo id takes the event's.
    let task =
        event.get("task").filter(|raw| raw_truthy(raw)).and_then(Object::parse).map(|mut task| {
            if !task.get("repoId").is_some_and(raw_truthy) {
                task.set("repoId", json_string(repo_id));
            }
            task
        });
    let task_id = event.get("taskId").filter(|raw| raw_truthy(raw)).and_then(decode_string);

    match event_type.as_str() {
        "added" | "updated" | "frozen" | "unfrozen" | "admitted" | "unadmitted" => {
            if let Some(task) = &task {
                queue_domain::upsert_queue_task_json(database, &object_json(task), None)?;
            }
            persist_items(database, repo_id, snapshot)
        }
        "pause-marker-added" | "reordered" => persist_items(database, repo_id, snapshot),
        "pause-marker-removed" => {
            if let Some(id) = &task_id {
                queue::remove_queue_task(database, id)?;
            }
            persist_items(database, repo_id, snapshot)
        }
        "removed" => {
            // Keep a terminal task's final state for result recovery; drop
            // any other removal (dequeue, removeTask).
            let terminal = task.as_ref().is_some_and(|task| {
                task.get("status")
                    .and_then(decode_string)
                    .is_some_and(|status| TERMINAL_STATUSES.contains(&status.as_str()))
            });
            match (&task, &task_id) {
                (Some(task), _) if terminal => {
                    queue_domain::upsert_queue_task_json(database, &object_json(task), None)?;
                }
                (_, Some(id)) => {
                    queue::remove_queue_task(database, id)?;
                }
                _ => {}
            }
            persist_items(database, repo_id, snapshot)
        }
        "cleared" => queue::clear_queue_tasks(database, Some(repo_id)).map(|_| ()),
        _ => match change_kind(&event_type) {
            ChangeKind::Control => match (&snapshot.control, snapshot.has_manager) {
                (Some(control), true) => queue::set_queue_control_state(database, repo_id, control),
                _ => Ok(()),
            },
            ChangeKind::Gate => queue::set_repo_gate_state(
                database,
                repo_id,
                if snapshot.has_manager { snapshot.gate_json.as_deref() } else { None },
            ),
            ChangeKind::Repo if snapshot.has_manager => queue::set_queue_repo_state(
                database,
                repo_id,
                snapshot.repo_paused,
                snapshot.pause_reason_json.as_deref(),
            ),
            _ => Ok(()),
        },
    }
}

/// Rewrite every queued item with its position; an item without a repo id
/// takes the repo's (a pause marker always does).
fn persist_items(database: &Database, repo_id: &str, snapshot: &ChangeSnapshot) -> Result<()> {
    if !snapshot.has_manager {
        return Ok(());
    }
    let Some(items_json) = &snapshot.items_json else {
        return Ok(());
    };
    let items = super::raw_json::parse_array(items_json)
        .ok_or_else(|| Error::InvalidArgument("queue items must be a JSON array".into()))?;
    for (index, raw) in items.into_iter().enumerate() {
        let mut item = Object::parse(raw)
            .ok_or_else(|| Error::InvalidArgument("queue item must be a JSON object".into()))?;
        let position = Some(index as f64);
        if item.get("kind") == Some("\"pause-marker\"") {
            item.set("repoId", json_string(repo_id));
            queue_domain::upsert_queue_item_json(database, &object_json(&item), repo_id, position)?;
        } else {
            if !item.get("repoId").is_some_and(raw_truthy) {
                item.set("repoId", json_string(repo_id));
            }
            queue_domain::upsert_queue_task_json(database, &object_json(&item), position)?;
        }
    }
    Ok(())
}

/// A stored column bound back as is when `keep`, else NULL.
fn stored(row: &Row, column: &str, keep: bool) -> Value {
    if keep {
        row.get(column).cloned().unwrap_or(Value::Null)
    } else {
        Value::Null
    }
}

fn is_text(value: Option<&Value>, expected: &str) -> bool {
    matches!(value, Some(Value::Text(text)) if text == expected)
}

fn js_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::Text(text)) => text.clone(),
        Some(Value::Integer(n)) => n.to_string(),
        Some(Value::Real(n)) => {
            let mut out = String::new();
            crate::transcripts::json::write_js_number(&mut out, *n);
            out
        }
        _ => String::new(),
    }
}

/// A raw JSON string's text; `None` for null, absent or another type.
fn nullish_string(raw: Option<&str>) -> Option<String> {
    raw.and_then(decode_string)
}

/// A raw JSON value bound as a statement parameter (`undefined`/`null` →
/// NULL, strings as text, numbers as numbers, booleans as 0/1).
fn bind(raw: Option<&str>) -> Value {
    match raw {
        None => Value::Null,
        Some(raw) => super::raw_json::raw_to_value(raw, "parameter").unwrap_or(Value::Null),
    }
}

/// `value ?? 0` coerced to a number the way `<` compares it.
fn js_number_or_zero(raw: Option<&str>) -> f64 {
    match raw {
        None | Some("null") => 0.0,
        Some("true") => 1.0,
        Some("false") => 0.0,
        Some(raw) if raw.starts_with('"') => {
            let text = decode_string(raw).unwrap_or_default();
            let trimmed = crate::schedules::js_trim(&text);
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(raw) if raw.starts_with('{') || raw.starts_with('[') => f64::NAN,
        Some(raw) => raw.parse::<f64>().unwrap_or(f64::NAN),
    }
}

fn js_number(value: f64) -> String {
    let mut out = String::new();
    crate::transcripts::json::write_js_number(&mut out, value);
    out
}

fn json_string(value: &str) -> String {
    let mut out = String::new();
    crate::transcripts::json::write_js_string(&mut out, value);
    out
}

fn object_json(object: &Object) -> String {
    let mut out = String::from("{");
    for (index, (key, value)) in object.entries.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&json_string(key));
        out.push(':');
        out.push_str(value);
    }
    out.push('}');
    out
}

fn iso(now: f64) -> Result<String> {
    crate::schedules::iso_from_ms(now).map_err(Error::InvalidArgument)
}
