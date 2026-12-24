//! Task file and diff comments: the `file` and `diff` kinds of coc's
//! CommentService (coc's `server/tasks/comments/*.ts`).
//!
//! Each target's comments are one `{ comments: [...] }` record of the
//! `documents` table, in the kind's own collection:
//!
//! - task files (`tasks-comments`): the target key is the task path, the
//!   record id its SHA-256. A path without a record falls back to its old
//!   `.vscode/tasks/` spelling;
//! - diffs (`diff-comments`): the target key is the record id, the SHA-256 of
//!   the diff context ([`diff_storage_key`]).
//!
//! An empty list removes the record.

use std::fmt;

use sha2::{Digest, Sha256};

use super::items::{diff_comment_item, note_comment_item, task_comment_item};
use super::ops::{self, Mutated, Mutation, MutationError};
use super::relocate::relocate_comments;
use super::{is_str, s, trim_units, JsJson};
use crate::comment_resolution::{
    build_diff_resolve_prompt, build_document_resolve_prompt, ResolveFile,
};
use crate::sqlite::{self, Database};
use crate::storage_snapshot::json::{utf16, ObjectBuilder};
use crate::store::documents::Documents;

pub const TASK_COMMENTS_COLLECTION: &str = "tasks-comments";
pub const DIFF_COMMENTS_COLLECTION: &str = "diff-comments";
/// The `newRef` of a diff against the working tree.
const WORKING_TREE: &str = "working-tree";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoredKind {
    Task,
    Diff,
}

/// A store failure.
#[derive(Debug)]
pub enum StoredError {
    Sqlite(sqlite::Error),
    /// The stored record is not JSON.
    InvalidRecord(String),
}

impl fmt::Display for StoredError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StoredError::Sqlite(error) => write!(f, "{error}"),
            StoredError::InvalidRecord(id) => write!(f, "Comment record {id} is not valid JSON"),
        }
    }
}

impl std::error::Error for StoredError {}

impl From<sqlite::Error> for StoredError {
    fn from(error: sqlite::Error) -> Self {
        StoredError::Sqlite(error)
    }
}

pub type StoredResult<T> = Result<T, StoredError>;

/// A request refused; without a status the answer is a 400.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refused {
    pub status: Option<u16>,
    pub message: String,
}

fn refused(message: impl Into<String>) -> Refused {
    Refused { status: None, message: message.into() }
}

/// A "Resolve with AI" chat to start: the `CommentResolutionRun` fields the
/// server cannot add itself (it adds the workspace).
#[derive(Clone, Debug, PartialEq)]
pub struct PreparedResolve {
    pub run: JsJson,
    /// How many comments the chat was given.
    pub total: usize,
}

/// `/^[a-zA-Z0-9_-]+$/`: a workspace id that is safe in a path.
pub fn is_valid_workspace_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `/^[0-9a-f]{64}$/`: the record id of a diff's comments.
pub fn is_valid_diff_storage_key(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn sha256(input: &str) -> String {
    format!("{:x}", Sha256::digest(input.as_bytes()))
}

/// The record id of a task file's comments.
pub fn task_storage_key(task_path: &str) -> String {
    sha256(task_path)
}

/// The record id of a diff's comments. The parts are joined without a
/// separator, and every working-tree diff of a file shares one record.
pub fn diff_storage_key(repository_id: &str, old_ref: &str, new_ref: &str, file: &str) -> String {
    if new_ref == WORKING_TREE {
        return sha256(&format!("{repository_id}{file}{WORKING_TREE}"));
    }
    sha256(&format!("{repository_id}{old_ref}{new_ref}{file}"))
}

fn text_of(value: Option<&JsJson>) -> String {
    value.map_or_else(|| "undefined".to_owned(), JsJson::to_js_string)
}

/// The record id a diff comment lives under, from its own `context`.
pub fn diff_comment_key(comment: &JsJson) -> String {
    context_storage_key(comment.get("context"))
}

fn context_storage_key(context: Option<&JsJson>) -> String {
    let part = |key| text_of(context.and_then(|c| c.get(key)));
    diff_storage_key(&part("repositoryId"), &part("oldRef"), &part("newRef"), &part("filePath"))
}

/// `value == null`.
fn is_nullish(value: Option<&JsJson>) -> bool {
    matches!(value, None | Some(JsJson::Null))
}

fn truthy(value: Option<&JsJson>) -> bool {
    value.is_some_and(JsJson::truthy)
}

fn context_of<'a>(comment: &'a JsJson, key: &str) -> Option<&'a JsJson> {
    comment.get("context").and_then(|c| c.get(key))
}

fn is_open(comment: &JsJson) -> bool {
    is_str(comment.get("status"), "open")
}

fn status_or_open(body: &JsJson) -> JsJson {
    body.get("status").filter(|v| v.truthy()).cloned().unwrap_or_else(|| s("open"))
}

/// A new task comment's fields from a request body.
fn task_fields(body: &JsJson) -> Result<JsJson, Refused> {
    for field in ["filePath", "selection", "selectedText", "comment"] {
        if is_nullish(body.get(field)) {
            return Err(refused(format!("Missing required field: {field}")));
        }
    }
    let mut fields = body.clone();
    fields.assign(&utf16("status"), status_or_open(body));
    Ok(fields)
}

/// A new diff comment's fields from a request body.
fn diff_fields(body: &JsJson) -> Result<JsJson, Refused> {
    let context = body.get("context").filter(|c| {
        ["repositoryId", "oldRef", "newRef", "filePath"]
            .iter()
            .all(|key| matches!(c.get(key), Some(JsJson::Str(_))))
    });
    let Some(context) = context else {
        return Err(refused("Missing or invalid required field: context"));
    };
    // A file-level comment covers the whole file: no selection, no selected text.
    let file_level = is_str(body.get("scope"), "file");
    let error = if body.get("scope").is_some() && !file_level {
        Some("Invalid field: scope")
    } else if file_level && !is_nullish(body.get("selection")) {
        Some("File-level comments have no selection")
    } else if !file_level && is_nullish(body.get("selection")) {
        Some("Missing required field: selection")
    } else if !file_level && is_nullish(body.get("selectedText")) {
        Some("Missing required field: selectedText")
    } else if is_nullish(body.get("comment")) {
        Some("Missing required field: comment")
    } else {
        None
    };
    if let Some(error) = error {
        return Err(refused(error));
    }
    let field = |key| body.get(key).cloned();
    let fields = ObjectBuilder::new().set("context", Some(context.clone()));
    let fields = if file_level {
        fields.set("scope", Some(s("file"))).set("selectedText", Some(s("")))
    } else {
        fields.set("selection", field("selection")).set("selectedText", field("selectedText"))
    };
    Ok(fields
        .set("comment", field("comment"))
        .set("status", Some(status_or_open(body)))
        .set("author", field("author"))
        .set("tags", field("tags"))
        .set("replies", field("replies"))
        .set("aiResponse", field("aiResponse"))
        .build())
}

/// Which comments a count or listing takes. An empty `statuses` takes all.
#[derive(Clone, Debug, Default)]
pub struct DiffFilter {
    pub old_ref: Option<String>,
    pub new_ref: Option<String>,
    pub statuses: Vec<String>,
}

impl DiffFilter {
    fn matches(&self, comment: &JsJson) -> bool {
        let same = |want: &Option<String>, key| {
            want.as_deref().is_none_or(|want| is_str(context_of(comment, key), want))
        };
        same(&self.old_ref, "oldRef") && same(&self.new_ref, "newRef") && self.has_status(comment)
    }

    fn has_status(&self, comment: &JsJson) -> bool {
        self.statuses.is_empty()
            || self.statuses.iter().any(|want| is_str(comment.get("status"), want))
    }
}

/// One kind's comments.
#[derive(Clone)]
pub struct StoredComments {
    records: Documents,
    kind: StoredKind,
}

impl StoredComments {
    /// Creates the `documents` table when it is missing.
    pub fn new(database: Database, kind: StoredKind) -> StoredResult<Self> {
        let collection = match kind {
            StoredKind::Task => TASK_COMMENTS_COLLECTION,
            StoredKind::Diff => DIFF_COMMENTS_COLLECTION,
        };
        Ok(Self { records: Documents::new(database, collection)?, kind })
    }

    fn record_id(&self, key: &str) -> String {
        match self.kind {
            StoredKind::Task => task_storage_key(key),
            StoredKind::Diff => key.to_owned(),
        }
    }

    fn parse(id: &str, json: &str) -> StoredResult<Option<Vec<JsJson>>> {
        let record = JsJson::parse(json).map_err(|_| StoredError::InvalidRecord(id.to_owned()))?;
        Ok(record.get("comments").and_then(JsJson::as_array).map(<[JsJson]>::to_vec))
    }

    fn read_record(&self, workspace_id: &str, id: &str) -> StoredResult<Option<Vec<JsJson>>> {
        match self.records.get(workspace_id, id)? {
            Some(json) => Self::parse(id, &json),
            None => Ok(None),
        }
    }

    fn records(&self, workspace_id: &str) -> StoredResult<Vec<(String, Vec<JsJson>)>> {
        self.records
            .list(workspace_id)?
            .into_iter()
            .map(|(id, json)| {
                let comments = Self::parse(&id, &json)?.unwrap_or_default();
                Ok((id, comments))
            })
            .collect()
    }

    /// Every comment on a target, as stored.
    pub fn read(&self, workspace_id: &str, key: &str) -> StoredResult<Vec<JsJson>> {
        if let Some(found) = self.read_record(workspace_id, &self.record_id(key))? {
            return Ok(found);
        }
        if self.kind == StoredKind::Task {
            let old = self.record_id(&format!(".vscode/tasks/{key}"));
            return Ok(self.read_record(workspace_id, &old)?.unwrap_or_default());
        }
        Ok(Vec::new())
    }

    /// Replace every comment on a target.
    pub fn write(
        &self,
        workspace_id: &str,
        key: &str,
        comments: Vec<JsJson>,
        now_ms: i64,
    ) -> StoredResult<()> {
        let id = self.record_id(key);
        if comments.is_empty() {
            self.records.delete(workspace_id, &id)?;
        } else {
            let record = ObjectBuilder::new().set("comments", Some(JsJson::Arr(comments))).build();
            self.records.put(workspace_id, &id, &record.stringify(), now_ms)?;
        }
        Ok(())
    }

    /// Append `{ ...fields, id, createdAt, updatedAt }`.
    fn append(
        &self,
        workspace_id: &str,
        key: &str,
        fields: JsJson,
        id: &str,
        now: &str,
        now_ms: i64,
    ) -> StoredResult<JsJson> {
        let mut comment = fields;
        comment.assign(&utf16("id"), s(id));
        comment.assign(&utf16("createdAt"), s(now));
        comment.assign(&utf16("updatedAt"), s(now));
        self.records.transaction_with(|| {
            let mut comments = self.read(workspace_id, key)?;
            comments.push(comment.clone());
            self.write(workspace_id, key, comments, now_ms)?;
            Ok(comment)
        })?
    }

    /// Add a comment to a task file (`key`), or to the diff its `context`
    /// names. A comment on a working-tree diff is `ephemeral`.
    pub fn add(
        &self,
        workspace_id: &str,
        key: &str,
        fields: JsJson,
        id: &str,
        now: &str,
        now_ms: i64,
    ) -> StoredResult<JsJson> {
        if self.kind == StoredKind::Task {
            return self.append(workspace_id, key, fields, id, now, now_ms);
        }
        let mut fields = fields;
        if is_str(context_of(&fields, "newRef"), WORKING_TREE) {
            fields.assign(&utf16("ephemeral"), JsJson::Bool(true));
        }
        let key = context_storage_key(fields.get("context"));
        self.append(workspace_id, &key, fields, id, now, now_ms)
    }

    /// Create a comment from a request body: the comment and its target key.
    pub fn create(
        &self,
        workspace_id: &str,
        key: Option<&str>,
        body: &JsJson,
        id: &str,
        now: &str,
        now_ms: i64,
    ) -> StoredResult<Result<(JsJson, String), Refused>> {
        let made = match self.kind {
            StoredKind::Task => match key.filter(|k| !k.is_empty()) {
                None => Err(refused("Missing required query parameter: key")),
                Some(key) => task_fields(body).map(|fields| (fields, key.to_owned())),
            },
            StoredKind::Diff => diff_fields(body).map(|fields| {
                let key = context_storage_key(fields.get("context"));
                (fields, key)
            }),
        };
        let (fields, key) = match made {
            Ok(made) => made,
            Err(error) => return Ok(Err(error)),
        };
        let comment = self.add(workspace_id, &key, fields, id, now, now_ms)?;
        Ok(Ok((comment, key)))
    }

    /// Merge `updates` into a comment and stamp it; `None` when it is gone.
    pub fn update(
        &self,
        workspace_id: &str,
        key: &str,
        id: &str,
        updates: &JsJson,
        now: &str,
        now_ms: i64,
    ) -> StoredResult<Option<JsJson>> {
        self.records.transaction_with(|| {
            let mut comments = self.read(workspace_id, key)?;
            let Some(comment) = comments.iter_mut().find(|c| is_str(c.get("id"), id)) else {
                return Ok(None);
            };
            if let JsJson::Obj(updates) = updates {
                for (field, value) in updates {
                    if !["id", "createdAt"]
                        .iter()
                        .any(|k| field.iter().copied().eq(k.encode_utf16()))
                    {
                        comment.assign(field, value.clone());
                    }
                }
            }
            comment.assign(&utf16("updatedAt"), s(now));
            let updated = comment.clone();
            self.write(workspace_id, key, comments, now_ms)?;
            Ok(Some(updated))
        })?
    }

    /// Apply one edit to the comment `id`, as one step.
    pub fn mutate(
        &self,
        workspace_id: &str,
        key: &str,
        id: &str,
        mutation: &Mutation,
        now: &str,
        now_ms: i64,
    ) -> StoredResult<Result<Mutated, MutationError>> {
        self.records.transaction_with(|| {
            let done = match ops::mutate(&self.read(workspace_id, key)?, id, mutation, now) {
                Ok(done) => done,
                Err(refused) => return Ok(Err(refused)),
            };
            self.write(workspace_id, key, done.comments.clone(), now_ms)?;
            Ok(Ok(done))
        })?
    }

    /// Every comment on a task file whose text is now `content`; those whose
    /// anchored text moved are stored where it is now.
    pub fn relocated(
        &self,
        workspace_id: &str,
        key: &str,
        content: &str,
        now_ms: i64,
    ) -> StoredResult<Vec<JsJson>> {
        let comments = self.read(workspace_id, key)?;
        if relocate_comments(content, &comments).is_none() {
            return Ok(comments);
        }
        self.records.transaction_with(|| {
            let comments = self.read(workspace_id, key)?;
            let Some(moved) = relocate_comments(content, &comments) else { return Ok(comments) };
            self.write(workspace_id, key, moved.clone(), now_ms)?;
            Ok(moved)
        })?
    }

    /// Every diff comment in the workspace. `oldRef` narrows only with
    /// `newRef`; empty refs do not narrow.
    pub fn list_all(
        &self,
        workspace_id: &str,
        old_ref: Option<&str>,
        new_ref: Option<&str>,
    ) -> StoredResult<Vec<JsJson>> {
        let new_ref = new_ref.filter(|r| !r.is_empty());
        let filter = DiffFilter {
            old_ref: old_ref.filter(|r| !r.is_empty() && new_ref.is_some()).map(str::to_owned),
            new_ref: new_ref.map(str::to_owned),
            statuses: Vec::new(),
        };
        let all = self.records(workspace_id)?.into_iter().flat_map(|(_, comments)| comments);
        Ok(all.filter(|c| filter.matches(c)).collect())
    }

    /// How many comments each target has, without the ones that have none:
    /// `{ filePath: n }` for task files, `{ storageKey: n }` for diffs. Only
    /// diffs use `filter`.
    pub fn counts(&self, workspace_id: &str, filter: &DiffFilter) -> StoredResult<JsJson> {
        let mut counts = ObjectBuilder::new();
        for (id, comments) in self.records(workspace_id)? {
            let (key, count) = match self.kind {
                StoredKind::Task => match comments.first().and_then(|c| c.get("filePath")) {
                    Some(path) if path.truthy() => (path.to_js_string(), comments.len()),
                    _ => continue,
                },
                StoredKind::Diff => (id, comments.iter().filter(|c| filter.matches(c)).count()),
            };
            if count > 0 {
                counts = counts.set(&key, Some(JsJson::Num(count as f64)));
            }
        }
        Ok(counts.build())
    }

    /// How many comments each commit of `hashes` has as `newRef`, without
    /// the ones that have none.
    pub fn totals(
        &self,
        workspace_id: &str,
        hashes: &[String],
        statuses: Vec<String>,
    ) -> StoredResult<JsJson> {
        let filter = DiffFilter { statuses, ..DiffFilter::default() };
        let mut totals: Vec<(&String, usize)> = Vec::new();
        if hashes.is_empty() {
            return Ok(ObjectBuilder::new().build());
        }
        for (_, comments) in self.records(workspace_id)? {
            for comment in comments.iter().filter(|c| filter.has_status(c)) {
                let new_ref = context_of(comment, "newRef");
                let Some(hash) = hashes.iter().find(|h| !h.is_empty() && is_str(new_ref, h)) else {
                    continue;
                };
                match totals.iter_mut().find(|(seen, _)| *seen == hash) {
                    Some((_, count)) => *count += 1,
                    None => totals.push((hash, 1)),
                }
            }
        }
        Ok(totals
            .into_iter()
            .fold(ObjectBuilder::new(), |out, (hash, n)| out.set(hash, Some(JsJson::Num(n as f64))))
            .build())
    }

    /// What "Resolve with AI" sends, from a request body. `absolute_path` is
    /// the task file's; diffs do not use it.
    pub fn prepare_resolve(
        &self,
        workspace_id: &str,
        key: Option<&str>,
        absolute_path: Option<&str>,
        body: &JsJson,
    ) -> StoredResult<Result<PreparedResolve, Refused>> {
        match self.kind {
            StoredKind::Task => self.prepare_task(workspace_id, key, absolute_path, body),
            StoredKind::Diff => self.prepare_diff(workspace_id, body),
        }
    }

    /// One comment (`commentId`, any status) or every open one on the file;
    /// the chat revises the file in ask mode.
    fn prepare_task(
        &self,
        workspace_id: &str,
        key: Option<&str>,
        absolute_path: Option<&str>,
        body: &JsJson,
    ) -> StoredResult<Result<PreparedResolve, Refused>> {
        let Some(path) = key.filter(|k| !k.is_empty()) else {
            return Ok(Err(refused("Missing required query parameter: key")));
        };
        let content = match body.get("documentContent") {
            Some(content @ JsJson::Str(units)) if !units.is_empty() => content.clone(),
            _ => return Ok(Err(refused("Missing required field: documentContent"))),
        };
        let targets = match wanted(self.read(workspace_id, path)?, body) {
            Ok(targets) => targets,
            Err(refused) => return Ok(Err(refused)),
        };
        let items: Vec<_> = targets.iter().map(task_comment_item).collect();
        let user_context = body.get("userContext").and_then(units_text);
        let prompt = build_document_resolve_prompt(
            path,
            Some(absolute_path.unwrap_or(path)),
            None,
            &items,
            user_context.as_deref(),
        );
        let binding = ObjectBuilder::new()
            .set("documentUri", Some(s(path)))
            .set("commentIds", Some(ids(&targets)))
            .set("documentContent", Some(content))
            .set("filePath", Some(s(path)))
            .set("wsId", Some(s(workspace_id)))
            .build();
        let run = ObjectBuilder::new()
            .set("prompt", Some(s(&prompt)))
            .set("mode", Some(s("ask")))
            .set("files", Some(JsJson::Arr(vec![s(path)])))
            .set(
                "binding",
                Some(ObjectBuilder::new().set("resolveComments", Some(binding)).build()),
            )
            .set("skills", skills(body))
            .set("displayName", Some(s(&format!("Resolve comments: {path}"))))
            .build();
        Ok(Ok(PreparedResolve { run, total: targets.len() }))
    }

    /// One comment (`commentId`, any status), one file (`filePath`), or the
    /// whole `oldRef..newRef` range; the last two take open comments. The
    /// chat edits the code in autopilot.
    fn prepare_diff(
        &self,
        workspace_id: &str,
        body: &JsJson,
    ) -> StoredResult<Result<PreparedResolve, Refused>> {
        let (old_ref, new_ref) = (body.get("oldRef"), body.get("newRef"));
        if !truthy(old_ref) || !truthy(new_ref) {
            return Ok(Err(refused("Missing required fields: oldRef, newRef")));
        }
        let wanted = body.get("commentId").filter(|v| v.truthy());
        let file_path = body.get("filePath").filter(|v| v.truthy());
        let mut targets = self.list_all(workspace_id, None, None)?;
        targets.retain(|c| match wanted {
            Some(id) => c.get("id") == Some(id),
            None => {
                is_open(c)
                    && context_of(c, "oldRef") == old_ref
                    && context_of(c, "newRef") == new_ref
                    && (file_path.is_none() || context_of(c, "filePath") == file_path)
            }
        });

        let mut files: Vec<(String, String, Vec<JsJson>)> = Vec::new();
        let total = targets.len();
        for comment in targets {
            let key = context_storage_key(comment.get("context"));
            match files.iter_mut().find(|(seen, _, _)| *seen == key) {
                Some((_, _, comments)) => comments.push(comment),
                None => {
                    files.push((key, text_of(context_of(&comment, "filePath")), vec![comment]));
                }
            }
        }
        let prompt_files: Vec<ResolveFile> = files
            .iter()
            .map(|(_, path, comments)| ResolveFile {
                file_path: path.clone(),
                items: comments.iter().filter(|c| is_open(c)).map(diff_comment_item).collect(),
            })
            .collect();
        let (old_text, new_text) = (text_of(old_ref), text_of(new_ref));
        let user_context = body.get("userContext").and_then(units_text);
        let prompt =
            build_diff_resolve_prompt(&prompt_files, &old_text, &new_text, user_context.as_deref());
        if prompt.is_empty() {
            return Ok(Err(refused("No open comments found")));
        }
        let display_name = match files.as_slice() {
            [(_, path, _)] => format!("Resolve diff comments: {path}"),
            _ => format!("Resolve diff comments: {} files ({old_text}..{new_text})", files.len()),
        };
        let bound = files
            .iter()
            .map(|(key, path, comments)| {
                ObjectBuilder::new()
                    .set("storageKey", Some(s(key)))
                    .set("commentIds", Some(ids(comments)))
                    .set("filePath", Some(s(path)))
                    .build()
            })
            .collect();
        let binding = ObjectBuilder::new()
            .set("files", Some(JsJson::Arr(bound)))
            .set("wsId", Some(s(workspace_id)))
            .set("oldRef", old_ref.cloned())
            .set("newRef", new_ref.cloned())
            .build();
        let run = ObjectBuilder::new()
            .set("prompt", Some(s(&prompt)))
            .set("mode", Some(s("autopilot")))
            .set("files", Some(JsJson::Arr(files.iter().map(|(_, path, _)| s(path)).collect())))
            .set(
                "binding",
                Some(ObjectBuilder::new().set("resolveDiffCommentsMulti", Some(binding)).build()),
            )
            .set("skills", skills(body))
            .set("displayName", Some(s(&display_name)))
            .build();
        Ok(Ok(PreparedResolve { run, total }))
    }
}

/// The comment `commentId` names (any status), or every open one.
fn wanted(mut comments: Vec<JsJson>, body: &JsJson) -> Result<Vec<JsJson>, Refused> {
    let id = body.get("commentId").filter(|v| v.as_units().is_some());
    comments.retain(|c| match id {
        Some(id) => c.get("id") == Some(id),
        None => is_open(c),
    });
    if !comments.is_empty() {
        return Ok(comments);
    }
    let (status, message) = match id {
        Some(_) => (404, "Comment not found"),
        None => (400, "No open comments to resolve"),
    };
    Err(Refused { status: Some(status), message: message.to_owned() })
}

/// What "Resolve with AI" on a note sends for its `comments`: one comment
/// (`commentId`) or every open one. The chat revises the text the body has.
pub fn prepare_note_resolve(
    workspace_id: &str,
    note_path: &str,
    comments: Vec<JsJson>,
    body: &JsJson,
) -> Result<PreparedResolve, Refused> {
    let content = body
        .get("documentContent")
        .filter(|v| v.as_units().is_some_and(|units| !trim_units(units).is_empty()))
        .ok_or_else(|| refused("Missing required field: documentContent"))?;
    let targets = wanted(comments, body)?;
    let items: Vec<_> = targets.iter().map(note_comment_item).collect();
    let prompt = build_document_resolve_prompt(
        note_path,
        None,
        units_text(content).as_deref(),
        &items,
        body.get("userContext").and_then(units_text).as_deref(),
    );
    let binding = ObjectBuilder::new()
        .set("documentUri", Some(s(note_path)))
        .set("commentIds", Some(ids(&targets)))
        .set("documentContent", Some(content.clone()))
        .set("wsId", Some(s(workspace_id)))
        .build();
    let run = ObjectBuilder::new()
        .set("prompt", Some(s(&prompt)))
        .set("mode", Some(s("ask")))
        .set("binding", Some(ObjectBuilder::new().set("resolveComments", Some(binding)).build()))
        .set("skills", skills(body))
        .set("displayName", Some(s(&format!("Resolve note comments: {note_path}"))))
        .build();
    Ok(PreparedResolve { run, total: targets.len() })
}

fn units_text(value: &JsJson) -> Option<String> {
    value.as_units().map(String::from_utf16_lossy)
}

fn ids(comments: &[JsJson]) -> JsJson {
    JsJson::Arr(comments.iter().map(|c| c.get("id").cloned().unwrap_or(JsJson::Null)).collect())
}

fn skills(body: &JsJson) -> Option<JsJson> {
    body.get("skills").filter(|v| v.as_array().is_some()).cloned()
}
