//! `GetFile`'s views of a repo root (a preview, what a path names, an HTML
//! check and a file's own spelling) and `GetFile` on the server root, answered
//! for `file_service`. Was `viewFile` of coc's `server/rpc/file-service.ts`
//! over `server/tasks/file-preview-ops.ts`, and
//! `server/workspaces/server-fs.ts`. What may be read and what a preview shows
//! is `coc_native_core::task_files::preview`, which Node runs through the addon.
//!
//! Node says where the repo is and which folders outside it are trusted
//! (`settings-context`). A sandbox's checkouts are in the chat database: while
//! Node owns that, a sandbox's own workspace is declined.

use coc_api::v1::{
    File, FilePreview, FileView, GetFileRequest, GetFileResponse, PreviewEntry, PreviewKind,
    RootKind,
};
use coc_base::paths::home_dir;
use coc_base::workspace::{node_path_resolve, Host};
use coc_native_core::language_servers::file_identity::{resolve_file_identity, HostFs};
use coc_native_core::language_servers::uri_mapping::{file_url_to_path, PathFlavor};
use coc_native_core::notes_files::Failure;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::task_files::preview::{
    MemberRoot, Preview, PreviewBody, PreviewWorkspace, ResolvedFile,
};
use coc_native_core::workspaces::server_fs;

use super::file_roots::Roots;
use super::file_search::project_members;
use super::file_service::{blocking, file, invalid, repo_root, required, unknown_repo};
use super::sandbox_messages::{items, text};
use super::sandbox_reads::sandbox_record;
use super::settings::Context;
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::chat_database::ChatDatabase;
use crate::rpc;

/// Prefix of a sandbox's own workspace id.
const SANDBOX_PREFIX: &str = "sandbox-";

#[derive(Clone)]
pub struct Previews {
    pub roots: Roots,
    /// The chat database, while this process owns it.
    pub chats: Option<ChatDatabase>,
}

impl Previews {
    /// `GetFile` with a view.
    pub async fn view(&self, req: GetFileRequest) -> Result<FilePreview, Answer> {
        let root = req.root.unwrap_or_default();
        if root.kind != RootKind::Repo as i32 {
            return Err(invalid("file views take a repo root"));
        }
        required(&root.id, "root.id")?;
        let path = required(&req.path, "path")?.to_owned();
        let view = FileView::try_from(req.view);
        if view == Ok(FileView::Identity) {
            return self.identity(&root.id, path).await;
        }
        let repo = self.workspace(root.id).await?;
        let lines = req.lines.map(f64::from);
        blocking(move || {
            Ok(match view {
                Ok(FileView::Preview) => preview_of(repo.preview(&path, lines).map_err(refused)?),
                Ok(FileView::Html) => {
                    let path = html_path(path)?;
                    let path = repo.html(&path, &home()).map_err(refused)?;
                    FilePreview { path, ..Default::default() }
                }
                _ => resolved(repo.resolve(&path).map_err(refused)?),
            })
        })
        .await
    }

    async fn identity(&self, id: &str, path: String) -> Result<FilePreview, Answer> {
        let folder = repo_root(self.roots.node.addr, id).await?.ok_or_else(|| unknown_repo(id))?;
        blocking(move || {
            with_flavor(|flavor| resolve_file_identity(&HostFs, flavor, &folder, &path))
                .map(|path| FilePreview { path, ..Default::default() })
                .map_err(|_| invalid("Cannot confirm file identity. Retry opening the file."))
        })
        .await
    }

    /// The workspace, its project's members and its sandbox's checkouts.
    pub(super) async fn workspace(&self, id: String) -> Result<PreviewWorkspace, Answer> {
        let context = Context::ask(&self.roots.node, &id).await?;
        let Some(root_path) = context.repo_root else {
            return Err(ConnectError::new(Code::NotFound, "Workspace not found").into());
        };
        let is_project = is_group_id(&id);
        let members = if is_project {
            let members = project_members(&self.roots.node, &context.data_dir, &id).await?;
            live_roots(&members.unwrap_or(Js::Undef))
        } else {
            Vec::new()
        };
        let checkouts = self.checkouts(&id).await?;
        Ok(PreviewWorkspace {
            data_dir: context.data_dir,
            workspace_id: id,
            root_path,
            is_project,
            members,
            checkouts,
            trusted_dirs: context.trusted_dirs,
        })
    }

    /// Every checkout folder of a sandbox's workspace, in sandbox order.
    async fn checkouts(&self, id: &str) -> Result<Vec<String>, Answer> {
        let Some(sandbox) = id.strip_prefix(SANDBOX_PREFIX) else { return Ok(Vec::new()) };
        let Some(chats) = &self.chats else { return Err(Answer::Decline) };
        let unread = |error: String| failed("reading the sandbox", error);
        let database = chats.get().ok_or_else(|| unread("the chat database is not open".into()))?;
        let sandbox = sandbox.to_owned();
        blocking(move || {
            let record = sandbox_record(&database, &sandbox).map_err(unread)?;
            let repos = record.prop("repos");
            let paths = items(&repos).iter().map(|repo| text(&repo.prop("path")));
            Ok(paths.filter(|path| !path.is_empty()).collect())
        })
        .await
    }

    /// `GetFile` on the server root: a file under the data folder, a trusted
    /// folder or a workspace, of at most 1 MiB.
    pub async fn server_file(&self, path: String) -> Result<GetFileResponse, Answer> {
        if path.trim().is_empty() {
            return Err(ConnectError::new(Code::NotFound, "File not found").into());
        }
        let context = Context::ask(&self.roots.node, "").await?;
        let path = server_fs::resolve_path(&path, &home());
        let within = |folder: &String| Host::current().is_within_directory(&path, folder);
        if !context.trusted_dirs.iter().any(within) && !within(&context.data_dir) {
            let repos = rpc::registered_repos(self.roots.node.addr, Vec::new(), true)
                .await
                .map_err(|error| node_query_failed("asking Node for the repo folders", error))?;
            let mut folders = repos.iter().map(|repo| &repo.root_path);
            if !folders.any(|folder| !folder.is_empty() && within(folder)) {
                let message = "Path is outside trusted directories";
                return Err(ConnectError::new(Code::PermissionDenied, message).into());
            }
        }
        blocking(move || {
            let read = server_fs::read(&path).map_err(|error| {
                let code = match error.status {
                    Some(404) => Code::NotFound,
                    Some(413) => Code::InvalidArgument,
                    _ => return failed("reading the file", error.message),
                };
                ConnectError::new(code, error.message).into()
            })?;
            let size = read.prop("size").to_number() as i64;
            let named = file(path.replace('\\', "/"), size);
            Ok(GetFileResponse {
                file: Some(File { path, ..named }),
                content: text(&read.prop("content")),
                binary: text(&read.prop("encoding")) == "base64",
                mime_type: text(&read.prop("mimeType")),
                ..Default::default()
            })
        })
        .await
    }
}

pub(super) fn home() -> String {
    home_dir().map(|home| home.to_string_lossy().into_owned()).unwrap_or_default()
}

fn with_flavor<T>(work: impl FnOnce(PathFlavor) -> T) -> T {
    let cwd = std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned());
    work(PathFlavor { win32: cfg!(windows), cwd: &cwd.unwrap_or_default() })
}

/// A project's live members with a folder.
fn live_roots(members: &Js) -> Vec<MemberRoot> {
    let live = items(members).iter().filter(|member| !member.prop("stale").truthy());
    live.map(|member| (text(&member.prop("workspaceId")), text(&member.prop("rootPath"))))
        .filter(|(_, root)| !root.is_empty())
        .map(|(workspace_id, root)| MemberRoot {
            workspace_id,
            root_path: node_path_resolve(cfg!(windows), &root),
        })
        .collect()
}

/// The path to check, from a path or a `file://` URL.
fn html_path(path: String) -> Result<String, Answer> {
    if !path.to_lowercase().starts_with("file://") {
        return Ok(path);
    }
    with_flavor(|flavor| file_url_to_path(flavor, &path)).ok_or_else(|| invalid("Invalid path"))
}

fn preview_of(Preview { target, name, body }: Preview) -> FilePreview {
    let base = FilePreview {
        path: target.resolved_path,
        resolved_repo_id: target.workspace_id,
        name,
        ..Default::default()
    };
    match body {
        PreviewBody::Directory { entries, total } => FilePreview {
            kind: PreviewKind::Directory as i32,
            truncated: total > entries.len(),
            entries: entries
                .into_iter()
                .map(|(name, is_dir)| PreviewEntry { name, is_dir })
                .collect(),
            total_entries: total as i32,
            ..base
        },
        PreviewBody::Image { mime_type, data } => FilePreview {
            kind: PreviewKind::Image as i32,
            mime_type: mime_type.to_owned(),
            size: data.len() as i64,
            data,
            ..base
        },
        PreviewBody::ImageTooLarge { size } => {
            FilePreview { kind: PreviewKind::ImageTooLarge as i32, size: size as i64, ..base }
        }
        PreviewBody::Text { lines, total_lines, truncated, language, mtime, content } => {
            FilePreview {
                kind: PreviewKind::File as i32,
                lines,
                total_lines: total_lines as i32,
                truncated,
                language,
                mtime_ms: mtime,
                content,
                ..base
            }
        }
    }
}

fn resolved(file: ResolvedFile) -> FilePreview {
    let kind = if file.is_dir { PreviewKind::Directory } else { PreviewKind::File };
    FilePreview {
        kind: kind as i32,
        path: file.target.resolved_path,
        resolved_repo_id: file.target.workspace_id,
        name: file.name,
        size: file.size as i64,
        ..Default::default()
    }
}

/// Node's `previewCall`: the code of each status a preview refuses with.
fn refused(failure: Failure) -> Answer {
    let refusal = match failure {
        Failure::Refused(refusal) => refusal,
        Failure::Io(error) => return failed("reading the file", error),
    };
    let code = match refusal.status_code {
        400 | 413 | 415 => Code::InvalidArgument,
        403 => Code::PermissionDenied,
        404 => Code::NotFound,
        _ => Code::Internal,
    };
    ConnectError::new(code, refusal.error).into()
}
