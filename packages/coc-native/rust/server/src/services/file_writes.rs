//! `coc.v1.FileService` writes: `CreateFile`, `UpdateFile`, `DeleteFile` and
//! `ReplaceText`, and `RevealFile`, answered for `file_service` (whose doc
//! says what stays with Node and why). The work on repo roots is here, on notes roots in
//! `file_notes`, on a project's shared files in `file_projects` and on task
//! folders in `file_tasks`.
//!
//! Node's handlers are `repoRoot`'s `create`, `write`, `move` and `remove` and
//! the `updateFile` checks in coc's `server/rpc/file-service.ts`, and
//! `replaceRepoText` and `revealRepoFile` in
//! `server/repos/repo-file-actions.ts`. The file work is
//! `coc_native_core::repo_files`, which Node's `RepoTreeService` runs through
//! the addon, so both refuse the same paths with the same words. After a
//! write Node re-walks the repo's file indexes before it answers; here
//! `Files::changed` has this process and Node do that, and the answer waits.
//! A bad `ReplaceText` regular expression is refused in the words of
//! this matcher, not of JavaScript's.

use std::net::SocketAddr;
use std::path::Path;
use std::process::Stdio;

use coc_api::v1::{
    CreateFileRequest, CreateFileResponse, DeleteFileRequest, DeleteFileResponse,
    ReplaceTextRequest, ReplaceTextResponse, ReplaceTextSkip, RevealFileRequest,
    RevealFileResponse, RootKind, UpdateFileRequest, UpdateFileResponse,
};
use coc_base::workspace::{node_path_resolve, node_path_resolve_from};
use coc_native_core::child_process::is_switch;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_files::{
    delete_entry, read_blob, replace_content, write_blob, ReplaceFile,
    ReplaceOptions, ReplaceTarget, RepoFilesError,
};
use coc_native_core::repos::rules;

use super::file_artifacts::unsupported;
use super::file_service::{
    blocking, clean, file, invalid, note_path, of_artifacts, of_tasks, repo_error, repo_revision,
    repo_root, required, root_of, traverses, unknown_repo, Files, TRAVERSAL,
};
use super::{failed, failed_unknown, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::rpc;

pub const CREATE_FILE: &str = "coc.v1.FileService/CreateFile";
pub const UPDATE_FILE: &str = "coc.v1.FileService/UpdateFile";
pub const DELETE_FILE: &str = "coc.v1.FileService/DeleteFile";
pub const REPLACE_TEXT: &str = "coc.v1.FileService/ReplaceText";
pub const REVEAL_FILE: &str = "coc.v1.FileService/RevealFile";

/// The fields `UpdateFile` knows of any root.
const UPDATABLE: [&str; 5] = ["content", "path", "pinned", "order", "note_chat"];
// Keep two saves from checking the same revision before either writes.
static REPO_WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn repo_write_lock() -> Result<std::sync::MutexGuard<'static, ()>, Answer> {
    REPO_WRITES.lock().map_err(|error| {
        Answer::from(ConnectError::new(Code::Internal, format!("Repo write lock failed: {error}")))
    })
}

pub fn register(registry: &mut Registry, files: &Files) {
    let of = files.clone();
    registry.register_unary(CREATE_FILE, move |req| {
        let of = of.clone();
        detached(async move { create(of, req).await })
    });
    let of = files.clone();
    registry.register_unary(UPDATE_FILE, move |req| {
        let of = of.clone();
        detached(async move { update(of, req).await })
    });
    let of = files.clone();
    registry.register_unary(DELETE_FILE, move |req| {
        let of = of.clone();
        detached(async move { delete(of, req).await })
    });
    let of = files.clone();
    registry.register_unary(REPLACE_TEXT, move |req| replace(of.clone(), req));
    let node = files.node.addr;
    registry.register_unary(REVEAL_FILE, move |req| reveal(node, req));
}

async fn create(files: Files, req: CreateFileRequest) -> Result<CreateFileResponse, Answer> {
    if of_tasks(req.root.as_ref()) {
        return Ok(CreateFileResponse { file: Some(files.tasks.create(req).await?) });
    }
    if of_artifacts(req.root.as_ref()) {
        return Ok(CreateFileResponse { file: Some(files.artifacts.create(req).await?) });
    }
    let (kind, id) = root_of(req.root.as_ref())?;
    let path = required(clean(&req.path), "path")?.to_owned();
    let (is_dir, content, binary) = (req.is_dir, req.content, req.binary);
    let made = match kind {
        RootKind::Notes => {
            let name = req.root.unwrap_or_default().name;
            files.notes.create(id, name, path, is_dir, content, binary).await?
        }
        RootKind::ProjectFiles => {
            files.project_files.create(id, path, is_dir, content, binary).await?
        }
        _ if is_dir => return Err(invalid("folders can't be created in a repo root")),
        _ if exists(files.node.addr, &id, &path).await? => {
            let message = format!("{path} already exists");
            return Err(ConnectError::new(Code::AlreadyExists, message).into());
        }
        _ => write(files, id, path, content, binary, String::new()).await?,
    };
    Ok(CreateFileResponse { file: Some(made) })
}

/// Node's `exists`: a read that finds the file, or a folder (`Not a file`)
/// or a `..` path, both refused as invalid.
async fn exists(node: SocketAddr, id: &str, path: &str) -> Result<bool, Answer> {
    if traverses(path) {
        return Ok(true);
    }
    let Some(folder) = repo_root(node, id).await? else { return Ok(false) };
    let relative = path.to_owned();
    let read = blocking(move || Ok(read_blob(folder.as_ref(), &relative).map(|_| ()))).await?;
    match read.map_err(repo_error) {
        Ok(()) => Ok(true),
        Err(Answer::Error(error)) if error.code == Code::NotFound => Ok(false),
        Err(Answer::Error(error)) if error.code == Code::InvalidArgument => Ok(true),
        Err(answer) => Err(answer),
    }
}

/// Node's `write`: text into the repo's file, then its indexes walked again.
async fn write(
    files: Files,
    id: String,
    path: String,
    content: String,
    binary: bool,
    base_revision: String,
) -> Result<coc_api::v1::File, Answer> {
    if binary {
        return Err(invalid("repo files are written as text"));
    }
    if traverses(&path) {
        return Err(invalid(TRAVERSAL));
    }
    let folder = repo_root(files.node.addr, &id).await?.ok_or_else(|| unknown_repo(&id))?;
    let size = content.len() as i64;
    let revision = repo_revision(&content, false)?;
    let relative = path.clone();
    detached(async move {
        let written = blocking(move || {
            let _guard = repo_write_lock()?;
            if !base_revision.is_empty() {
                let current = read_blob(folder.as_ref(), &relative).map_err(|_| {
                    Answer::from(ConnectError::new(
                        Code::Aborted,
                        format!("Cannot check revision of {relative}"),
                    ))
                })?;
                if current.invalid_utf8 {
                    return Err(repo_error(RepoFilesError::InvalidUtf8));
                }
                if repo_revision(&current.content, current.encoding == "base64")? != base_revision {
                    return Err(ConnectError::new(
                        Code::Aborted,
                        format!("{relative} changed on disk"),
                    )
                    .into());
                }
            }
            write_blob(folder.as_ref(), &relative, &content).map_err(repo_error)
        })
        .await;
        if written.is_ok() {
            files.changed(&id).await;
        }
        written
    })
    .await?;
    Ok(coc_api::v1::File { revision, ..file(path, size) })
}

async fn update(files: Files, req: UpdateFileRequest) -> Result<UpdateFileResponse, Answer> {
    if of_tasks(req.root.as_ref()) {
        return Ok(UpdateFileResponse { file: Some(files.tasks.update(req).await?) });
    }
    if of_artifacts(req.root.as_ref()) {
        return Ok(UpdateFileResponse { file: Some(files.artifacts.update(req).await?) });
    }
    let (kind, id) = root_of(req.root.as_ref())?;
    let mask = req.update_mask.unwrap_or_default().paths;
    let notes = kind == RootKind::Notes;
    let mut path = if notes { note_path(&req.path) } else { clean(&req.path) }.to_owned();
    let to = req.file.unwrap_or_default();
    // A notes folder order may name the root itself ("").
    if mask != ["order"] {
        required(&path, "path")?;
    }
    if mask.is_empty() {
        return Err(invalid("update_mask is required"));
    }
    let unknown: Vec<&str> =
        mask.iter().map(String::as_str).filter(|field| !UPDATABLE.contains(field)).collect();
    if !unknown.is_empty() {
        return Err(invalid(format!("can't update {}", unknown.join(", "))));
    }
    let has = |field: &str| mask.iter().any(|named| named == field);
    if has("note_chat") {
        if mask.len() > 1 {
            return Err(invalid("note_chat is updated on its own"));
        }
        if !notes {
            return Err(invalid("note chats are on notes roots"));
        }
        let chat = to.note_chat.unwrap_or_default().chat_id;
        let file = files.notes.bind_chat(id, &req.path, &chat).await?;
        return Ok(UpdateFileResponse { file: Some(file) });
    }
    if has("pinned") && kind != RootKind::ProjectFiles {
        return Err(invalid("only project files can be pinned"));
    }
    if has("order") && !notes {
        return Err(invalid("order is for notes folders"));
    }
    if notes && has("path") {
        // Declined before anything is written.
        files.notes.moves()?;
    }
    let name = req.root.unwrap_or_default().name;
    let (notes, project_files) = (files.notes.clone(), files.project_files.clone());
    let mut result = None;
    if has("content") {
        let (id, path, content) = (id.clone(), path.clone(), req.content);
        let (binary, base) = (req.binary, req.base_revision);
        result = Some(match kind {
            RootKind::Notes => notes.write(id, name.clone(), path, content, binary, &base).await?,
            RootKind::ProjectFiles => project_files.write(id, path, content, binary, base).await?,
            _ => write(files, id, path, content, binary, base).await?,
        });
    }
    if has("path") {
        let to = required(clean(&to.path), "file.path")?.to_owned();
        let (id, name, from) = (id.clone(), name.clone(), path);
        let moved = match kind {
            RootKind::Notes => notes.rename(id, name, from, to).await?,
            RootKind::ProjectFiles => project_files.rename(id, from, to).await?,
            _ => return Err(invalid("repo files can't be moved here; use GitService")),
        };
        path = moved.path.clone();
        result = Some(moved);
    }
    if has("pinned") {
        result = Some(project_files.pin(id.clone(), path.clone(), to.pinned).await?);
    }
    if has("order") {
        result = Some(notes.order(id, name, path, to.order).await?);
    }
    Ok(UpdateFileResponse { file: result })
}

async fn delete(files: Files, req: DeleteFileRequest) -> Result<DeleteFileResponse, Answer> {
    if of_tasks(req.root.as_ref()) {
        files.tasks.delete(req).await?;
        return Ok(DeleteFileResponse {});
    }
    if of_artifacts(req.root.as_ref()) {
        return Err(unsupported("DeleteFile"));
    }
    let (kind, id) = root_of(req.root.as_ref())?;
    let path = required(clean(&req.path), "path")?.to_owned();
    match kind {
        RootKind::Notes => {
            let name = req.root.unwrap_or_default().name;
            files.notes.delete(id, name, path).await?;
            return Ok(DeleteFileResponse {});
        }
        RootKind::ProjectFiles => {
            files.project_files.delete(id, path).await?;
            return Ok(DeleteFileResponse {});
        }
        _ => {}
    }
    // Node's `resolveDeletionRoot`: a registered folder, never a virtual one.
    let repo = rpc::registered_repo(files.node.addr, &id, true)
        .await
        .map_err(|error| node_query_failed("asking Node for the repo folder", error))?;
    let Some(folder) = repo.filter(|repo| !repo.r#virtual && !repo.root_path.is_empty()) else {
        let message = "Unknown or non-physical workspace";
        return Err(ConnectError::new(Code::NotFound, message).into());
    };
    detached(async move {
        let root = folder.root_path;
        let deleted = blocking(move || Ok(delete_entry(root.as_ref(), &path))).await?;
        let removed = match &deleted {
            Ok(_) => true,
            Err(error) => error.removed_entries > 0,
        };
        if removed {
            files.changed(&id).await;
        }
        deleted.map(|_| DeleteFileResponse {}).map_err(|error| {
            // Node's `deleteCall`, by the code the addon gives the error.
            let code = match &error.cause {
                RepoFilesError::InvalidArg(message)
                    if message.contains("changed during deletion") =>
                {
                    Code::Aborted
                }
                RepoFilesError::InvalidArg(_) | RepoFilesError::PathTraversal => {
                    Code::InvalidArgument
                }
                RepoFilesError::NotFound(_) | RepoFilesError::PathMissing(_) => Code::NotFound,
                _ => Code::Internal,
            };
            ConnectError::new(code, error.to_string()).into()
        })
    })
    .await
}

/// Shows a repo file in the file manager of this machine (Linux: its folder).
/// Node's `revealRepoFile`: whether a file manager opened is not told.
async fn reveal(node: SocketAddr, req: RevealFileRequest) -> Result<RevealFileResponse, Answer> {
    let root = req.root.unwrap_or_default();
    if root.kind != RootKind::Repo as i32 {
        return Err(invalid("files are revealed from repo roots"));
    }
    required(&root.id, "root.id")?;
    required(&req.path, "path")?;
    let folder = repo_root(node, &root.id).await?.ok_or_else(|| unknown_repo(&root.id))?;
    let separator = std::path::MAIN_SEPARATOR;
    let folder = node_path_resolve(cfg!(windows), &folder);
    let path = node_path_resolve_from(cfg!(windows), &folder, &req.path);
    if path != folder && !path.starts_with(&format!("{folder}{separator}")) {
        return Err(invalid(TRAVERSAL));
    }
    if let Err(error) = show(&path) {
        eprintln!("[coc-server] opening the file manager failed: {error}");
    }
    Ok(RevealFileResponse {})
}

/// Starts the file manager at `path`.
fn show(path: &str) -> std::io::Result<()> {
    let (program, args) = if cfg!(windows) {
        ("explorer.exe", vec![format!("/select,{path}")])
    } else if cfg!(target_os = "macos") {
        ("open", vec!["-R".to_owned(), path.to_owned()])
    } else {
        let folder = Path::new(path).parent().unwrap_or(Path::new(path));
        ("xdg-open", vec![folder.to_string_lossy().into_owned()])
    };
    // Dropping the child leaves it running, and tokio reaps it.
    start_apart(program, &args).map(drop)
}

/// Starts a program of the desktop for the user, without the CoC server's own
/// switches.
pub(crate) fn start_apart(
    program: &str,
    args: &[String],
) -> std::io::Result<tokio::process::Child> {
    let mut command = tokio::process::Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    for (name, _) in std::env::vars_os() {
        if is_switch(&name) {
            command.env_remove(name);
        }
    }
    // A group of its own: stopping the server leaves it open.
    #[cfg(unix)]
    command.process_group(0);
    command.spawn()
}

async fn replace(files: Files, req: ReplaceTextRequest) -> Result<ReplaceTextResponse, Answer> {
    let options = ReplaceOptions {
        case_sensitive: req.case_sensitive,
        whole_word: req.whole_word,
        regex: req.regex,
        preserve_case: req.preserve_case,
    };
    let root = req.root.unwrap_or_default();
    if root.kind != RootKind::Repo as i32 {
        return Err(invalid("text is replaced in repo roots"));
    }
    let id = required(&root.id, "root.id")?.to_owned();
    let targets: Vec<ReplaceFile> = req
        .files
        .into_iter()
        .map(|file| ReplaceFile {
            path: file.path,
            targets: file
                .targets
                .into_iter()
                .map(|target| ReplaceTarget {
                    line: target.line.into(),
                    text: target.text,
                    start_column: target.start_column.into(),
                    end_column: target.end_column.into(),
                })
                .collect(),
        })
        .collect();
    if let Some(problem) = replace_problem(&req.query, &targets) {
        return Err(invalid(problem));
    }
    let folder = repo_root(files.node.addr, &id).await?.ok_or_else(|| unknown_repo(&id))?;
    let (query, replacement) = (req.query, req.replacement);
    detached(async move {
        let replaced = blocking(move || {
            let _guard = repo_write_lock()?;
            Ok(replace_content(folder.as_ref(), &query, &replacement, &targets, options))
        })
        .await?;
        // The addon's rule: every call that may have written a file.
        let wrote = match &replaced {
            Ok(summary) => summary.replaced_files > 0,
            Err(RepoFilesError::InvalidArg(_)) => false,
            Err(_) => true,
        };
        if wrote {
            files.changed(&id).await;
        }
        let summary = replaced.map_err(replace_error)?;
        Ok(ReplaceTextResponse {
            replaced_matches: summary.replaced_matches as i32,
            replaced_files: summary.replaced_files as i32,
            skipped: summary
                .skipped
                .into_iter()
                .map(|skip| ReplaceTextSkip {
                    path: skip.path,
                    reason: skip.reason.to_owned(),
                    message: skip.message,
                })
                .collect(),
        })
    })
    .await
}

/// coc-native's `replaceFilesProblem`.
fn replace_problem(query: &str, files: &[ReplaceFile]) -> Option<String> {
    let files = files.iter().map(|file| {
        let lines = file.targets.iter().map(|target| Js::Num(target.line)).collect();
        Js::obj(vec![("path", Js::str(&file.path)), ("lines", Js::Arr(lines))])
    });
    let op = Js::obj(vec![
        ("op", Js::str("replaceProblem")),
        ("query", Js::str(query)),
        ("files", Js::Arr(files.collect())),
    ]);
    match rules::run(&op) {
        Ok(Js::Str(problem)) => Some(problem),
        _ => None,
    }
}

/// `replaceRepoText`'s `replaceErrorKind`; anything else is no caller's
/// mistake, and Node answers it as `unknown`.
fn replace_error(error: RepoFilesError) -> Answer {
    let message = error.to_string();
    let lower = message.to_ascii_lowercase();
    let code = if matches!(
        error,
        RepoFilesError::InvalidArg(_) | RepoFilesError::PathTraversal | RepoFilesError::InvalidUtf8
    )
        || lower.contains("path traversal")
    {
        Code::InvalidArgument
    } else if lower.contains("not found") {
        Code::NotFound
    } else {
        return failed_unknown("replacing text", message);
    };
    ConnectError::new(code, message).into()
}

/// Runs a write on a task of its own: a client that goes away mid-request
/// must not stop it between the write and telling Node.
async fn detached<T: Send + 'static>(
    work: impl std::future::Future<Output = Result<T, Answer>> + Send + 'static,
) -> Result<T, Answer> {
    tokio::spawn(work).await.unwrap_or_else(|error| Err(failed("a file write", error)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(line: f64) -> ReplaceTarget {
        ReplaceTarget { line, text: "a".into(), start_column: 0.0, end_column: 1.0 }
    }

    #[test]
    fn replace_problems_are_coc_natives() {
        let file = |path: &str, targets| ReplaceFile { path: path.into(), targets };
        assert_eq!(replace_problem("", &[]).as_deref(), Some("Missing required field: query"));
        assert_eq!(replace_problem("a", &[file("a", vec![target(1.0)])]), None);
        assert_eq!(
            replace_problem("a", &[file("../a", vec![target(1.0)])]).as_deref(),
            Some("Invalid path: directory traversal not allowed")
        );
        assert_eq!(
            replace_problem("a", &[file("a", vec![])]).as_deref(),
            Some("File \"a\" needs at least one target")
        );
        assert_eq!(
            replace_problem("a", &[file("a", vec![target(0.0)])]).as_deref(),
            Some("Each target needs a one-based \"line\"")
        );
    }

    #[test]
    fn replace_errors_keep_nodes_codes() {
        let code = |error| match replace_error(error) {
            Answer::Error(error) => error.code,
            other => panic!("not an error: {other:?}"),
        };
        assert_eq!(code(RepoFilesError::InvalidArg("x".into())), Code::InvalidArgument);
        assert_eq!(code(RepoFilesError::PathTraversal), Code::InvalidArgument);
        assert_eq!(code(RepoFilesError::NotFound("a".into())), Code::NotFound);
        assert_eq!(code(RepoFilesError::Io(std::io::Error::other("disk"))), Code::Unknown);
    }
}
