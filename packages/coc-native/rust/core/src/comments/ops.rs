//! The comment edits every kind shares (coc's `createCommentOps` bodies), as
//! operations on one target's comment list. The caller reads the list, runs
//! [`mutate`] and writes the result back (under the kind's lock when it has
//! one).

use super::{is_str, s, str_of, trim_units, JsJson};
use crate::storage_snapshot::json::utf16;

/// Fields an update may not change.
const IMMUTABLE_FIELDS: [&str; 3] = ["id", "createdAt", "replies"];

/// One edit of one comment.
#[derive(Clone, Debug)]
pub enum Mutation {
    /// Merge `updates` (every field but `id`, `createdAt`, `replies`).
    Update { updates: JsJson },
    /// Remove the comment (every comment with that id).
    Delete,
    /// Add a reply built from a request body (`text`, `author`, `isAI`).
    AddReply { reply_id: String, body: JsJson },
    /// Change a reply's text.
    UpdateReply { reply_id: String, text: Option<JsJson> },
    /// Remove a reply.
    DeleteReply { reply_id: String },
    /// Store an Ask AI answer as `aiResponse` and an AI reply.
    AiReply { reply_id: String, text: String },
}

impl Mutation {
    /// An edit as callers spell it: `{ op: 'update', updates } | { op: 'delete' }
    /// | { op: 'addReply', replyId, body } | { op: 'updateReply', replyId, text }
    /// | { op: 'deleteReply', replyId } | { op: 'aiReply', replyId, text }`.
    pub fn from_json(value: &JsJson) -> Result<Mutation, String> {
        let text = |key: &str| value.get(key).map(JsJson::to_js_string).unwrap_or_default();
        let field = |key: &str| value.get(key).cloned().unwrap_or(JsJson::Null);
        let reply_id = text("replyId");
        Ok(match text("op").as_str() {
            "update" => Mutation::Update { updates: field("updates") },
            "delete" => Mutation::Delete,
            "addReply" => Mutation::AddReply { reply_id, body: field("body") },
            "updateReply" => Mutation::UpdateReply { reply_id, text: value.get("text").cloned() },
            "deleteReply" => Mutation::DeleteReply { reply_id },
            "aiReply" => Mutation::AiReply { reply_id, text: text("text") },
            other => return Err(format!("comments: unknown mutation {other}")),
        })
    }
}

/// A failed edit: the HTTP-style status and message CommentService answers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MutationError {
    pub status: u16,
    pub message: &'static str,
}

/// An applied edit: the whole new list, and for anything but a delete the
/// edited comment and its index (`reply` for reply edits).
#[derive(Clone, Debug)]
pub struct Mutated {
    pub comments: Vec<JsJson>,
    pub index: Option<usize>,
    pub comment: Option<JsJson>,
    pub reply: Option<JsJson>,
}

const fn fail(status: u16, message: &'static str) -> MutationError {
    MutationError { status, message }
}

/// `!text || typeof text !== 'string' || !text.trim()` refuses it.
fn require_text(text: Option<&JsJson>) -> Result<Vec<u16>, MutationError> {
    match str_of(text) {
        Some(units) if !trim_units(units).is_empty() => Ok(units.to_vec()),
        _ => Err(fail(400, "Missing required field: text")),
    }
}

/// The fields an update may change: the body minus the fixed ones.
pub fn update_fields(body: &JsJson) -> JsJson {
    match body {
        JsJson::Obj(entries) => JsJson::Obj(
            entries
                .iter()
                .filter(|(k, _)| {
                    !IMMUTABLE_FIELDS.iter().any(|f| k.iter().copied().eq(f.encode_utf16()))
                })
                .cloned()
                .collect(),
        ),
        _ => JsJson::Obj(Vec::new()),
    }
}

fn replies_of(comment: &JsJson) -> Vec<JsJson> {
    match comment.get("replies") {
        Some(JsJson::Arr(items)) => items.clone(),
        _ => Vec::new(),
    }
}

fn with(mut comment: JsJson, fields: Vec<(&str, JsJson)>) -> JsJson {
    for (key, value) in fields {
        comment.assign(&utf16(key), value);
    }
    comment
}

/// Apply `mutation` to the comment `comment_id` in `comments`, at `now`.
///
/// `Comment not found` and `Reply not found` are 404; a reply without text
/// is 400 before the comment is looked up, as `requireText` ran first.
pub fn mutate(
    comments: &[JsJson],
    comment_id: &str,
    mutation: &Mutation,
    now: &str,
) -> Result<Mutated, MutationError> {
    let checked_text = match mutation {
        Mutation::AddReply { body, .. } => Some(require_text(body.get("text"))?),
        Mutation::UpdateReply { text, .. } => Some(require_text(text.as_ref())?),
        _ => None,
    };
    let matches = |c: &JsJson| is_str(c.get("id"), comment_id);
    if let Mutation::Delete = mutation {
        let remaining: Vec<JsJson> = comments.iter().filter(|c| !matches(c)).cloned().collect();
        if remaining.len() == comments.len() {
            return Err(fail(404, "Comment not found"));
        }
        return Ok(Mutated { comments: remaining, index: None, comment: None, reply: None });
    }
    let index = comments.iter().position(matches).ok_or(fail(404, "Comment not found"))?;
    let current = comments[index].clone();
    let now_value = s(now);
    let (comment, reply) = match mutation {
        Mutation::Delete => unreachable!("handled above"),
        Mutation::Update { updates } => {
            let mut next = current;
            if let JsJson::Obj(entries) = update_fields(updates) {
                for (key, value) in entries {
                    next.assign(&key, value);
                }
            }
            (with(next, vec![("updatedAt", now_value)]), None)
        }
        Mutation::AddReply { reply_id, body } => {
            let author = body
                .get("author")
                .filter(|a| a.truthy())
                .cloned()
                .unwrap_or_else(|| s("Anonymous"));
            let mut reply = JsJson::Obj(vec![
                (utf16("id"), s(reply_id)),
                (utf16("author"), author),
                (utf16("text"), JsJson::Str(checked_text.unwrap_or_default())),
                (utf16("createdAt"), now_value.clone()),
            ]);
            if body.get("isAI").is_some_and(JsJson::truthy) {
                reply.assign(&utf16("isAI"), JsJson::Bool(true));
            }
            let mut replies = replies_of(&current);
            replies.push(reply.clone());
            (
                with(current, vec![("replies", JsJson::Arr(replies)), ("updatedAt", now_value)]),
                Some(reply),
            )
        }
        Mutation::AiReply { reply_id, text } => {
            let reply = JsJson::Obj(vec![
                (utf16("id"), s(reply_id)),
                (utf16("author"), s("AI")),
                (utf16("text"), s(text)),
                (utf16("createdAt"), now_value.clone()),
                (utf16("isAI"), JsJson::Bool(true)),
            ]);
            let mut replies = replies_of(&current);
            replies.push(reply.clone());
            let fields = vec![
                ("aiResponse", s(text)),
                ("replies", JsJson::Arr(replies)),
                ("updatedAt", now_value),
            ];
            (with(current, fields), Some(reply))
        }
        Mutation::UpdateReply { reply_id, .. } => {
            let replies = replies_of(&current);
            let r = replies
                .iter()
                .position(|x| is_str(x.get("id"), reply_id))
                .ok_or(fail(404, "Reply not found"))?;
            let reply = with(
                replies[r].clone(),
                vec![
                    ("text", JsJson::Str(checked_text.unwrap_or_default())),
                    ("updatedAt", now_value.clone()),
                ],
            );
            let mapped: Vec<JsJson> = replies
                .iter()
                .enumerate()
                .map(|(j, x)| if j == r { reply.clone() } else { x.clone() })
                .collect();
            (
                with(current, vec![("replies", JsJson::Arr(mapped)), ("updatedAt", now_value)]),
                Some(reply),
            )
        }
        Mutation::DeleteReply { reply_id } => {
            let replies = replies_of(&current);
            if !replies.iter().any(|x| is_str(x.get("id"), reply_id)) {
                return Err(fail(404, "Reply not found"));
            }
            let kept: Vec<JsJson> =
                replies.into_iter().filter(|x| !is_str(x.get("id"), reply_id)).collect();
            (with(current, vec![("replies", JsJson::Arr(kept)), ("updatedAt", now_value)]), None)
        }
    };
    let mut next = comments.to_vec();
    next[index] = comment.clone();
    Ok(Mutated { comments: next, index: Some(index), comment: Some(comment), reply })
}
