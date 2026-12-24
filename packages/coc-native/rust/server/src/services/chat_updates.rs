//! The changes of `chat_service` that only write a chat's record: `UpdateChat`
//! for its title, marks (pinned, archived, unread, done) and folder, and
//! `UpdateMessage` for a message's marks. The rules are those of coc's
//! `server/processes/chat-updates.ts`; every write of one request is one
//! transaction.
//!
//! Node hears of a change after it is stored (`chat-changed` and
//! `message-marked`, `server/processes/front-chat-events.ts`): it updates the
//! open pages, the services that follow chats and a renamed queue task. Of a
//! change to the lists alone, only the open pages hear (`chat-list-changed`).
//!
//! With the task queues here too, `chat_edits` takes the other fields and a
//! message's text. Without them they are left to Node, whole request.

use std::sync::Arc;

use coc_api::v1::{
    Chat, ChatState, UpdateChatRequest, UpdateChatResponse, UpdateMessageRequest,
    UpdateMessageResponse,
};
use coc_native_core::chat_tools::thread_resolve::ThreadResolveRequests;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::llm_tools::close_auth_refusals;
use coc_native_core::processes::chat_rules;
use coc_native_core::ralph::json::Js;
use coc_native_core::repos::pr_review_state::date_parse;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::chat_layout::{ChatLayout, LayoutError};
use coc_native_core::store::process::{
    mark_seen, set_process_pinned, set_processes_archived, set_turn_archived, set_turn_pinned,
};
use coc_native_core::store::process_ops::{get_process_head_json, update_process_json};
use serde_json::json;

use super::chat_reads::{blocking, ChatReads};
use super::chat_service::{History, PAGE_SIZE};
use super::{failed, Answer, Code, ConnectError};
use crate::chat_messages::{pinned_at, turn_index, Chat as Messages, Read};
use crate::chats::Entry;
use crate::rpc::send_event;

pub(super) const CHAT_FIELDS: [&str; 6] = ["archived", "title", "pinned", "unread", "folder_id", "state"];
const MESSAGE_FIELDS: [&str; 2] = ["pinned", "archived"];

fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

fn no_chat(id: &str) -> Answer {
    ConnectError::new(Code::NotFound, format!("chat {id} not found")).into()
}

fn write_failed(error: SqliteError) -> Answer {
    failed("saving the chat", error)
}

/// What Node has to hear about a stored change.
#[derive(Clone, Copy)]
enum Change {
    Updated,
    Renamed,
}

impl ChatReads {
    pub async fn update(
        self: Arc<Self>,
        req: UpdateChatRequest,
    ) -> Result<UpdateChatResponse, Answer> {
        let paths = req.update_mask.unwrap_or_default().paths;
        let chat = req.chat.filter(|chat| !chat.id.is_empty());
        let chat = chat.ok_or_else(|| invalid("chat.id is required"))?;
        if !paths.iter().all(|path| CHAT_FIELDS.contains(&path.as_str())) {
            return Err(Answer::Decline);
        }
        if paths.is_empty() {
            return Err(invalid("can't update nothing"));
        }
        let has_state = paths.iter().any(|path| path == "state");
        if has_state && !matches!(chat.state(), ChatState::Done | ChatState::Idle) {
            return Err(invalid("state can only be set to DONE or IDLE"));
        }
        // Read before anything is written: what Rust leaves to Node must be left
        // before the change, or it would be made twice.
        let light = self.light(chat.id.clone()).await?.ok_or(Answer::Decline)?;
        let (mut known, live) = (light.chat, light.live);
        if paths.iter().any(|path| path == "folder_id") {
            known.folder_id = chat.folder_id.clone();
        }
        let store = self.store()?;
        let id = chat.id.clone();
        let (store, change) = blocking(move || {
            let write = || write_chat(&store.database, &chat, &paths);
            let change = store.database.transaction_with(write).map_err(write_failed)??;
            Ok((store, change))
        })
        .await?;
        let change = match change {
            Some(Change::Updated) => "updated",
            Some(Change::Renamed) => "renamed",
            None => "",
        };
        if change.is_empty() {
            send_event(&self.node, "chat-list-changed", &json!({})).await;
        } else {
            let body = json!({ "chatId": id, "change": change });
            send_event(&self.node, "chat-changed", &body).await;
        }
        let chat = blocking(move || {
            let history = History::read(&store.database, &id, "", PAGE_SIZE, None)?;
            let mut history = history.ok_or(Answer::Decline)?;
            history.with_live(live.as_ref());
            store.light_chat(&history, known)
        });
        let chat = chat.await;
        let chat = chat.map_err(|answer| match answer {
            Answer::Decline => failed("reading the changed chat", "it can't be read any more"),
            answer => answer,
        })?;
        Ok(UpdateChatResponse { chat: Some(chat) })
    }

    pub async fn update_message(
        self: Arc<Self>,
        req: UpdateMessageRequest,
    ) -> Result<UpdateMessageResponse, Answer> {
        let wanted = req.message.unwrap_or_default();
        let index = message_turn(&wanted.id).filter(|_| !wanted.chat_id.is_empty());
        let index = index.ok_or_else(|| invalid("message.chat_id and message.id are required"))?;
        let paths = req.update_mask.unwrap_or_default().paths;
        if paths.is_empty() {
            return Err(invalid("update_mask is required"));
        }
        // The text runs a turn.
        let known = |path: &String| path == "text" || MESSAGE_FIELDS.contains(&path.as_str());
        let unknown: Vec<&str> = paths.iter().filter(|p| !known(p)).map(String::as_str).collect();
        if !unknown.is_empty() {
            return Err(invalid(format!("can't update {}", unknown.join(", "))));
        }
        if paths.iter().any(|path| path == "text") {
            return Err(Answer::Decline);
        }
        let store = self.store()?;
        let chat_id = wanted.chat_id.clone();
        let at = iso_from_millis(now_millis());
        let now = at.clone();
        let (message, marks) = blocking(move || {
            let database = &store.database;
            let write = || {
                let before = i64::from(index) + 1;
                let history = History::read(database, &wanted.chat_id, "", 1, Some(before))?;
                let history = history.ok_or_else(|| no_chat(&wanted.chat_id))?;
                let mut turn = None;
                for candidate in &history.turns {
                    if turn_index(candidate)? == index {
                        turn = Some(candidate);
                    }
                }
                let turn = turn.ok_or_else(|| {
                    let message = format!("message {} not found", wanted.id);
                    ConnectError::new(Code::NotFound, message)
                })?;
                let mut message =
                    Messages::of(&wanted.chat_id, &Js::Null)?.turn_message(turn, None)?;
                message.pinned_at = pinned_at(turn)?;
                message.archived = turn.get("archived") == Some(&Js::Bool(true));
                let mut marks = Vec::new();
                if paths.iter().any(|path| path == "pinned") {
                    let stamp = wanted.pinned.then_some(now.as_str());
                    set_turn_pinned(database, &wanted.chat_id, index.into(), stamp)
                        .map_err(write_failed)?;
                    message.pinned_at = stamp
                        .map(|_| pinned_at(&Js::obj(vec![("pinnedAt", Js::str(now.as_str()))])))
                        .transpose()?
                        .flatten();
                    marks.push(if wanted.pinned { "pinned" } else { "unpinned" });
                }
                if paths.iter().any(|path| path == "archived") {
                    set_turn_archived(database, &wanted.chat_id, index.into(), wanted.archived)
                        .map_err(write_failed)?;
                    message.archived = wanted.archived;
                    marks.push(if wanted.archived { "archived" } else { "unarchived" });
                }
                message.pinned = message.pinned_at.is_some();
                Ok((message, marks))
            };
            database.transaction_with(write).map_err(write_failed)?
        })
        .await?;
        for mark in marks {
            let turn = index.to_string();
            let body = json!({ "chatId": chat_id, "turnIndex": turn, "mark": mark, "at": at });
            send_event(&self.node, "message-marked", &body).await;
        }
        Ok(UpdateMessageResponse { message: Some(message), ..Default::default() })
    }
}

/// The turn a message id (`t12`, `t12.3`) names.
pub(super) fn message_turn(id: &str) -> Option<i32> {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let id = id.strip_prefix('t')?;
    let (turn, part) = id.split_once('.').unwrap_or((id, "0"));
    (digits(turn) && digits(part)).then(|| turn.parse().ok()).flatten()
}

fn head(database: &Database, id: &str) -> Read<Js> {
    let head = get_process_head_json(database, id, true)
        .map_err(|error| failed("reading the chat", error))?;
    let head = head.ok_or_else(|| no_chat(id))?;
    Js::parse(&head).ok_or_else(|| failed("reading the chat", "not JSON"))
}

pub(super) fn save(database: &Database, id: &str, updates: Js) -> Read<()> {
    let keys: Vec<String> = updates.js_entries().into_iter().map(|(key, _)| key.clone()).collect();
    let updates = updates.stringify().unwrap_or_default();
    update_process_json(database, id, &updates, &keys).map_err(write_failed)?;
    Ok(())
}

/// Write the fields `paths` names; answers what Node has to hear of the chat.
/// A pin, a folder and a return from the archive only change the lists.
fn write_chat(database: &Database, chat: &Chat, paths: &[String]) -> Read<Option<Change>> {
    let has = |path: &str| paths.iter().any(|p| p == path);
    let id = &chat.id;
    let record = head(database, id)?;
    let now = iso_from_millis(now_millis());
    let archive = |archived| {
        set_processes_archived(database, std::slice::from_ref(id), archived).map_err(write_failed)
    };
    let mut change = None;
    if has("archived") {
        archive(chat.archived)?;
        change = chat.archived.then_some(Change::Updated);
    }
    if has("title") {
        save(database, id, title_patch(&chat.title)?)?;
        change = Some(Change::Renamed);
    }
    if has("pinned") {
        set_process_pinned(database, id, chat.pinned.then_some(&now)).map_err(write_failed)?;
        // A pinned chat should always be visible.
        if chat.pinned {
            archive(false)?;
        }
    }
    if has("unread") {
        let ended = match record.get("endTime") {
            Some(Js::Str(ended)) => date_parse(ended),
            _ => f64::NAN,
        };
        let seen = if ended.is_nan() { now.clone() } else { iso_from_millis(ended as i64) };
        let seen = (!chat.unread).then_some(seen);
        mark_seen(database, &[(id.clone(), seen)]).map_err(write_failed)?;
        change = change.or(Some(Change::Updated));
    }
    if has("folder_id") {
        file(database, Entry::whole(&record)?.workspace, chat, &now)?;
    }
    if has("state") {
        resolve(database, &record, chat, &now)?;
        change = change.or(Some(Change::Updated));
    }
    Ok(change)
}

/// The stored title, or the refusal of one that is too long.
fn title_patch(title: &str) -> Read<Js> {
    let patch = Js::obj(vec![
        ("op", Js::str("chatPatch")),
        ("patch", Js::obj(vec![("customTitle", Js::str(title))])),
    ]);
    let updates = chat_rules::run(&patch).map_err(|error| failed("checking the title", error))?;
    match updates.get("error").map(|error| error.prop("message")) {
        Some(Js::Str(message)) => Err(invalid(message)),
        Some(_) => Err(failed("checking the title", "a refusal without a message")),
        None => Ok(updates),
    }
}

/// File the chat in a folder of its workspace; no folder takes it out.
fn file(database: &Database, workspace: &str, chat: &Chat, now: &str) -> Read<()> {
    let folder = Some(chat.folder_id.as_str()).filter(|folder| !folder.is_empty());
    ChatLayout::new(database.clone())
        .and_then(|layout| layout.file_chat(workspace, &chat.id, folder, now))
        .map_err(|error| match error {
            LayoutError::Invalid(message) => invalid(message),
            LayoutError::NotFound(message) => ConnectError::new(Code::NotFound, message).into(),
            LayoutError::Database(error) => write_failed(error),
        })
}

/// Mark the chat done or open again. A turn after `now` shows it in its live
/// state again.
fn resolve(database: &Database, record: &Js, chat: &Chat, now: &str) -> Read<()> {
    let resolved = chat.state() == ChatState::Done;
    let mark = Js::obj(vec![("resolved", Js::Bool(resolved)), ("at", Js::str(now))]);
    let mut metadata = Js::Obj(record.prop("metadata").spread_entries());
    metadata.set("threadResolution", mark);
    let mut updates = vec![("metadata", metadata)];
    // A thread's own request to be resolved is settled either way.
    let requests = ThreadResolveRequests::new(database.clone()).map_err(write_failed)?;
    requests.cancel(&chat.id).map_err(write_failed)?;
    // The user has seen that the Git host refused a push.
    if resolved {
        if let Js::Arr(mut decisions) = record.prop("decisions") {
            if close_auth_refusals(&mut decisions, now) {
                updates.push(("decisions", Js::Arr(decisions)));
            }
        }
    }
    save(database, &chat.id, Js::obj(updates))
}

#[cfg(test)]
mod tests {
    use super::message_turn;

    #[test]
    fn a_message_id_names_its_turn() {
        assert_eq!(message_turn("t12"), Some(12));
        assert_eq!(message_turn("t12.3"), Some(12));
        for id in ["", "t", "12", "t1.", "t.1", "t1.2.3", "t-1", "t+1", "t1x"] {
            assert_eq!(message_turn(id), None, "{id}");
        }
    }
}
