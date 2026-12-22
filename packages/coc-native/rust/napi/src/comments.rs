//! N-API binding for coc's comment logic (`core::comments`).
//!
//! Values cross as JSON text: the wrapper sends `JSON.stringify` of what the
//! caller passed and `JSON.parse`s what comes back. Client errors come back
//! as `{ error, status }` values; store failures throw with the message
//! Node's `fs` would have thrown.

use coc_native_core::comments::items::{self, PathFlavour};
use coc_native_core::comments::ops::{self, Mutation};
use coc_native_core::comments::page;
use coc_native_core::comments::page_store::{attachment_json, PageCommentStore, Refusal};
use coc_native_core::comments::JsJson;
use coc_native_core::storage_snapshot::json::ObjectBuilder;
use napi::bindgen_prelude::Buffer;
use napi::{Error, Result};
use napi_derive::napi;

use crate::comment_resolution::{napi_item, ResolveCommentItem};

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

fn refusal_json(r: &Refusal) -> String {
    error_json(r.status, r.message)
}

fn text_of(v: &JsJson, key: &str) -> String {
    v.get(key).map(JsJson::to_js_string).unwrap_or_default()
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
    let m = parse(&mutation_json)?;
    let reply_id = text_of(&m, "replyId");
    let mutation = match text_of(&m, "op").as_str() {
        "update" => Mutation::Update { updates: m.get("updates").cloned().unwrap_or(JsJson::Null) },
        "delete" => Mutation::Delete,
        "addReply" => {
            Mutation::AddReply { reply_id, body: m.get("body").cloned().unwrap_or(JsJson::Null) }
        }
        "updateReply" => Mutation::UpdateReply { reply_id, text: m.get("text").cloned() },
        "deleteReply" => Mutation::DeleteReply { reply_id },
        "aiReply" => Mutation::AiReply { reply_id, text: text_of(&m, "text") },
        other => return Err(Error::from_reason(format!("comments: unknown mutation {other}"))),
    };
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

/// A chat's comment file as text; `null` when there is none.
#[napi]
pub fn page_comments_read_text(
    data_dir: String,
    ws_id: String,
    process_id: String,
) -> Result<Option<String>> {
    PageCommentStore::new(&data_dir).read_text(&ws_id, &process_id).map_err(store_error)
}

/// Replace a chat's comments (`current` is what `next` was made from);
/// screenshots of comments that are gone are removed.
#[napi]
pub fn page_comments_write_json(
    data_dir: String,
    ws_id: String,
    process_id: String,
    current_json: String,
    next_json: String,
) -> Result<()> {
    PageCommentStore::new(&data_dir)
        .write(&ws_id, &process_id, &list(&current_json)?, &list(&next_json)?)
        .map_err(store_error)
}

#[napi]
pub fn page_comments_write_image(
    data_dir: String,
    ws_id: String,
    process_id: String,
    comment_id: String,
    png: Buffer,
) -> Result<()> {
    PageCommentStore::new(&data_dir)
        .write_image(&ws_id, &process_id, &comment_id, &png)
        .map_err(store_error)
}

/// A comment's screenshot as a PNG data URL; `null` when there is none.
#[napi]
pub fn page_comments_read_image_json(
    data_dir: String,
    ws_id: String,
    process_id: String,
    comment_json: String,
) -> Result<Option<String>> {
    Ok(PageCommentStore::new(&data_dir).read_image(&ws_id, &process_id, &parse(&comment_json)?))
}

/// The chat was deleted: its comment file and screenshots go.
#[napi]
pub fn page_comments_delete_chat(
    data_dir: String,
    ws_id: String,
    process_id: String,
) -> Result<()> {
    PageCommentStore::new(&data_dir).delete_chat(&ws_id, &process_id).map_err(store_error)
}

/// Create a page comment from a request body: `{ comment, key }` or
/// `{ error, status }`.
#[napi]
pub fn page_comments_create_json(
    data_dir: String,
    ws_id: String,
    process_id: Option<String>,
    body_json: String,
    id: String,
    now: String,
) -> Result<String> {
    let created = PageCommentStore::new(&data_dir)
        .create(&ws_id, process_id.as_deref(), &parse(&body_json)?, &id, &now)
        .map_err(store_error)?;
    Ok(match created {
        Ok(comment) => ObjectBuilder::new()
            .set("comment", Some(comment))
            .set("key", process_id.map(|k| JsJson::string(&k)))
            .build()
            .stringify(),
        Err(r) => refusal_json(&r),
    })
}

/// The open comments to send: `{ content, attachments, sent, count }` or
/// `{ error, status }`. `comment_ids_json` is `null` for every open comment.
#[napi]
pub fn page_comments_prepare_send_json(
    data_dir: String,
    ws_id: String,
    process_id: String,
    comment_ids_json: Option<String>,
) -> Result<String> {
    let ids = comment_ids_json.as_deref().map(parse).transpose()?;
    let ids = match &ids {
        None => None,
        Some(JsJson::Arr(items)) => Some(items.as_slice()),
        Some(_) => return Ok(error_json(400, "commentIds must be a list")),
    };
    let prepared = PageCommentStore::new(&data_dir)
        .prepare_send(&ws_id, &process_id, ids)
        .map_err(store_error)?;
    Ok(match prepared {
        Err(r) => refusal_json(&r),
        Ok(p) => {
            let count = p.sent.len();
            let sent = p
                .sent
                .into_iter()
                .map(|(id, updated)| {
                    ObjectBuilder::new()
                        .set("id", Some(JsJson::string(&id)))
                        .set("updatedAt", Some(updated))
                        .build()
                })
                .collect();
            ObjectBuilder::new()
                .set("content", Some(JsJson::string(&p.content)))
                .set(
                    "attachments",
                    Some(JsJson::Arr(
                        p.attachments.iter().map(|(n, url)| attachment_json(n, url)).collect(),
                    )),
                )
                .set("sent", Some(JsJson::Arr(sent)))
                .set("count", Some(JsJson::Num(count as f64)))
                .build()
                .stringify()
        }
    })
}

/// Mark sent comments `sent` unless they changed since `prepare`.
#[napi]
pub fn page_comments_mark_sent_json(
    data_dir: String,
    ws_id: String,
    process_id: String,
    sent_json: String,
    now: String,
) -> Result<()> {
    let sent: Vec<(String, JsJson)> = list(&sent_json)?
        .iter()
        .map(|s| (text_of(s, "id"), s.get("updatedAt").cloned().unwrap_or(JsJson::Null)))
        .collect();
    PageCommentStore::new(&data_dir)
        .mark_sent(&ws_id, &process_id, &sent, &now)
        .map_err(store_error)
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
