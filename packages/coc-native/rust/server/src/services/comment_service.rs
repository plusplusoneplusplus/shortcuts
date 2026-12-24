//! `coc.v1.CommentService`, answered by this front:
//!
//! - web page comments (`kind=page`), in the `comments` store;
//! - task file and diff comments (`kind=file`, `kind=diff`), in the chat
//!   database, so only while this process owns it too
//!   (`COC_STORE_OWNER_SQLITE=server`);
//! - note comments (`kind=note`), in the note's `.comments.json`, and artifact
//!   comments (`kind=artifact`), in the record's folder: files that Node
//!   changes too, each change under a lock both processes take.
//!
//! The Node implementation is coc's `server/rpc/comment-service.ts` over
//! `server/comments/{comment-ops,page-comments}.ts`, `server/tasks/comments/`,
//! `server/notes/notes-comments-handler.ts` and
//! `server/canvas/canvas-comments-handler.ts`; checks run in its order and with its texts. After
//! a change to a page or diff comment Node is told (`page-comments-changed`,
//! `diff-comment-changed`), which updates the open pages. Ask AI and
//! `ResolveComments` are in `comment_actions.rs`.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use coc_api::v1::{
    CommentView, CreateCommentRequest, DeleteCommentRequest, DeleteCommentResponse,
    GetCommentRequest, ListCommentsRequest, UpdateCommentRequest,
};
use coc_base::store_owner::StoreId;
use coc_native_core::canvas::edits::{add_comment, CommentError};
use coc_native_core::canvas::fsx::{self, join};
use coc_native_core::canvas::{js, CanvasStore};
use coc_native_core::comments::ops::{self, Mutated, Mutation, MutationError};
use coc_native_core::comments::page::parse_update;
use coc_native_core::comments::page_store::PageCommentStore;
use coc_native_core::comments::stored::{
    diff_comment_key, DiffFilter, StoredComments, StoredKind,
};
use coc_native_core::comments::JsJson;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::notes_files::comments::{
    change_note_comments, new_comment, read_note_comments, CommentsText,
};
use coc_native_core::notes_files::{Failure, RootRequest};
use coc_native_core::preferences::{read_repo_preferences, ToolPolicy};
use coc_native_core::sqlite::{Database, Value as SqlValue};
use coc_native_core::storage_snapshot::json::utf16;
use coc_native_core::transcripts::json::Json;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::workspace::get_workspace_row;
use serde_json::json;

use super::comment_records::{
    invalid, struct_json, Fields, Kind, Named, Place, Target, WireComment, OWN_FIELDS,
};
use super::file_roots::{strings, PREFERENCE};
use super::file_artifacts::{refused_or, unusable};
use super::{failed, node_query_failed, Answer, Code, Codec, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::file_store::FileStore;
use crate::rpc::{registered_repo, send_event, Upstream};
use crate::services::ServiceContext;

pub const SERVICE: &str = "CommentService";
/// Works only while this process owns these stores; the start checks.
pub const STORES: &[StoreId] = &[StoreId::Comments];
pub const LIST: &str = "coc.v1.CommentService/ListComments";
pub const GET: &str = "coc.v1.CommentService/GetComment";
pub const CREATE: &str = "coc.v1.CommentService/CreateComment";
pub const UPDATE: &str = "coc.v1.CommentService/UpdateComment";
pub const DELETE: &str = "coc.v1.CommentService/DeleteComment";
pub const RESOLVE: &str = "coc.v1.CommentService/ResolveComments";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    // The start refuses this service without the stores in `STORES`.
    let Some(store) = &context.stores.comments else { return };
    let service = Service {
        node: context.node.clone(),
        pages: store.clone(),
        chats: context.stores.chats.clone(),
        sending: Arc::default(),
    };
    macro_rules! method {
        ($path:expr, $handler:ident) => {
            let service = service.clone();
            registry.register_encoded($path, move |codec, request| {
                let service = service.clone();
                async move { service.$handler(codec, request).await }
            });
        };
    }
    method!(LIST, list);
    method!(GET, get);
    method!(CREATE, create);
    method!(UPDATE, update);
    method!(DELETE, delete);
    method!(RESOLVE, resolve);
}

/// connect-node's answer for an error that is not a `ConnectError`.
pub(super) fn internal() -> Answer {
    ConnectError::new(Code::Internal, "internal error").into()
}

/// An operation's HTTP-style client error as `comment-service.ts` maps it.
pub(super) fn refused(status: u16, message: &str) -> Answer {
    let code = match status {
        403 => Code::PermissionDenied,
        404 => Code::NotFound,
        409 => Code::FailedPrecondition,
        502 => Code::Unknown,
        503 => Code::Unavailable,
        500.. => Code::Internal,
        _ => Code::InvalidArgument,
    };
    ConnectError::new(code, message).into()
}

/// The comments of one kind.
pub(super) enum Store {
    Page(PageCommentStore),
    /// Task file or diff comments.
    Stored(StoredComments, Database, String),
    /// Notes under one root, and the home folder.
    Notes(RootRequest, String),
    Artifacts(CanvasStore),
}

pub(super) type Read<T> = Result<T, Answer>;

pub(super) fn unread(error: impl std::fmt::Display) -> Answer {
    failed("reading the comments", error)
}

pub(super) fn unsaved(error: impl std::fmt::Display) -> Answer {
    failed("saving the comment", error)
}

const NOT_JSON: &str = "the comments file is not JSON";

/// A note request's refusal, or `failure` of its files.
fn note_failure(error: Failure, failure: fn(String) -> Answer) -> Answer {
    match error {
        Failure::Refused(refusal) => refused(refusal.status_code, &refusal.error),
        Failure::Io(message) => failure(message),
    }
}

fn artifact_not_found() -> Answer {
    refused(404, "Artifact not found")
}

/// An artifact's comment as the other kinds' JSON.
fn from_artifact(comment: &Json) -> Read<JsJson> {
    JsJson::parse(&comment.stringify()).map_err(|_| internal())
}

/// Say which damaged files the store read past, as Node does.
pub(crate) fn log_skipped(store: &CanvasStore) {
    for report in store.take_reports() {
        eprintln!("[coc-server] skipped a damaged artifact file: {report:?}");
    }
}

/// Why an artifact's comments were not changed.
struct Unchanged(Answer);

impl From<fsx::Failure> for Unchanged {
    fn from(failure: fsx::Failure) -> Self {
        Unchanged(refused_or("saving the comment", failure))
    }
}

/// The folder of a workspace the chat database has.
pub(super) fn workspace_folder(database: &Database, ws: &str) -> Read<Option<String>> {
    let row = get_workspace_row(database, ws).map_err(unread)?;
    Ok(match row.as_ref().and_then(|row| row.get("root_path")) {
        Some(SqlValue::Text(root)) if !root.is_empty() => Some(root.clone()),
        _ => None,
    })
}

/// Where the task file `key` is.
pub(super) fn task_file(data_dir: &str, ws: &str, key: &str) -> String {
    join(&[data_dir, "repos", ws, "tasks", key])
}

impl Store {
    pub(super) fn read(&self, place: &Place) -> Read<Vec<JsJson>> {
        match self {
            Store::Page(store) => store.read(&place.ws, &place.key).map_err(unread),
            Store::Stored(store, ..) => store.read(&place.ws, &place.key).map_err(unread),
            Store::Notes(root, home) => match read_note_comments(root, home, &place.key) {
                Ok(CommentsText::Comments(comments)) => Ok(comments),
                Ok(CommentsText::Invalid(_)) => Err(unread(NOT_JSON)),
                Err(error) => Err(note_failure(error, unread)),
            },
            Store::Artifacts(store) => {
                let comments = store.read_comments(&place.ws, &place.key);
                log_skipped(store);
                comments.map_err(unusable)?.ok_or_else(artifact_not_found)?.iter().map(from_artifact).collect()
            }
        }
    }

    /// A target's comments as a list shows them: those on a task file that
    /// changed are first moved to where their text is now.
    fn list(&self, place: &Place) -> Read<Vec<JsJson>> {
        let comments = self.read(place)?;
        let (Kind::File, Store::Stored(store, database, data_dir)) = (place.kind, self) else {
            return Ok(comments);
        };
        if comments.is_empty() {
            return Ok(comments);
        }
        if workspace_folder(database, &place.ws)?.is_none() {
            return Ok(comments);
        }
        // A file that is gone keeps its comments where they were.
        let Ok(content) = std::fs::read(task_file(data_dir, &place.ws, &place.key)) else {
            return Ok(comments);
        };
        let content = String::from_utf8_lossy(&content);
        store.relocated(&place.ws, &place.key, &content, now_millis()).map_err(unsaved)
    }

    /// Create a comment from a request body.
    fn create(&self, target: &Target, body: &JsJson, id: &str) -> Read<WireComment> {
        let (ws, key, now) = (&target.ws, target.key.as_deref(), now());
        let place = |key: &str| target.at(key.to_owned());
        let (comment, place) = match self {
            Store::Page(store) => {
                let created = store.create(ws, key, body, id, &now).map_err(unsaved)?;
                (created.map_err(|r| refused(r.status, r.message))?, place(key.unwrap_or_default()))
            }
            Store::Stored(store, ..) => {
                // What this front could not answer goes to Node before it is
                // stored: declining later would store it twice.
                let mut probe = body.clone();
                for (field, value) in [("id", id), ("createdAt", &now), ("updatedAt", &now)] {
                    probe.assign(&utf16(field), JsJson::string(value));
                }
                WireComment::of(&place(""), &probe)?;
                let created =
                    store.create(ws, key, body, id, &now, now_millis()).map_err(unsaved)?;
                let (comment, key) =
                    created.map_err(|r| refused(r.status.unwrap_or(400), &r.message))?;
                (comment, place(&key))
            }
            Store::Notes(root, home) => {
                let place = target.place()?;
                let comment = new_comment(body, id, &now).map_err(invalid)?;
                let added = change_note_comments(root, home, &place.key, |mut comments| {
                    comments.push(comment.clone());
                    (Some(comments), ())
                });
                added.map_err(|e| note_failure(e, unsaved))?.map_err(|_| unsaved(NOT_JSON))?;
                (comment, place)
            }
            Store::Artifacts(store) => {
                let place = target.place()?;
                let body = js::parse(&body.stringify()).ok_or_else(internal)?;
                let added = add_comment(store, ws, &place.key, &body, &now);
                log_skipped(store);
                let comment = added.map_err(|error| match error {
                    CommentError::Invalid(message) => invalid(message),
                    CommentError::NotFound => artifact_not_found(),
                    CommentError::Store(failure) => unsaved(failure.message),
                })?;
                (from_artifact(&comment)?, place)
            }
        };
        WireComment::of(&place, &comment).map_err(|_| internal())
    }

    fn mutate(&self, at: &Named, mutation: &Mutation) -> Read<Mutated> {
        let Named { place: Place { ws, key, .. }, comment_id, .. } = at;
        let done = match self {
            Store::Page(store) => {
                store.mutate(ws, key, comment_id, mutation, &now()).map_err(unsaved)?
            }
            Store::Stored(store, ..) => {
                let at = now_millis();
                store.mutate(ws, key, comment_id, mutation, &now(), at).map_err(unsaved)?
            }
            Store::Notes(root, home) => change_note_comments(root, home, key, |comments| {
                let done = ops::mutate(&comments, comment_id, mutation, &now());
                (done.as_ref().ok().map(|done| done.comments.clone()), done)
            })
            .map_err(|error| note_failure(error, unsaved))?
            .map_err(|_| unsaved(NOT_JSON))?,
            Store::Artifacts(store) => {
                let mut done = Err(MutationError { status: 404, message: "Artifact not found" });
                let changed = store.update_comments(ws, key, |comments| {
                    let comments = comments.iter().map(from_artifact).collect::<Read<Vec<_>>>();
                    let comments = comments.map_err(Unchanged)?;
                    done = ops::mutate(&comments, comment_id, mutation, &now());
                    let Ok(done) = &done else { return Ok(None) };
                    let next = JsJson::Arr(done.comments.clone()).stringify();
                    js::parse(&next).map(Some).ok_or_else(|| Unchanged(internal()))
                });
                log_skipped(store);
                changed.map_err(|Unchanged(answer)| answer)?;
                done
            }
        };
        done.map_err(|e| refused(e.status, e.message))
    }
}

#[derive(Clone)]
pub(super) struct Service {
    pub(super) node: Upstream,
    pages: FileStore,
    chats: Option<ChatDatabase>,
    /// Chats whose page comments are being sent, so a double click never
    /// sends twice.
    pub(super) sending: Arc<Mutex<HashSet<String>>>,
}

impl Service {
    /// Run `work` on the comments of the kind, workspace and root of `place`,
    /// off the async threads. Declines while Node owns them, and until it has
    /// opened them here.
    pub(super) async fn with_store<T: Send + 'static>(
        &self,
        place: &Place,
        work: impl FnOnce(&Store) -> Read<T> + Send + 'static,
    ) -> Read<T> {
        let notes = match place.kind {
            Kind::Note => Some(self.notes(place).await?),
            _ => None,
        };
        let (service, kind) = (self.clone(), place.kind);
        let done = tokio::task::spawn_blocking(move || match notes {
            Some((mut root, home)) => {
                let file = repo_data_path(&root.data_dir, &root.workspace_id, "preferences.json");
                let preferences = read_repo_preferences(&file, &ToolPolicy::current());
                root.additional_roots = Some(strings(preferences.get(PREFERENCE)));
                work(&Store::Notes(root, home))
            }
            None => work(&service.open(kind)?),
        });
        done.await.unwrap_or_else(|error| Err(failed("reading the comments", error)))
    }

    /// The notes root `place` names, but for the workspace's added roots, and
    /// the home folder.
    async fn notes(&self, place: &Place) -> Read<(RootRequest, String)> {
        let data_dir = self.pages.data_dir().ok_or(Answer::Decline)?.to_owned();
        let workspace = registered_repo(self.node.addr, &place.ws, false)
            .await
            .map_err(|error| node_query_failed("asking Node for the workspace", error))?
            .ok_or_else(|| refused(404, "Workspace not found"))?;
        let home =
            coc_base::paths::home_dir().and_then(|home| home.into_os_string().into_string().ok());
        let root = RootRequest {
            data_dir,
            workspace_id: workspace.id,
            workspace_root: Some(workspace.root_path),
            root: place.root.clone(),
            additional_roots: None,
        };
        Ok((root, home.ok_or_else(|| unread("there is no home folder"))?))
    }

    fn open(&self, kind: Kind) -> Read<Store> {
        let data_dir = || self.pages.data_dir().ok_or(Answer::Decline);
        let stored = match kind {
            Kind::Page => return Ok(Store::Page(PageCommentStore::new(data_dir()?))),
            // One for each call: a store does not lock out its own threads.
            Kind::Artifact => return Ok(Store::Artifacts(CanvasStore::new(data_dir()?))),
            Kind::Note => return Err(internal()),
            Kind::File => StoredKind::Task,
            Kind::Diff => StoredKind::Diff,
        };
        let chats = self.chats.as_ref().ok_or(Answer::Decline)?;
        let (Some(database), Some(data_dir)) = (chats.get(), chats.data_dir()) else {
            return Err(Answer::Decline);
        };
        let store = StoredComments::new(database.clone(), stored).map_err(unread)?;
        Ok(Store::Stored(store, database, data_dir.to_string_lossy().into_owned()))
    }

    /// Tell Node about a stored change: `added`, `updated` or `deleted`.
    pub(super) async fn changed(&self, place: &Place, action: &str, comment_id: &str) {
        let Place { ws, kind, key, .. } = place;
        let (event, body) = match kind {
            Kind::Page => {
                ("page-comments-changed", json!({ "workspaceId": ws, "processId": key }))
            }
            Kind::Diff => (
                "diff-comment-changed",
                json!({ "workspaceId": ws, "storageKey": key, "action": action, "commentId": comment_id }),
            ),
            // No page follows these.
            Kind::File | Kind::Note | Kind::Artifact => return,
        };
        send_event(&self.node, event, &body).await;
    }

    async fn list(&self, codec: Codec, req: ListCommentsRequest) -> Read<Bytes> {
        let mut target = Target::of(req.target)?;
        for (view, name) in [(CommentView::Counts, "Counts"), (CommentView::Totals, "Totals")] {
            if req.view != view as i32 {
                continue;
            }
            target.key = None;
            target.check()?;
            let has = match target.kind {
                Kind::Page | Kind::Note | Kind::Artifact => false,
                Kind::File => view == CommentView::Counts,
                Kind::Diff => true,
            };
            if !has {
                let kind = target.kind.as_str();
                return Err(invalid(format!("{name} are not available for {kind} comments")));
            }
            let place = target.at(String::new());
            let count = move |store: &Store| {
                let Store::Stored(store, ..) = store else { return Err(internal()) };
                let statuses = target.list_param("status");
                if view == CommentView::Totals {
                    return store
                        .totals(&target.ws, &target.list_param("commits"), statuses)
                        .map_err(unread);
                }
                let (old_ref, new_ref) = (target.param("oldRef"), target.param("newRef"));
                let filter = DiffFilter { old_ref, new_ref, statuses };
                store.counts(&target.ws, &filter).map_err(unread)
            };
            let counts = self.with_store(&place, count).await?;
            return Ok(Fields::new(codec).counts(2, "counts", &counts).end());
        }
        target.check()?;
        if target.kind != Kind::Diff {
            target.place()?;
        }
        self.with_store(&target.at(String::new()), move |store| {
            let comments = match (store, target.key.is_some(), target.kind) {
                (Store::Stored(store, ..), false, Kind::Diff) => {
                    let (old, new) = (target.param("oldRef"), target.param("newRef"));
                    let records = store
                        .list_all(&target.ws, old.as_deref(), new.as_deref())
                        .map_err(unread)?;
                    let place = |record| target.at(diff_comment_key(record));
                    records.iter().map(|r| WireComment::of(&place(r), r)).collect::<Read<Vec<_>>>()?
                }
                _ => {
                    let place = target.place()?;
                    let records = store.list(&place)?;
                    records.iter().map(|r| WireComment::of(&place, r)).collect::<Read<Vec<_>>>()?
                }
            };
            Ok(Fields::new(codec).list(1, "comments", &comments).end())
        })
        .await
    }

    async fn get(&self, codec: Codec, req: GetCommentRequest) -> Read<Bytes> {
        let at = Named::of(&req.id)?;
        at.check()?;
        let place = at.place.clone();
        self.with_store(&place, move |store| {
            let records = store.read(&at.place)?;
            let mut record = find(&records, &at.comment_id)
                .cloned()
                .ok_or_else(|| refused(404, "Comment not found"))?;
            if let Store::Page(store) = store {
                if let Some(image) = store.read_image(&at.place.ws, &at.place.key, &record) {
                    record.assign(&utf16("image"), JsJson::string(&image));
                }
            }
            let comment = WireComment::of(&at.place, &record)?.or_reply(&at.reply_id)?;
            Ok(Fields::new(codec).message(1, "comment", &comment).end())
        })
        .await
    }

    async fn create(&self, codec: Codec, req: CreateCommentRequest) -> Read<Bytes> {
        if req.ask_ai {
            return self.ask_ai(codec, req).await;
        }
        let data = struct_json(req.data.unwrap_or_default());
        let id = uuid::Uuid::new_v4().to_string();
        if !req.parent_id.is_empty() {
            let at = Named::of(&req.parent_id)?;
            if at.reply_id.is_some() {
                return Err(invalid("a reply cannot have replies"));
            }
            // Node stores any author and flag as they come.
            if !matches!(data.get("author"), None | Some(JsJson::Str(_)))
                || !matches!(data.get("isAI"), None | Some(JsJson::Bool(_)))
            {
                return Err(Answer::Decline);
            }
            let reply_id = Some(id.clone());
            let parent = self.mutate(&at, Mutation::AddReply { reply_id: id, body: data }).await?;
            let reply = parent.or_reply(&reply_id)?;
            return Ok(Fields::new(codec)
                .message(1, "comment", &reply)
                .message(2, "parent", &parent)
                .end());
        }
        let target = Target::of(req.target)?;
        target.check()?;
        if target.kind == Kind::Note {
            // Node checks these before it looks for the note.
            target.place()?;
            new_comment(&data, &id, "").map_err(invalid)?;
        }
        let comment_id = id.clone();
        let created = self
            .with_store(&target.at(String::new()), move |store| store.create(&target, &data, &id))
            .await?;
        self.changed(created.place(), "added", &comment_id).await;
        Ok(Fields::new(codec).message(1, "comment", &created).end())
    }

    async fn update(&self, codec: Codec, req: UpdateCommentRequest) -> Read<Bytes> {
        let comment = req.comment.unwrap_or_default();
        if comment.id.is_empty() {
            return Err(invalid("comment.id is required"));
        }
        let at = Named::of(&comment.id)?;
        let paths = req.update_mask.unwrap_or_default().paths;
        if paths.is_empty() {
            return Err(invalid("update_mask is required"));
        }
        if let Some(reply_id) = at.reply_id.clone() {
            if paths.iter().any(|path| path != "text") {
                return Err(invalid("only text can change on a reply"));
            }
            let text = Some(JsJson::string(&comment.text));
            let parent = self.mutate(&at, Mutation::UpdateReply { reply_id, text }).await?;
            let reply = parent.or_reply(&at.reply_id)?;
            return Ok(Fields::new(codec).message(1, "comment", &reply).end());
        }
        let data = struct_json(comment.data.unwrap_or_default());
        let mut body = JsJson::Obj(Vec::new());
        for path in &paths {
            if path == "data" {
                if let JsJson::Obj(fields) = &data {
                    for (field, value) in fields {
                        if !OWN_FIELDS.iter().any(|own| utf16(own) == *field) {
                            body.assign(field, value.clone());
                        }
                    }
                }
                continue;
            }
            let field = path.strip_prefix("data.").unwrap_or_default();
            if field.is_empty() || field.contains('.') || OWN_FIELDS.contains(&field) {
                return Err(invalid(format!("cannot update {path}")));
            }
            body.assign(&utf16(field), data.get(field).cloned().unwrap_or(JsJson::Null));
        }
        at.check()?;
        let updates = match at.place.kind {
            Kind::Page => parse_update(&body).map_err(invalid)?,
            _ => body,
        };
        let updated = self.mutate(&at, Mutation::Update { updates }).await?;
        Ok(Fields::new(codec).message(1, "comment", &updated).end())
    }

    async fn delete(&self, codec: Codec, req: DeleteCommentRequest) -> Read<Bytes> {
        let at = Named::of(&req.id)?;
        match at.reply_id.clone() {
            Some(reply_id) => {
                self.mutate(&at, Mutation::DeleteReply { reply_id }).await?;
            }
            None => {
                self.edit(&at, "deleted", Mutation::Delete, |_| Ok(())).await?;
            }
        }
        Ok(super::encode(codec, &DeleteCommentResponse {}))
    }

    /// Apply one edit; answers the changed comment.
    pub(super) async fn mutate(&self, at: &Named, mutation: Mutation) -> Read<WireComment> {
        let place = at.place.clone();
        self.edit(at, "updated", mutation, move |done| {
            WireComment::of(&place, done.comment.as_ref().ok_or_else(internal)?)
        })
        .await
    }

    async fn edit<T: Send + 'static>(
        &self,
        at: &Named,
        action: &str,
        mutation: Mutation,
        answer: impl FnOnce(&Mutated) -> Read<T> + Send + 'static,
    ) -> Read<T> {
        at.check()?;
        let target = at.clone();
        let answer = self
            .with_store(&at.place, move |store| {
                // A record this front cannot answer goes to Node before it
                // changes: declining later would apply the edit twice.
                if let Some(record) = find(&store.read(&target.place)?, &target.comment_id) {
                    WireComment::of(&target.place, record)?;
                }
                let done = store.mutate(&target, &mutation)?;
                answer(&done).map_err(|_| internal())
            })
            .await?;
        self.changed(&at.place, action, &at.comment_id).await;
        Ok(answer)
    }
}

pub(super) fn now() -> String {
    iso_from_millis(now_millis())
}

pub(super) fn find<'a>(records: &'a [JsJson], id: &str) -> Option<&'a JsJson> {
    records.iter().find(|r| r.get("id") == Some(&JsJson::string(id)))
}
