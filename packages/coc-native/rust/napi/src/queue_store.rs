//! N-API bindings for the queue store: `queue_tasks` rows and per-repo
//! `queue_repo_state`.
//!
//! Synchronous on the shared database's writer connection, like the process
//! store, so calls join an enclosing `NativeDatabase.transaction`. Tasks,
//! pause markers and repo states cross as JSON and are mapped to and from
//! rows in Rust (`store::queue_domain`).

use coc_native_core::sqlite::{Database, Value};
use coc_native_core::store::queue::{self, QueueControlState};
use coc_native_core::store::queue_domain;
use napi::bindgen_prelude::Either4;
use napi::Result;
use napi_derive::napi;

use crate::sqlite::{to_core_value, to_napi_error, NativeDatabaseHandle};

#[napi(object)]
pub struct NativeQueueControlState {
    pub queue_paused: bool,
    pub queue_paused_until: Option<f64>,
    pub autopilot_paused: bool,
    pub autopilot_paused_until: Option<f64>,
    pub task_delay_minutes: Option<f64>,
    pub autopilot_task_delay_minutes: Option<f64>,
}

fn number(value: Option<f64>) -> Value {
    value.map_or(Value::Null, |value| to_core_value(Either4::A(value)))
}

/// The queue store's queries over one shared `NativeDatabaseHandle`.
#[napi]
pub struct NativeQueueStoreHandle {
    database: Database,
}

#[napi]
impl NativeQueueStoreHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Self {
        Self { database: database.database.clone() }
    }

    /// Insert or replace a task, from `JSON.stringify` of a `QueuedTask`.
    #[napi]
    pub fn upsert_queue_task_json(
        &self,
        task_json: String,
        queue_position: Option<f64>,
    ) -> Result<()> {
        queue_domain::upsert_queue_task_json(&self.database, &task_json, queue_position)
            .map_err(to_napi_error)
    }

    /// Insert or replace a task or pause marker, from `JSON.stringify` of a
    /// `QueueItem`; `repoId` stands in for a marker without one.
    #[napi]
    pub fn upsert_queue_item_json(
        &self,
        item_json: String,
        repo_id: String,
        queue_position: Option<f64>,
    ) -> Result<()> {
        queue_domain::upsert_queue_item_json(&self.database, &item_json, &repo_id, queue_position)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn remove_queue_task(&self, id: String) -> Result<f64> {
        queue::remove_queue_task(&self.database, &id)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// Remove a chat's finished tasks; how many there were.
    #[napi]
    pub fn remove_finished_tasks_of(&self, process_id: String) -> Result<f64> {
        queue::remove_finished_tasks_of(&self.database, &process_id)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// `QueuedTask[]` as JSON, in queue order (no pause markers).
    #[napi]
    pub fn get_queue_tasks_json(
        &self,
        repo_id: Option<String>,
        statuses: Option<Vec<String>>,
    ) -> Result<String> {
        queue_domain::get_queue_tasks_json(
            &self.database,
            repo_id.as_deref(),
            &statuses.unwrap_or_default(),
        )
        .map_err(to_napi_error)
    }

    /// `QueueItem[]` (tasks and pause markers) as JSON, in queue order.
    #[napi]
    pub fn get_queue_items_json(
        &self,
        repo_id: Option<String>,
        statuses: Option<Vec<String>>,
    ) -> Result<String> {
        queue_domain::get_queue_items_json(
            &self.database,
            repo_id.as_deref(),
            &statuses.unwrap_or_default(),
        )
        .map_err(to_napi_error)
    }

    #[napi]
    pub fn clear_queue_tasks(&self, repo_id: Option<String>) -> Result<f64> {
        queue::clear_queue_tasks(&self.database, repo_id.as_deref())
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// A repo's `QueueRepoState` as JSON, or `null` when it has none.
    #[napi]
    pub fn get_queue_repo_state_json(&self, repo_id: String) -> Result<Option<String>> {
        queue_domain::get_queue_repo_state_json(&self.database, &repo_id).map_err(to_napi_error)
    }

    /// Every repo's state as JSON `[repoId, QueueRepoState]` pairs.
    #[napi]
    pub fn get_all_queue_repo_states_json(&self) -> Result<String> {
        queue_domain::get_all_queue_repo_states_json(&self.database).map_err(to_napi_error)
    }

    /// `pauseReason` is JSON.
    #[napi]
    pub fn set_queue_repo_state(
        &self,
        repo_id: String,
        is_paused: bool,
        pause_reason: Option<String>,
    ) -> Result<()> {
        queue::set_queue_repo_state(&self.database, &repo_id, is_paused, pause_reason.as_deref())
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn set_queue_control_state(
        &self,
        repo_id: String,
        state: NativeQueueControlState,
    ) -> Result<()> {
        let state = QueueControlState {
            queue_paused: state.queue_paused,
            queue_paused_until: number(state.queue_paused_until),
            autopilot_paused: state.autopilot_paused,
            autopilot_paused_until: number(state.autopilot_paused_until),
            task_delay_minutes: number(state.task_delay_minutes),
            autopilot_task_delay_minutes: number(state.autopilot_task_delay_minutes),
        };
        queue::set_queue_control_state(&self.database, &repo_id, &state).map_err(to_napi_error)
    }

    /// `gate` is JSON; `null` clears it.
    #[napi]
    pub fn set_repo_gate_state(&self, repo_id: String, gate: Option<String>) -> Result<()> {
        queue::set_repo_gate_state(&self.database, &repo_id, gate.as_deref()).map_err(to_napi_error)
    }

    #[napi]
    pub fn remove_queue_repo_state(&self, repo_id: String) -> Result<f64> {
        queue::remove_queue_repo_state(&self.database, &repo_id)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }
}
