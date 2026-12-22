//! N-API binding for the web terminal's session bookkeeping
//! (`core::terminal_sessions`): the session registry and the on-disk
//! persistence. `src/terminal-sessions.ts` wraps it; the PTY handles, the
//! debounce timers and the callbacks stay in TypeScript.
//!
//! Every call is synchronous, as the TypeScript it replaced was: the
//! shutdown flush must reach disk before the process exits, and each write
//! is at most ~1 MiB per session, debounced.

use coc_native_core::terminal_sessions::{
    self as core, InputCheck, LoadedTerminalSession, PersistedTerminalMeta, RestartRefusal,
    SessionStatus, TerminalPersistence, TerminalRegistry,
};
use napi::bindgen_prelude::Buffer;
use napi::{Error, Result, Status};
use napi_derive::napi;

fn status_from(value: &str) -> SessionStatus {
    if value == "running" {
        SessionStatus::Running
    } else {
        SessionStatus::Exited
    }
}

/// A session's `.json` record.
#[napi(object)]
pub struct NativeTerminalMeta {
    pub id: String,
    pub workspace_id: String,
    pub shell: String,
    pub cwd: String,
    pub title: String,
    pub created_at: f64,
    pub last_activity: f64,
    /// `"running"` or `"exited"`.
    pub status: String,
    pub exited_at: Option<f64>,
    pub exit_code: Option<f64>,
    pub truncated: bool,
}

impl From<PersistedTerminalMeta> for NativeTerminalMeta {
    fn from(meta: PersistedTerminalMeta) -> Self {
        Self {
            id: meta.id,
            workspace_id: meta.workspace_id,
            shell: meta.shell,
            cwd: meta.cwd,
            title: meta.title,
            created_at: meta.created_at,
            last_activity: meta.last_activity,
            status: meta.status.as_str().to_owned(),
            exited_at: meta.exited_at,
            exit_code: meta.exit_code,
            truncated: meta.truncated,
        }
    }
}

impl From<NativeTerminalMeta> for PersistedTerminalMeta {
    fn from(meta: NativeTerminalMeta) -> Self {
        Self {
            id: meta.id,
            workspace_id: meta.workspace_id,
            shell: meta.shell,
            cwd: meta.cwd,
            title: meta.title,
            created_at: meta.created_at,
            last_activity: meta.last_activity,
            status: status_from(&meta.status),
            exited_at: meta.exited_at,
            exit_code: meta.exit_code,
            truncated: meta.truncated,
        }
    }
}

#[napi(object)]
pub struct NativeLoadedTerminalSession {
    pub meta: NativeTerminalMeta,
    /// Raw scrollback bytes; empty when the `.log` is missing.
    pub scrollback: Buffer,
}

/// `<dataDir>/repos/<workspaceId>/terminals`.
#[napi]
pub fn terminal_persistence_dir(data_dir: String, workspace_id: String) -> String {
    TerminalPersistence::new(data_dir).dir_for(&workspace_id)
}

#[napi]
pub fn terminal_persistence_meta_path(
    data_dir: String,
    workspace_id: String,
    session_id: String,
) -> String {
    TerminalPersistence::new(data_dir).meta_path(&workspace_id, &session_id)
}

#[napi]
pub fn terminal_persistence_log_path(
    data_dir: String,
    workspace_id: String,
    session_id: String,
) -> String {
    TerminalPersistence::new(data_dir).log_path(&workspace_id, &session_id)
}

/// Write a session's metadata and scrollback atomically. Throws on IO errors.
#[napi]
pub fn terminal_persistence_save(
    data_dir: String,
    meta: NativeTerminalMeta,
    scrollback: Buffer,
) -> Result<()> {
    TerminalPersistence::new(data_dir)
        .save(&meta.into(), &scrollback)
        .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
}

/// Every persisted session of a workspace, as `exited`; corrupt entries skipped.
#[napi]
pub fn terminal_persistence_load(
    data_dir: String,
    workspace_id: String,
) -> Vec<NativeLoadedTerminalSession> {
    TerminalPersistence::new(data_dir).load(&workspace_id).into_iter().map(loaded).collect()
}

/// Delete both files of a session; missing files are fine.
#[napi]
pub fn terminal_persistence_remove(data_dir: String, workspace_id: String, session_id: String) {
    TerminalPersistence::new(data_dir).remove(&workspace_id, &session_id);
}

fn loaded(session: LoadedTerminalSession) -> NativeLoadedTerminalSession {
    NativeLoadedTerminalSession { meta: session.meta.into(), scrollback: session.scrollback.into() }
}

/// The dim rule a restarted session's scrollback gets, for `Date` `atMs`.
#[napi]
pub fn terminal_restart_separator(at_ms: f64) -> String {
    core::restart_separator(at_ms)
}

/// One session's state, without its scrollback.
#[napi(object)]
pub struct NativeTerminalSession {
    pub id: String,
    pub workspace_id: String,
    pub cols: u32,
    pub rows: u32,
    pub shell: String,
    pub cwd: String,
    pub title: String,
    pub created_at: f64,
    pub last_activity: f64,
    pub status: String,
    pub exited_at: Option<f64>,
    pub exit_code: Option<f64>,
    pub buffer_bytes: u32,
    pub truncated: bool,
}

#[napi(object)]
pub struct NativeTerminalScrollback {
    pub data: String,
    pub truncated: bool,
}

/// `kind` is `"ok"` (with `workspaceId`, `cwd`, `cwdFallback`),
/// `"not-found"` or `"running"`.
#[napi(object)]
pub struct NativeTerminalRestartPlan {
    pub kind: String,
    pub workspace_id: Option<String>,
    pub cwd: Option<String>,
    pub cwd_fallback: Option<bool>,
}

/// The session map. Timestamps (`now`) are the caller's `Date.now()`.
#[napi]
pub struct NativeTerminalRegistry {
    inner: TerminalRegistry,
}

#[napi]
impl NativeTerminalRegistry {
    /// `dataDir` enables persistence under `<dataDir>/repos/<id>/terminals`.
    #[napi(constructor)]
    pub fn new(
        data_dir: Option<String>,
        max_sessions: Option<u32>,
        max_closed_sessions: Option<u32>,
    ) -> Self {
        Self { inner: TerminalRegistry::new(data_dir, max_sessions, max_closed_sessions) }
    }

    #[napi(getter)]
    pub fn persistence_enabled(&self) -> bool {
        self.inner.persistence_enabled()
    }

    #[napi(getter)]
    pub fn size(&self) -> u32 {
        self.inner.len() as u32
    }

    #[napi(getter)]
    pub fn live_size(&self) -> u32 {
        self.inner.live_count() as u32
    }

    #[napi]
    pub fn session_ids(&self) -> Vec<String> {
        self.inner.ids()
    }

    /// The error message for one more live session, if the cap is reached.
    #[napi]
    pub fn capacity_error(&self) -> Option<String> {
        self.inner.capacity_error()
    }

    /// Register a spawned PTY's session, persist it, and return its new id.
    #[napi]
    pub fn create(
        &mut self,
        workspace_id: String,
        shell: String,
        cwd: String,
        cols: u32,
        rows: u32,
        now: f64,
    ) -> String {
        self.inner.create(&workspace_id, &shell, &cwd, cols, rows, now).id.clone()
    }

    /// `false` when the session is gone: schedule no flush.
    #[napi]
    pub fn record_output(&mut self, id: String, data: String, now: f64) -> bool {
        self.inner.record_output(&id, &data, now)
    }

    /// `false` when the exit was ignored (destroyed, flushed at shutdown, or
    /// already exited).
    #[napi]
    pub fn record_exit(&mut self, id: String, exit_code: f64, now: f64) -> bool {
        self.inner.record_exit(&id, exit_code, now)
    }

    /// `"live"` (activity stamped), `"not-found"` or `"exited"`.
    #[napi]
    pub fn touch_live(&mut self, id: String, now: f64) -> String {
        match self.inner.touch_live(&id, now) {
            InputCheck::Live => "live",
            InputCheck::NotFound => "not-found",
            InputCheck::Exited => "exited",
        }
        .to_owned()
    }

    #[napi]
    pub fn set_size(&mut self, id: String, cols: u32, rows: u32) {
        self.inner.set_size(&id, cols, rows);
    }

    #[napi]
    pub fn set_title(&mut self, id: String, title: String) {
        self.inner.set_title(&id, &title);
    }

    #[napi]
    pub fn session(&self, id: String) -> Option<NativeTerminalSession> {
        self.inner.get(&id).map(|s| NativeTerminalSession {
            id: s.id.clone(),
            workspace_id: s.workspace_id.clone(),
            cols: s.cols,
            rows: s.rows,
            shell: s.shell.clone(),
            cwd: s.cwd.clone(),
            title: s.title.clone(),
            created_at: s.created_at,
            last_activity: s.last_activity,
            status: s.status.as_str().to_owned(),
            exited_at: s.exited_at,
            exit_code: s.exit_code,
            buffer_bytes: s.scrollback.bytes() as u32,
            truncated: s.scrollback.truncated(),
        })
    }

    #[napi]
    pub fn scrollback(&self, id: String) -> Option<NativeTerminalScrollback> {
        self.inner
            .scrollback(&id)
            .map(|(data, truncated)| NativeTerminalScrollback { data, truncated })
    }

    /// Ids of a workspace's sessions (hydrating it first), in map order.
    #[napi]
    pub fn session_ids_by_workspace(&mut self, workspace_id: String) -> Vec<String> {
        self.inner.by_workspace(&workspace_id).into_iter().map(|s| s.id.clone()).collect()
    }

    #[napi]
    pub fn hydrate(&mut self, workspace_id: String) {
        self.inner.hydrate(&workspace_id);
    }

    #[napi]
    pub fn plan_restart(&self, id: String, fallback_cwd: String) -> NativeTerminalRestartPlan {
        match self.inner.plan_restart(&id, &fallback_cwd) {
            Ok(plan) => NativeTerminalRestartPlan {
                kind: "ok".into(),
                workspace_id: Some(plan.workspace_id),
                cwd: Some(plan.cwd),
                cwd_fallback: Some(plan.cwd_fallback),
            },
            Err(refusal) => NativeTerminalRestartPlan {
                kind: match refusal {
                    RestartRefusal::NotFound => "not-found",
                    RestartRefusal::Running => "running",
                }
                .into(),
                workspace_id: None,
                cwd: None,
                cwd_fallback: None,
            },
        }
    }

    #[napi]
    pub fn finish_restart(&mut self, old_id: String, new_id: String, now: f64) -> bool {
        self.inner.finish_restart(&old_id, &new_id, now)
    }

    #[napi]
    pub fn destroy(&mut self, id: String) -> bool {
        self.inner.destroy(&id)
    }

    /// Flush running sessions as shut down, forget all; returns the ids that
    /// were running.
    #[napi]
    pub fn destroy_all(&mut self, now: f64) -> Vec<String> {
        self.inner.destroy_all(now)
    }

    #[napi]
    pub fn flush(&self, id: String) {
        self.inner.flush(&id);
    }
}
