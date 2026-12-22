//! The terminal session map.
//!
//! The registry holds every session's metadata and scrollback; the PTY
//! handles stay with the caller, which reports their output and exit here.
//! Sessions keep insertion order (listings follow it). An exited session
//! stays as a tombstone (listed, replayable, restartable) until it is
//! evicted, restarted or explicitly destroyed.
//!
//! A destroyed session is gone for good: a PTY exit that arrives after
//! `destroy` (or after the shutdown flush in `destroy_all`) finds no session
//! and is ignored, so it can no longer re-create the deleted files.

use std::collections::HashSet;
use std::path::Path;

use super::persistence::{LoadedTerminalSession, PersistedTerminalMeta, TerminalPersistence};
use super::scrollback::Scrollback;
use super::{
    restart_separator, SessionStatus, DEFAULT_COLS, DEFAULT_ROWS, MAX_CLOSED_SESSIONS,
    MAX_LIVE_SESSIONS, SERVER_SHUTDOWN_EXIT_CODE,
};
use crate::forge_skills::node_path;

/// One session's bookkeeping (everything but the PTY handle).
#[derive(Clone, Debug)]
pub struct TerminalSession {
    pub id: String,
    pub workspace_id: String,
    pub cols: u32,
    pub rows: u32,
    pub shell: String,
    pub cwd: String,
    pub title: String,
    pub created_at: f64,
    pub last_activity: f64,
    pub status: SessionStatus,
    pub exited_at: Option<f64>,
    pub exit_code: Option<f64>,
    pub scrollback: Scrollback,
}

impl TerminalSession {
    fn meta(&self) -> PersistedTerminalMeta {
        PersistedTerminalMeta {
            id: self.id.clone(),
            workspace_id: self.workspace_id.clone(),
            shell: self.shell.clone(),
            cwd: self.cwd.clone(),
            title: self.title.clone(),
            created_at: self.created_at,
            last_activity: self.last_activity,
            status: self.status,
            exited_at: self.exited_at,
            exit_code: self.exit_code,
            truncated: self.scrollback.truncated(),
        }
    }
}

/// Whether a session can take input or a resize.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputCheck {
    Live,
    NotFound,
    Exited,
}

/// Where a restart respawns its shell.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RestartPlan {
    pub workspace_id: String,
    pub cwd: String,
    /// The recorded directory was gone, so `cwd` is the fallback.
    pub cwd_fallback: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RestartRefusal {
    NotFound,
    /// The session still has a live PTY; restarting would orphan it.
    Running,
}

#[derive(Debug)]
pub struct TerminalRegistry {
    sessions: Vec<TerminalSession>,
    persistence: Option<TerminalPersistence>,
    max_live: u32,
    max_closed: u32,
    hydrated: HashSet<String>,
}

impl TerminalRegistry {
    /// `data_dir` enables persistence; `None` keeps everything in memory.
    pub fn new(data_dir: Option<String>, max_live: Option<u32>, max_closed: Option<u32>) -> Self {
        Self {
            sessions: Vec::new(),
            persistence: data_dir.filter(|dir| !dir.is_empty()).map(TerminalPersistence::new),
            max_live: max_live.unwrap_or(MAX_LIVE_SESSIONS),
            max_closed: max_closed.unwrap_or(MAX_CLOSED_SESSIONS),
            hydrated: HashSet::new(),
        }
    }

    pub fn persistence_enabled(&self) -> bool {
        self.persistence.is_some()
    }

    pub fn persistence(&self) -> Option<&TerminalPersistence> {
        self.persistence.as_ref()
    }

    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }

    /// Sessions with a live PTY.
    pub fn live_count(&self) -> usize {
        self.sessions.iter().filter(|s| s.status == SessionStatus::Running).count()
    }

    pub fn ids(&self) -> Vec<String> {
        self.sessions.iter().map(|s| s.id.clone()).collect()
    }

    pub fn get(&self, id: &str) -> Option<&TerminalSession> {
        self.sessions.iter().find(|s| s.id == id)
    }

    fn get_mut(&mut self, id: &str) -> Option<&mut TerminalSession> {
        self.sessions.iter_mut().find(|s| s.id == id)
    }

    fn position(&self, id: &str) -> Option<usize> {
        self.sessions.iter().position(|s| s.id == id)
    }

    /// The error a new live session would hit at the cap, if any.
    pub fn capacity_error(&self) -> Option<String> {
        (self.live_count() >= self.max_live as usize).then(|| {
            format!(
                "Maximum terminal sessions ({}) reached. Close a terminal before opening a new one.",
                self.max_live
            )
        })
    }

    /// Register a freshly spawned PTY's session and persist it. The title is
    /// the shell's basename.
    pub fn create(
        &mut self,
        workspace_id: &str,
        shell: &str,
        cwd: &str,
        cols: u32,
        rows: u32,
        now: f64,
    ) -> &TerminalSession {
        let id = loop {
            let candidate = generate_session_id();
            if self.position(&candidate).is_none() {
                break candidate;
            }
        };
        self.sessions.push(TerminalSession {
            id,
            workspace_id: workspace_id.to_owned(),
            cols,
            rows,
            shell: shell.to_owned(),
            cwd: cwd.to_owned(),
            title: node_path::basename(shell),
            created_at: now,
            last_activity: now,
            status: SessionStatus::Running,
            exited_at: None,
            exit_code: None,
            scrollback: Scrollback::new(),
        });
        let index = self.sessions.len() - 1;
        self.persist_at(index);
        &self.sessions[index]
    }

    /// Record PTY output. `false` when the session is gone (destroyed), in
    /// which case nothing is buffered and no flush should be scheduled.
    pub fn record_output(&mut self, id: &str, data: &str, now: f64) -> bool {
        let Some(session) = self.get_mut(id) else {
            return false;
        };
        session.last_activity = now;
        session.scrollback.append(data);
        true
    }

    /// Record a PTY exit: the session becomes an `exited` tombstone, is
    /// persisted, and the oldest tombstones beyond the cap are evicted.
    /// Returns `false` (and touches nothing, on disk or in memory) when the
    /// session is unknown or no longer running: a session destroyed or
    /// flushed at shutdown before its PTY died must stay as it was left.
    pub fn record_exit(&mut self, id: &str, exit_code: f64, now: f64) -> bool {
        let Some(index) = self.position(id) else {
            return false;
        };
        let session = &mut self.sessions[index];
        if session.status != SessionStatus::Running {
            return false;
        }
        session.status = SessionStatus::Exited;
        session.exited_at = Some(now);
        session.exit_code = Some(exit_code);
        self.persist_at(index);
        self.evict_closed();
        true
    }

    /// Stamp activity for input (or a resize) on a live session.
    pub fn touch_live(&mut self, id: &str, now: f64) -> InputCheck {
        match self.get_mut(id) {
            None => InputCheck::NotFound,
            Some(session) if session.status == SessionStatus::Exited => InputCheck::Exited,
            Some(session) => {
                session.last_activity = now;
                InputCheck::Live
            }
        }
    }

    pub fn set_size(&mut self, id: &str, cols: u32, rows: u32) {
        if let Some(session) = self.get_mut(id) {
            session.cols = cols;
            session.rows = rows;
        }
    }

    pub fn set_title(&mut self, id: &str, title: &str) {
        if let Some(session) = self.get_mut(id) {
            session.title = title.to_owned();
        }
    }

    /// Scrollback for replay: decoded text and whether output was dropped.
    pub fn scrollback(&self, id: &str) -> Option<(String, bool)> {
        self.get(id).map(|s| (s.scrollback.text(), s.scrollback.truncated()))
    }

    /// Sessions of a workspace (after hydrating it), in insertion order.
    pub fn by_workspace(&mut self, workspace_id: &str) -> Vec<&TerminalSession> {
        self.hydrate(workspace_id);
        self.sessions.iter().filter(|s| s.workspace_id == workspace_id).collect()
    }

    /// Pull a workspace's persisted terminals in as `exited` tombstones, once
    /// per workspace per registry. Sessions already in the map win.
    pub fn hydrate(&mut self, workspace_id: &str) {
        let Some(persistence) = &self.persistence else {
            return;
        };
        if !self.hydrated.insert(workspace_id.to_owned()) {
            return;
        }
        for LoadedTerminalSession { meta, scrollback } in persistence.load(workspace_id) {
            if self.position(&meta.id).is_some() {
                continue;
            }
            let title = if !meta.title.is_empty() {
                meta.title
            } else {
                let base = node_path::basename(&meta.shell);
                if base.is_empty() {
                    "terminal".to_owned()
                } else {
                    base
                }
            };
            self.sessions.push(TerminalSession {
                id: meta.id,
                workspace_id: meta.workspace_id,
                cols: DEFAULT_COLS,
                rows: DEFAULT_ROWS,
                shell: meta.shell,
                cwd: meta.cwd,
                title,
                created_at: meta.created_at,
                last_activity: meta.last_activity,
                status: SessionStatus::Exited,
                exited_at: meta.exited_at,
                exit_code: meta.exit_code,
                scrollback: Scrollback::from_log(scrollback, meta.truncated),
            });
        }
        self.evict_closed();
    }

    /// Trim exited tombstones to the cap, oldest `exitedAt` first (a missing
    /// one counts as oldest), deleting each evicted entry's files.
    fn evict_closed(&mut self) {
        let mut closed: Vec<(f64, String)> = self
            .sessions
            .iter()
            .filter(|s| s.status == SessionStatus::Exited)
            .map(|s| (s.exited_at.unwrap_or(0.0), s.id.clone()))
            .collect();
        let excess = closed.len().saturating_sub(self.max_closed as usize);
        if excess == 0 {
            return;
        }
        // Stable, like `Array.prototype.sort`: equal times keep map order.
        closed.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        for (_, id) in closed.into_iter().take(excess) {
            if let Some(index) = self.position(&id) {
                let session = self.sessions.remove(index);
                if let Some(persistence) = &self.persistence {
                    persistence.remove(&session.workspace_id, &session.id);
                }
            }
        }
    }

    /// Check a restart and pick its directory: the recorded cwd when it is
    /// still a directory, else `fallback_cwd`.
    pub fn plan_restart(
        &self,
        id: &str,
        fallback_cwd: &str,
    ) -> Result<RestartPlan, RestartRefusal> {
        let old = self.get(id).ok_or(RestartRefusal::NotFound)?;
        if old.status == SessionStatus::Running {
            return Err(RestartRefusal::Running);
        }
        let exists = !old.cwd.is_empty() && Path::new(&old.cwd).is_dir();
        Ok(RestartPlan {
            workspace_id: old.workspace_id.clone(),
            cwd: if exists { old.cwd.clone() } else { fallback_cwd.to_owned() },
            cwd_fallback: !exists,
        })
    }

    /// Finish a restart once the replacement session `new_id` exists: it
    /// takes the old title and scrollback (then a dim restart rule, then its
    /// own output), and the old tombstone and its files go away.
    pub fn finish_restart(&mut self, old_id: &str, new_id: &str, now: f64) -> bool {
        let Some(old_index) = self.position(old_id) else {
            return false;
        };
        if self.position(new_id).is_none() {
            return false;
        }
        let old = self.sessions.remove(old_index);
        let new_index = self.position(new_id).expect("checked above");
        let session = &mut self.sessions[new_index];
        session.title = old.title.clone();
        let truncated = old.scrollback.truncated();
        let mut chunks = old.scrollback.into_chunks();
        chunks.push(restart_separator(now).into_bytes());
        chunks.extend(std::mem::take(&mut session.scrollback).into_chunks());
        session.scrollback.set_truncated(truncated);
        session.scrollback.rebuild(chunks);
        if let Some(persistence) = &self.persistence {
            persistence.remove(&old.workspace_id, &old.id);
        }
        self.persist_at(new_index);
        true
    }

    /// Explicit user kill: the session and its files go for good.
    pub fn destroy(&mut self, id: &str) -> bool {
        let Some(index) = self.position(id) else {
            return false;
        };
        let session = self.sessions.remove(index);
        if let Some(persistence) = &self.persistence {
            persistence.remove(&session.workspace_id, &session.id);
        }
        true
    }

    /// Shutdown: flush every running session to disk as `exited` with
    /// [`SERVER_SHUTDOWN_EXIT_CODE`], then forget all sessions. Returns the
    /// ids that were running (their PTYs are the caller's to kill).
    pub fn destroy_all(&mut self, now: f64) -> Vec<String> {
        let mut running = Vec::new();
        for index in 0..self.sessions.len() {
            let session = &mut self.sessions[index];
            if session.status == SessionStatus::Exited {
                continue;
            }
            session.status = SessionStatus::Exited;
            session.exited_at = Some(now);
            session.exit_code = Some(SERVER_SHUTDOWN_EXIT_CODE);
            running.push(session.id.clone());
            self.persist_at(index);
        }
        self.sessions.clear();
        running
    }

    /// Write a session to disk now, if it still exists.
    pub fn flush(&self, id: &str) {
        if let Some(index) = self.position(id) {
            self.persist_at(index);
        }
    }

    /// Best effort: a full disk or read-only data dir never takes a live
    /// terminal down with it.
    fn persist_at(&self, index: usize) {
        if let Some(persistence) = &self.persistence {
            let session = &self.sessions[index];
            let _ = persistence.save(&session.meta(), &session.scrollback.concat());
        }
    }
}

/// 12 random characters from `[a-z0-9]`.
fn generate_session_id() -> String {
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes = *uuid::Uuid::new_v4().as_bytes();
    // Bytes 6 and 8 carry the version and variant bits; skip them.
    [0usize, 1, 2, 3, 4, 5, 7, 9, 10, 11, 12, 13]
        .iter()
        .map(|&i| CHARS[bytes[i] as usize % CHARS.len()] as char)
        .collect()
}
