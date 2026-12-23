//! N-API binding for coc's comment logic (`core::comments`).
//!
//! Values cross as JSON text: the wrapper sends `JSON.stringify` of what the
//! caller passed and `JSON.parse`s what comes back. Client errors come back
//! as `{ error, status }` values; store failures throw with the message
//! Node's `fs` would have thrown.

use coc_base::store_owner::StoreId;
use coc_native_core::comments::ask_ai::{ask_ai_prompt, AskAiSubject};
use coc_native_core::comments::items::{self, PathFlavour};
use coc_native_core::comments::ops::{self, Mutation};
use coc_native_core::comments::stored::{
    self, prepare_note_resolve, DiffFilter, PreparedResolve, Refused, StoredComments, StoredError,
    StoredKind,
};
use coc_native_core::comments::JsJson;
use coc_native_core::comments::{page, page_service};
use coc_native_core::dreams::now_millis;
use coc_native_core::storage_snapshot::json::ObjectBuilder;
use napi::{Error, Result};
use napi_derive::napi;

use crate::comment_resolution::{napi_item, ResolveCommentItem};
use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn parse(text: &str) -> Result<JsJson> {
    JsJson::parse(text).map_err(|_| Error::from_reason("comments: invalid JSON from the wrapper"))
}

fn list(text: &str) -> Result<Vec<JsJson>> {
    match parse(text)? {
        JsJson::Arr(items) => Ok(items),
        _ => Err(Error::from_reason("comments: expected a list of comments")),
    }
}

fn store_error(message: String) -> Error {
    Error::from_reason(message)
}

fn error_json(status: u16, message: &str) -> String {
    ObjectBuilder::new()
        .set("error", Some(JsJson::string(message)))
        .set("status", Some(JsJson::Num(f64::from(status))))
        .build()
        .stringify()
}

/// Apply one edit to a target's comment list. `mutation_json` is
/// `{ op: 'update', updates } | { op: 'delete' } | { op: 'addReply', replyId, body }
/// | { op: 'updateReply', replyId, text } | { op: 'deleteReply', replyId } | { op: 'aiReply', replyId, text }`.
/// Returns `{ comments, index?, comment?, reply? }` or `{ error, status }`.
#[napi]
pub fn mutate_comments_json(
    comments_json: String,
    comment_id: String,
    mutation_json: String,
    now: String,
) -> Result<String> {
    let comments = list(&comments_json)?;
    let mutation = Mutation::from_json(&parse(&mutation_json)?).map_err(store_error)?;
    Ok(match ops::mutate(&comments, &comment_id, &mutation, &now) {
        Err(e) => error_json(e.status, e.message),
        Ok(done) => ObjectBuilder::new()
            .set("comments", Some(JsJson::Arr(done.comments)))
            .set("index", done.index.map(|i| JsJson::Num(i as f64)))
            .set("comment", done.comment)
            .set("reply", done.reply)
            .build()
            .stringify(),
    })
}

/// `/^[A-Za-z0-9_-]{1,200}$/`: a chat's process id.
#[napi]
pub fn is_valid_page_comment_process_id(id: String) -> bool {
    page::is_valid_process_id(&id)
}

/// The fields a page comment update may change, or `{ error }`.
#[napi]
pub fn parse_page_comment_update_json(body_json: String) -> Result<String> {
    Ok(match page::parse_update(&parse(&body_json)?) {
        Ok(updates) => updates.stringify(),
        Err(e) => ObjectBuilder::new().set("error", Some(JsJson::string(e))).build().stringify(),
    })
}

/// The chat message for a batch of page comments.
#[napi]
pub fn format_page_comments_message_json(comments_json: String) -> Result<String> {
    Ok(page::format_message(&list(&comments_json)?))
}

/// Run one operation of the page comment store (`comments::page_service`) in
/// this process. Throws when the store belongs to coc-server.
#[napi]
pub fn page_comments_call_json(data_dir: String, op: String, args_json: String) -> Result<String> {
    crate::store_owner::node_may_open(StoreId::Comments)?;
    let answer = page_service::call(&data_dir, &op, &parse(&args_json)?).map_err(store_error)?;
    Ok(answer.stringify())
}

/// A task comment as a resolve prompt item.
#[napi]
pub fn task_comment_resolve_item_json(comment_json: String) -> Result<ResolveCommentItem> {
    Ok(napi_item(items::task_comment_item(&parse(&comment_json)?)))
}

/// A diff comment as a resolve prompt item.
#[napi]
pub fn diff_comment_resolve_item_json(comment_json: String) -> Result<ResolveCommentItem> {
    Ok(napi_item(items::diff_comment_item(&parse(&comment_json)?)))
}

/// A note comment as a resolve prompt item.
#[napi]
pub fn note_comment_resolve_item_json(comment_json: String) -> Result<ResolveCommentItem> {
    Ok(napi_item(items::note_comment_item(&parse(&comment_json)?)))
}

/// The queue input of a resolve chat; attached files resolve with
/// `path.win32` when `win32`, else `path.posix`, against `cwd` for a
/// relative root.
#[napi]
pub fn comment_resolution_task_input_json(
    run_json: String,
    win32: bool,
    cwd: String,
) -> Result<String> {
    let flavour = if win32 { PathFlavour::Win32 } else { PathFlavour::Posix };
    Ok(items::resolution_task_input(&parse(&run_json)?, flavour, &cwd).stringify())
}

/// Whether a workspace id is letters, digits, `-` and `_` only.
#[napi]
pub fn is_valid_workspace_id(id: String) -> bool {
    stored::is_valid_workspace_id(&id)
}

/// `/^[0-9a-f]{64}$/`: the target key of a diff's comments.
#[napi]
pub fn is_valid_diff_comment_key(key: String) -> bool {
    stored::is_valid_diff_storage_key(&key)
}

/// The target key of a diff's comments.
#[napi]
pub fn diff_comment_key(
    repository_id: String,
    old_ref: String,
    new_ref: String,
    file_path: String,
) -> String {
    stored::diff_storage_key(&repository_id, &old_ref, &new_ref, &file_path)
}

/// The prompt of an Ask AI request about a comment on a document or, when
/// `diff`, on a diff.
#[napi]
pub fn comment_ask_ai_prompt_json(
    diff: bool,
    comment_json: String,
    body_json: String,
) -> Result<String> {
    let subject = if diff { AskAiSubject::Diff } else { AskAiSubject::Document };
    Ok(ask_ai_prompt(subject, &parse(&comment_json)?, &parse(&body_json)?))
}

fn stored_error(error: StoredError) -> Error {
    match error {
        StoredError::Sqlite(error) => to_napi_error(error),
        invalid => Error::from_reason(invalid.to_string()),
    }
}

fn refused_json(r: Refused) -> String {
    ObjectBuilder::new()
        .set("error", Some(JsJson::string(&r.message)))
        .set("status", r.status.map(|n| JsJson::Num(f64::from(n))))
        .build()
        .stringify()
}

fn prepared_json(prepared: std::result::Result<PreparedResolve, Refused>) -> String {
    match prepared {
        Ok(prepared) => ObjectBuilder::new()
            .set("run", Some(prepared.run))
            .set("total", Some(JsJson::Num(prepared.total as f64)))
            .build()
            .stringify(),
        Err(refused) => refused_json(refused),
    }
}

/// What "Resolve with AI" on a note with these comments sends:
/// `{ run, total }` or `{ error, status? }`.
#[napi]
pub fn prepare_note_resolve_json(
    workspace_id: String,
    note_path: String,
    comments_json: String,
    body_json: String,
) -> Result<String> {
    let (comments, body) = (list(&comments_json)?, parse(&body_json)?);
    Ok(prepared_json(prepare_note_resolve(&workspace_id, &note_path, comments, &body)))
}

/// Task file comments, or diff comments, over one shared
/// `NativeDatabaseHandle`. Synchronous on the writer connection, so calls
/// join an enclosing transaction. The key is the task path or the diff key.
#[napi]
pub struct NativeStoredCommentsHandle {
    store: StoredComments,
}

#[napi]
impl NativeStoredCommentsHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle, diff: bool) -> Result<Self> {
        let kind = if diff { StoredKind::Diff } else { StoredKind::Task };
        let store = StoredComments::new(database.database.clone(), kind).map_err(stored_error)?;
        Ok(Self { store })
    }

    /// Every comment on a target.
    #[napi]
    pub fn read(&self, workspace_id: String, key: String) -> Result<String> {
        let comments = self.store.read(&workspace_id, &key).map_err(stored_error)?;
        Ok(JsJson::Arr(comments).stringify())
    }

    /// Replace every comment on a target.
    #[napi]
    pub fn write(&self, workspace_id: String, key: String, comments_json: String) -> Result<()> {
        self.store
            .write(&workspace_id, &key, list(&comments_json)?, now_millis())
            .map_err(stored_error)
    }

    /// Add a comment; a diff comment goes to the diff its `context` names.
    #[napi]
    pub fn add(
        &self,
        workspace_id: String,
        key: String,
        fields_json: String,
        id: String,
        now: String,
    ) -> Result<String> {
        self.store
            .add(&workspace_id, &key, parse(&fields_json)?, &id, &now, now_millis())
            .map(|comment| comment.stringify())
            .map_err(stored_error)
    }

    /// Create a comment from a request body: `{ comment, key }` or
    /// `{ error, status? }`.
    #[napi]
    pub fn create(
        &self,
        workspace_id: String,
        key: Option<String>,
        body_json: String,
        id: String,
        now: String,
    ) -> Result<String> {
        let body = parse(&body_json)?;
        let created = self
            .store
            .create(&workspace_id, key.as_deref(), &body, &id, &now, now_millis())
            .map_err(stored_error)?;
        Ok(match created {
            Ok((comment, key)) => ObjectBuilder::new()
                .set("comment", Some(comment))
                .set("key", Some(JsJson::string(&key)))
                .build()
                .stringify(),
            Err(refused) => refused_json(refused),
        })
    }

    /// Merge fields into a comment; `null` when it is gone.
    #[napi]
    pub fn update(
        &self,
        workspace_id: String,
        key: String,
        id: String,
        updates_json: String,
        now: String,
    ) -> Result<Option<String>> {
        self.store
            .update(&workspace_id, &key, &id, &parse(&updates_json)?, &now, now_millis())
            .map(|comment| comment.map(|c| c.stringify()))
            .map_err(stored_error)
    }

    /// Apply one edit to one comment, as one step. `mutation_json` is what
    /// `mutate_comments_json` takes; returns `{ comment?, reply? }` or
    /// `{ error, status }`.
    #[napi]
    pub fn mutate(
        &self,
        workspace_id: String,
        key: String,
        id: String,
        mutation_json: String,
        now: String,
    ) -> Result<String> {
        let mutation = Mutation::from_json(&parse(&mutation_json)?).map_err(store_error)?;
        let done = self
            .store
            .mutate(&workspace_id, &key, &id, &mutation, &now, now_millis())
            .map_err(stored_error)?;
        Ok(match done {
            Err(e) => error_json(e.status, e.message),
            Ok(done) => ObjectBuilder::new()
                .set("comment", done.comment)
                .set("reply", done.reply)
                .build()
                .stringify(),
        })
    }

    /// Every comment on a task file whose text is now `content`, those whose
    /// text moved stored where it is now.
    #[napi]
    pub fn relocated(&self, workspace_id: String, key: String, content: String) -> Result<String> {
        self.store
            .relocated(&workspace_id, &key, &content, now_millis())
            .map(|comments| JsJson::Arr(comments).stringify())
            .map_err(stored_error)
    }

    /// Every comment in the workspace, narrowed to a diff range.
    #[napi]
    pub fn list_all(
        &self,
        workspace_id: String,
        old_ref: Option<String>,
        new_ref: Option<String>,
    ) -> Result<String> {
        self.store
            .list_all(&workspace_id, old_ref.as_deref(), new_ref.as_deref())
            .map(|comments| JsJson::Arr(comments).stringify())
            .map_err(stored_error)
    }

    /// Comments per task path or diff key; only diffs take the filters.
    #[napi]
    pub fn counts(
        &self,
        workspace_id: String,
        old_ref: Option<String>,
        new_ref: Option<String>,
        statuses: Option<Vec<String>>,
    ) -> Result<String> {
        let filter = DiffFilter { old_ref, new_ref, statuses: statuses.unwrap_or_default() };
        self.store
            .counts(&workspace_id, &filter)
            .map(|counts| counts.stringify())
            .map_err(stored_error)
    }

    /// Comments per commit hash (the diff's `newRef`).
    #[napi]
    pub fn totals(
        &self,
        workspace_id: String,
        hashes: Vec<String>,
        statuses: Option<Vec<String>>,
    ) -> Result<String> {
        self.store
            .totals(&workspace_id, &hashes, statuses.unwrap_or_default())
            .map(|totals| totals.stringify())
            .map_err(stored_error)
    }

    /// What "Resolve with AI" sends: `{ run, total }` or `{ error, status? }`.
    #[napi]
    pub fn prepare_resolve(
        &self,
        workspace_id: String,
        key: Option<String>,
        absolute_path: Option<String>,
        body_json: String,
    ) -> Result<String> {
        let prepared = self
            .store
            .prepare_resolve(
                &workspace_id,
                key.as_deref(),
                absolute_path.as_deref(),
                &parse(&body_json)?,
            )
            .map_err(stored_error)?;
        Ok(prepared_json(prepared))
    }
}
