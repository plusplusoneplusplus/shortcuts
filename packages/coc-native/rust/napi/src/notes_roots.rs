//! N-API bindings for `coc_native_core::notes_roots`: task roots, Notes root
//! resolution and the checks behind the Notes root list operations.
//!
//! Every function is synchronous (a few `stat`/`realpath` calls at most, as
//! the TypeScript did). Path rules follow this host (`path.win32` on Windows)
//! unless `win32` names a flavour, which only tests pass; `path.resolve`
//! falls back to the process working directory, as Node's did.

use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::notes_roots::{
    self as core, HostFs, NotesRootError, TaskRootOptions, MAX_ADDITIONAL_NOTES_ROOTS,
};
use napi_derive::napi;

fn with_path<T>(win32: Option<bool>, f: impl FnOnce(NodePath) -> T) -> T {
    let cwd = std::env::current_dir().map(|c| c.to_string_lossy().into_owned()).unwrap_or_default();
    f(NodePath::new(win32.unwrap_or(cfg!(windows)), &cwd))
}

/// `{ dataDir, rootPath, workspaceId }`.
#[napi(object)]
pub struct NativeTaskRootOptions {
    pub data_dir: String,
    pub root_path: String,
    pub workspace_id: String,
}

impl NativeTaskRootOptions {
    fn core(&self) -> TaskRootOptions<'_> {
        TaskRootOptions {
            data_dir: &self.data_dir,
            root_path: &self.root_path,
            workspace_id: &self.workspace_id,
        }
    }
}

#[napi(object)]
pub struct NativeTaskRootInfo {
    pub absolute_path: String,
    pub repo_id: String,
    pub relative_folder_path: String,
}

#[napi(object)]
pub struct NativeLabeledTaskRoot {
    pub absolute_path: String,
    pub label: String,
}

#[napi(object)]
pub struct NativeExistingTaskRoot {
    pub absolute_path: String,
    pub label: String,
    /// `primary`, `legacy` or `configured`.
    pub source: String,
}

#[napi(object)]
pub struct NativeTaskDerivedNotesRoot {
    pub root_id: String,
    pub absolute_path: String,
    pub label: String,
}

/// A resolved root (`rootId` set) or a refusal (`error` and `statusCode` set).
#[napi(object)]
pub struct NativeResolvedNotesRoot {
    pub absolute_path: Option<String>,
    pub is_default: Option<bool>,
    pub is_task_derived: Option<bool>,
    pub root_id: Option<String>,
    pub error: Option<String>,
    pub status_code: Option<u32>,
}

#[napi(object)]
pub struct NativeNotesRootEntry {
    pub root_id: String,
    pub label: String,
    pub is_default: bool,
    pub is_protected: Option<bool>,
}

/// The normalized root path to write (`rootPath`), or a refusal
/// (`errorKind`: `not-found` | `invalid` | `exists`, and `errorMessage`).
#[napi(object)]
pub struct NativeNotesRootChange {
    pub root_path: Option<String>,
    pub error_kind: Option<String>,
    pub error_message: Option<String>,
}

fn change(result: Result<String, NotesRootError>) -> NativeNotesRootChange {
    match result {
        Ok(root_path) => NativeNotesRootChange {
            root_path: Some(root_path),
            error_kind: None,
            error_message: None,
        },
        Err(e) => NativeNotesRootChange {
            root_path: None,
            error_kind: Some(e.kind.as_str().to_owned()),
            error_message: Some(e.message),
        },
    }
}

/// `<dataDir>/repos/<workspaceId>/tasks`, without file I/O.
#[napi]
pub fn resolve_task_root(
    options: NativeTaskRootOptions,
    win32: Option<bool>,
) -> NativeTaskRootInfo {
    let info = with_path(win32, |np| core::resolve_task_root(np, options.core()));
    NativeTaskRootInfo {
        absolute_path: info.absolute_path,
        repo_id: info.repo_id,
        relative_folder_path: info.relative_folder_path,
    }
}

/// The managed task root plus every configured path, with
/// `parent/basename` labels.
#[napi]
pub fn resolve_all_task_roots(
    options: NativeTaskRootOptions,
    additional_paths: Vec<String>,
    win32: Option<bool>,
) -> Vec<NativeLabeledTaskRoot> {
    with_path(win32, |np| core::resolve_all_task_roots(np, options.core(), &additional_paths))
        .into_iter()
        .map(|r| NativeLabeledTaskRoot { absolute_path: r.absolute_path, label: r.label })
        .collect()
}

/// `path.normalize(p)`, lowercased when `lowercase` (the win32 platform).
#[napi]
pub fn task_root_path_comparison_key(
    canonical_path: String,
    lowercase: bool,
    win32: Option<bool>,
) -> String {
    with_path(win32, |np| core::task_root_path_comparison_key(np, lowercase, &canonical_path))
}

/// The task roots that exist as directories, canonical and deduplicated.
#[napi]
pub fn resolve_existing_task_roots(
    options: NativeTaskRootOptions,
    additional_paths: Vec<String>,
    win32: Option<bool>,
) -> Vec<NativeExistingTaskRoot> {
    with_path(win32, |np| {
        core::resolve_existing_task_roots(np, &HostFs, options.core(), &additional_paths)
    })
    .into_iter()
    .map(|r| NativeExistingTaskRoot {
        absolute_path: r.absolute_path,
        label: r.label,
        source: r.source.as_str().to_owned(),
    })
    .collect()
}

/// The existing task folders of a workspace with their opaque ids.
#[napi]
pub fn discover_task_derived_notes_roots(
    data_dir: String,
    workspace_id: String,
    workspace_root: Option<String>,
    win32: Option<bool>,
) -> Vec<NativeTaskDerivedNotesRoot> {
    with_path(win32, |np| {
        core::discover_task_derived_notes_roots(
            np,
            &HostFs,
            &data_dir,
            &workspace_id,
            workspace_root.as_deref(),
        )
    })
    .into_iter()
    .map(|r| NativeTaskDerivedNotesRoot {
        root_id: r.root_id,
        absolute_path: r.absolute_path,
        label: r.label,
    })
    .collect()
}

/// The canonical path of an existing directory, or `null`.
#[napi]
pub fn canonicalize_existing_notes_directory(directory_path: String) -> Option<String> {
    core::canonicalize_existing_notes_directory(&HostFs, &directory_path)
}

/// Resolve a Notes `root` request parameter for a workspace.
#[napi]
pub fn resolve_notes_root(
    data_dir: String,
    workspace_id: String,
    workspace_root: Option<String>,
    root_param: Option<String>,
    additional_roots: Option<Vec<String>>,
    win32: Option<bool>,
) -> NativeResolvedNotesRoot {
    let result = with_path(win32, |np| {
        core::resolve_notes_root(
            np,
            &HostFs,
            &data_dir,
            &workspace_id,
            workspace_root.as_deref(),
            root_param.as_deref(),
            additional_roots.as_deref(),
        )
    });
    match result {
        Ok(root) => NativeResolvedNotesRoot {
            absolute_path: Some(root.absolute_path),
            is_default: Some(root.is_default),
            is_task_derived: Some(root.is_task_derived),
            root_id: Some(root.root_id),
            error: None,
            status_code: None,
        },
        Err(e) => NativeResolvedNotesRoot {
            absolute_path: None,
            is_default: None,
            is_task_derived: None,
            root_id: None,
            error: Some(e.error),
            status_code: Some(u32::from(e.status_code)),
        },
    }
}

/// Why a candidate root path cannot be added, or `null`.
#[napi]
pub fn validate_notes_root_path(root_path: String) -> Option<String> {
    core::validate_notes_root_path(&root_path).map(str::to_owned)
}

/// A filesystem-safe directory name for a root path.
#[napi]
pub fn encode_root_path(root_path: String) -> String {
    core::encode_root_path(&root_path)
}

/// Maximum number of additional notes roots per workspace.
#[napi]
pub fn max_additional_notes_roots() -> u32 {
    MAX_ADDITIONAL_NOTES_ROOTS as u32
}

/// The workspace's notes root list: default, task-derived, then the
/// configured roots that are not a task root.
#[napi]
pub fn list_notes_roots(
    data_dir: String,
    workspace_id: String,
    workspace_root: String,
    additional_roots: Vec<String>,
    win32: Option<bool>,
) -> Vec<NativeNotesRootEntry> {
    with_path(win32, |np| {
        core::list_notes_roots(
            np,
            &HostFs,
            &data_dir,
            &workspace_id,
            &workspace_root,
            &additional_roots,
        )
    })
    .into_iter()
    .map(|e| NativeNotesRootEntry {
        root_id: e.root_id,
        label: e.label,
        is_default: e.is_default,
        is_protected: e.is_protected,
    })
    .collect()
}

/// Check a root path to add to the configured roots.
#[napi]
pub fn add_notes_root(root_path: String, existing: Vec<String>) -> NativeNotesRootChange {
    change(core::add_notes_root(&root_path, &existing))
}

/// Check a root path to remove from the configured roots.
#[napi]
pub fn remove_notes_root(
    data_dir: String,
    workspace_id: String,
    workspace_root: String,
    root_path: String,
    existing: Vec<String>,
    win32: Option<bool>,
) -> NativeNotesRootChange {
    change(with_path(win32, |np| {
        core::remove_notes_root(
            np,
            &HostFs,
            &data_dir,
            &workspace_id,
            &workspace_root,
            &root_path,
            &existing,
        )
    }))
}
