//! N-API bindings for coc's queue persistence decisions
//! (`coc_native_core::store::queue_persistence`): the repo path table, how
//! a queue change event is stored, and the restart restore plans.
//!
//! Synchronous on the shared database's writer connection, so calls join an
//! enclosing `NativeDatabase.transaction`. Tasks and items cross as
//! `JSON.stringify` text; restored groups come back as JSON array text.

use std::collections::{HashMap, HashSet};

use coc_native_core::sqlite::Value;
use coc_native_core::store::queue::QueueControlState;
use coc_native_core::store::queue_persistence::{
    change_kind_table, ChangeSnapshot, QueuePersistence, RepoControlRestore, RestartPolicy,
    RestoreGroup, RunningRestore,
};
use napi::bindgen_prelude::Either4;
use napi::Result;
use napi_derive::napi;

use crate::queue_store::NativeQueueControlState;
use crate::sqlite::{to_core_value, to_napi_error, NativeDatabaseHandle};

fn number(value: Option<f64>) -> Value {
    value.map_or(Value::Null, |value| to_core_value(Either4::A(value)))
}

fn from_value(value: &Value) -> Option<f64> {
    match value {
        Value::Integer(n) => Some(*n as f64),
        Value::Real(n) => Some(*n),
        _ => None,
    }
}

fn control_in(state: NativeQueueControlState) -> QueueControlState {
    QueueControlState {
        queue_paused: state.queue_paused,
        queue_paused_until: number(state.queue_paused_until),
        autopilot_paused: state.autopilot_paused,
        autopilot_paused_until: number(state.autopilot_paused_until),
        task_delay_minutes: number(state.task_delay_minutes),
        autopilot_task_delay_minutes: number(state.autopilot_task_delay_minutes),
    }
}

fn control_out(state: QueueControlState) -> NativeQueueControlState {
    NativeQueueControlState {
        queue_paused: state.queue_paused,
        queue_paused_until: from_value(&state.queue_paused_until),
        autopilot_paused: state.autopilot_paused,
        autopilot_paused_until: from_value(&state.autopilot_paused_until),
        task_delay_minutes: from_value(&state.task_delay_minutes),
        autopilot_task_delay_minutes: from_value(&state.autopilot_task_delay_minutes),
    }
}

/// The queue manager's state a change event needs (see `queueChangeKinds`).
#[napi(object)]
pub struct NativeQueueChangeSnapshot {
    pub has_manager: bool,
    pub items_json: Option<String>,
    pub control: Option<NativeQueueControlState>,
    pub gate_json: Option<String>,
    pub repo_paused: Option<bool>,
    pub pause_reason_json: Option<String>,
}

/// One event type and the manager state it persists:
/// `items | control | gate | repo | none`.
#[napi(object)]
pub struct NativeQueueChangeKind {
    pub event_type: String,
    pub kind: String,
}

#[napi(object)]
pub struct NativeQueueRepoPath {
    pub repo_id: String,
    pub root_path: String,
}

/// One repo's stored pause state to put back on its queue manager.
#[napi(object)]
pub struct NativeQueueRepoControlRestore {
    pub repo_id: String,
    pub root_path: String,
    pub apply: bool,
    pub pause_repo: bool,
    pub pause_reason_json: Option<String>,
    pub queue_pause_active: bool,
    pub queue_paused_until: Option<f64>,
    pub autopilot_pause_active: bool,
    pub autopilot_paused_until: Option<f64>,
    pub task_delay_minutes: Option<f64>,
    pub autopilot_task_delay_minutes: Option<f64>,
    pub pr_gate_json: Option<String>,
    /// The control state to store once an expired pause was dropped.
    pub expired_fix: Option<NativeQueueControlState>,
}

impl From<RepoControlRestore> for NativeQueueRepoControlRestore {
    fn from(plan: RepoControlRestore) -> Self {
        Self {
            repo_id: plan.repo_id,
            root_path: plan.root_path,
            apply: plan.apply,
            pause_repo: plan.pause_repo,
            pause_reason_json: plan.pause_reason_json,
            queue_pause_active: plan.queue_pause_active,
            queue_paused_until: plan.queue_paused_until,
            autopilot_pause_active: plan.autopilot_pause_active,
            autopilot_paused_until: plan.autopilot_paused_until,
            task_delay_minutes: plan.task_delay_minutes,
            autopilot_task_delay_minutes: plan.autopilot_task_delay_minutes,
            pr_gate_json: plan.pr_gate_json,
            expired_fix: plan.expired_fix.map(control_out),
        }
    }
}

/// Restored rows of one repo; `rootPath` absent means skipped.
#[napi(object)]
pub struct NativeQueueRestoreGroup {
    pub repo_id: String,
    pub root_path: Option<String>,
    pub count: u32,
    pub items_json: String,
}

impl From<RestoreGroup> for NativeQueueRestoreGroup {
    fn from(group: RestoreGroup) -> Self {
        Self {
            repo_id: group.repo_id,
            root_path: group.root_path,
            count: group.count,
            items_json: group.items_json,
        }
    }
}

/// What restart does with one interrupted running task: `action` is
/// `compaction-failed | need-retention | settled | requeue`.
#[napi(object)]
pub struct NativeQueueRunningRestore {
    pub action: String,
    pub chat: Option<bool>,
    pub process_id: Option<String>,
    pub history_cutoff_turn_index: Option<f64>,
}

/// The task ids a remote request still needs, per workspace.
#[napi(object)]
pub struct NativeQueueRetainedTasks {
    pub workspace_id: String,
    pub task_ids: Vec<String>,
}

/// The queue persistence state of one shared `NativeDatabaseHandle`.
#[napi]
pub struct NativeQueuePersistenceHandle {
    inner: QueuePersistence,
}

#[napi]
impl NativeQueuePersistenceHandle {
    /// Creates `queue_repo_paths` when missing.
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        QueuePersistence::new(database.database.clone())
            .map(|inner| Self { inner })
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn repo_path_changed(&mut self, repo_id: String, root_path: String) -> Result<()> {
        self.inner.repo_path_changed(&repo_id, &root_path).map_err(to_napi_error)
    }

    #[napi]
    pub fn handle_change(
        &mut self,
        repo_id: String,
        root_path: String,
        event_json: String,
        snapshot: NativeQueueChangeSnapshot,
    ) -> Result<()> {
        let snapshot = ChangeSnapshot {
            has_manager: snapshot.has_manager,
            items_json: snapshot.items_json,
            control: snapshot.control.map(control_in),
            gate_json: snapshot.gate_json,
            repo_paused: snapshot.repo_paused.unwrap_or(false),
            pause_reason_json: snapshot.pause_reason_json,
        };
        self.inner
            .handle_change(&repo_id, &root_path, &event_json, &snapshot)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn load_repo_paths(&mut self) -> Result<Vec<NativeQueueRepoPath>> {
        Ok(self
            .inner
            .load_repo_paths()
            .map_err(to_napi_error)?
            .into_iter()
            .map(|(repo_id, root_path)| NativeQueueRepoPath { repo_id, root_path })
            .collect())
    }

    #[napi]
    pub fn repo_control_plans(&self, now: f64) -> Result<Vec<NativeQueueRepoControlRestore>> {
        Ok(self
            .inner
            .repo_control_plans(now)
            .map_err(to_napi_error)?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    #[napi]
    pub fn queued_groups(&self) -> Result<Vec<NativeQueueRestoreGroup>> {
        Ok(self.inner.queued_groups().map_err(to_napi_error)?.into_iter().map(Into::into).collect())
    }

    #[napi]
    pub fn running_groups(&self) -> Result<Vec<NativeQueueRestoreGroup>> {
        Ok(self
            .inner
            .running_groups()
            .map_err(to_napi_error)?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    #[napi]
    pub fn plan_running_restore(
        &self,
        task_json: String,
        repo_id: String,
        policy: String,
        retained: Option<bool>,
        now: f64,
    ) -> Result<NativeQueueRunningRestore> {
        // Any other name requeues nothing but never-started chats, as `fail` does.
        let policy = RestartPolicy::parse(&policy).unwrap_or(RestartPolicy::Fail);
        let plan = self
            .inner
            .plan_running_restore(&task_json, &repo_id, policy, retained, now)
            .map_err(to_napi_error)?;
        let simple = |action: &str| NativeQueueRunningRestore {
            action: action.to_owned(),
            chat: None,
            process_id: None,
            history_cutoff_turn_index: None,
        };
        Ok(match plan {
            RunningRestore::CompactionFailed => simple("compaction-failed"),
            RunningRestore::NeedRetention => simple("need-retention"),
            RunningRestore::Settled => simple("settled"),
            RunningRestore::Requeue { chat, process_id, history_cutoff_turn_index } => {
                NativeQueueRunningRestore {
                    action: "requeue".to_owned(),
                    chat: Some(chat),
                    process_id,
                    history_cutoff_turn_index,
                }
            }
        })
    }

    #[napi]
    pub fn terminal_workspaces(&self) -> Result<Vec<String>> {
        self.inner.terminal_workspaces().map_err(to_napi_error)
    }

    /// Workspaces left out of `retained` keep all their terminal rows.
    #[napi]
    pub fn clean_terminal_tasks(&self, retained: Vec<NativeQueueRetainedTasks>) -> Result<u32> {
        let retained: HashMap<String, HashSet<String>> = retained
            .into_iter()
            .map(|entry| (entry.workspace_id, entry.task_ids.into_iter().collect()))
            .collect();
        self.inner.clean_terminal_tasks(&retained).map_err(to_napi_error)
    }
}

/// Every queue change event type with the manager state it persists.
#[napi]
pub fn queue_change_kinds() -> Vec<NativeQueueChangeKind> {
    change_kind_table()
        .into_iter()
        .map(|(event_type, kind)| NativeQueueChangeKind {
            event_type: event_type.to_owned(),
            kind: kind.to_owned(),
        })
        .collect()
}
