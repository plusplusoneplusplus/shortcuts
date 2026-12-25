//! `coc.v1.FileService` answered by this front, behind
//! `COC_SERVICE_OWNER_FILE_SERVICE=server`.
//!
//! Answered here:
//! - `ListFiles` and `GetFile` on repo roots, and `ListFiles` on the server
//!   root (the repo folder picker);
//! - `ListFiles` of a whole repo, `SearchFiles` on repo and project roots
//!   (`file_search`);
//! - `CreateFile`, `UpdateFile`, `DeleteFile` and `ReplaceText` on repo roots
//!   (`file_writes`), which also have this process and Node walk the repo's
//!   file indexes again (`repo-files-changed`), and `RevealFile`;
//! - repo reads and writes carry content revisions; a nonempty base revision
//!   must match before an update can write;
//! - every call on the files of notes roots (`file_notes`) and of a project's
//!   shared files (`file_projects`) and on a repo's task folders
//!   (`file_tasks`); what touches the chats bound to notes only
//!   while this process owns the chat database;
//! - every call on artifact and canvas records (`file_artifacts`, whose doc
//!   says which few stay with Node);
//! - `GetFile` on the server root and its views of a repo root: previews,
//!   what a path names, an HTML check and a file's own spelling
//!   (`file_previews`);
//! - `ListRoots`, and `CreateRoot` and `DeleteRoot` while this process owns
//!   the settings files (`file_roots`);
//! - `GET /api/raw`, a file's bytes by address (`file_raw`), while this process
//!   owns the chat database.
//!
//! The file work is `coc_native_core`'s, the code the Node server runs through
//! the addon, so both processes refuse the same paths. A repo's folder comes
//! from the Node server on every call (`rpc::registered_repo_root`, not
//! `rpc::repo_root`: Node's file reads refuse sandbox checkout ids, which
//! `repo_root` answers): this process opens no CoC store but the settings
//! files. The Node implementation is coc's `server/rpc/file-service.ts`. A
//! failed question to Node is an error (`node_query_failed`), never Node's turn.
//!
//! Declined, so Node answers:
//! - previews in a sandbox's own workspace while Node owns the chat database,
//!   which holds the sandboxes;
//! - `SearchFiles` with `tracked_only` on a WSL checkout: Node runs its
//!   `git ls-files` through its WSL adapter;
//! - `ReplaceText` with a regular expression the matcher refuses: Node words
//!   the error with its JavaScript engine;
//! - `RunCanvas` of an extension's canvas, while Node runs the extensions.

use std::net::SocketAddr;

use base64::Engine;
use coc_api::v1::{
    BrowseRoot, File, FileSearchResult, FileView, GetFileRequest, GetFileResponse,
    ListFilesRequest, ListFilesResponse, Root, RootKind, SearchFilesRequest, SearchFilesResponse,
    TextRange,
};
use coc_base::workspace::{ExecutionContext, Host};
use coc_native_core::content_search::{ContentMatch, ContentSearchOptions};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_files::{
    list_directory, list_files, read_blob, search_content, RepoFilesError, TreeEntry,
};
use coc_native_core::workspaces::server_fs;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::file_artifacts::{unsupported, Artifacts};
use super::file_notes::Notes;
use super::file_previews::Previews;
use super::file_projects::ProjectFiles;
use super::file_roots::Roots;
use super::file_search::RepoSearch;
use super::file_tasks::{no_search, Tasks};
use super::{node_query_failed, Answer, Code, ConnectError, Registry};
use crate::rpc::{self, Upstream};
use crate::services::ServiceContext;

pub const SERVICE: &str = "FileService";
pub const LIST_FILES: &str = "coc.v1.FileService/ListFiles";
pub const GET_FILE: &str = "coc.v1.FileService/GetFile";
pub const SEARCH_FILES: &str = "coc.v1.FileService/SearchFiles";
pub const RUN_CANVAS: &str = "coc.v1.FileService/RunCanvas";

/// Node's `RepoTreeService` cap: entries per folder, or per recursive listing.
const MAX_ENTRIES: usize = 5000;
const MAX_DEPTH: i32 = 5;
/// coc's `CONTENT_SEARCH_MAX_RESULTS`: text search's default and cap.
pub(super) const CONTENT_SEARCH_MAX_RESULTS: i32 = 500;
/// The event that has Node re-walk a repo's file indexes (coc's
/// `server/front-events.ts`), as its own writes do before they answer.
const FILES_CHANGED: &str = "repo-files-changed";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let roots = Roots::new(context.node.clone());
    let files = Files {
        node: context.node.clone(),
        notes: Notes {
            roots: roots.clone(),
            chats: context.stores.chats.clone(),
            search: Default::default(),
        },
        project_files: ProjectFiles { roots: roots.clone() },
        tasks: Tasks { node: context.node.clone() },
        artifacts: Artifacts {
            roots: roots.clone(),
            chats: context.stores.chats.clone(),
            kusto: context.stores.kusto.clone(),
            extensions: context.stores.canvas_extensions.clone(),
        },
        repos: RepoSearch::new(roots.clone()),
        previews: Previews { roots: roots.clone(), chats: context.stores.chats.clone() },
    };
    let of = files.clone();
    registry.register_unary(LIST_FILES, move |req| list(of.clone(), req));
    let of = files.clone();
    registry.register_unary(GET_FILE, move |req| get(of.clone(), req));
    let of = files.clone();
    registry.register_unary(SEARCH_FILES, move |req| search(of.clone(), req));
    let of = files.artifacts.clone();
    registry.register_unary(RUN_CANVAS, move |req| of.clone().run(req));
    super::file_writes::register(registry, &files);
    super::file_raw::register(registry, context, files.previews);
    super::file_roots::register(registry, context, roots);
}

/// The kinds of files answered here.
#[derive(Clone)]
pub struct Files {
    pub node: Upstream,
    pub notes: Notes,
    pub project_files: ProjectFiles,
    pub tasks: Tasks,
    pub artifacts: Artifacts,
    pub repos: RepoSearch,
    pub previews: Previews,
}

impl Files {
    /// Files of repo `id` changed here: returns once the file indexes of this
    /// process and of Node are walked again, as Node's own writes do before
    /// they answer. Run it on a task of its own with the write, so a client
    /// that goes away doesn't leave a search behind.
    pub async fn changed(&self, id: &str) {
        let repo = json!({ "repoId": id });
        tokio::join!(rpc::send_event(&self.node, FILES_CHANGED, &repo), self.repos.changed(id),);
    }
}

/// What `SearchFiles` looks for on notes and project files.
pub struct Search {
    pub query: String,
    pub path: String,
    pub content: bool,
    pub limit: i32,
}

async fn list(files: Files, req: ListFilesRequest) -> Result<ListFilesResponse, Answer> {
    let node = files.node.addr;
    let root = req.root.clone().unwrap_or_default();
    match RootKind::try_from(root.kind) {
        Ok(RootKind::Server) => browse(req.path, req.show_hidden).await,
        Ok(RootKind::Artifacts) => files.artifacts.list(req).await,
        Ok(RootKind::Tasks) => files.tasks.list(req).await,
        Ok(RootKind::Notes) if req.note_chats => {
            files.notes.bound_chats(required(&root.id, "root.id")?.to_owned()).await
        }
        _ if req.note_chats => Err(invalid("note chats are on notes roots")),
        Ok(RootKind::Notes) => {
            let id = required(&root.id, "root.id")?.to_owned();
            files.notes.list(id, root.name, clean(&req.path).to_owned(), req.recursive).await
        }
        Ok(RootKind::ProjectFiles) => {
            let id = required(&root.id, "root.id")?.to_owned();
            files.project_files.list(id, clean(&req.path).to_owned(), req.recursive).await
        }
        Ok(RootKind::Repo) => {
            let path = clean(&req.path).to_owned();
            // Node strips these before it asks whether this is the whole repo.
            let below = path.trim_start_matches(['/', '\\']).to_owned();
            let folder = repo_folder(node, &root.id, &path).await?;
            let show_ignored = req.show_ignored;
            if req.recursive && matches!(below.as_str(), "" | ".") {
                let (listed, truncated) =
                    files.repos.files(&root.id, &folder, show_ignored).await?;
                let files = listed.into_iter().map(|path| file(path, 0)).collect();
                return Ok(ListFilesResponse { files, truncated, ..Default::default() });
            }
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
        _ => Err(no_files_root(&root)),
    }
}

async fn get(files: Files, req: GetFileRequest) -> Result<GetFileResponse, Answer> {
    if req.view != FileView::Unspecified as i32 {
        let preview = Some(files.previews.view(req).await?);
        return Ok(GetFileResponse { preview, ..Default::default() });
    }
    let node = files.node.addr;
    if of_tasks(req.root.as_ref()) {
        return files.tasks.get(req).await;
    }
    if of_artifacts(req.root.as_ref()) {
        return files.artifacts.get(req).await;
    }
    let root = req.root.unwrap_or_default();
    match RootKind::try_from(root.kind) {
        Ok(RootKind::Repo) => {}
        Ok(RootKind::Notes) => {
            let id = required(&root.id, "root.id")?.to_owned();
            let path = required(note_path(&req.path), "path")?.to_owned();
            return files.notes.get(id, root.name, path).await;
        }
        Ok(RootKind::ProjectFiles) => {
            let id = required(&root.id, "root.id")?.to_owned();
            let path = required(clean(&req.path), "path")?.to_owned();
            return files.project_files.get(id, path).await;
        }
        Ok(RootKind::Server) => {
            return files.previews.server_file(required(&req.path, "path")?.to_owned()).await;
        }
        _ => return Err(no_files_root(&root)),
    }
    required(&root.id, "root.id")?;
    let path = required(clean(&req.path), "path")?.to_owned();
    let folder = repo_folder(node, &root.id, &path).await?;
    let relative = path.clone();
    let blob = blocking(move || read_blob(folder.as_ref(), &relative).map_err(repo_error)).await?;
    let binary = blob.encoding == "base64";
    let size = if binary { base64_size(&blob.content) } else { blob.content.len() };
    let revision = repo_revision(&blob.content, binary)?;
    Ok(GetFileResponse {
        file: Some(File { revision, ..file(path, size as i64) }),
        content: blob.content,
        binary,
        invalid_utf8: blob.invalid_utf8,
        mime_type: blob.mime_type.to_owned(),
        ..Default::default()
    })
}

/// Hash the blob bytes, independent of their wire encoding.
pub(crate) fn repo_revision(content: &str, binary: bool) -> Result<String, Answer> {
    let mut hash = Sha256::new();
    if binary {
        let bytes = base64::engine::general_purpose::STANDARD.decode(content).map_err(|error| {
            Answer::from(ConnectError::new(Code::Internal, format!("Invalid repo blob: {error}")))
        })?;
        hash.update(bytes);
    } else {
        hash.update(content.as_bytes());
    }
    Ok(format!("{:x}", hash.finalize()))
}

/// The folder of repo `id`, after Node's `known`: a `..` segment is refused
/// before the repo is looked up.
async fn repo_folder(node: SocketAddr, id: &str, path: &str) -> Result<String, Answer> {
    required(id, "root.id")?;
    if traverses(path) {
        return Err(invalid(TRAVERSAL));
    }
    repo_root(node, id).await?.ok_or_else(|| unknown_repo(id))
}

/// Node's refusal of a root that has no files of its own: a project, or none.
fn no_files_root(root: &Root) -> Answer {
    root_of(Some(root)).map_or_else(|refusal| refusal, |_| Answer::Decline)
}

/// Node's refusal of a path with a `..` segment.
pub(crate) const TRAVERSAL: &str = "Invalid path: directory traversal not allowed";

/// Whether `path` has a `..` segment (Node's `known`).
pub(crate) fn traverses(path: &str) -> bool {
    path.split(['/', '\\']).any(|segment| segment == "..")
}

pub(crate) fn unknown_repo(id: &str) -> Answer {
    ConnectError::new(Code::NotFound, format!("Unknown repo: {id}")).into()
}

pub(crate) fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

/// coc's `required`: an empty field is the caller's mistake.
pub(crate) fn required<'a>(value: &'a str, name: &str) -> Result<&'a str, Answer> {
    if value.is_empty() {
        return Err(invalid(format!("{name} is required")));
    }
    Ok(value)
}

/// The folder of registered repo `id` as Node's `resolveRepoRoot` finds it
/// now, or `None` when Node's workspace list has no such repo.
pub(crate) async fn repo_root(node: SocketAddr, id: &str) -> Result<Option<String>, Answer> {
    rpc::registered_repo_root(node, id)
        .await
        .map_err(|error| node_query_failed("asking Node for the repo folder", error))
}

/// Whether `root` is a repo's task folders, whose calls have rules of their own.
pub(crate) fn of_tasks(root: Option<&Root>) -> bool {
    root.is_some_and(|root| root.kind == RootKind::Tasks as i32)
}

/// Whether `root` is an artifacts root, whose calls have rules of their own.
pub(crate) fn of_artifacts(root: Option<&Root>) -> bool {
    root.is_some_and(|root| root.kind == RootKind::Artifacts as i32)
}

/// What `opsFor` makes of a root in the calls on its files: its kind and id,
/// Node's refusal of a root no such call takes.
pub(crate) fn root_of(root: Option<&Root>) -> Result<(RootKind, String), Answer> {
    let root = root.cloned().unwrap_or_default();
    match RootKind::try_from(root.kind) {
        Ok(RootKind::Server) => {
            Err(invalid("the server root is read-only: ListFiles and GetFile only"))
        }
        kind => {
            required(&root.id, "root.id")?;
            match kind {
                Ok(kind @ (RootKind::Repo | RootKind::Notes | RootKind::ProjectFiles)) => {
                    Ok((kind, root.id))
                }
                Ok(RootKind::Project) => {
                    Err(invalid("project roots are searched only (SearchFiles)"))
                }
                _ => Err(invalid("root.kind is required")),
            }
        }
    }
}

/// Node's `pathIn` for notes: an absolute path (a plan or skill file outside
/// the notes folder) stays as it is.
pub(crate) fn note_path(path: &str) -> &str {
    let bytes = path.as_bytes();
    let drive = bytes.len() > 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\');
    if path.starts_with('/') || path.starts_with("\\\\") || drive {
        path
    } else {
        clean(path)
    }
}

/// `SearchFiles`. A Git-tracked text search of a WSL checkout is declined:
/// Node runs its `git ls-files` through its WSL adapter.
async fn search(files: Files, req: SearchFilesRequest) -> Result<SearchFilesResponse, Answer> {
    let node = files.node.addr;
    if of_tasks(req.root.as_ref()) {
        return Err(no_search());
    }
    if of_artifacts(req.root.as_ref()) {
        return Err(unsupported("SearchFiles"));
    }
    if req.root.as_ref().is_some_and(|root| root.kind == RootKind::Project as i32) {
        return files.repos.project(req).await;
    }
    let (kind, id) = root_of(req.root.as_ref())?;
    let query = required(&req.query, "query")?.to_owned();
    if kind != RootKind::Repo {
        let find = Search { query, path: req.path, content: req.content, limit: req.limit };
        let (results, truncated) = if kind == RootKind::Notes {
            files.notes.search(id, req.root.unwrap_or_default().name, find).await?
        } else {
            files.project_files.search(id, find).await?
        };
        return Ok(SearchFilesResponse { results, truncated, ..Default::default() });
    }
    if traverses(&req.path) {
        return Err(invalid(TRAVERSAL));
    }
    let folder = repo_root(node, &id).await?.ok_or_else(|| unknown_repo(&id))?;
    if !req.content {
        return files.repos.names(folder, &id, req).await;
    }
    if req.tracked_only && in_wsl(&folder) {
        return Err(Answer::Decline);
    }
    let limit = if req.limit > 0 { req.limit } else { CONTENT_SEARCH_MAX_RESULTS };
    let limit = limit.min(CONTENT_SEARCH_MAX_RESULTS);
    let (tracked, untracked) = (req.tracked_only, req.include_untracked);
    let path = if req.path.is_empty() { ".".to_owned() } else { req.path.clone() };
    let options = ContentSearchOptions {
        path: Some(path),
        show_ignored: req.show_ignored,
        ..content_options(req, limit)
    };
    let found = blocking(move || {
        search_content(folder.as_ref(), &query, options, tracked, untracked, None)
            .map_err(repo_error)
    })
    .await?;
    Ok(SearchFilesResponse {
        results: by_line(found.matches),
        truncated: found.truncated,
        ..Default::default()
    })
}

/// The text search options every root takes.
pub(super) fn content_options(req: SearchFilesRequest, limit: i32) -> ContentSearchOptions {
    ContentSearchOptions {
        case_sensitive: req.case_sensitive,
        whole_word: req.whole_word,
        regex: req.regex,
        include: req.include,
        exclude: req.exclude,
        max_results: limit.max(1) as usize,
        ..ContentSearchOptions::default()
    }
}

/// Whether the repo at `folder` is a WSL checkout of this Windows host.
pub(super) fn in_wsl(folder: &str) -> bool {
    matches!(Host::current().resolve_context(Some(folder)), ExecutionContext::Wsl { .. })
}

/// One result per line with every hit on it; a piece of a multi-line match
/// stays its own. In the order each line first appears, as Node's `Map`.
pub(super) fn by_line(matches: Vec<ContentMatch>) -> Vec<FileSearchResult> {
    let mut results: Vec<FileSearchResult> = Vec::new();
    let mut at: std::collections::HashMap<(String, u32, Option<u32>), usize> =
        std::collections::HashMap::new();
    for hit in matches {
        let range = code_point_range(&hit.text, hit.start_column, hit.end_column);
        let key = (hit.path.clone(), hit.line, hit.group);
        let index = *at.entry(key).or_insert_with(|| {
            results.push(FileSearchResult {
                path: hit.path,
                line: hit.line as i32,
                text: hit.text,
                before: hit.before,
                after: hit.after,
                group: hit.group.map(|group| group as i32),
                ..Default::default()
            });
            results.len() - 1
        });
        results[index].highlights.push(range);
    }
    results
}

/// coc-api's `codePointRange`: a UTF-16 span of `text` in code points.
pub(super) fn code_point_range(text: &str, start: u32, end: u32) -> TextRange {
    let before = |index: u32| {
        let (mut units, mut count) = (0u32, 0i32);
        for c in text.chars() {
            if units >= index {
                break;
            }
            units += c.len_utf16() as u32;
            count += 1;
        }
        count
    };
    let from = before(start);
    TextRange { start: from, length: before(end) - from }
}

/// The folder picker: Node's `browseServerFolder`.
async fn browse(path: String, show_hidden: bool) -> Result<ListFilesResponse, Answer> {
    let home =
        coc_base::paths::home_dir().and_then(|home| home.into_os_string().into_string().ok());
    let home = home.ok_or_else(|| super::failed("browsing folders", "there is no home folder"))?;
    let wsl = server_fs::default_wsl_home().await;
    let listed = blocking(move || {
        server_fs::browse_for_picker(&server_fs::resolve_path(&path, &home), show_hidden, wsl)
            .map_err(|error| match error.status {
                Some(404) => ConnectError::new(Code::NotFound, error.message).into(),
                _ => super::failed("browsing folders", error.message),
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
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, Answer> + Send + 'static,
) -> Result<T, Answer> {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|error| {
        eprintln!("[coc-server] FileService: {error}");
        Err(ConnectError::new(Code::Internal, "internal error").into())
    })
}

/// Node's `repoCall`: it picks the code from the message.
pub(crate) fn repo_error(error: RepoFilesError) -> Answer {
    // The addon marks it, and `searchContent` strips the mark again.
    let tracked = matches!(error, RepoFilesError::TrackedUnavailable(_));
    let message = error.to_string();
    let lower = message.to_ascii_lowercase();
    let code = if matches!(
        error,
        RepoFilesError::PathTraversal | RepoFilesError::InvalidArg(_) | RepoFilesError::InvalidUtf8
    )
        || lower.contains("path traversal")
        || lower.starts_with("not a file")
    {
        Code::InvalidArgument
    } else if tracked {
        Code::FailedPrecondition
    } else if lower.contains("not found") || lower.contains("does not exist") {
        Code::NotFound
    } else {
        Code::Internal
    };
    ConnectError::new(code, message).into()
}

pub(crate) fn clean(path: &str) -> &str {
    path.trim_matches('/')
}

pub(crate) fn file(path: String, size: i64) -> File {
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
    fn tracked_search_failures_are_a_precondition() {
        let error = RepoFilesError::TrackedUnavailable("no git".into());
        let Answer::Error(error) = repo_error(error) else { panic!("not an error") };
        assert_eq!(error.code, Code::FailedPrecondition);
        assert_eq!(error.message, "Git-tracked search is unavailable: no git");
    }

    #[test]
    fn highlights_count_code_points() {
        let range = |text, start, end| {
            let range = code_point_range(text, start, end);
            (range.start, range.length)
        };
        assert_eq!(range("a😀b😀", 3, 6), (2, 2));
        assert_eq!(range("abc", 1, 9), (1, 2));
    }

    #[test]
    fn base64_sizes() {
        assert_eq!(["", "QQ==", "QUI=", "QUJD"].map(base64_size), [0, 1, 2, 3]);
    }
}
