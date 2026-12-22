//! On-disk persistence for terminal sessions.
//!
//! Layout, per workspace:
//!   `<dataDir>/repos/<workspaceId>/terminals/<sessionId>.json` — metadata
//!   `<dataDir>/repos/<workspaceId>/terminals/<sessionId>.log`  — raw PTY output
//!
//! The `.log` is exactly the session's scrollback (raw bytes, ANSI escapes
//! included). Writes are synchronous and atomic (`<file>.tmp` + rename):
//! synchronous because the shutdown flush has to finish before the process
//! exits. Logs can hold secrets echoed into a shell, so the directory is
//! created 0700 and the files 0600 (no-ops on Windows).

use std::fs;
use std::io::{self, Write};
use std::path::Path;

use super::{SessionStatus, TERMINALS_DIR_NAME};
use crate::forge_skills::node_path;
use crate::transcripts::json::{write_js_number, write_js_string, Json};

/// The `.json` record.
#[derive(Clone, Debug, PartialEq)]
pub struct PersistedTerminalMeta {
    pub id: String,
    pub workspace_id: String,
    pub shell: String,
    pub cwd: String,
    pub title: String,
    pub created_at: f64,
    pub last_activity: f64,
    pub status: SessionStatus,
    pub exited_at: Option<f64>,
    pub exit_code: Option<f64>,
    pub truncated: bool,
}

impl PersistedTerminalMeta {
    /// `JSON.stringify(meta, null, 2)` with the TypeScript's key order;
    /// absent optional fields are left out as `undefined` was.
    pub fn to_json(&self) -> String {
        let string = |value: &str| {
            let mut out = String::new();
            write_js_string(&mut out, value);
            out
        };
        let number = |value: f64| {
            let mut out = String::new();
            write_js_number(&mut out, value);
            out
        };
        let mut fields = vec![
            ("id", string(&self.id)),
            ("workspaceId", string(&self.workspace_id)),
            ("shell", string(&self.shell)),
            ("cwd", string(&self.cwd)),
            ("title", string(&self.title)),
            ("createdAt", number(self.created_at)),
            ("lastActivity", number(self.last_activity)),
            ("status", string(self.status.as_str())),
        ];
        if let Some(exited_at) = self.exited_at {
            fields.push(("exitedAt", number(exited_at)));
        }
        if let Some(exit_code) = self.exit_code {
            fields.push(("exitCode", number(exit_code)));
        }
        fields.push(("truncated", self.truncated.to_string()));
        let body: Vec<String> =
            fields.iter().map(|(name, value)| format!("  \"{name}\": {value}")).collect();
        format!("{{\n{}\n}}", body.join(",\n"))
    }

    /// Validate a parsed `.json` payload. `None` for anything that is not a
    /// usable record (not an object, or no non-empty `workspaceId`), so a
    /// corrupt file is skipped rather than failing startup.
    pub fn parse(raw: &Json, fallback_id: &str) -> Option<Self> {
        if !raw.is_object() {
            return None;
        }
        let string = |name: &str| raw.get(name).and_then(Json::as_str);
        let number = |name: &str| match raw.get(name) {
            Some(Json::Num(n)) => Some(*n),
            _ => None,
        };
        let finite = |name: &str| number(name).filter(|n| n.is_finite()).unwrap_or(0.0);
        let workspace_id = string("workspaceId").filter(|s| !s.is_empty())?;
        Some(Self {
            id: string("id").filter(|s| !s.is_empty()).unwrap_or(fallback_id).to_owned(),
            workspace_id: workspace_id.to_owned(),
            shell: string("shell").unwrap_or("").to_owned(),
            cwd: string("cwd").unwrap_or("").to_owned(),
            title: string("title").unwrap_or("").to_owned(),
            created_at: finite("createdAt"),
            last_activity: finite("lastActivity"),
            status: if string("status") == Some("running") {
                SessionStatus::Running
            } else {
                SessionStatus::Exited
            },
            exited_at: number("exitedAt"),
            exit_code: number("exitCode"),
            truncated: matches!(raw.get("truncated"), Some(Json::Bool(true))),
        })
    }
}

/// One session read back from disk.
#[derive(Clone, Debug, PartialEq)]
pub struct LoadedTerminalSession {
    pub meta: PersistedTerminalMeta,
    /// Raw scrollback bytes; empty when the `.log` is missing.
    pub scrollback: Vec<u8>,
}

/// The file layer, rooted at a data directory (e.g. `~/.coc`).
#[derive(Clone, Debug)]
pub struct TerminalPersistence {
    data_dir: String,
}

impl TerminalPersistence {
    pub fn new(data_dir: impl Into<String>) -> Self {
        Self { data_dir: data_dir.into() }
    }

    /// `<dataDir>/repos/<workspaceId>/terminals` (Node `path.join`).
    pub fn dir_for(&self, workspace_id: &str) -> String {
        node_path::join(&[&self.data_dir, "repos", workspace_id, TERMINALS_DIR_NAME])
    }

    pub fn meta_path(&self, workspace_id: &str, session_id: &str) -> String {
        node_path::join(&[&self.dir_for(workspace_id), &format!("{session_id}.json")])
    }

    pub fn log_path(&self, workspace_id: &str, session_id: &str) -> String {
        node_path::join(&[&self.dir_for(workspace_id), &format!("{session_id}.log")])
    }

    /// Write metadata, then scrollback. The directory is created lazily.
    pub fn save(&self, meta: &PersistedTerminalMeta, scrollback: &[u8]) -> io::Result<()> {
        let dir = self.dir_for(&meta.workspace_id);
        create_private_dir(&dir)?;
        write_file_atomic(
            &self.meta_path(&meta.workspace_id, &meta.id),
            meta.to_json().as_bytes(),
        )?;
        write_file_atomic(&self.log_path(&meta.workspace_id, &meta.id), scrollback)
    }

    /// Every persisted session of a workspace. PTYs never survive a server
    /// restart, so entries always come back `exited` (with `lastActivity`
    /// standing in for a missing `exitedAt`). Unreadable or malformed entries
    /// are skipped; a missing directory is an empty list.
    pub fn load(&self, workspace_id: &str) -> Vec<LoadedTerminalSession> {
        let dir = self.dir_for(workspace_id);
        let Ok(read) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut entries: Vec<String> = read
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        // libuv's scandir sorts by `strcmp` on Unix; Windows keeps the
        // directory's own order, as `FindNextFile` returns it.
        if !cfg!(windows) {
            entries.sort();
        }
        let mut loaded = Vec::new();
        for entry in entries {
            let Some(session_id) = entry.strip_suffix(".json") else {
                continue;
            };
            let meta = fs::read(Path::new(&dir).join(&entry))
                .ok()
                .and_then(|bytes| Json::parse(&String::from_utf8_lossy(&bytes)))
                .and_then(|raw| PersistedTerminalMeta::parse(&raw, session_id));
            let Some(mut meta) = meta else {
                continue;
            };
            let scrollback =
                fs::read(Path::new(&dir).join(format!("{session_id}.log"))).unwrap_or_default();
            meta.status = SessionStatus::Exited;
            meta.exited_at = Some(meta.exited_at.unwrap_or(meta.last_activity));
            loaded.push(LoadedTerminalSession { meta, scrollback });
        }
        loaded
    }

    /// Delete both files of a session; missing files are not an error.
    pub fn remove(&self, workspace_id: &str, session_id: &str) {
        for file in
            [self.meta_path(workspace_id, session_id), self.log_path(workspace_id, session_id)]
        {
            let _ = fs::remove_file(file);
        }
    }
}

#[cfg(unix)]
fn create_private_dir(dir: &str) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

#[cfg(not(unix))]
fn create_private_dir(dir: &str) -> io::Result<()> {
    fs::create_dir_all(dir)
}

fn write_file_atomic(path: &str, data: &[u8]) -> io::Result<()> {
    let tmp = format!("{path}.tmp");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    file.write_all(data)?;
    drop(file);
    fs::rename(&tmp, path)
}
