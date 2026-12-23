//! `coc.v1.CommentService` methods answered by this front: those on web page
//! comments (`kind=page`), the only kind in the `comments` store. Comments on
//! files, diffs, notes and artifacts are in stores Node owns, and Ask AI and
//! `ResolveComments` start work in Node, so those requests are declined.
//!
//! The Node implementation is coc's `server/rpc/comment-service.ts` over
//! `server/comments/{comment-ops,page-comments}.ts`; checks run in its order
//! and with its texts. After a change Node is told (`page-comments-changed`),
//! which updates the open pages.
//!
//! Answers are encoded here rather than through prost: a comment's `data` is
//! its record in stored key order, which `prost_types::Struct` would sort.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use bytes::Bytes;
use coc_api::v1::{
    Comment, CommentTarget, CommentView, CreateCommentRequest, DeleteCommentRequest,
    DeleteCommentResponse, GetCommentRequest, ListCommentsRequest, UpdateCommentRequest,
};
use coc_api::Message;
use coc_base::store_owner::StoreId;
use coc_native_core::comments::ops::{Mutated, Mutation};
use coc_native_core::comments::page::{is_valid_process_id, parse_update};
use coc_native_core::comments::page_store::PageCommentStore;
use coc_native_core::comments::stored::is_valid_workspace_id;
use coc_native_core::comments::JsJson;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::storage_snapshot::json::{utf16, ObjectBuilder};
use coc_api::json::{Kind, Struct};
use prost_types::Timestamp;

use super::{failed, Answer, Code, Codec, ConnectError, Registry};
use crate::services::ServiceContext;
use crate::file_store::FileStore;
use crate::json;
use crate::rpc::Upstream;

pub const SERVICE: &str = "CommentService";
/// Works only while this process owns these stores; the start checks.
pub const STORES: &[StoreId] = &[StoreId::Comments];
pub const LIST: &str = "coc.v1.CommentService/ListComments";
pub const GET: &str = "coc.v1.CommentService/GetComment";
pub const CREATE: &str = "coc.v1.CommentService/CreateComment";
pub const UPDATE: &str = "coc.v1.CommentService/UpdateComment";
pub const DELETE: &str = "coc.v1.CommentService/DeleteComment";

/// Node's `page-comments-changed` event (`server/front-events.ts`).
const CHANGED_EVENT: &str = "page-comments-changed";
/// Fields of a comment's record that are not part of `Comment.data`.
const OWN_FIELDS: [&str; 4] = ["id", "createdAt", "updatedAt", "replies"];

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    // The start refuses this service without the stores in `STORES`.
    let Some(store) = &context.stores.comments else { return };
    let service = Service { node: context.node.clone(), store: store.clone() };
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
}

fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

/// connect-node's answer for an error that is not a `ConnectError`.
fn internal() -> Answer {
    ConnectError::new(Code::Internal, "internal error").into()
}

/// An operation's HTTP-style client error as `comment-service.ts` maps it.
fn refused(status: u16, message: &str) -> Answer {
    let code = match status {
        404 => Code::NotFound,
        409 => Code::FailedPrecondition,
        _ => Code::InvalidArgument,
    };
    ConnectError::new(code, message).into()
}

/// One chat's page comments, and for an id the comment and reply it names.
#[derive(Clone, Debug)]
struct Target {
    ws: String,
    chat: String,
    comment_id: String,
    reply_id: Option<String>,
}

impl Target {
    /// `target` of a request. The chat may be missing, as `None`.
    fn of(target: Option<CommentTarget>) -> Result<(String, Option<String>), Answer> {
        let target = target.unwrap_or_default();
        let ws = if target.repo_id.is_empty() { target.project_id } else { target.repo_id };
        if ws.is_empty() {
            return Err(invalid("target.repo_id or target.project_id is required"));
        }
        if target.kind.is_empty() {
            return Err(invalid("target.kind is required"));
        }
        // Page comments take no params; what Node makes of some is its own.
        if target.kind != "page" || !target.params.is_empty() {
            return Err(Answer::Decline);
        }
        Ok((ws, Some(target.key).filter(|key| !key.is_empty())))
    }

    /// A comment or reply id of a page comment: base64url of
    /// `[ws, kind, key, params, commentId, replyId?]`.
    fn from_id(id: &str) -> Result<Target, Answer> {
        let parts = URL_SAFE_NO_PAD
            .decode(id)
            .ok()
            .and_then(|json| serde_json::from_slice::<Vec<serde_json::Value>>(&json).ok())
            .ok_or(Answer::Decline)?;
        let text = |i: usize| parts.get(i).and_then(|part| part.as_str());
        let no_params = parts.get(3).and_then(|p| p.as_object()).is_some_and(|p| p.is_empty());
        match (text(0), text(1), text(2), text(4), text(5)) {
            (Some(ws), Some("page"), Some(chat), Some(comment_id), reply_id)
                if no_params
                    && !ws.is_empty()
                    && !comment_id.is_empty()
                    && reply_id != Some("")
                    && parts.len() == if reply_id.is_some() { 6 } else { 5 } =>
            {
                Ok(Target {
                    ws: ws.to_owned(),
                    chat: chat.to_owned(),
                    comment_id: comment_id.to_owned(),
                    reply_id: reply_id.map(str::to_owned),
                })
            }
            _ => Err(Answer::Decline),
        }
    }

    fn check(&self) -> Result<(), Answer> {
        check(&self.ws, Some(&self.chat))
    }
}

/// `resolveTarget`'s checks.
fn check(ws: &str, chat: Option<&str>) -> Result<(), Answer> {
    if !is_valid_workspace_id(ws) {
        return Err(invalid("Invalid workspace ID"));
    }
    if chat.is_some_and(|chat| !is_valid_process_id(chat)) {
        return Err(invalid("Invalid key"));
    }
    Ok(())
}

#[derive(Clone)]
struct Service {
    node: Upstream,
    store: FileStore,
}

impl Service {
    /// Run `work` on the store, off the async threads. Declines until Node
    /// has opened the store.
    async fn with_store<T: Send + 'static>(
        &self,
        work: impl FnOnce(&PageCommentStore) -> Result<T, Answer> + Send + 'static,
    ) -> Result<T, Answer> {
        let store = PageCommentStore::new(self.store.data_dir().ok_or(Answer::Decline)?);
        tokio::task::spawn_blocking(move || work(&store)).await.unwrap_or(Err(internal()))
    }

    async fn changed(&self, ws: &str, chat: &str) {
        let body = serde_json::json!({ "workspaceId": ws, "processId": chat });
        crate::rpc::send_event(&self.node, CHANGED_EVENT, &body).await;
    }

    async fn list(&self, codec: Codec, req: ListCommentsRequest) -> Result<Bytes, Answer> {
        let (ws, chat) = Target::of(req.target)?;
        for (view, name) in [(CommentView::Counts, "Counts"), (CommentView::Totals, "Totals")] {
            if req.view == view as i32 {
                check(&ws, None)?;
                return Err(invalid(format!("{name} are not available for page comments")));
            }
        }
        check(&ws, chat.as_deref())?;
        let chat = chat.ok_or_else(|| invalid("Missing required query parameter: key"))?;
        self.with_store(move |store| {
            let records = store.read(&ws, &chat).map_err(|error| failed("reading the comments", error))?;
            let comments = records
                .iter()
                .map(|r| WireComment::of(&ws, &chat, r))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Fields::new(codec).list(1, "comments", &comments).end())
        })
        .await
    }

    async fn get(&self, codec: Codec, req: GetCommentRequest) -> Result<Bytes, Answer> {
        let at = Target::from_id(&req.id)?;
        at.check()?;
        self.with_store(move |store| {
            let records = store
                .read(&at.ws, &at.chat)
                .map_err(|error| failed("reading the comments", error))?;
            let mut record = find(&records, &at.comment_id)
                .cloned()
                .ok_or_else(|| refused(404, "Comment not found"))?;
            if let Some(image) = store.read_image(&at.ws, &at.chat, &record) {
                record.assign(&utf16("image"), JsJson::string(&image));
            }
            let comment = WireComment::of(&at.ws, &at.chat, &record)?.or_reply(&at.reply_id)?;
            Ok(Fields::new(codec).message(1, "comment", &comment).end())
        })
        .await
    }

    async fn create(&self, codec: Codec, req: CreateCommentRequest) -> Result<Bytes, Answer> {
        // Ask AI runs in Node.
        if req.ask_ai {
            return Err(Answer::Decline);
        }
        let data = struct_json(req.data.unwrap_or_default());
        let id = uuid::Uuid::new_v4().to_string();
        if !req.parent_id.is_empty() {
            let at = Target::from_id(&req.parent_id)?;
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
        let (ws, chat) = Target::of(req.target)?;
        check(&ws, chat.as_deref())?;
        let (at_ws, at_chat) = (ws.clone(), chat.clone().unwrap_or_default());
        let created = self
            .with_store(move |store| {
                let created = store
                    .create(&ws, chat.as_deref(), &data, &id, &now())
                    .map_err(|_| internal())?
                    .map_err(|r| refused(r.status, r.message))?;
                WireComment::of(&ws, chat.as_deref().unwrap_or_default(), &created)
                    .map_err(|_| internal())
            })
            .await?;
        self.changed(&at_ws, &at_chat).await;
        Ok(Fields::new(codec).message(1, "comment", &created).end())
    }

    async fn update(&self, codec: Codec, req: UpdateCommentRequest) -> Result<Bytes, Answer> {
        let comment = req.comment.unwrap_or_default();
        if comment.id.is_empty() {
            return Err(invalid("comment.id is required"));
        }
        let at = Target::from_id(&comment.id)?;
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
        let updates = parse_update(&body).map_err(invalid)?;
        let updated = self.mutate(&at, Mutation::Update { updates }).await?;
        Ok(Fields::new(codec).message(1, "comment", &updated).end())
    }

    async fn delete(&self, codec: Codec, req: DeleteCommentRequest) -> Result<Bytes, Answer> {
        let at = Target::from_id(&req.id)?;
        match at.reply_id.clone() {
            Some(reply_id) => {
                self.mutate(&at, Mutation::DeleteReply { reply_id }).await?;
            }
            None => {
                self.edit(&at, Mutation::Delete, |_| Ok(())).await?;
            }
        }
        Ok(super::encode(codec, &DeleteCommentResponse {}))
    }

    /// Apply one edit; answers the changed comment.
    async fn mutate(&self, at: &Target, mutation: Mutation) -> Result<WireComment, Answer> {
        let (ws, chat) = (at.ws.clone(), at.chat.clone());
        self.edit(at, mutation, move |done| {
            WireComment::of(&ws, &chat, done.comment.as_ref().ok_or_else(internal)?)
        })
        .await
    }

    async fn edit<T: Send + 'static>(
        &self,
        at: &Target,
        mutation: Mutation,
        answer: impl FnOnce(&Mutated) -> Result<T, Answer> + Send + 'static,
    ) -> Result<T, Answer> {
        at.check()?;
        let target = at.clone();
        let answer = self
            .with_store(move |store| {
                let Target { ws, chat, comment_id, .. } = &target;
                // A record this front cannot answer goes to Node before it
                // changes: declining later would apply the edit twice.
                let records =
                    store.read(ws, chat).map_err(|error| failed("reading the comments", error))?;
                if let Some(record) = find(&records, comment_id) {
                    WireComment::of(ws, chat, record)?;
                }
                let done = store
                    .mutate(ws, chat, comment_id, &mutation, &now())
                    .map_err(|_| internal())?
                    .map_err(|e| refused(e.status, e.message))?;
                answer(&done).map_err(|_| internal())
            })
            .await?;
        self.changed(&at.ws, &at.chat).await;
        Ok(answer)
    }
}

fn now() -> String {
    iso_from_millis(now_millis())
}

fn find<'a>(records: &'a [JsJson], id: &str) -> Option<&'a JsJson> {
    records.iter().find(|r| r.get("id") == Some(&JsJson::string(id)))
}

/// A request's `data` as JSON, its keys sorted: `json::decode` gives none.
fn struct_json(mut data: Struct) -> JsJson {
    fn json(value: coc_api::json::Value) -> JsJson {
        match value.kind {
            None | Some(Kind::Null(_)) => JsJson::Null,
            Some(Kind::Bool(b)) => JsJson::Bool(b),
            Some(Kind::Number(n)) => JsJson::Num(n),
            Some(Kind::Text(text)) => JsJson::string(&text),
            Some(Kind::Struct(fields)) => struct_json(fields),
            Some(Kind::List(list)) => JsJson::Arr(list.values.into_iter().map(json).collect()),
        }
    }
    data.fields.sort_by(|a, b| a.key.cmp(&b.key));
    data.fields
        .into_iter()
        .fold(ObjectBuilder::new(), |out, entry| {
            out.set(&entry.key, Some(json(entry.value.unwrap_or_default())))
        })
        .build()
}

/// A `Comment` as `commentFromRecord` (coc-api `comment-ids.ts`) builds it:
/// the message without `data`, and `data` as stored (`None` for a reply).
#[derive(Clone, Debug)]
struct WireComment {
    message: Comment,
    data: Option<JsJson>,
    replies: Vec<WireComment>,
    reply_id: Option<String>,
}

impl WireComment {
    /// Declines a record Node's `String(...)` and `new Date(...)` would read
    /// in ways of their own; the store writes none.
    fn of(ws: &str, chat: &str, record: &JsJson) -> Result<WireComment, Answer> {
        let JsJson::Obj(fields) = record else { return Err(Answer::Decline) };
        let comment_id = text(record, "id")?;
        let project = ws.starts_with("group-");
        let target = CommentTarget {
            repo_id: if project { String::new() } else { ws.to_owned() },
            project_id: if project { ws.to_owned() } else { String::new() },
            kind: "page".to_owned(),
            key: chat.to_owned(),
            ..Default::default()
        };
        let id_of = |reply_id: Option<&str>| {
            let mut parts = vec![ws, "page", chat, "", &comment_id];
            parts.extend(reply_id);
            let parts = parts.iter().enumerate().map(|(i, part)| match i {
                3 => JsJson::Obj(Vec::new()),
                _ => JsJson::string(part),
            });
            URL_SAFE_NO_PAD.encode(JsJson::Arr(parts.collect()).stringify())
        };
        let id = id_of(None);
        let replies = match record.get("replies") {
            None | Some(JsJson::Null) => &[][..],
            Some(JsJson::Arr(replies)) => replies,
            Some(_) => return Err(Answer::Decline),
        };
        let replies = replies
            .iter()
            .map(|reply| {
                let reply_id = text(reply, "id")?;
                Ok(WireComment {
                    message: Comment {
                        id: id_of(Some(&reply_id)),
                        parent_id: id.clone(),
                        target: Some(target.clone()),
                        author: text(reply, "author")?,
                        text: text(reply, "text")?,
                        is_ai: reply.get("isAI") == Some(&JsJson::Bool(true)),
                        created_at: time(reply, "createdAt")?,
                        updated_at: time(reply, "updatedAt")?,
                        ..Default::default()
                    },
                    data: None,
                    replies: Vec::new(),
                    reply_id: Some(reply_id),
                })
            })
            .collect::<Result<_, Answer>>()?;
        let data =
            fields.iter().filter(|(key, _)| !OWN_FIELDS.iter().any(|own| utf16(own) == *key));
        // As `JSON.stringify` leaves it: no -0, no infinities.
        let data = JsJson::Obj(data.cloned().collect()).stringify();
        Ok(WireComment {
            data: Some(JsJson::parse(&data).map_err(|_| Answer::Decline)?),
            message: Comment {
                id,
                target: Some(target),
                created_at: time(record, "createdAt")?,
                updated_at: time(record, "updatedAt")?,
                ..Default::default()
            },
            replies,
            reply_id: None,
        })
    }

    /// The reply an id named, or the comment itself.
    fn or_reply(&self, reply_id: &Option<String>) -> Result<WireComment, Answer> {
        if reply_id.is_none() {
            return Ok(self.clone());
        }
        let reply = self.replies.iter().find(|reply| reply.reply_id == *reply_id);
        reply.cloned().ok_or_else(|| ConnectError::new(Code::NotFound, "reply not found").into())
    }

    fn encode(&self, codec: Codec) -> Bytes {
        let Comment { id, parent_id, target, .. } = self.message.clone();
        let head = Comment { id, parent_id, target, ..Default::default() };
        let Comment { created_at, updated_at, .. } = self.message;
        let times = Comment { created_at, updated_at, ..Default::default() };
        let Comment { author, text, is_ai, .. } = self.message.clone();
        let tail = Comment { author, text, is_ai, ..Default::default() };
        let mut out = Fields::new(codec).part(&head);
        if let Some(data) = &self.data {
            out = out.field(4, "data", || struct_bytes(data), || data.stringify());
        }
        out.part(&times).list(7, "replies", &self.replies).part(&tail).end()
    }
}

/// A non-empty string field of a record.
fn text(record: &JsJson, key: &str) -> Result<String, Answer> {
    record
        .get(key)
        .and_then(JsJson::as_units)
        .and_then(|units| String::from_utf16(units).ok())
        .filter(|text| !text.is_empty())
        .ok_or(Answer::Decline)
}

/// A time field: an ISO instant, or nothing.
fn time(record: &JsJson, key: &str) -> Result<Option<Timestamp>, Answer> {
    let Some(value) = record.get(key) else { return Ok(None) };
    let units = value.as_units().ok_or(Answer::Decline)?;
    let text = String::from_utf16(units).map_err(|_| Answer::Decline)?;
    // `Date.toISOString()`, the only form the store writes.
    if text.len() != "2026-01-01T00:00:00.000Z".len() || !text.ends_with('Z') {
        return Err(Answer::Decline);
    }
    text.parse().map(Some).map_err(|_| Answer::Decline)
}

/// A message written field by field, in field number order, in the request's
/// codec.
struct Fields {
    codec: Codec,
    out: Vec<u8>,
}

impl Fields {
    fn new(codec: Codec) -> Self {
        Fields { codec, out: Vec::new() }
    }

    /// One length-delimited field.
    fn field(
        mut self,
        number: u32,
        name: &str,
        proto: impl FnOnce() -> Vec<u8>,
        json: impl FnOnce() -> String,
    ) -> Self {
        match self.codec {
            Codec::Proto => put(&mut self.out, number, &proto()),
            Codec::Json => {
                self.comma();
                self.out.extend_from_slice(format!("\"{name}\":").as_bytes());
                self.out.extend_from_slice(json().as_bytes());
            }
        }
        self
    }

    fn comma(&mut self) {
        if !self.out.is_empty() {
            self.out.push(b',');
        }
    }

    /// The set fields of `part`.
    fn part(mut self, part: &Comment) -> Self {
        match self.codec {
            Codec::Proto => part.encode(&mut self.out).expect("a Vec grows"),
            Codec::Json => {
                let text = json::encode(part);
                let fields = &text[1..text.len() - 1];
                if !fields.is_empty() {
                    self.comma();
                    self.out.extend_from_slice(fields.as_bytes());
                }
            }
        }
        self
    }

    fn message(self, number: u32, name: &str, comment: &WireComment) -> Self {
        let bytes = comment.encode(self.codec);
        self.field(number, name, || bytes.to_vec(), || String::from_utf8_lossy(&bytes).into_owned())
    }

    fn list(mut self, number: u32, name: &str, comments: &[WireComment]) -> Self {
        if comments.is_empty() {
            return self;
        }
        let encoded: Vec<Bytes> = comments.iter().map(|c| c.encode(self.codec)).collect();
        if self.codec == Codec::Proto {
            encoded.iter().for_each(|bytes| put(&mut self.out, number, bytes));
            return self;
        }
        let items: Vec<_> = encoded.iter().map(|b| String::from_utf8_lossy(b)).collect();
        self.field(number, name, Vec::new, || format!("[{}]", items.join(",")))
    }

    fn end(self) -> Bytes {
        match self.codec {
            Codec::Proto => Bytes::from(self.out),
            Codec::Json => Bytes::from([b"{", &self.out[..], b"}"].concat()),
        }
    }
}

/// A length-delimited protobuf field.
fn put(out: &mut Vec<u8>, number: u32, bytes: &[u8]) {
    varint(out, u64::from(number << 3 | 2));
    varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

fn varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push(value as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

/// `google.protobuf.Struct` with the object's own key order.
fn struct_bytes(object: &JsJson) -> Vec<u8> {
    let mut out = Vec::new();
    if let JsJson::Obj(fields) = object {
        for (key, value) in fields {
            let mut entry = Vec::new();
            put(&mut entry, 1, String::from_utf16_lossy(key).as_bytes());
            put(&mut entry, 2, &value_bytes(value));
            put(&mut out, 1, &entry);
        }
    }
    out
}

/// `google.protobuf.Value`.
fn value_bytes(value: &JsJson) -> Vec<u8> {
    let mut out = Vec::new();
    match value {
        JsJson::Null => out.extend([1 << 3, 0]),
        JsJson::Num(n) => {
            out.push(2 << 3 | 1);
            out.extend(n.to_le_bytes());
        }
        JsJson::Str(units) => put(&mut out, 3, String::from_utf16_lossy(units).as_bytes()),
        JsJson::Bool(b) => out.extend([4 << 3, u8::from(*b)]),
        JsJson::Obj(_) => put(&mut out, 5, &struct_bytes(value)),
        JsJson::Arr(items) => {
            let mut list = Vec::new();
            items.iter().for_each(|item| put(&mut list, 1, &value_bytes(item)));
            put(&mut out, 6, &list);
        }
    }
    out
}
