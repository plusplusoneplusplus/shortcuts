//! Comments as `comment_service` names, reads and answers them: the ids of
//! coc-api's `comment-ids.ts`, and a stored record as a `Comment` message.
//!
//! Answers are encoded here rather than through prost: a comment's `data` is
//! its record in stored key order, which `prost_types::Struct` would sort.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use bytes::Bytes;
use coc_api::json::{Kind as ValueKind, Struct};
use coc_api::v1::{Comment, CommentTarget};
use coc_api::Message;
use coc_native_core::canvas::ids::is_valid_canvas_id;
use coc_native_core::comments::page::is_valid_process_id;
use coc_native_core::comments::stored::{is_valid_diff_storage_key, is_valid_workspace_id};
use coc_native_core::comments::JsJson;
use coc_native_core::schedules::js_trim;
use coc_native_core::storage_snapshot::json::{utf16, ObjectBuilder};
use prost_types::Timestamp;

use super::{Answer, Code, Codec, ConnectError};
use crate::json;

/// Fields of a comment's record that are not part of `Comment.data`.
pub const OWN_FIELDS: [&str; 4] = ["id", "createdAt", "updatedAt", "replies"];

pub fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

/// The param that names a note's root.
const ROOT: &str = "root";

/// A kind of comment answered here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Page,
    File,
    Diff,
    Note,
    Artifact,
}

impl Kind {
    const ALL: [Kind; 5] = [Kind::File, Kind::Diff, Kind::Note, Kind::Artifact, Kind::Page];

    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Page => "page",
            Kind::File => "file",
            Kind::Diff => "diff",
            Kind::Note => "note",
            Kind::Artifact => "artifact",
        }
    }

    fn of(kind: &str) -> Option<Kind> {
        Kind::ALL.into_iter().find(|known| known.as_str() == kind)
    }

    fn is_valid_key(self, key: &str) -> bool {
        match self {
            Kind::Page => is_valid_process_id(key),
            Kind::File | Kind::Note => !key.is_empty(),
            Kind::Diff => is_valid_diff_storage_key(key),
            Kind::Artifact => is_valid_canvas_id(key),
        }
    }
}

/// `target` of a request.
pub struct Target {
    pub ws: String,
    pub kind: Kind,
    pub key: Option<String>,
    /// What narrows a list of diff comments, or a note's `root`; the other
    /// kinds have none.
    params: std::collections::HashMap<String, String>,
}

impl Target {
    pub fn of(target: Option<CommentTarget>) -> Result<Target, Answer> {
        let target = target.unwrap_or_default();
        let ws = if target.repo_id.is_empty() { target.project_id } else { target.repo_id };
        if ws.is_empty() {
            return Err(invalid("target.repo_id or target.project_id is required"));
        }
        if target.kind.is_empty() {
            return Err(invalid("target.kind is required"));
        }
        let kind = kind_in(&ws, &target.kind)?;
        // Node puts params that a kind does not know in the ids.
        let known = |name: &String| kind == Kind::Diff || (kind == Kind::Note && name == ROOT);
        if !target.params.keys().all(known) {
            return Err(Answer::Decline);
        }
        let key = Some(target.key).filter(|key| !key.is_empty());
        Ok(Target { ws, kind, key, params: target.params.into_iter().collect() })
    }

    /// `resolveTarget`'s checks.
    pub fn check(&self) -> Result<(), Answer> {
        check(&self.ws, self.kind, self.key.as_deref())
    }

    /// The target of a kind that needs a key.
    pub fn place(&self) -> Result<Place, Answer> {
        let key = self.key.clone();
        Ok(self.at(key.ok_or_else(|| invalid("Missing required query parameter: key"))?))
    }

    /// The target with `key`.
    pub fn at(&self, key: String) -> Place {
        let root = if self.kind == Kind::Note { self.param(ROOT) } else { None };
        Place { ws: self.ws.clone(), kind: self.kind, key, root }
    }

    pub fn param(&self, name: &str) -> Option<String> {
        self.params.get(name).cloned()
    }

    /// A comma-separated param.
    pub fn list_param(&self, name: &str) -> Vec<String> {
        let values = self.params.get(name).map_or("", String::as_str).split(',');
        values.map(js_trim).filter(|value| !value.is_empty()).map(str::to_owned).collect()
    }
}

/// The kind that a request in workspace `ws` names.
fn kind_in(ws: &str, name: &str) -> Result<Kind, Answer> {
    if !is_valid_workspace_id(ws) {
        return Err(invalid("Invalid workspace ID"));
    }
    Kind::of(name).ok_or_else(|| {
        let kinds = Kind::ALL.map(Kind::as_str).join(", ");
        invalid(format!("Invalid or missing kind (expected {kinds})"))
    })
}

pub fn check(ws: &str, kind: Kind, key: Option<&str>) -> Result<(), Answer> {
    if !is_valid_workspace_id(ws) {
        return Err(invalid("Invalid workspace ID"));
    }
    if key.is_some_and(|key| !kind.is_valid_key(key)) {
        return Err(invalid("Invalid key"));
    }
    Ok(())
}

/// Where one target's comments are.
#[derive(Clone, Debug)]
pub struct Place {
    pub ws: String,
    pub kind: Kind,
    pub key: String,
    /// The notes root a note is in, when the request named one.
    pub root: Option<String>,
}

/// The comment, and maybe its reply, an id names.
#[derive(Clone, Debug)]
pub struct Named {
    pub place: Place,
    pub comment_id: String,
    pub reply_id: Option<String>,
}

impl Named {
    /// An id is the base64url of `[ws, kind, key, params, commentId, replyId?]`.
    pub fn of(id: &str) -> Result<Named, Answer> {
        let not_an_id = || invalid(format!("not a comment id: {id}"));
        let parts: Vec<serde_json::Value> = URL_SAFE_NO_PAD
            .decode(id)
            .ok()
            .and_then(|json| serde_json::from_slice(&json).ok())
            .ok_or_else(not_an_id)?;
        let text = |i: usize| parts.get(i).and_then(|part| part.as_str());
        let filled = |i: usize| text(i).filter(|text| !text.is_empty()).ok_or_else(not_an_id);
        let (ws, kind, comment_id) = (filled(0)?, filled(1)?, filled(4)?);
        let key = text(2).ok_or_else(not_an_id)?;
        let params = parts.get(3).and_then(|part| part.as_object()).ok_or_else(not_an_id)?;
        let reply_id = parts.get(5).map(|_| filled(5)).transpose()?;
        let kind = kind_in(ws, kind)?;
        let root = params.get(ROOT).and_then(|root| root.as_str());
        // Node puts params that a kind does not know in the ids.
        if params.len() != usize::from(root.is_some()) || (root.is_some() && kind != Kind::Note) {
            return Err(Answer::Decline);
        }
        let (ws, key, root) = (ws.to_owned(), key.to_owned(), root.map(str::to_owned));
        Ok(Named {
            place: Place { ws, kind, key, root },
            comment_id: comment_id.to_owned(),
            reply_id: reply_id.map(str::to_owned),
        })
    }

    pub fn check(&self) -> Result<(), Answer> {
        check(&self.place.ws, self.place.kind, Some(&self.place.key))
    }
}

/// A request's `data` as JSON.
pub fn struct_json(data: Struct) -> JsJson {
    fn json(value: coc_api::json::Value) -> JsJson {
        match value.kind {
            None | Some(ValueKind::Null(_)) => JsJson::Null,
            Some(ValueKind::Bool(b)) => JsJson::Bool(b),
            Some(ValueKind::Number(n)) => JsJson::Num(n),
            Some(ValueKind::Text(text)) => JsJson::string(&text),
            Some(ValueKind::Struct(fields)) => struct_json(fields),
            Some(ValueKind::List(list)) => JsJson::Arr(list.values.into_iter().map(json).collect()),
        }
    }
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
pub struct WireComment {
    place: Place,
    message: Comment,
    data: Option<JsJson>,
    replies: Vec<WireComment>,
    reply_id: Option<String>,
}

impl WireComment {
    /// Declines a record Node's `String(...)` and `new Date(...)` would read
    /// in ways of their own; the store writes none.
    pub fn of(place: &Place, record: &JsJson) -> Result<WireComment, Answer> {
        let JsJson::Obj(fields) = record else { return Err(Answer::Decline) };
        let comment_id = text(record, "id")?;
        let Place { ws, kind, key, root } = place;
        let project = ws.starts_with("group-");
        let target = CommentTarget {
            repo_id: if project { String::new() } else { ws.clone() },
            project_id: if project { ws.clone() } else { String::new() },
            kind: kind.as_str().to_owned(),
            key: key.clone(),
            params: root.iter().map(|root| (ROOT.to_owned(), root.clone())).collect(),
        };
        let id_of = |reply_id: Option<&str>| {
            let mut parts = vec![ws.as_str(), kind.as_str(), key.as_str(), "", &comment_id];
            parts.extend(reply_id);
            let parts = parts.iter().enumerate().map(|(i, part)| match i {
                3 => ObjectBuilder::new().set(ROOT, root.as_deref().map(JsJson::string)).build(),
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
                    place: place.clone(),
                    message: Comment {
                        id: id_of(Some(&reply_id)),
                        parent_id: id.clone(),
                        target: Some(target.clone()),
                        author: string(reply, "author")?,
                        text: string(reply, "text")?,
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
            place: place.clone(),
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

    pub fn place(&self) -> &Place {
        &self.place
    }

    /// The reply an id named, or the comment itself.
    pub fn or_reply(&self, reply_id: &Option<String>) -> Result<WireComment, Answer> {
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

/// A string field of a record, empty when there is none.
fn string(record: &JsJson, key: &str) -> Result<String, Answer> {
    match record.get(key) {
        None | Some(JsJson::Null) => Ok(String::new()),
        Some(value) => value
            .as_units()
            .and_then(|units| String::from_utf16(units).ok())
            .ok_or(Answer::Decline),
    }
}

/// A non-empty string field of a record.
fn text(record: &JsJson, key: &str) -> Result<String, Answer> {
    Some(string(record, key)?).filter(|text| !text.is_empty()).ok_or(Answer::Decline)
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
pub struct Fields {
    codec: Codec,
    out: Vec<u8>,
}

impl Fields {
    pub fn new(codec: Codec) -> Self {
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

    pub fn message(self, number: u32, name: &str, comment: &WireComment) -> Self {
        let bytes = comment.encode(self.codec);
        self.field(number, name, || bytes.to_vec(), || String::from_utf8_lossy(&bytes).into_owned())
    }

    pub fn list(mut self, number: u32, name: &str, comments: &[WireComment]) -> Self {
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

    /// A `google.protobuf.Struct` field.
    pub fn object(self, number: u32, name: &str, object: &JsJson) -> Self {
        self.field(number, name, || struct_bytes(object), || object.stringify())
    }

    /// A string field; an empty one is not set.
    pub fn text(self, number: u32, name: &str, text: &str) -> Self {
        if text.is_empty() {
            return self;
        }
        self.field(number, name, || text.into(), || JsJson::string(text).stringify())
    }

    /// The `map<string, int64>` of a counts object.
    pub fn counts(mut self, number: u32, name: &str, counts: &JsJson) -> Self {
        let JsJson::Obj(counts) = counts else { return self };
        if counts.is_empty() {
            return self;
        }
        let count = |value: &JsJson| if let JsJson::Num(n) = value { *n as u64 } else { 0 };
        if self.codec == Codec::Proto {
            for (key, value) in counts {
                let mut entry = Vec::new();
                put(&mut entry, 1, String::from_utf16_lossy(key).as_bytes());
                varint(&mut entry, 2 << 3);
                varint(&mut entry, count(value));
                put(&mut self.out, number, &entry);
            }
            return self;
        }
        let texts = counts.iter().map(|(k, v)| (k.clone(), JsJson::string(&count(v).to_string())));
        let texts = JsJson::Obj(texts.collect());
        self.field(number, name, Vec::new, || texts.stringify())
    }

    pub fn end(self) -> Bytes {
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
