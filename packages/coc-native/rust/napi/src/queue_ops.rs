//! N-API bindings for coc's queue routing rules
//! (`coc_native_core::queue_ops`): the request checks of `queue-ops`, its
//! history merge and the router's repo id <-> path registry.
//!
//! Unknown values cross as [`QueueOpInput`] (`typeof`, number, `String()`);
//! a rejected check answers `error` with the status and message.
//! History rows never cross: the merge reads their keys and answers indices.

use coc_native_core::queue_ops::history::{merge_history, HistoryQuery, HistoryRowKey};
use coc_native_core::queue_ops::input::{self, JsInput, OpError};
use coc_native_core::queue_ops::repo_paths::{RepoIdPaths, RepoMove};
use napi_derive::napi;

/// An unknown JavaScript value.
#[napi(object)]
pub struct QueueOpInput {
    /// `typeof` (`null` for null).
    pub kind: String,
    pub number: Option<f64>,
    /// `String(value)`.
    pub text: String,
}

fn js(v: QueueOpInput) -> JsInput {
    JsInput { kind: v.kind, number: v.number, text: v.text }
}

#[napi(object)]
pub struct QueueOpRejection {
    pub status: u32,
    pub message: String,
}

fn rejection(e: OpError) -> QueueOpRejection {
    QueueOpRejection { status: u32::from(e.status), message: e.message }
}

/// A check's answer: `error`, or the text value (absent for `undefined`).
#[napi(object)]
pub struct QueueOpTextAnswer {
    pub error: Option<QueueOpRejection>,
    pub value: Option<String>,
}

/// A check's answer: `error`, or the number (absent for `undefined`).
#[napi(object)]
pub struct QueueOpNumberAnswer {
    pub error: Option<QueueOpRejection>,
    pub value: Option<f64>,
}

fn text(r: Result<Option<String>, OpError>) -> QueueOpTextAnswer {
    match r {
        Ok(value) => QueueOpTextAnswer { error: None, value },
        Err(e) => QueueOpTextAnswer { error: Some(rejection(e)), value: None },
    }
}

fn number(r: Result<Option<f64>, OpError>) -> QueueOpNumberAnswer {
    match r {
        Ok(value) => QueueOpNumberAnswer { error: None, value },
        Err(e) => QueueOpNumberAnswer { error: Some(rejection(e)), value: None },
    }
}

#[napi]
pub fn queue_op_pause_scope(value: QueueOpInput) -> QueueOpTextAnswer {
    text(input::pause_scope(&js(value)).map(|s| s.map(str::to_owned)))
}

#[napi]
pub fn queue_op_required_scope(value: QueueOpInput) -> QueueOpTextAnswer {
    text(input::required_scope(&js(value)).map(|s| Some(s.to_owned())))
}

#[napi]
pub fn queue_op_duration_hours(value: QueueOpInput) -> QueueOpNumberAnswer {
    number(input::duration_hours(&js(value)))
}

/// `until_parsed` is `Date.parse(String(until))` for a non-number `until`.
#[napi]
pub fn queue_op_pause_until(
    duration_hours: QueueOpInput,
    until: QueueOpInput,
    until_parsed: f64,
    now: f64,
) -> QueueOpNumberAnswer {
    number(input::pause_until(&js(duration_hours), &js(until), until_parsed, now))
}

#[napi(object)]
pub struct QueueOpTaskDelayAnswer {
    pub error: Option<QueueOpRejection>,
    pub scope: Option<String>,
    /// Absent for `null`.
    pub delay_minutes: Option<f64>,
}

#[napi]
pub fn queue_op_task_delay(
    scope: QueueOpInput,
    delay_minutes: QueueOpInput,
) -> QueueOpTaskDelayAnswer {
    match input::task_delay(&js(scope), &js(delay_minutes)) {
        Ok((scope, delay_minutes)) => {
            QueueOpTaskDelayAnswer { error: None, scope: Some(scope.to_owned()), delay_minutes }
        }
        Err(e) => {
            QueueOpTaskDelayAnswer { error: Some(rejection(e)), scope: None, delay_minutes: None }
        }
    }
}

#[napi(object)]
pub struct QueueOpPauseMarkerAnswer {
    pub error: Option<QueueOpRejection>,
    pub after_index: Option<f64>,
    pub duration_hours: Option<f64>,
    pub scope: Option<String>,
}

#[napi]
pub fn queue_op_pause_marker(
    after_index: QueueOpInput,
    duration_hours: QueueOpInput,
    scope: QueueOpInput,
) -> QueueOpPauseMarkerAnswer {
    match input::pause_marker(&js(after_index), &js(duration_hours), &js(scope)) {
        Ok(m) => QueueOpPauseMarkerAnswer {
            error: None,
            after_index: Some(m.after_index),
            duration_hours: m.duration_hours,
            scope: m.scope.map(str::to_owned),
        },
        Err(e) => QueueOpPauseMarkerAnswer {
            error: Some(rejection(e)),
            after_index: None,
            duration_hours: None,
            scope: None,
        },
    }
}

#[napi]
pub fn queue_op_position(value: QueueOpInput) -> QueueOpNumberAnswer {
    number(input::position(&js(value)).map(Some))
}

#[napi]
pub fn queue_op_fail_reason(value: QueueOpInput) -> String {
    input::fail_reason(&js(value))
}

#[napi]
pub fn queue_op_type_filter(value: QueueOpInput) -> QueueOpTextAnswer {
    text(input::type_filter(&js(value)))
}

/// What the history merge reads of a row.
#[napi(object)]
pub struct QueueHistoryRowKey {
    pub id: Option<String>,
    pub r#type: Option<String>,
    /// `String(row.status)`.
    pub status: String,
    /// `Number(row.completedAt)`; absent for null or undefined.
    pub completed_at: Option<f64>,
    pub created_at: Option<f64>,
}

fn row_key(k: QueueHistoryRowKey) -> HistoryRowKey {
    HistoryRowKey {
        id: k.id,
        r#type: k.r#type,
        status: k.status,
        completed_at: k.completed_at,
        created_at: k.created_at,
    }
}

#[napi(object)]
pub struct QueueHistoryQuery {
    pub r#type: Option<String>,
    pub status: Option<Vec<String>>,
    pub limit: Option<f64>,
}

/// The rows to answer, as indices into `memory` followed by `persisted`.
#[napi]
pub fn queue_merge_history(
    memory: Vec<QueueHistoryRowKey>,
    persisted: Vec<QueueHistoryRowKey>,
    query: QueueHistoryQuery,
) -> Vec<u32> {
    let memory: Vec<_> = memory.into_iter().map(row_key).collect();
    let persisted: Vec<_> = persisted.into_iter().map(row_key).collect();
    let query = HistoryQuery { r#type: query.r#type, status: query.status, limit: query.limit };
    merge_history(&memory, &persisted, &query).into_iter().map(|i| i as u32).collect()
}

#[napi(object)]
pub struct QueueRepoMove {
    pub previous: String,
    pub next: String,
}

fn repo_move(m: RepoMove) -> QueueRepoMove {
    QueueRepoMove { previous: m.previous, next: m.next }
}

/// One router's repo id <-> path registry. `win32` picks Node's path
/// flavour and `cwd` is `process.cwd()` at the call.
#[napi]
pub struct NativeRepoIdPathsHandle {
    inner: RepoIdPaths,
}

impl Default for NativeRepoIdPathsHandle {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl NativeRepoIdPathsHandle {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { inner: RepoIdPaths::new() }
    }

    #[napi]
    pub fn path_for(&self, repo_id: String) -> Option<String> {
        self.inner.path_for(&repo_id)
    }

    #[napi]
    pub fn id_at(&self, win32: bool, cwd: String, root_path: String) -> Option<String> {
        self.inner.id_at(win32, &cwd, &root_path)
    }

    #[napi]
    pub fn id_for(&self, win32: bool, cwd: String, root_path: String) -> String {
        self.inner.id_for(win32, &cwd, &root_path)
    }

    #[napi]
    pub fn planned_move(
        &self,
        win32: bool,
        cwd: String,
        repo_id: String,
        root_path: String,
    ) -> Option<QueueRepoMove> {
        self.inner.planned_move(win32, &cwd, &repo_id, &root_path).map(repo_move)
    }

    #[napi]
    pub fn register(
        &mut self,
        win32: bool,
        cwd: String,
        repo_id: String,
        root_path: String,
    ) -> Option<QueueRepoMove> {
        self.inner.register(win32, &cwd, &repo_id, &root_path).map(repo_move)
    }

    #[napi]
    pub fn clear(&mut self) {
        self.inner.clear();
    }
}
