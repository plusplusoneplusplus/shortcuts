//! The bookkeeping of every live language-server session on a host (was the
//! bookkeeping half of coc's `server/language-servers/manager.ts`): session
//! keys, configuration fingerprints, the documents and editing sessions that
//! hold each session, least-recently-used eviction, the session limits and
//! their texts, and project-root labels.
//!
//! Sessions are named by a serial number, never by their key, so a handle
//! released after its session closed cannot touch a newer session that took
//! the same key. The caller owns the session objects, keyed by serial, and
//! applies what this answers: sessions to close (with the events to emit),
//! or a session to create.

use std::collections::HashMap;

use super::uri_mapping::{encode_uri_component, is_absolute, relative, resolve, PathFlavor};
use crate::transcripts::json::Json;

/// Shown when a definition's own limit or the host-wide limit is reached.
pub const GLOBAL_CAPACITY_DETAIL: &str = "Too many language servers are already running.";

/// Why the registry closed a session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseReason {
    ConfigChanged,
    Evicted,
    WorkspaceRemoved,
    Shutdown,
}

impl CloseReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ConfigChanged => "config-changed",
            Self::Evicted => "evicted",
            Self::WorkspaceRemoved => "workspace-removed",
            Self::Shutdown => "shutdown",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "config-changed" => Self::ConfigChanged,
            "evicted" => Self::Evicted,
            "workspace-removed" => Self::WorkspaceRemoved,
            "shutdown" => Self::Shutdown,
            _ => return None,
        })
    }
}

/// A session the registry dropped. The caller emits one closed event per
/// editing session, in order, then disposes the session.
#[derive(Clone, Debug, PartialEq)]
pub struct ClosedSession {
    pub serial: u32,
    pub key: String,
    pub workspace_id: String,
    pub editing_session_ids: Vec<String>,
    pub definition_id: String,
    pub reason: CloseReason,
}

/// What `acquire` needs from a definition.
#[derive(Clone, Debug)]
pub struct AcquireDefinition {
    pub id: String,
    pub workspace_scope: bool,
    pub max_sessions: Option<f64>,
    pub fingerprint: String,
}

/// One acquire for one definition.
#[derive(Clone, Debug)]
pub struct AcquireRequest<'a> {
    pub workspace_id: &'a str,
    pub workspace_root: &'a str,
    pub editing_session_id: &'a str,
    /// Workspace-relative, already normalized.
    pub relative_path: &'a str,
    /// The resolved project root.
    pub root_path: &'a str,
    pub max_sessions_per_workspace: f64,
    pub max_sessions: f64,
}

/// The answer to an acquire.
#[derive(Clone, Debug, PartialEq)]
pub struct AcquireOutcome {
    /// Sessions dropped on the way (stale configuration, eviction), in order.
    pub closed: Vec<ClosedSession>,
    pub result: AcquireResult,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AcquireResult {
    Attached {
        serial: u32,
        key: String,
        /// True when the caller must build the session for `serial`.
        created: bool,
        handle: u32,
    },
    Capacity(String),
}

/// One live session's row, for status lists.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionRow {
    pub serial: u32,
    pub key: String,
    pub public_id: String,
    pub workspace_id: String,
    pub project_root: String,
}

#[derive(Clone, Debug)]
struct Entry {
    serial: u32,
    key: String,
    public_id: String,
    workspace_id: String,
    /// Insertion-ordered set.
    editing_session_ids: Vec<String>,
    /// Editing session -> its live handles, both in insertion order.
    releases_by_editing_session: Vec<(String, Vec<u32>)>,
    /// Document key -> editing session -> references, in insertion order.
    document_owners: Vec<(String, Vec<(String, u32)>)>,
    definition_id: String,
    workspace_scope: bool,
    root_label: String,
    references: u32,
    last_used_at: u64,
    fingerprint: String,
}

#[derive(Clone, Debug)]
struct Handle {
    serial: u32,
    editing_session_id: String,
    document_key: String,
}

/// Every live session on the host.
#[derive(Debug, Default)]
pub struct SessionRegistry {
    entries: Vec<Entry>,
    handles: HashMap<u32, Handle>,
    clock: u64,
    next_serial: u32,
    next_handle: u32,
    win32: bool,
    cwd: String,
}

impl SessionRegistry {
    /// `win32` picks `path.win32` rules; `cwd` is what `path.resolve` falls
    /// back to.
    pub fn new(win32: bool, cwd: String) -> Self {
        Self { win32, cwd, ..Self::default() }
    }

    fn flavor(&self) -> PathFlavor<'_> {
        PathFlavor { win32: self.win32, cwd: &self.cwd }
    }

    pub fn size(&self) -> usize {
        self.entries.len()
    }

    fn index_of_key(&self, key: &str) -> Option<usize> {
        self.entries.iter().position(|entry| entry.key == key)
    }

    /// The live session under `key`.
    pub fn serial_for_key(&self, key: &str) -> Option<u32> {
        self.index_of_key(key).map(|i| self.entries[i].serial)
    }

    /// The live session a user-facing id names, within its workspace.
    pub fn find_public(&self, workspace_id: &str, public_id: &str) -> Option<u32> {
        self.entries
            .iter()
            .find(|entry| entry.public_id == public_id && entry.workspace_id == workspace_id)
            .map(|entry| entry.serial)
    }

    /// Sessions of one workspace (or all), most recently used first.
    pub fn list(&self, workspace_id: Option<&str>) -> Vec<SessionRow> {
        let mut entries: Vec<&Entry> = self
            .entries
            .iter()
            .filter(|entry| workspace_id.is_none_or(|ws| entry.workspace_id == ws))
            .collect();
        entries.sort_by_key(|entry| std::cmp::Reverse(entry.last_used_at));
        entries
            .into_iter()
            .map(|entry| SessionRow {
                serial: entry.serial,
                key: entry.key.clone(),
                public_id: entry.public_id.clone(),
                workspace_id: entry.workspace_id.clone(),
                project_root: entry.root_label.clone(),
            })
            .collect()
    }

    /// Finds or creates the session that serves a document and registers one
    /// reference for it.
    pub fn acquire(
        &mut self,
        request: &AcquireRequest,
        definition: &AcquireDefinition,
    ) -> AcquireOutcome {
        let mut closed = Vec::new();
        let editing = request.editing_session_id;
        let shared_key = session_key(
            request.workspace_id,
            (!definition.workspace_scope).then_some(editing),
            &definition.id,
            request.root_path,
        );
        let mut key = shared_key;
        let mut found = self.index_of_key(&key);
        if let Some(index) = found {
            if self.entries[index].fingerprint != definition.fingerprint {
                // Configuration moved on while this session was alive.
                closed.extend(self.close_index(index, CloseReason::ConfigChanged));
                found = None;
            }
        }
        if definition.workspace_scope {
            if let Some(index) = found {
                if self.has_other_owner(index, request.relative_path, editing) {
                    key = session_key(
                        request.workspace_id,
                        Some(editing),
                        &definition.id,
                        request.root_path,
                    );
                    found = self.index_of_key(&key);
                    if let Some(index) = found {
                        if self.entries[index].fingerprint != definition.fingerprint {
                            closed.extend(self.close_index(index, CloseReason::ConfigChanged));
                            found = None;
                        }
                    }
                }
            }
        }
        let (index, created) = match found {
            Some(index) => (index, false),
            None => {
                if let Some(detail) = self.make_room(request, definition, &mut closed) {
                    return AcquireOutcome { closed, result: AcquireResult::Capacity(detail) };
                }
                (self.create(key, request, definition), true)
            }
        };
        let handle = self.attach(index, request.relative_path, editing);
        let entry = &self.entries[index];
        AcquireOutcome {
            closed,
            result: AcquireResult::Attached {
                serial: entry.serial,
                key: entry.key.clone(),
                created,
                handle,
            },
        }
    }

    fn create(
        &mut self,
        key: String,
        request: &AcquireRequest,
        definition: &AcquireDefinition,
    ) -> usize {
        self.next_serial += 1;
        self.clock += 1;
        let root_label =
            relative_root_label(self.flavor(), request.workspace_root, request.root_path);
        self.entries.push(Entry {
            serial: self.next_serial,
            key,
            public_id: uuid::Uuid::new_v4().to_string(),
            workspace_id: request.workspace_id.to_owned(),
            editing_session_ids: Vec::new(),
            releases_by_editing_session: Vec::new(),
            document_owners: Vec::new(),
            definition_id: definition.id.clone(),
            workspace_scope: definition.workspace_scope,
            root_label,
            references: 0,
            last_used_at: self.clock,
            fingerprint: definition.fingerprint.clone(),
        });
        self.entries.len() - 1
    }

    fn attach(&mut self, index: usize, relative_path: &str, editing: &str) -> u32 {
        self.clock += 1;
        self.next_handle += 1;
        let handle = self.next_handle;
        let document_key = normalize_document_path(self.win32, relative_path);
        let entry = &mut self.entries[index];
        entry.references += 1;
        entry.last_used_at = self.clock;
        if !entry.editing_session_ids.iter().any(|id| id == editing) {
            entry.editing_session_ids.push(editing.to_owned());
        }
        let owners = match entry.document_owners.iter().position(|(k, _)| *k == document_key) {
            Some(i) => &mut entry.document_owners[i].1,
            None => {
                entry.document_owners.push((document_key.clone(), Vec::new()));
                &mut entry.document_owners.last_mut().expect("just pushed").1
            }
        };
        match owners.iter_mut().find(|(owner, _)| owner == editing) {
            Some(owner) => owner.1 += 1,
            None => owners.push((editing.to_owned(), 1)),
        }
        match entry.releases_by_editing_session.iter_mut().find(|(id, _)| id == editing) {
            Some(releases) => releases.1.push(handle),
            None => entry.releases_by_editing_session.push((editing.to_owned(), vec![handle])),
        }
        self.handles.insert(
            handle,
            Handle { serial: entry.serial, editing_session_id: editing.to_owned(), document_key },
        );
        handle
    }

    /// Detaches one document. Releasing twice, or after the session closed,
    /// changes nothing here.
    pub fn release(&mut self, handle: u32) {
        let Some(handle) = self.handles.remove(&handle).map(|h| (handle, h)) else {
            return;
        };
        let (id, handle) = handle;
        let Some(entry) = self.entries.iter_mut().find(|entry| entry.serial == handle.serial)
        else {
            return;
        };
        entry.references = entry.references.saturating_sub(1);
        if let Some(i) = entry
            .releases_by_editing_session
            .iter()
            .position(|(es, _)| *es == handle.editing_session_id)
        {
            entry.releases_by_editing_session[i].1.retain(|h| *h != id);
            if entry.releases_by_editing_session[i].1.is_empty() {
                entry.releases_by_editing_session.remove(i);
            }
        }
        if let Some(i) = entry.document_owners.iter().position(|(k, _)| *k == handle.document_key) {
            let owners = &mut entry.document_owners[i].1;
            let current = owners
                .iter()
                .find(|(owner, _)| *owner == handle.editing_session_id)
                .map_or(1, |(_, count)| *count);
            let remaining = current.saturating_sub(1);
            if remaining == 0 {
                owners.retain(|(owner, _)| *owner != handle.editing_session_id);
            } else if let Some(owner) =
                owners.iter_mut().find(|(owner, _)| *owner == handle.editing_session_id)
            {
                owner.1 = remaining;
            } else {
                owners.push((handle.editing_session_id.clone(), remaining));
            }
            if owners.is_empty() {
                entry.document_owners.remove(i);
            }
        }
    }

    fn has_other_owner(&self, index: usize, relative_path: &str, editing: &str) -> bool {
        let document_key = normalize_document_path(self.win32, relative_path);
        self.entries[index]
            .document_owners
            .iter()
            .find(|(k, _)| *k == document_key)
            .is_some_and(|(_, owners)| owners.iter().any(|(owner, _)| owner != editing))
    }

    /// Makes space for one more session, evicting the least recently used
    /// unreferenced one; the failure text when every candidate is in use.
    fn make_room(
        &mut self,
        request: &AcquireRequest,
        definition: &AcquireDefinition,
        closed: &mut Vec<ClosedSession>,
    ) -> Option<String> {
        if let Some(max) = definition.max_sessions {
            let matching: Vec<u32> = self
                .entries
                .iter()
                .filter(|e| {
                    e.workspace_id == request.workspace_id && e.definition_id == definition.id
                })
                .map(|e| e.serial)
                .collect();
            if matching.len() as f64 >= max && !self.evict_one(&matching, closed) {
                return Some(GLOBAL_CAPACITY_DETAIL.to_owned());
            }
        }
        let workspace: Vec<u32> = self
            .entries
            .iter()
            .filter(|e| e.workspace_id == request.workspace_id)
            .map(|e| e.serial)
            .collect();
        if workspace.len() as f64 >= request.max_sessions_per_workspace
            && !self.evict_one(&workspace, closed)
        {
            return Some(format!(
                "This repo is already running {} language servers.",
                workspace.len()
            ));
        }
        let all: Vec<u32> = self.entries.iter().map(|e| e.serial).collect();
        if all.len() as f64 >= request.max_sessions && !self.evict_one(&all, closed) {
            return Some(GLOBAL_CAPACITY_DETAIL.to_owned());
        }
        None
    }

    fn evict_one(&mut self, candidates: &[u32], closed: &mut Vec<ClosedSession>) -> bool {
        let victim = self
            .entries
            .iter()
            .enumerate()
            .filter(|(_, e)| candidates.contains(&e.serial) && e.references == 0)
            .min_by_key(|(_, e)| e.last_used_at)
            .map(|(i, _)| i);
        match victim {
            Some(index) => {
                closed.extend(self.close_index(index, CloseReason::Evicted));
                true
            }
            None => false,
        }
    }

    fn close_index(&mut self, index: usize, reason: CloseReason) -> Option<ClosedSession> {
        let entry = self.entries.remove(index);
        Some(ClosedSession {
            serial: entry.serial,
            key: entry.key,
            workspace_id: entry.workspace_id,
            editing_session_ids: entry.editing_session_ids,
            definition_id: entry.definition_id,
            reason,
        })
    }

    /// Closes one session, if it is still live.
    pub fn close(&mut self, serial: u32, reason: CloseReason) -> Option<ClosedSession> {
        let index = self.entries.iter().position(|e| e.serial == serial)?;
        self.close_index(index, reason)
    }

    /// Closes every session of a workspace (or all, for `None`), in order.
    pub fn close_workspace(
        &mut self,
        workspace_id: Option<&str>,
        reason: CloseReason,
    ) -> Vec<ClosedSession> {
        let doomed: Vec<u32> = self
            .entries
            .iter()
            .filter(|e| workspace_id.is_none_or(|ws| e.workspace_id == ws))
            .map(|e| e.serial)
            .collect();
        doomed.into_iter().filter_map(|serial| self.close(serial, reason)).collect()
    }

    /// One browser editing session went away: the handles it still holds (to
    /// release, in order) and the sessions only it used (to close, in order).
    /// Workspace-scoped sessions forget it and stay.
    pub fn editing_session_ended(
        &mut self,
        workspace_id: &str,
        editing: &str,
    ) -> (Vec<u32>, Vec<u32>) {
        let mut releases = Vec::new();
        let mut doomed = Vec::new();
        for entry in &mut self.entries {
            if entry.workspace_id != workspace_id
                || !entry.editing_session_ids.iter().any(|id| id == editing)
            {
                continue;
            }
            if let Some((_, handles)) =
                entry.releases_by_editing_session.iter().find(|(id, _)| id == editing)
            {
                releases.extend(handles.iter().copied());
            }
            if entry.workspace_scope {
                entry.editing_session_ids.retain(|id| id != editing);
            } else {
                doomed.push(entry.serial);
            }
        }
        (releases, doomed)
    }

    /// The sessions of a workspace whose definition disappeared or changed.
    /// `startable` maps definition ids to their current fingerprints (the
    /// last one wins for a repeated id, like `new Map(...)`).
    pub fn config_changed(
        &mut self,
        workspace_id: &str,
        startable: &[(String, String)],
    ) -> Vec<ClosedSession> {
        let doomed: Vec<u32> = self
            .entries
            .iter()
            .filter(|e| e.workspace_id == workspace_id)
            .filter(|e| {
                startable
                    .iter()
                    .rev()
                    .find(|(id, _)| *id == e.definition_id)
                    .is_none_or(|(_, fingerprint)| *fingerprint != e.fingerprint)
            })
            .map(|e| e.serial)
            .collect();
        doomed
            .into_iter()
            .filter_map(|serial| self.close(serial, CloseReason::ConfigChanged))
            .collect()
    }
}

/// The session key: root path is part of it, because a monorepo can hold two
/// projects served by the same definition.
pub fn session_key(
    workspace_id: &str,
    editing_session_id: Option<&str>,
    definition_id: &str,
    root_path: &str,
) -> String {
    [workspace_id, editing_session_id.unwrap_or(""), definition_id, root_path]
        .map(encode_uri_component)
        .join("|")
}

/// Everything that changes how a process starts or is configured, as JSON
/// text. Search paths change discovery and the environment, so they count.
pub fn fingerprint(definition: &Json, search_paths: &[String]) -> String {
    let field = |key: &str| definition.get(key).cloned().unwrap_or(Json::Null);
    // `definition.args` and `languageIds` are required; an absent one would
    // have been `undefined`, which an array prints as `null`.
    Json::Arr(vec![
        Json::Arr(search_paths.iter().map(|p| Json::Str(p.clone())).collect()),
        field("command"),
        field("args"),
        field("initializationOptions"),
        field("settings"),
        field("languageIds"),
        field("extensionLanguageIds"),
        field("sessionScope"),
        field("maxSessions"),
        field("requestTimeoutMs"),
        field("idleTimeoutMs"),
    ])
    .stringify()
}

/// The project root relative to the workspace, POSIX-style, `.` for the
/// workspace itself and the basename for a root outside it.
pub fn relative_root_label(flavor: PathFlavor, workspace_root: &str, root_path: &str) -> String {
    let rel = relative(flavor, &resolve(flavor, &[workspace_root]), &resolve(flavor, &[root_path]));
    if rel.is_empty() {
        return ".".to_owned();
    }
    let sep = if flavor.win32 { "\\" } else { "/" };
    if is_absolute(flavor, &rel) || rel == ".." || rel.starts_with(&format!("..{sep}")) {
        return basename(flavor.win32, root_path);
    }
    rel.split(sep).collect::<Vec<_>>().join("/")
}

/// `path.basename` for one flavour.
fn basename(win32: bool, value: &str) -> String {
    let is_sep = |c: char| c == '/' || (win32 && c == '\\');
    let mut body = value;
    if win32 {
        let b = body.as_bytes();
        if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            body = &body[2..];
        }
    }
    let trimmed = body.trim_end_matches(is_sep);
    match trimmed.rfind(is_sep) {
        Some(index) => trimmed[index + 1..].to_owned(),
        None => trimmed.to_owned(),
    }
}

/// `path.normalize(normalizeRelativePath(relativePath))`: the key a document
/// is owned under.
pub fn normalize_document_path(win32: bool, relative_path: &str) -> String {
    let posix = super::normalize_relative_path(relative_path);
    if win32 {
        return coc_base::workspace::win32_normalize(&posix);
    }
    posix_normalize(&posix)
}

/// `path.posix.normalize`.
fn posix_normalize(value: &str) -> String {
    if value.is_empty() {
        return ".".to_owned();
    }
    let absolute = value.starts_with('/');
    let trailing = value.ends_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for segment in value.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if matches!(segments.last(), Some(last) if *last != "..") {
                    segments.pop();
                } else if !absolute {
                    segments.push("..");
                }
            }
            name => segments.push(name),
        }
    }
    let mut body = segments.join("/");
    if body.is_empty() && !absolute {
        body = ".".to_owned();
    }
    if trailing && !body.is_empty() {
        body.push('/');
    }
    if absolute {
        format!("/{body}")
    } else {
        body
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn posix_normalize_follows_node() {
        assert_eq!(posix_normalize("a/./b"), "a/b");
        assert_eq!(posix_normalize("a/../../b"), "../b");
        assert_eq!(posix_normalize("a/b/"), "a/b/");
        assert_eq!(posix_normalize(".."), "..");
        assert_eq!(posix_normalize("a/.."), ".");
    }
}
