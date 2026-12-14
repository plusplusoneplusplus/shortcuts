//! N-API bindings for the queue store: `queue_tasks` rows and per-repo
//! `queue_repo_state`.
//!
//! Synchronous on the shared database's writer connection, like the process
//! store, so calls join an enclosing `NativeDatabase.transaction`. forge
//! serializes tasks to rows and back.

use coc_native_core::sqlite::{Database, Value};
use coc_native_core::store::queue::{self, QueueControlState};
use napi::bindgen_prelude::Either4;
use napi::Result;
use napi_derive::napi;

use crate::process_store::core_row;
use crate::sqlite::{
    to_core_value, to_js_row, to_js_rows, to_napi_error, JsSqliteRow, NativeDatabaseHandle,
};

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

    /// Insert or replace a task or pause-marker row.
    #[napi(ts_args_type = "row: Record<string, number | string | Buffer | null>")]
    pub fn upsert_queue_task(&self, row: JsSqliteRow) -> Result<()> {
        queue::upsert_queue_task(&self.database, &core_row(row)).map_err(to_napi_error)
    }

    #[napi]
    pub fn remove_queue_task(&self, id: String) -> Result<f64> {
        queue::remove_queue_task(&self.database, &id)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// Rows in queue order; `tasksOnly` leaves out pause markers.
    #[napi(ts_return_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub fn get_queue_task_rows(
        &self,
        repo_id: Option<String>,
        statuses: Option<Vec<String>>,
        tasks_only: bool,
    ) -> Result<Vec<JsSqliteRow>> {
        queue::get_queue_task_rows(
            &self.database,
            repo_id.as_deref(),
            &statuses.unwrap_or_default(),
            tasks_only,
        )
        .map(to_js_rows)
        .map_err(to_napi_error)
    }

    #[napi]
    pub fn clear_queue_tasks(&self, repo_id: Option<String>) -> Result<f64> {
        queue::clear_queue_tasks(&self.database, repo_id.as_deref())
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Record<string, number | string | Buffer | null> | null")]
    pub fn get_queue_repo_state_row(&self, repo_id: String) -> Result<Option<JsSqliteRow>> {
        queue::get_queue_repo_state_row(&self.database, &repo_id)
            .map(|row| row.map(to_js_row))
            .map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub fn get_all_queue_repo_state_rows(&self) -> Result<Vec<JsSqliteRow>> {
        queue::get_all_queue_repo_state_rows(&self.database).map(to_js_rows).map_err(to_napi_error)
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
