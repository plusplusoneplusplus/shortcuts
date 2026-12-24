//! Notes roots of a workspace: the managed default root
//! (`<dataDir>/repos/<id>/notes`), protected collections derived from the
//! task roots, and repository folders added as roots (the
//! `additionalNotesRoots` preference).
//!
//! Port of `notes-root-resolver.ts` and the decisions of `notes-roots-ops.ts`
//! (packages/coc/src/server/notes) plus `task-root-resolver.ts`
//! ([`task_roots`]). Every path rule takes an explicit Node `path` flavour
//! ([`NodePath`]) so the Windows rules replay on any host; the file system is
//! behind [`RootFs`] so the replay can use a fake one. The error strings are
//! returned verbatim to HTTP and RPC clients.

pub mod task_roots;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::language_servers::runtimes::npath::NodePath;
use crate::schedules::js_trim;

pub use task_roots::{
    build_root_label, resolve_all_task_roots, resolve_existing_task_roots, resolve_task_root,
    task_root_path_comparison_key, ExistingTaskRoot, LabeledTaskRoot, TaskRootInfo,
    TaskRootOptions, TaskRootSource,
};

/// Maximum number of additional notes roots per workspace.
pub const MAX_ADDITIONAL_NOTES_ROOTS: usize = 10;
/// The id of the default managed notes root.
pub const DEFAULT_ROOT_ID: &str = "default";
/// Prefix of the opaque ids of task-derived roots.
pub const TASK_DERIVED_ROOT_ID_PREFIX: &str = "task:";

const TASKS_SETTINGS_FILE: &str = "tasks-settings.json";

// ── File system ─────────────────────────────────────────────────────────────

/// The three file system reads root resolution makes. Every failure reads as
/// "not there", as the TypeScript's `try { … } catch {}` did.
pub trait RootFs {
    /// `fs.statSync(p).isDirectory()` (follows symlinks); false on any error.
    fn is_dir(&self, path: &str) -> bool;
    /// `fs.realpathSync.native(p)`, without Windows' `\\?\` prefix.
    fn realpath(&self, path: &str) -> Option<String>;
    /// `fs.readFileSync(p, 'utf-8')`.
    fn read_to_string(&self, path: &str) -> Option<String>;
}

/// The real file system.
pub struct HostFs;

impl RootFs for HostFs {
    fn is_dir(&self, path: &str) -> bool {
        !path.is_empty() && std::fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false)
    }

    fn realpath(&self, path: &str) -> Option<String> {
        crate::language_servers::runtimes::native_realpath(path)
    }

    fn read_to_string(&self, path: &str) -> Option<String> {
        if path.is_empty() {
            return None;
        }
        std::fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }
}

// ── Root ids and paths ──────────────────────────────────────────────────────

/// A client root id or configured root path: backslashes as `/`, trailing
/// slashes dropped.
pub fn normalize_root_path(root_path: &str) -> String {
    root_path.replace('\\', "/").trim_end_matches('/').to_owned()
}

/// `<dataDir>/repos/<workspaceId>/notes`.
pub fn default_notes_root(np: NodePath, data_dir: &str, workspace_id: &str) -> String {
    np.join(&[data_dir, "repos", workspace_id, "notes"])
}

/// The `folderPaths` of `<dataDir>/repos/<id>/tasks-settings.json`; empty
/// when there are no valid settings.
pub fn read_task_folder_paths(
    np: NodePath,
    fs: &dyn RootFs,
    data_dir: &str,
    workspace_id: &str,
) -> Vec<String> {
    read_task_folder_settings(np, fs, data_dir, workspace_id).unwrap_or_default()
}

/// [`read_task_folder_paths`], or `None` when the file is missing, is not
/// JSON, or is not `{ folderPaths: string[] }`.
pub fn read_task_folder_settings(
    np: NodePath,
    fs: &dyn RootFs,
    data_dir: &str,
    workspace_id: &str,
) -> Option<Vec<String>> {
    let path = np.join(&[data_dir, "repos", workspace_id, TASKS_SETTINGS_FILE]);
    let raw = fs.read_to_string(&path)?;
    let parsed = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    match parsed.get("folderPaths") {
        Some(serde_json::Value::Array(items)) => {
            items.iter().map(|item| item.as_str().map(str::to_owned)).collect()
        }
        _ => None,
    }
}

/// `task:` + sha256 hex of `<workspaceId> NUL <comparison key>`.
pub fn task_derived_root_id(
    np: NodePath,
    lowercase: bool,
    workspace_id: &str,
    canonical_path: &str,
) -> String {
    let identity =
        format!("{workspace_id}\0{}", task_root_path_comparison_key(np, lowercase, canonical_path));
    format!("{TASK_DERIVED_ROOT_ID_PREFIX}{:x}", Sha256::digest(identity.as_bytes()))
}

/// A task root exposed as a protected Notes collection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDerivedNotesRoot {
    /// Opaque id accepted by Notes file operations.
    pub root_id: String,
    /// Canonical absolute directory path.
    pub absolute_path: String,
    pub label: String,
}

/// The existing task folders of one workspace with stable opaque ids. Client
/// paths are never decoded or treated as authority. No workspace root (or an
/// empty one) means none.
pub fn discover_task_derived_notes_roots(
    np: NodePath,
    fs: &dyn RootFs,
    data_dir: &str,
    workspace_id: &str,
    workspace_root: Option<&str>,
) -> Vec<TaskDerivedNotesRoot> {
    let Some(workspace_root) = workspace_root.filter(|r| !r.is_empty()) else { return Vec::new() };
    let folder_paths = read_task_folder_paths(np, fs, data_dir, workspace_id);
    let options = TaskRootOptions { data_dir, root_path: workspace_root, workspace_id };
    resolve_existing_task_roots(np, fs, options, &folder_paths)
        .into_iter()
        .map(|root| TaskDerivedNotesRoot {
            root_id: task_derived_root_id(np, np.win32, workspace_id, &root.absolute_path),
            absolute_path: root.absolute_path,
            label: root.label,
        })
        .collect()
}

/// The canonical path of an existing directory.
pub fn canonicalize_existing_notes_directory(
    fs: &dyn RootFs,
    directory_path: &str,
) -> Option<String> {
    if !fs.is_dir(directory_path) {
        return None;
    }
    fs.realpath(directory_path)
}

// ── Resolution ──────────────────────────────────────────────────────────────

/// A resolved notes root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedNotesRoot {
    pub absolute_path: String,
    pub is_default: bool,
    pub is_task_derived: bool,
    /// `default`, a task-derived id, or the normalized repo-relative path.
    pub root_id: String,
}

/// A refusal: 400 (not configured, no workspace root) or 403 (outside).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootResolveError {
    pub error: String,
    pub status_code: u16,
}

fn resolve_error(error: impl Into<String>, status_code: u16) -> RootResolveError {
    RootResolveError { error: error.into(), status_code }
}

fn same_key(np: NodePath, a: &str, b: &str) -> bool {
    task_root_path_comparison_key(np, np.win32, a) == task_root_path_comparison_key(np, np.win32, b)
}

/// Resolve the `root` request parameter of a workspace: absent, empty or
/// `default` is the managed root; a task-derived id must be one discovery
/// returns now; anything else must be a configured repo folder inside the
/// workspace root. A configured folder that is a task root answers with the
/// task identity.
pub fn resolve_notes_root(
    np: NodePath,
    fs: &dyn RootFs,
    data_dir: &str,
    workspace_id: &str,
    workspace_root: Option<&str>,
    root_param: Option<&str>,
    additional_roots: Option<&[String]>,
) -> Result<ResolvedNotesRoot, RootResolveError> {
    let root_param = root_param.unwrap_or("");
    if root_param.is_empty() || root_param == DEFAULT_ROOT_ID {
        return Ok(ResolvedNotesRoot {
            absolute_path: default_notes_root(np, data_dir, workspace_id),
            is_default: true,
            is_task_derived: false,
            root_id: DEFAULT_ROOT_ID.to_owned(),
        });
    }

    let normalized = normalize_root_path(root_param);
    let task_roots =
        discover_task_derived_notes_roots(np, fs, data_dir, workspace_id, workspace_root);
    if let Some(root) = task_roots.iter().find(|r| r.root_id == normalized) {
        return Ok(ResolvedNotesRoot {
            absolute_path: root.absolute_path.clone(),
            is_default: false,
            is_task_derived: true,
            root_id: root.root_id.clone(),
        });
    }

    if !additional_roots.is_some_and(|roots| roots.contains(&normalized)) {
        return Err(resolve_error(
            format!(
                "Root '{normalized}' is not configured. Add it via workspace preferences first."
            ),
            400,
        ));
    }
    let Some(workspace_root) = workspace_root.filter(|r| !r.is_empty()) else {
        return Err(resolve_error(
            "Workspace root path is not available. Cannot resolve repo-folder root.",
            400,
        ));
    };

    let absolute_path = np.resolve(&[workspace_root, &normalized]);
    let normalized_ws_root = np.resolve(&[workspace_root]);
    let inside_prefix = format!("{normalized_ws_root}{}", np.sep());
    if !absolute_path.starts_with(&inside_prefix) && absolute_path != normalized_ws_root {
        return Err(resolve_error("Resolved root path is outside the workspace directory.", 403));
    }

    let overlapping =
        canonicalize_existing_notes_directory(fs, &absolute_path).and_then(|canonical| {
            task_roots.iter().find(|r| same_key(np, &r.absolute_path, &canonical))
        });
    if let Some(root) = overlapping {
        return Ok(ResolvedNotesRoot {
            absolute_path: root.absolute_path.clone(),
            is_default: false,
            is_task_derived: true,
            root_id: root.root_id.clone(),
        });
    }

    Ok(ResolvedNotesRoot {
        absolute_path,
        is_default: false,
        is_task_derived: false,
        root_id: normalized,
    })
}

/// Why a candidate root path cannot be added, or `None` when it can.
pub fn validate_notes_root_path(root_path: &str) -> Option<&'static str> {
    const EMPTY: &str = "Root path must be a non-empty string.";
    if root_path.is_empty() {
        return Some(EMPTY);
    }
    let normalized = normalize_root_path(root_path);
    if normalized.is_empty() {
        return Some(EMPTY);
    }
    let b = normalized.as_bytes();
    if normalized.starts_with('/') || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':') {
        return Some("Root path must be relative to the workspace git root.");
    }
    if normalized == "." || normalized == ".." {
        return Some("Root path must be a subfolder, not the workspace root itself.");
    }
    if normalized.starts_with("../") || normalized.contains("/../") || normalized.ends_with("/..") {
        return Some("Root path must not contain parent directory references (..).");
    }
    if normalized.encode_utf16().count() > 500 {
        return Some("Root path is too long (max 500 characters).");
    }
    None
}

/// A filesystem-safe directory name for a root path: the sanitized path
/// (every UTF-16 unit outside `[a-zA-Z0-9_.-]` as `_`) plus `__` and the first
/// 8 hex digits of its sha256.
pub fn encode_root_path(root_path: &str) -> String {
    let normalized = normalize_root_path(root_path);
    let hash = format!("{:x}", Sha256::digest(normalized.as_bytes()));
    let mut safe = String::with_capacity(normalized.len());
    for c in normalized.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
            safe.push(c);
        } else {
            for _ in 0..c.len_utf16() {
                safe.push('_');
            }
        }
    }
    format!("{safe}__{}", &hash[..8])
}

// ── Root list operations ────────────────────────────────────────────────────

/// One entry of a workspace's notes root list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotesRootEntry {
    pub root_id: String,
    pub label: String,
    pub is_default: bool,
    /// Task-derived collections, managed through task settings.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_protected: Option<bool>,
}

/// The kind of a refused root list operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum NotesRootErrorKind {
    #[serde(rename = "not-found")]
    NotFound,
    #[serde(rename = "invalid")]
    Invalid,
    #[serde(rename = "exists")]
    Exists,
}

impl NotesRootErrorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            NotesRootErrorKind::NotFound => "not-found",
            NotesRootErrorKind::Invalid => "invalid",
            NotesRootErrorKind::Exists => "exists",
        }
    }
}

/// A refused root list operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NotesRootError {
    pub kind: NotesRootErrorKind,
    pub message: String,
}

fn root_error(kind: NotesRootErrorKind, message: impl Into<String>) -> NotesRootError {
    NotesRootError { kind, message: message.into() }
}

/// The default root, then the task-derived roots, then the configured roots
/// that are not (canonically) one of those task roots.
pub fn list_notes_roots(
    np: NodePath,
    fs: &dyn RootFs,
    data_dir: &str,
    workspace_id: &str,
    workspace_root: &str,
    additional_roots: &[String],
) -> Vec<NotesRootEntry> {
    let task_roots =
        discover_task_derived_notes_roots(np, fs, data_dir, workspace_id, Some(workspace_root));
    let task_keys: Vec<String> = task_roots
        .iter()
        .map(|r| task_root_path_comparison_key(np, np.win32, &r.absolute_path))
        .collect();
    let mut roots = vec![NotesRootEntry {
        root_id: DEFAULT_ROOT_ID.to_owned(),
        label: "Notes".to_owned(),
        is_default: true,
        is_protected: None,
    }];
    roots.extend(task_roots.into_iter().map(|r| NotesRootEntry {
        root_id: r.root_id,
        label: r.label,
        is_default: false,
        is_protected: Some(true),
    }));
    for root_path in additional_roots {
        let canonical =
            canonicalize_existing_notes_directory(fs, &np.resolve(&[workspace_root, root_path]));
        let hidden = canonical
            .is_some_and(|c| task_keys.contains(&task_root_path_comparison_key(np, np.win32, &c)));
        if !hidden {
            roots.push(NotesRootEntry {
                root_id: root_path.clone(),
                label: root_path.clone(),
                is_default: false,
                is_protected: None,
            });
        }
    }
    roots
}

/// Check a root path to add to `existing`; answers its normalized form,
/// which the caller appends to the preference.
pub fn add_notes_root(root_path: &str, existing: &[String]) -> Result<String, NotesRootError> {
    if js_trim(root_path).is_empty() {
        return Err(root_error(NotesRootErrorKind::Invalid, "Missing required field: rootPath"));
    }
    if let Some(message) = validate_notes_root_path(root_path) {
        return Err(root_error(NotesRootErrorKind::Invalid, message));
    }
    let normalized = normalize_root_path(root_path);
    if existing.contains(&normalized) {
        return Err(root_error(
            NotesRootErrorKind::Exists,
            format!("Root '{normalized}' is already configured."),
        ));
    }
    if existing.len() >= MAX_ADDITIONAL_NOTES_ROOTS {
        return Err(root_error(
            NotesRootErrorKind::Invalid,
            format!("Maximum of {MAX_ADDITIONAL_NOTES_ROOTS} additional roots allowed."),
        ));
    }
    Ok(normalized)
}

/// Check a root path to remove from `existing`; answers its normalized form,
/// which the caller filters out of the preference. The default root and
/// task-derived roots cannot be removed.
pub fn remove_notes_root(
    np: NodePath,
    fs: &dyn RootFs,
    data_dir: &str,
    workspace_id: &str,
    workspace_root: &str,
    root_path: &str,
    existing: &[String],
) -> Result<String, NotesRootError> {
    let normalized = normalize_root_path(root_path);
    if js_trim(&normalized).is_empty() || normalized == DEFAULT_ROOT_ID {
        return Err(root_error(
            NotesRootErrorKind::Invalid,
            "Cannot remove the default managed root.",
        ));
    }
    if discover_task_derived_notes_roots(np, fs, data_dir, workspace_id, Some(workspace_root))
        .iter()
        .any(|r| r.root_id == normalized)
    {
        return Err(root_error(
            NotesRootErrorKind::Invalid,
            "Task-derived Notes roots are protected and managed through task settings.",
        ));
    }
    if !existing.contains(&normalized) {
        return Err(root_error(
            NotesRootErrorKind::NotFound,
            format!("Root '{normalized}' is not configured."),
        ));
    }
    Ok(normalized)
}
