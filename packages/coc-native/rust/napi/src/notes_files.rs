//! N-API bindings for `coc_native_core::notes_files` (comment sidecars,
//! attachments, note paths, search scopes) and `store::note_chat`.
//!
//! Comments cross as JSON text. A request coc answers with an HTTP status
//! comes back as `error` and `statusCode`; a file system failure rejects with
//! the message Node's `fs` would have thrown.

use coc_native_core::comments::ops::{mutate, Mutation};
use coc_native_core::notes_files::comments::{self, CommentsText};
use coc_native_core::notes_files::search_scopes::{self, Refresh, SearchScopes};
use coc_native_core::notes_files::{attachments, paths, Failure, Refusal, RootRequest};
use coc_native_core::storage_snapshot::json::{JsJson, ObjectBuilder};
use coc_native_core::store::note_chat;
use napi::bindgen_prelude::Buffer;
use napi::{Error, Result};
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    napi::tokio::task::spawn_blocking(work).await.map_err(|e| Error::from_reason(e.to_string()))
}

/// The notes root a request names, before it is resolved.
#[napi(object)]
pub struct NoteRootRequest {
    pub data_dir: String,
    pub workspace_id: String,
    pub workspace_root: Option<String>,
    /// The `root` parameter; absent, empty or `default` is the managed root.
    pub root: Option<String>,
    /// The workspace's `additionalNotesRoots` preference.
    pub additional_roots: Option<Vec<String>>,
}

impl From<NoteRootRequest> for RootRequest {
    fn from(r: NoteRootRequest) -> Self {
        RootRequest {
            data_dir: r.data_dir,
            workspace_id: r.workspace_id,
            workspace_root: r.workspace_root,
            root: r.root,
            additional_roots: r.additional_roots,
        }
    }
}

/// Refusals as values, file system failures as rejections.
fn split<T>(result: std::result::Result<T, Failure>) -> Result<std::result::Result<T, Refusal>> {
    match result {
        Ok(value) => Ok(Ok(value)),
        Err(Failure::Refused(refusal)) => Ok(Err(refusal)),
        Err(Failure::Io(message)) => Err(Error::from_reason(message)),
    }
}

// ── Comments ────────────────────────────────────────────────────────────────

/// A note's comments (`commentsJson`), the text of a file that is not JSON
/// (`invalidText`), or a refusal.
#[napi(object)]
#[derive(Default)]
pub struct NoteCommentsRead {
    pub comments_json: Option<String>,
    pub invalid_text: Option<String>,
    pub error: Option<String>,
    pub status_code: Option<u32>,
}

impl From<Refusal> for NoteCommentsRead {
    fn from(r: Refusal) -> Self {
        NoteCommentsRead {
            error: Some(r.error),
            status_code: Some(u32::from(r.status_code)),
            ..Default::default()
        }
    }
}

fn parse(json: &str) -> Result<JsJson> {
    JsJson::parse(json).map_err(|_| Error::from_reason("notes: invalid JSON from the wrapper"))
}

/// Read a note's comments file, either version, as version 2 comments.
/// `notePath` is relative to the root, or absolute on the default root.
#[napi]
pub async fn read_note_comments_json(
    request: NoteRootRequest,
    home: String,
    note_path: String,
) -> Result<NoteCommentsRead> {
    let request = RootRequest::from(request);
    let read = blocking(move || comments::read_note_comments(&request, &home, &note_path)).await?;
    Ok(match split(read)? {
        Ok(CommentsText::Comments(list)) => NoteCommentsRead {
            comments_json: Some(JsJson::Arr(list).stringify()),
            ..Default::default()
        },
        Ok(CommentsText::Invalid(text)) => {
            NoteCommentsRead { invalid_text: Some(text), ..Default::default() }
        }
        Err(r) => r.into(),
    })
}

/// Change a note's comments in one step; `commentsJson` is what `change`
/// answers.
async fn change_comments(
    request: NoteRootRequest,
    home: String,
    note_path: String,
    change: impl FnOnce(Vec<JsJson>) -> (Option<Vec<JsJson>>, String) + Send + 'static,
) -> Result<NoteCommentsRead> {
    let request = RootRequest::from(request);
    let changed =
        blocking(move || comments::change_note_comments(&request, &home, &note_path, change))
            .await?;
    Ok(match split(changed)? {
        Ok(Ok(answer)) => NoteCommentsRead { comments_json: Some(answer), ..Default::default() },
        Ok(Err(text)) => NoteCommentsRead { invalid_text: Some(text), ..Default::default() },
        Err(r) => r.into(),
    })
}

/// Add a comment to a note's comments file, in one step. `commentsJson` is
/// the comment.
#[napi]
pub async fn add_note_comment_json(
    request: NoteRootRequest,
    home: String,
    note_path: String,
    comment_json: String,
) -> Result<NoteCommentsRead> {
    let comment = parse(&comment_json)?;
    change_comments(request, home, note_path, move |mut comments| {
        comments.push(comment);
        (Some(comments), comment_json)
    })
    .await
}

/// Apply one edit to one comment of a note, in one step. `mutationJson` is
/// what `mutateCommentsJson` takes; `commentsJson` is `{ comment?, reply? }`
/// or `{ error, status }`.
#[napi]
pub async fn mutate_note_comment_json(
    request: NoteRootRequest,
    home: String,
    note_path: String,
    comment_id: String,
    mutation_json: String,
    now: String,
) -> Result<NoteCommentsRead> {
    let mutation = Mutation::from_json(&parse(&mutation_json)?).map_err(Error::from_reason)?;
    change_comments(request, home, note_path, move |comments| {
        match mutate(&comments, &comment_id, &mutation, &now) {
            Ok(done) => {
                let answer =
                    ObjectBuilder::new().set("comment", done.comment).set("reply", done.reply);
                (Some(done.comments), answer.build().stringify())
            }
            Err(refused) => {
                let answer = ObjectBuilder::new()
                    .set("error", Some(JsJson::string(refused.message)))
                    .set("status", Some(JsJson::Num(f64::from(refused.status))));
                (None, answer.build().stringify())
            }
        }
    })
    .await
}

/// A new comment from a request body, or `{ error }`.
#[napi]
pub fn new_note_comment_json(body_json: String, id: String, now: String) -> Result<String> {
    let body = parse(&body_json)?;
    Ok(match comments::new_comment(&body, &id, &now) {
        Ok(comment) => comment.stringify(),
        Err(e) => ObjectBuilder::new().set("error", Some(JsJson::string(e))).build().stringify(),
    })
}

// ── Attachments ─────────────────────────────────────────────────────────────

/// A stored attachment (`path` as notes reference it, `rootId`), the file
/// behind one (`path` absolute), or a refusal.
#[napi(object)]
#[derive(Default)]
pub struct NoteAttachmentResult {
    pub path: Option<String>,
    pub root_id: Option<String>,
    pub error: Option<String>,
    pub status_code: Option<u32>,
}

fn attachment_refusal(r: Refusal) -> NoteAttachmentResult {
    NoteAttachmentResult {
        error: Some(r.error),
        status_code: Some(u32::from(r.status_code)),
        ..Default::default()
    }
}

/// Store an image or PDF in the root's attachment folder under a fresh name;
/// only `fileName`'s extension is used.
#[napi]
pub async fn save_note_attachment(
    request: NoteRootRequest,
    file_name: String,
    data: Buffer,
) -> Result<NoteAttachmentResult> {
    let request = RootRequest::from(request);
    let saved = blocking(move || attachments::save_attachment(&request, &file_name, &data)).await?;
    Ok(match split(saved)? {
        Ok(stored) => NoteAttachmentResult {
            path: Some(stored.path),
            root_id: Some(stored.root_id),
            ..Default::default()
        },
        Err(r) => attachment_refusal(r),
    })
}

/// The file behind an attachment path, which must be in the root's
/// attachment folder. The file itself may be missing.
#[napi]
pub async fn note_attachment_file(
    request: NoteRootRequest,
    path: String,
) -> Result<NoteAttachmentResult> {
    let request = RootRequest::from(request);
    Ok(match blocking(move || attachments::attachment_file(&request, &path)).await? {
        Ok(path) => NoteAttachmentResult { path: Some(path), ..Default::default() },
        Err(r) => attachment_refusal(r),
    })
}

// ── Note paths and chat bindings ────────────────────────────────────────────

/// A root-relative note path with forward slashes only; `null` when it is
/// empty, absolute, or has `.` or `..` segments.
#[napi]
pub fn normalize_note_path(path: String) -> Option<String> {
    paths::normalize_relative_note_path(&path)
}

/// The folder of a normalized note path; `null` at the notes root.
#[napi]
pub fn note_path_section(path: String) -> Option<String> {
    paths::note_section_path(&path).map(str::to_owned)
}

/// One `note_chat_bindings` row.
#[napi(object)]
pub struct NativeNoteChatBinding {
    pub note_path: String,
    pub task_id: String,
    pub created_at: String,
}

fn binding(b: note_chat::NoteChatBinding) -> NativeNoteChatBinding {
    NativeNoteChatBinding { note_path: b.note_path, task_id: b.task_id, created_at: b.created_at }
}

/// Note chat bindings over one shared `NativeDatabaseHandle`. Synchronous on
/// the writer connection, so calls join an enclosing transaction.
#[napi]
pub struct NativeNoteChatBindingsHandle {
    database: coc_native_core::sqlite::Database,
}

#[napi]
impl NativeNoteChatBindingsHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Self {
        Self { database: database.database.clone() }
    }

    #[napi]
    pub fn list(&self, workspace_id: String) -> Result<Vec<NativeNoteChatBinding>> {
        note_chat::list(&self.database, &workspace_id)
            .map(|all| all.into_iter().map(binding).collect())
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get(
        &self,
        workspace_id: String,
        note_path: String,
    ) -> Result<Option<NativeNoteChatBinding>> {
        note_chat::get(&self.database, &workspace_id, &note_path)
            .map(|found| found.map(binding))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn bind(
        &self,
        workspace_id: String,
        note_path: String,
        task_id: String,
        now: String,
    ) -> Result<()> {
        note_chat::bind(&self.database, &workspace_id, &note_path, &task_id, &now)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn unbind(&self, workspace_id: String, note_path: String) -> Result<bool> {
        note_chat::unbind(&self.database, &workspace_id, &note_path).map_err(to_napi_error)
    }

    #[napi]
    pub fn unbind_task(&self, workspace_id: String, task_id: String) -> Result<u32> {
        count(note_chat::unbind_task(&self.database, &workspace_id, &task_id))
    }

    #[napi]
    pub fn rename_path(&self, workspace_id: String, from: String, to: String) -> Result<u32> {
        count(note_chat::rename_path(&self.database, &workspace_id, &from, &to))
    }

    #[napi]
    pub fn rename_folder(&self, workspace_id: String, from: String, to: String) -> Result<u32> {
        count(note_chat::rename_folder(&self.database, &workspace_id, &from, &to))
    }

    #[napi]
    pub fn delete_folder(&self, workspace_id: String, folder: String) -> Result<u32> {
        count(note_chat::delete_folder(&self.database, &workspace_id, &folder))
    }
}

fn count(changes: coc_native_core::sqlite::Result<u64>) -> Result<u32> {
    changes.map(|n| n as u32).map_err(to_napi_error)
}

// ── Search scopes ───────────────────────────────────────────────────────────

/// One notes root to search, already authorized.
#[napi(object)]
pub struct NoteSearchScope {
    pub workspace_id: String,
    pub root_id: String,
    pub absolute_path: String,
    pub is_default: bool,
    pub is_task_derived: Option<bool>,
}

/// The scope a search uses. When `created`, subscribe to `absolutePath` and
/// `close` the scope if that fails; `closed` is the scope it replaces.
#[napi(object)]
pub struct NoteSearchOpened {
    pub scope: u32,
    pub created: bool,
    pub absolute_path: String,
    pub closed: Option<u32>,
}

/// An index refresh to run: these files, or the whole index without `files`.
#[napi(object)]
pub struct NoteSearchRefresh {
    pub files: Option<Vec<String>>,
}

fn refresh(refresh: Refresh) -> NoteSearchRefresh {
    NoteSearchRefresh {
        files: match refresh {
            Refresh::Full => None,
            Refresh::Files(files) => Some(files),
        },
    }
}

/// Which notes roots have a search index, and when each refreshes. Methods
/// that close scopes return their ids.
#[napi]
#[derive(Default)]
pub struct NativeNoteSearchScopes {
    scopes: SearchScopes,
}

#[napi]
impl NativeNoteSearchScopes {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// The scope to search, created when the root has none. Throws when the
    /// root cannot be searched.
    #[napi]
    pub fn open(&mut self, scope: NoteSearchScope) -> Result<NoteSearchOpened> {
        let opened = self
            .scopes
            .open(search_scopes::Scope {
                workspace_id: scope.workspace_id,
                root_id: scope.root_id,
                absolute_path: scope.absolute_path,
                is_default: scope.is_default,
                is_task_derived: scope.is_task_derived.unwrap_or(false),
            })
            .map_err(Error::from_reason)?;
        Ok(NoteSearchOpened {
            scope: opened.scope,
            created: opened.created,
            absolute_path: opened.absolute_path,
            closed: opened.closed,
        })
    }

    #[napi]
    pub fn has(&self, workspace_id: String, root_id: String) -> bool {
        self.scopes.has(&workspace_id, &root_id)
    }

    #[napi]
    pub fn is_open(&self, scope: u32) -> bool {
        self.scopes.is_open(scope)
    }

    #[napi]
    pub fn close(&mut self, scope: u32) {
        self.scopes.close(scope);
    }

    /// Drop one root and refuse it until it is reconciled or its workspace
    /// is activated again.
    #[napi]
    pub fn evict_root(&mut self, workspace_id: String, root_id: String) -> Vec<u32> {
        self.scopes.evict_root(&workspace_id, &root_id)
    }

    /// Drop a workspace and refuse it until it is activated again.
    #[napi]
    pub fn evict_workspace(&mut self, workspace_id: String) -> Vec<u32> {
        self.scopes.evict_workspace(&workspace_id)
    }

    #[napi]
    pub fn activate_workspace(&mut self, workspace_id: String) {
        self.scopes.activate_workspace(&workspace_id);
    }

    /// Allow these roots and evict the workspace's others. `configuredOnly`
    /// leaves the default root and task-derived roots alone.
    #[napi]
    pub fn reconcile_roots(
        &mut self,
        workspace_id: String,
        root_ids: Vec<String>,
        configured_only: bool,
    ) -> Vec<u32> {
        self.scopes.reconcile_roots(&workspace_id, &root_ids, configured_only)
    }

    #[napi]
    pub fn dispose(&mut self) -> Vec<u32> {
        self.scopes.dispose()
    }

    /// Files changed under the scope's root; the refresh to start, if any.
    #[napi]
    pub fn changed(
        &mut self,
        scope: u32,
        paths: Vec<String>,
        rescan: bool,
    ) -> Option<NoteSearchRefresh> {
        self.scopes.changed(scope, &paths, rescan).map(refresh)
    }

    /// The scope's refresh ended; the next one to start, if any.
    #[napi]
    pub fn refreshed(&mut self, scope: u32, failed: bool) -> Option<NoteSearchRefresh> {
        self.scopes.refreshed(scope, failed).map(refresh)
    }
}
