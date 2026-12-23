//! `coc.v1.FileService` writes on repo roots: `CreateFile`, `UpdateFile`,
//! `DeleteFile` and `ReplaceText`, answered for `file_service` (whose doc says
//! what stays with Node and why).
//!
//! Node's handlers are `repoRoot`'s `create`, `write`, `move` and `remove` and
//! the `updateFile` checks in coc's `server/rpc/file-service.ts`, and
//! `replaceRepoText` in `server/repos/repo-file-actions.ts`. The file work is
//! `coc_native_core::repo_files`, which Node's `RepoTreeService` runs through
//! the addon, so both refuse the same paths with the same words. After a
//! write Node re-walks the repo's file indexes before it answers; here the
//! `repo-files-changed` event has Node do that, and the answer waits for it.
//!
//! Declined before any work, so Node answers: every root but a repo root
//! (notes, project files, tasks and artifacts roots keep their own Node
//! state), and a `ReplaceText` regular expression the matcher refuses: Node
//! words that error with its own JavaScript engine.

use std::net::SocketAddr;

use coc_api::v1::{
    CreateFileRequest, CreateFileResponse, DeleteFileRequest, DeleteFileResponse,
    ReplaceTextRequest, ReplaceTextResponse, ReplaceTextSkip, RootKind, UpdateFileRequest,
    UpdateFileResponse,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_files::{
    build_matcher, delete_entry, read_blob, replace_content, write_blob, ReplaceFile,
    ReplaceOptions, ReplaceTarget, RepoFilesError,
};
use coc_native_core::repos::rules;

use super::file_service::{
    blocking, clean, file, files_changed, invalid, repo_error, repo_revision, repo_root,
    repo_root_id, required, traverses, unknown_repo, TRAVERSAL,
};
use super::{
    failed, failed_unknown, node_query_failed, Answer, Code, ConnectError, Registry, ServiceContext,
};
use crate::rpc::{self, Upstream};

pub const CREATE_FILE: &str = "coc.v1.FileService/CreateFile";
pub const UPDATE_FILE: &str = "coc.v1.FileService/UpdateFile";
pub const DELETE_FILE: &str = "coc.v1.FileService/DeleteFile";
pub const REPLACE_TEXT: &str = "coc.v1.FileService/ReplaceText";

/// The fields `UpdateFile` knows of any root.
const UPDATABLE: [&str; 5] = ["content", "path", "pinned", "order", "note_chat"];
// Keep two saves from checking the same revision before either writes.
static REPO_WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let node = context.node.clone();
    registry.register_unary(CREATE_FILE, move |req| create(node.clone(), req));
    let node = context.node.clone();
    registry.register_unary(UPDATE_FILE, move |req| update(node.clone(), req));
    let node = context.node.clone();
    registry.register_unary(DELETE_FILE, move |req| delete(node.clone(), req));
    let node = context.node.clone();
    registry.register_unary(REPLACE_TEXT, move |req| replace(node.clone(), req));
}

async fn create(node: Upstream, req: CreateFileRequest) -> Result<CreateFileResponse, Answer> {
    let id = repo_root_id(req.root.as_ref(), false)?;
    let path = required(clean(&req.path), "path")?.to_owned();
    if req.is_dir {
        return Err(invalid("folders can't be created in a repo root"));
    }
    if exists(node.addr, &id, &path).await? {
        let message = format!("{path} already exists");
        return Err(ConnectError::new(Code::AlreadyExists, message).into());
    }
    Ok(CreateFileResponse {
        file: Some(write(node, id, path, req.content, req.binary, String::new()).await?),
    })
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
    node: Upstream,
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
    let folder = repo_root(node.addr, &id).await?.ok_or_else(|| unknown_repo(&id))?;
    let size = content.len() as i64;
    let revision = repo_revision(&content, false)?;
    let relative = path.clone();
    detached(async move {
        let written = blocking(move || {
            let _guard = REPO_WRITES.lock().map_err(|error| {
                Answer::from(ConnectError::new(
                    Code::Internal,
                    format!("Repo write lock failed: {error}"),
                ))
            })?;
            if !base_revision.is_empty() {
                let current = read_blob(folder.as_ref(), &relative).map_err(|_| {
                    Answer::from(ConnectError::new(
                        Code::Aborted,
                        format!("Cannot check revision of {relative}"),
                    ))
                })?;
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
            files_changed(&node, &id).await;
        }
        written
    })
    .await?;
    Ok(coc_api::v1::File { revision, ..file(path, size) })
}

async fn update(node: Upstream, req: UpdateFileRequest) -> Result<UpdateFileResponse, Answer> {
    let id = repo_root_id(req.root.as_ref(), false)?;
    let mask = req.update_mask.unwrap_or_default().paths;
    let path = clean(&req.path).to_owned();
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
        return Err(invalid("note chats are on notes roots"));
    }
    if has("pinned") {
        return Err(invalid("only project files can be pinned"));
    }
    if has("order") {
        return Err(invalid("order is for notes folders"));
    }
    let mut result = None;
    if has("content") {
        result = Some(write(node, id, path, req.content, req.binary, req.base_revision).await?);
    }
    if has("path") {
        required(clean(&req.file.unwrap_or_default().path), "file.path")?;
        return Err(invalid("repo files can't be moved here; use GitService"));
    }
    Ok(UpdateFileResponse { file: result })
}

async fn delete(node: Upstream, req: DeleteFileRequest) -> Result<DeleteFileResponse, Answer> {
    let id = repo_root_id(req.root.as_ref(), false)?;
    let path = required(clean(&req.path), "path")?.to_owned();
    // Node's `resolveDeletionRoot`: a registered folder, never a virtual one.
    let repo = rpc::registered_repo(node.addr, &id, true)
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
            files_changed(&node, &id).await;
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

async fn replace(node: Upstream, req: ReplaceTextRequest) -> Result<ReplaceTextResponse, Answer> {
    let options = ReplaceOptions {
        case_sensitive: req.case_sensitive,
        whole_word: req.whole_word,
        regex: req.regex,
        preserve_case: req.preserve_case,
    };
    if let Err(RepoFilesError::InvalidArg(message)) = build_matcher(&req.query, options) {
        if message.starts_with("Invalid regular expression: ") {
            return Err(Answer::Decline);
        }
    }
    let root = req.root.unwrap_or_default();
    if root.kind != RootKind::Repo as i32 {
        return Err(invalid("text is replaced in repo roots"));
    }
    let id = required(&root.id, "root.id")?.to_owned();
    let files: Vec<ReplaceFile> = req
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
    if let Some(problem) = replace_problem(&req.query, &files) {
        return Err(invalid(problem));
    }
    let folder = repo_root(node.addr, &id).await?.ok_or_else(|| unknown_repo(&id))?;
    let (query, replacement) = (req.query, req.replacement);
    detached(async move {
        let replaced = blocking(move || {
            Ok(replace_content(folder.as_ref(), &query, &replacement, &files, options))
        })
        .await?;
        // The addon's rule: every call that may have written a file.
        let wrote = match &replaced {
            Ok(summary) => summary.replaced_files > 0,
            Err(RepoFilesError::InvalidArg(_)) => false,
            Err(_) => true,
        };
        if wrote {
            files_changed(&node, &id).await;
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
    let code = if matches!(error, RepoFilesError::InvalidArg(_) | RepoFilesError::PathTraversal)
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
