//! N-API bindings for `coc_native_core::task_files`: a repo's task plan files
//! and workspace file previews.
//!
//! A request coc answers with an HTTP status rejects with
//! `refused:<status>\n<message>`; a file system failure rejects with the
//! message Node's `fs` would have thrown.

use coc_native_core::forge_tasks::ScannedTaskFolder;
use coc_native_core::notes_files::Failure;
use coc_native_core::task_files::preview::{
    MemberRoot, Preview, PreviewBody, PreviewTarget, PreviewWorkspace,
};
use coc_native_core::task_files::{ItemPath, TaskRepo, WriteOutcome};
use napi::bindgen_prelude::Buffer;
use napi::{Error, Result};
use napi_derive::napi;

async fn run<T: Send + 'static>(
    work: impl FnOnce() -> std::result::Result<T, Failure> + Send + 'static,
) -> Result<T> {
    let result = napi::tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| Error::from_reason(e.to_string()))?;
    result.map_err(|failure| {
        Error::from_reason(match failure {
            Failure::Refused(r) => format!("refused:{}\n{}", r.status_code, r.error),
            Failure::Io(message) => message,
        })
    })
}

// ── Task files ──────────────────────────────────────────────────────────────

/// The repo whose task folders an operation is for.
#[napi(object)]
pub struct TaskRepoRequest {
    pub data_dir: String,
    pub workspace_id: String,
    pub root_path: String,
    /// Folders outside the repo that may be read, never written.
    pub trusted_dirs: Vec<String>,
}

impl From<TaskRepoRequest> for TaskRepo {
    fn from(r: TaskRepoRequest) -> Self {
        TaskRepo::new(r.data_dir, r.workspace_id, r.root_path, r.trusted_dirs)
    }
}

/// A task file's text and `stat.mtimeMs`.
#[napi(object)]
pub struct TaskFileText {
    pub content: String,
    pub mtime: f64,
}

/// The new `mtime` of a written file, or with `conflictContent` the file as
/// it is now, not written because it changed.
#[napi(object)]
pub struct TaskFileWrite {
    pub mtime: f64,
    pub conflict_content: Option<String>,
}

/// Where an item ended up, relative to its task folder.
#[napi(object)]
pub struct TaskItemPath {
    pub path: String,
    pub name: String,
}

impl From<ItemPath> for TaskItemPath {
    fn from(item: ItemPath) -> Self {
        TaskItemPath { path: item.path, name: item.name }
    }
}

#[napi(object)]
pub struct TaskFolderSettingsAnswer {
    /// Extra task folders, relative to the repo or absolute.
    pub folder_paths: Vec<String>,
    /// `folderPaths` is the `.vscode/tasks` default, not a saved setting.
    pub has_default_folder_paths: bool,
    /// The repo's own task folder.
    pub task_root_path: String,
}

/// Every task folder of the repo as one tree, `archive` folders included.
#[napi]
pub async fn scan_task_folders(repo: TaskRepoRequest) -> Result<ScannedTaskFolder> {
    let repo = TaskRepo::from(repo);
    run(move || Ok(repo.tree())).await
}

/// A named task folder's path: empty for the repo's own, else a configured one.
#[napi]
pub async fn named_task_folder(repo: TaskRepoRequest, root: String) -> Result<String> {
    let repo = TaskRepo::from(repo);
    run(move || repo.named_root(&root)).await
}

#[napi]
pub async fn read_task_file(
    repo: TaskRepoRequest,
    path: String,
    root: String,
) -> Result<TaskFileText> {
    let repo = TaskRepo::from(repo);
    let text = run(move || repo.read(&path, &root)).await?;
    Ok(TaskFileText { content: text.content, mtime: text.mtime })
}

#[napi]
pub async fn write_task_file(
    repo: TaskRepoRequest,
    path: String,
    content: String,
    expected_mtime: Option<f64>,
    root: String,
) -> Result<TaskFileWrite> {
    let repo = TaskRepo::from(repo);
    Ok(match run(move || repo.write(&path, &content, expected_mtime, &root)).await? {
        WriteOutcome::Written(mtime) => TaskFileWrite { mtime, conflict_content: None },
        WriteOutcome::Conflict(now) => {
            TaskFileWrite { mtime: now.mtime, conflict_content: Some(now.content) }
        }
    })
}

#[napi]
pub async fn create_task_folder(
    repo: TaskRepoRequest,
    parent: String,
    name: String,
) -> Result<TaskItemPath> {
    let repo = TaskRepo::from(repo);
    run(move || repo.create_folder(&parent, &name)).await.map(Into::into)
}

#[napi]
pub async fn create_task_file(
    repo: TaskRepoRequest,
    folder: String,
    name: String,
    doc_type: Option<String>,
) -> Result<TaskItemPath> {
    let repo = TaskRepo::from(repo);
    run(move || repo.create_task(&folder, &name, doc_type.as_deref())).await.map(Into::into)
}

#[napi]
pub async fn rename_task_item(
    repo: TaskRepoRequest,
    path: String,
    new_name: String,
) -> Result<TaskItemPath> {
    let repo = TaskRepo::from(repo);
    run(move || repo.rename(&path, &new_name)).await.map(Into::into)
}

#[napi]
pub async fn set_task_status(repo: TaskRepoRequest, path: String, status: String) -> Result<()> {
    let repo = TaskRepo::from(repo);
    run(move || repo.set_status(&path, &status)).await
}

#[napi]
pub async fn remove_task_item(repo: TaskRepoRequest, path: String, root: String) -> Result<()> {
    let repo = TaskRepo::from(repo);
    run(move || repo.remove(&path, &root)).await
}

/// Move an item into a folder of the repo's own task folder, or of
/// `destination`'s, another repo.
#[napi]
pub async fn move_task_item(
    repo: TaskRepoRequest,
    source_path: String,
    destination_folder: String,
    destination: Option<TaskRepoRequest>,
) -> Result<TaskItemPath> {
    let repo = TaskRepo::from(repo);
    let destination = destination.map(TaskRepo::from);
    run(move || repo.move_item(&source_path, &destination_folder, destination.as_ref()))
        .await
        .map(Into::into)
}

/// Move an item into the `archive` folder or back; its new path.
#[napi]
pub async fn archive_task_item(
    repo: TaskRepoRequest,
    path: String,
    archived: bool,
    root: String,
) -> Result<String> {
    let repo = TaskRepo::from(repo);
    run(move || repo.archive(&path, archived, &root)).await
}

#[napi]
pub async fn task_folder_settings(repo: TaskRepoRequest) -> Result<TaskFolderSettingsAnswer> {
    let repo = TaskRepo::from(repo);
    let settings = run(move || Ok(repo.settings())).await?;
    Ok(TaskFolderSettingsAnswer {
        folder_paths: settings.folder_paths,
        has_default_folder_paths: settings.is_default,
        task_root_path: settings.task_root_path,
    })
}

/// Save the extra task folders, which must be in the repo or a trusted folder.
#[napi]
pub async fn save_task_folder_paths(
    repo: TaskRepoRequest,
    folder_paths: Vec<String>,
) -> Result<()> {
    let repo = TaskRepo::from(repo);
    run(move || repo.save_folder_paths(&folder_paths)).await
}

// ── File previews ───────────────────────────────────────────────────────────

/// A live member repo of a project.
#[napi(object)]
pub struct PreviewMember {
    pub workspace_id: String,
    pub root_path: String,
}

/// The workspace a preview is for, with what the caller looked up about it.
#[napi(object)]
pub struct PreviewRequest {
    pub data_dir: String,
    pub workspace_id: String,
    pub root_path: String,
    pub is_project: bool,
    /// A project's live members, in order.
    pub members: Vec<PreviewMember>,
    /// A sandbox's checkouts, in order.
    pub checkouts: Vec<String>,
    /// Folders outside the workspace that may be read.
    pub trusted_dirs: Vec<String>,
}

impl From<PreviewRequest> for PreviewWorkspace {
    fn from(r: PreviewRequest) -> Self {
        PreviewWorkspace {
            data_dir: r.data_dir,
            workspace_id: r.workspace_id,
            root_path: r.root_path,
            is_project: r.is_project,
            members: r
                .members
                .into_iter()
                .map(|m| MemberRoot { workspace_id: m.workspace_id, root_path: m.root_path })
                .collect(),
            checkouts: r.checkouts,
            trusted_dirs: r.trusted_dirs,
        }
    }
}

/// A path that may be read, as asked for and as it is on disk.
#[napi(object)]
pub struct PreviewFileTarget {
    /// The resolved path, links kept; what answers report.
    pub resolved_path: String,
    /// Its real path, checked to stay inside an allowed root.
    pub real_path: String,
    /// The workspace the file belongs to (a member, for project paths).
    pub resolved_workspace_id: String,
}

impl From<PreviewTarget> for PreviewFileTarget {
    fn from(t: PreviewTarget) -> Self {
        PreviewFileTarget {
            resolved_path: t.resolved_path,
            real_path: t.real_path,
            resolved_workspace_id: t.workspace_id,
        }
    }
}

#[napi(object)]
pub struct PreviewDirectoryEntry {
    pub name: String,
    pub is_directory: bool,
}

/// A preview; `type` says which of the optional fields are there.
#[napi(object)]
#[derive(Default)]
pub struct NativeFilePreview {
    /// `directory`, `image`, `image-too-large` or `file`.
    pub r#type: String,
    pub path: String,
    pub resolved_workspace_id: String,
    pub name: String,
    pub entries: Option<Vec<PreviewDirectoryEntry>>,
    pub total_entries: Option<u32>,
    pub mime_type: Option<String>,
    pub data: Option<Buffer>,
    pub size: Option<f64>,
    pub lines: Option<Vec<String>>,
    pub total_lines: Option<u32>,
    pub truncated: Option<bool>,
    pub language: Option<String>,
    pub mtime: Option<f64>,
    pub content: Option<String>,
}

fn native_preview(Preview { target, name, body }: Preview) -> NativeFilePreview {
    let base = NativeFilePreview {
        path: target.resolved_path,
        resolved_workspace_id: target.workspace_id,
        name,
        ..Default::default()
    };
    match body {
        PreviewBody::Directory { entries, total } => NativeFilePreview {
            r#type: "directory".to_owned(),
            truncated: Some(total > entries.len()),
            entries: Some(
                entries
                    .into_iter()
                    .map(|(name, is_directory)| PreviewDirectoryEntry { name, is_directory })
                    .collect(),
            ),
            total_entries: Some(total as u32),
            ..base
        },
        PreviewBody::Image { mime_type, data } => NativeFilePreview {
            r#type: "image".to_owned(),
            mime_type: Some(mime_type.to_owned()),
            size: Some(data.len() as f64),
            data: Some(data.into()),
            ..base
        },
        PreviewBody::ImageTooLarge { size } => NativeFilePreview {
            r#type: "image-too-large".to_owned(),
            size: Some(size as f64),
            ..base
        },
        PreviewBody::Text { lines, total_lines, truncated, language, mtime, content } => {
            NativeFilePreview {
                r#type: "file".to_owned(),
                lines: Some(lines),
                total_lines: Some(total_lines as u32),
                truncated: Some(truncated),
                language: Some(language),
                mtime: Some(mtime),
                content,
                ..base
            }
        }
    }
}

/// What a path names, without reading it.
#[napi(object)]
pub struct ResolvedWorkspaceFile {
    /// `file` or `directory`.
    #[napi(ts_type = "'file' | 'directory'")]
    pub r#type: String,
    pub path: String,
    pub resolved_workspace_id: String,
    pub file_name: String,
    pub size: f64,
}

/// Resolve a path and check that it may be read.
#[napi]
pub async fn preview_file_target(
    workspace: PreviewRequest,
    path: String,
) -> Result<PreviewFileTarget> {
    let workspace = PreviewWorkspace::from(workspace);
    run(move || workspace.target(&path)).await.map(Into::into)
}

/// A file's first `lines` lines (20 when absent or invalid, 0 for all, at
/// most 500), an image, or a folder's first entries.
#[napi]
pub async fn preview_workspace_file(
    workspace: PreviewRequest,
    path: String,
    lines: Option<f64>,
) -> Result<NativeFilePreview> {
    let workspace = PreviewWorkspace::from(workspace);
    run(move || workspace.preview(&path, lines)).await.map(native_preview)
}

#[napi]
pub async fn resolve_workspace_file(
    workspace: PreviewRequest,
    path: String,
) -> Result<ResolvedWorkspaceFile> {
    let workspace = PreviewWorkspace::from(workspace);
    let file = run(move || workspace.resolve(&path)).await?;
    Ok(ResolvedWorkspaceFile {
        r#type: if file.is_dir { "directory" } else { "file" }.to_owned(),
        path: file.target.resolved_path,
        resolved_workspace_id: file.target.workspace_id,
        file_name: file.name,
        size: file.size as f64,
    })
}

/// The real path of an HTML file that may be shown in a sandboxed frame.
#[napi]
pub async fn embeddable_html_file(
    workspace: PreviewRequest,
    path: String,
    home: String,
) -> Result<String> {
    let workspace = PreviewWorkspace::from(workspace);
    run(move || workspace.html(&path, &home)).await
}
