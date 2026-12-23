//! `coc.v1.FileService` reads answered by this front: `ListFiles` and
//! `GetFile` on repo roots, and `ListFiles` on the server root (the repo folder
//! picker).
//!
//! The file work is `coc_native_core`'s, the code the Node server runs through
//! the addon, so both processes refuse the same paths. A repo's folder comes
//! from the Node server on every call (`rpc::registered_repo_root`, not
//! `rpc::repo_root`: Node's file reads refuse sandbox checkout ids, which
//! `repo_root` answers): this process opens no CoC store. The Node implementation is `listFiles`/`getFile` in coc's
//! `server/rpc/file-service.ts`.
//!
//! Declined, so Node answers:
//! - every other root kind (notes, project files, tasks, artifacts), previews,
//!   and requests without an id or path, which Node refuses in its own words;
//! - a whole repo listed recursively: Node keeps that index warm;
//! - `GetFile` on the server root: which files may be read depends on Node's
//!   data folder and workspace list.

use std::net::SocketAddr;

use coc_api::v1::{
    BrowseRoot, File, FileView, GetFileRequest, GetFileResponse, ListFilesRequest,
    ListFilesResponse, RootKind,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_files::{
    list_directory, list_files, read_blob, RepoFilesError, TreeEntry,
};
use coc_native_core::workspaces::server_fs;

use super::{Answer, Code, ConnectError, Registry};
use crate::services::ServiceContext;
use crate::rpc::{self, RpcError};

pub const SERVICE: &str = "FileService";
pub const LIST_FILES: &str = "coc.v1.FileService/ListFiles";
pub const GET_FILE: &str = "coc.v1.FileService/GetFile";

/// Node's `RepoTreeService` cap: entries per folder, or per recursive listing.
const MAX_ENTRIES: usize = 5000;
const MAX_DEPTH: i32 = 5;

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let node = context.node.addr;
    registry.register_unary(LIST_FILES, move |req| list(node, req));
    registry.register_unary(GET_FILE, move |req| get(node, req));
}

async fn list(node: SocketAddr, req: ListFilesRequest) -> Result<ListFilesResponse, Answer> {
    if req.note_chats || req.canvases || req.versions {
        return Err(Answer::Decline);
    }
    let root = req.root.unwrap_or_default();
    match RootKind::try_from(root.kind) {
        Ok(RootKind::Server) => browse(req.path, req.show_hidden).await,
        Ok(RootKind::Repo) => {
            let path = clean(&req.path).to_owned();
            // Node strips these before it asks whether this is the whole repo.
            let below = path.trim_start_matches(['/', '\\']).to_owned();
            if req.recursive && matches!(below.as_str(), "" | ".") {
                return Err(Answer::Decline);
            }
            let folder = repo_folder(node, &root.id, &path).await?;
            let show_ignored = req.show_ignored;
            if req.recursive {
                let listed = blocking(move || {
                    list_files(folder.as_ref(), &below, show_ignored, MAX_ENTRIES)
                        .map_err(repo_error)
                })
                .await?;
                return Ok(ListFilesResponse {
                    files: listed.files.into_iter().map(|path| file(path, 0)).collect(),
                    truncated: listed.truncated,
                    ..Default::default()
                });
            }
            let depth = req.depth.clamp(1, MAX_DEPTH) as u32;
            let listed = blocking(move || {
                let path = if path.is_empty() { "." } else { &path };
                list_directory(folder.as_ref(), path, depth, show_ignored, MAX_ENTRIES)
                    .map_err(repo_error)
            })
            .await?;
            let mut files = Vec::new();
            flatten(listed.entries, &mut files);
            Ok(ListFilesResponse { files, truncated: listed.truncated, ..Default::default() })
        }
        _ => Err(Answer::Decline),
    }
}

async fn get(node: SocketAddr, req: GetFileRequest) -> Result<GetFileResponse, Answer> {
    let root = req.root.unwrap_or_default();
    if req.view != FileView::Unspecified as i32 || root.kind != RootKind::Repo as i32 {
        return Err(Answer::Decline);
    }
    let path = clean(&req.path).to_owned();
    if path.is_empty() {
        return Err(Answer::Decline);
    }
    let folder = repo_folder(node, &root.id, &path).await?;
    let relative = path.clone();
    let blob = blocking(move || read_blob(folder.as_ref(), &relative).map_err(repo_error)).await?;
    let binary = blob.encoding == "base64";
    let size = if binary { base64_size(&blob.content) } else { blob.content.len() };
    Ok(GetFileResponse {
        file: Some(file(path, size as i64)),
        content: blob.content,
        binary,
        mime_type: blob.mime_type.to_owned(),
        ..Default::default()
    })
}

/// The folder of repo `id`, after Node's `known`: a `..` segment is refused
/// before the repo is looked up.
async fn repo_folder(node: SocketAddr, id: &str, path: &str) -> Result<String, Answer> {
    if id.is_empty() {
        return Err(Answer::Decline);
    }
    if path.split(['/', '\\']).any(|segment| segment == "..") {
        let message = "Invalid path: directory traversal not allowed";
        return Err(ConnectError::new(Code::InvalidArgument, message).into());
    }
    match rpc::registered_repo_root(node, id).await {
        Ok(Some(root)) => Ok(root),
        Ok(None) => Err(ConnectError::new(Code::NotFound, format!("Unknown repo: {id}")).into()),
        Err(RpcError::Transport(error)) => {
            eprintln!("[coc-server] FileService: no repo folder from the Node server: {error}");
            Err(ConnectError::new(Code::Unavailable, "the CoC server is not reachable").into())
        }
        // Node did answer: let it answer the request itself, too.
        Err(RpcError::Status(..) | RpcError::Decode(_)) => Err(Answer::Decline),
    }
}

/// The folder picker: Node's `browseServerFolder`.
async fn browse(path: String, show_hidden: bool) -> Result<ListFilesResponse, Answer> {
    let home =
        coc_base::paths::home_dir().and_then(|home| home.into_os_string().into_string().ok());
    let Some(home) = home else { return Err(Answer::Decline) };
    let wsl = server_fs::default_wsl_home().await;
    let listed = blocking(move || {
        server_fs::browse_for_picker(&server_fs::resolve_path(&path, &home), show_hidden, wsl)
            .map_err(|error| match error.status {
                Some(404) => ConnectError::new(Code::NotFound, error.message).into(),
                _ => Answer::Decline,
            })
    })
    .await?;
    Ok(browse_response(&listed))
}

fn browse_response(listed: &Js) -> ListFilesResponse {
    let root_path = text(listed, "path");
    let folder = root_path.trim_end_matches(['/', '\\']);
    let files = items(listed, "entries")
        .iter()
        .map(|entry| {
            let name = text(entry, "name");
            File {
                path: format!("{folder}/{name}").replace('\\', "/"),
                name,
                is_dir: true,
                is_git_repo: matches!(entry.get("isGitRepo"), Some(Js::Bool(true))),
                ..Default::default()
            }
        })
        .collect();
    let drives = items(listed, "drives").iter().filter_map(|drive| match drive {
        Js::Str(drive) => Some(drive.clone()),
        _ => None,
    });
    let browse_roots = items(listed, "browseRoots")
        .iter()
        .map(|root| BrowseRoot { label: text(root, "label"), path: text(root, "path") });
    ListFilesResponse {
        files,
        parent: text(listed, "parent"),
        drives: drives.collect(),
        browse_roots: browse_roots.collect(),
        root_path,
        ..Default::default()
    }
}

/// `value[key]` as text; empty when it is not a string (`parent: null`).
fn text(value: &Js, key: &str) -> String {
    match value.get(key) {
        Some(Js::Str(text)) => text.clone(),
        _ => String::new(),
    }
}

fn items<'a>(value: &'a Js, key: &str) -> &'a [Js] {
    match value.get(key) {
        Some(Js::Arr(items)) => items,
        _ => &[],
    }
}

/// File work off the async threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, Answer> + Send + 'static,
) -> Result<T, Answer> {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|error| {
        eprintln!("[coc-server] FileService: {error}");
        Err(ConnectError::new(Code::Internal, "internal error").into())
    })
}

/// Node's `repoCall`: it picks the code from the message.
fn repo_error(error: RepoFilesError) -> Answer {
    let message = error.to_string();
    let lower = message.to_ascii_lowercase();
    let code = if matches!(error, RepoFilesError::PathTraversal | RepoFilesError::InvalidArg(_))
        || lower.contains("path traversal")
        || lower.starts_with("not a file")
    {
        Code::InvalidArgument
    } else if lower.contains("not found") || lower.contains("does not exist") {
        Code::NotFound
    } else {
        Code::Internal
    };
    ConnectError::new(code, message).into()
}

fn clean(path: &str) -> &str {
    path.trim_matches('/')
}

fn file(path: String, size: i64) -> File {
    let name = path[path.rfind('/').map_or(0, |at| at + 1)..].to_owned();
    File { path, name, size, ..Default::default() }
}

/// Each folder followed by what is in it.
fn flatten(entries: Vec<TreeEntry>, files: &mut Vec<File>) {
    for entry in entries {
        files.push(File {
            is_dir: entry.is_dir(),
            size: entry.size.unwrap_or(0),
            path: entry.path,
            name: entry.name,
            ..Default::default()
        });
        flatten(entry.children.unwrap_or_default(), files);
    }
}

/// The byte length padded base64 decodes to.
fn base64_size(content: &str) -> usize {
    let padding = content.bytes().rev().take_while(|b| *b == b'=').count();
    content.len() / 4 * 3 - padding
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_come_from_the_message_as_in_node() {
        let code = |error| match repo_error(error) {
            Answer::Error(error) => error.code,
            other => panic!("not an error: {other:?}"),
        };
        assert_eq!(code(RepoFilesError::PathTraversal), Code::InvalidArgument);
        assert_eq!(code(RepoFilesError::NotAFile("a".into())), Code::InvalidArgument);
        assert_eq!(code(RepoFilesError::NotFound("a".into())), Code::NotFound);
        assert_eq!(code(RepoFilesError::PathMissing("a".into())), Code::NotFound);
        assert_eq!(code(RepoFilesError::NotADirectory("a".into())), Code::Internal);
        assert_eq!(code(RepoFilesError::TooLarge("a".into())), Code::Internal);
        assert_eq!(code(RepoFilesError::TooLarge("Not Found".into())), Code::NotFound);
    }

    #[test]
    fn picker_answers_keep_field_order() {
        let entry = Js::obj(vec![("name", Js::str("x")), ("isGitRepo", Js::Bool(true))]);
        let root = Js::obj(vec![("label", Js::str("C:\\")), ("path", Js::str("C:\\"))]);
        let listed = Js::obj(vec![
            ("path", Js::str("C:\\")),
            ("parent", Js::Null),
            ("entries", Js::Arr(vec![entry])),
            ("drives", Js::Arr(vec![Js::str("C:\\")])),
            ("browseRoots", Js::Arr(vec![root])),
        ]);
        assert_eq!(
            crate::json::encode(&browse_response(&listed)),
            r#"{"files":[{"path":"C:/x","name":"x","isDir":true,"isGitRepo":true}],"rootPath":"C:\\","drives":["C:\\"],"browseRoots":[{"label":"C:\\","path":"C:\\"}]}"#
        );
    }

    #[test]
    fn base64_sizes() {
        assert_eq!(["", "QQ==", "QUI=", "QUJD"].map(base64_size), [0, 1, 2, 3]);
    }
}
