//! `ForkChat`, `DeleteMessage`, `UpdateMessage` of a message's text and every
//! field of `UpdateChat` that `chat_updates` and `chat_queue` do not write
//! alone, for `chat_queue`. The rules are those of coc's
//! `server/rpc/chat-service.ts`; Node does what changes a chat (`chat-act`,
//! see `chat_acts`).

use std::sync::Arc;

use coc_api::v1::{
    part::Kind, Chat, ChatState, DeleteMessageRequest, DeleteMessageResponse, ForkChatRequest,
    ForkChatResponse, SendMessageRequest, UpdateChatRequest, UpdateChatResponse,
    UpdateMessageRequest, UpdateMessageResponse,
};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::shared_chat::{attached_file_blocks, strip_attached_file_blocks};
use serde::Deserialize;
use serde_json::{json, Value};

use super::chat_acts::invalid;
use super::chat_queue::{refuse, ChatQueue, QUEUE_FIELDS};
use super::chat_reads::blocking;
use super::chat_send::{no_chat, refused};
use super::chat_service::{History, PAGE_SIZE};
use super::chat_updates::{message_turn, CHAT_FIELDS};
use super::{failed, Answer, Code};
use crate::chat_messages::values::{is_true, items, text, Read};
use crate::chat_messages::{turn_index, units, visible};
use crate::chats::{Entry, GLOBAL_WORKSPACE};
use crate::json::{json_struct, struct_json};

/// The other fields of a chat, which Node writes.
const NODE_FIELDS: [&str; 9] = [
    "project_id",
    "repo_id",
    "metadata",
    "auto_compact",
    "auto_compact.paused",
    "restart_resume",
    "usage_limit",
    "pad",
    "note",
];

#[derive(Deserialize)]
struct Restored {
    #[serde(default)]
    content: String,
    #[serde(default)]
    images: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rewound {
    restored: Restored,
    turns_removed: i32,
}

/// Whether `UpdateMessage` changes a message's text.
pub fn is_edit(req: &UpdateMessageRequest) -> bool {
    let paths = req.update_mask.as_ref().map_or(&[][..], |mask| &mask.paths);
    let known = |path: &String| ["pinned", "archived", "text"].contains(&path.as_str());
    paths.iter().any(|path| path == "text") && paths.iter().all(known)
}

/// What an edit sends: the typed text, with the files `before` ended with,
/// which reads do not show.
fn edited(typed: &str, before: &str) -> String {
    let before = units(before);
    let keeps = attached_file_blocks(&units(typed)).is_empty();
    let tail = match keeps && !attached_file_blocks(&before).is_empty() {
        true => &before[strip_attached_file_blocks(&before).len()..],
        false => &[],
    };
    let tail = String::from_utf16_lossy(tail);
    if !js_trim(typed).is_empty() {
        return format!("{typed}{tail}");
    }
    let files = tail.trim_start();
    if files.is_empty() { typed.to_owned() } else { files.to_owned() }
}

impl ChatQueue {
    pub async fn fork(self: Arc<Self>, req: ForkChatRequest) -> Result<ForkChatResponse, Answer> {
        let id = req.chat_id;
        self.stored(&id).await?.ok_or_else(|| no_chat(&id))?;
        if !req.message_id.is_empty() {
            let wanted = message_turn(&req.message_id);
            if wanted.is_none() || wanted != self.last_visible_turn(&id).await? {
                let message =
                    "forking at an earlier message is not supported yet; fork the whole chat";
                return Err(refuse(Code::Unimplemented, message));
            }
        }
        let forked = self.act(&id, "fork", Value::Null).await?;
        let forked = forked.as_str().ok_or_else(|| failed("forking the chat", "it has no id"))?;
        Ok(ForkChatResponse { chat: Some(self.chat(forked).await?) })
    }

    async fn last_visible_turn(&self, id: &str) -> Read<Option<i32>> {
        let (database, id) = (self.reads.store()?.database, id.to_owned());
        blocking(move || {
            let mut before = None;
            loop {
                let page = History::read(&database, &id, "", PAGE_SIZE, before)?;
                let page = page.ok_or_else(|| no_chat(&id))?;
                let last = page.turns.iter().rfind(|turn| !is_true(turn, "displayOnly"));
                match (last, page.turns.first()) {
                    (Some(last), _) => return turn_index(last).map(Some),
                    (None, Some(oldest)) if page.has_more => {
                        before = Some(turn_index(oldest)?.into());
                    }
                    _ => return Ok(None),
                }
            }
        })
        .await
    }

    async fn rewind(&self, id: &str, turn: i32) -> Read<Rewound> {
        let rewound = self.act(id, "rewind", json!({ "turn": turn })).await?;
        serde_json::from_value(rewound).map_err(|error| failed("reading what was removed", error))
    }

    pub async fn delete_message(
        self: Arc<Self>,
        req: DeleteMessageRequest,
    ) -> Result<DeleteMessageResponse, Answer> {
        let (id, message) = (req.chat_id, req.message_id);
        if id.is_empty() || message.is_empty() {
            return Err(invalid("chat_id and message_id are required"));
        }
        let turn = message_turn(&message);
        if !req.workspace_id.is_empty() && turn.is_none() {
            let args = json!({ "workspace": req.workspace_id, "message": message });
            if self.act(&id, "delete-side-note", args).await? == Value::Bool(true) {
                return Ok(DeleteMessageResponse::default());
            }
        }
        let chat = self.stored(&id).await?.ok_or_else(|| no_chat(&id))?;
        let waiting = match chat.prop("pendingMessages").is_nullish() {
            true => &[],
            false => items(&chat, "pendingMessages")?,
        };
        if let Some(waiting) = waiting.iter().find(|waiting| text(waiting, "id") == message) {
            self.act(&id, "delete-queued", json!({ "message": message })).await?;
            return Ok(DeleteMessageResponse {
                text: visible(text(waiting, "content")),
                chat: Some(self.chat(&id).await?),
                ..Default::default()
            });
        }
        let turn = turn.ok_or_else(|| {
            refuse(Code::NotFound, format!("message {message} not found"))
        })?;
        let Rewound { restored, turns_removed } = self.rewind(&id, turn).await?;
        Ok(DeleteMessageResponse {
            text: visible(&restored.content),
            images: restored.images,
            messages_removed: turns_removed,
            chat: Some(self.chat(&id).await?),
        })
    }

    /// Edit a message, or try it again with the same text: the chat goes back
    /// to it, and the new text is sent in its place.
    pub async fn edit_message(
        self: Arc<Self>,
        req: UpdateMessageRequest,
    ) -> Result<UpdateMessageResponse, Answer> {
        // On its own: a client that goes away must not leave the chat rewound
        // without the new message.
        let edited = tokio::spawn(self.edit(req)).await;
        edited.unwrap_or_else(|error| Err(failed("editing the message", error)))
    }

    async fn edit(
        self: Arc<Self>,
        req: UpdateMessageRequest,
    ) -> Result<UpdateMessageResponse, Answer> {
        let message = req.message.unwrap_or_default();
        let index = message_turn(&message.id).filter(|_| !message.chat_id.is_empty());
        let index = index.ok_or_else(|| invalid("message.chat_id and message.id are required"))?;
        let chat_id = message.chat_id;
        let (database, id) = (self.reads.store()?.database, chat_id.clone());
        let turns = blocking(move || {
            let page = History::read(&database, &id, "", 1, Some(i64::from(index) + 1))?;
            Ok(page.ok_or_else(|| no_chat(&id))?.turns)
        })
        .await?;
        let found = match turns.last() {
            Some(turn) if turn_index(turn)? == index => Some(turn),
            _ => None,
        };
        let turn = found.ok_or_else(|| {
            refuse(Code::NotFound, format!("message {} not found", message.id))
        })?;
        if req.update_mask.is_some_and(|mask| mask.paths.len() > 1) {
            return Err(invalid("\"text\" is updated on its own"));
        }
        if text(turn, "role") != "user" {
            return Err(invalid("only your own messages can be edited"));
        }
        let typed = message.parts.iter().filter_map(|part| match &part.kind {
            Some(Kind::Text(text)) => Some(text.as_str()),
            _ => None,
        });
        let typed: String = typed.collect();
        let text = edited(&typed, text(turn, "content"));
        let images = match turn.prop("images") {
            Js::Arr(images) if !images.is_empty() => Some(images),
            _ => None,
        };
        // A message can be only images.
        if js_trim(&text).is_empty() && images.is_none() {
            return Err(invalid("text is required"));
        }
        self.rewind(&chat_id, index).await?;
        let options = images.map(|images| json_struct(&Js::obj(vec![("images", Js::Arr(images))])));
        let request = SendMessageRequest { chat_id, text, options, ..Default::default() };
        let sent = self.send(request).await?;
        Ok(UpdateMessageResponse { message: sent.message, chat: sent.chat })
    }

    /// `UpdateChat` of more than a chat's place in its queue.
    pub async fn edit_chat(
        self: Arc<Self>,
        req: UpdateChatRequest,
    ) -> Result<UpdateChatResponse, Answer> {
        // On its own: a client that goes away must not leave it half changed.
        let changed = tokio::spawn(self.change_record(req)).await;
        changed.unwrap_or_else(|error| Err(failed("changing the chat", error)))
    }

    async fn change_record(
        self: Arc<Self>,
        mut req: UpdateChatRequest,
    ) -> Result<UpdateChatResponse, Answer> {
        let chat = req.chat.take().filter(|chat| !chat.id.is_empty());
        let mut chat = chat.ok_or_else(|| invalid("chat.id is required"))?;
        let paths = req.update_mask.take().unwrap_or_default().paths;
        let of = |fields: &[&str]| -> Vec<String> {
            paths.iter().filter(|path| fields.contains(&path.as_str())).cloned().collect()
        };
        let has = |path: &str| paths.iter().any(|p| p == path);
        let (record, place) = (of(&CHAT_FIELDS), of(&QUEUE_FIELDS));
        if paths.is_empty() || record.len() + place.len() + of(&NODE_FIELDS).len() < paths.len() {
            let known = |path: &&str| {
                [&CHAT_FIELDS[..], &QUEUE_FIELDS, &NODE_FIELDS].iter().any(|of| of.contains(path))
            };
            let unknown: Vec<&str> =
                paths.iter().map(String::as_str).filter(|path| !known(path)).collect();
            let unknown = if unknown.is_empty() { "nothing".into() } else { unknown.join(", ") };
            return Err(invalid(format!("can't update {unknown}")));
        }
        if has("note") {
            let note = chat.note.clone().unwrap_or_default();
            if note.path.is_empty() {
                return Err(invalid("note.path is required"));
            }
            let title = Some(note.title).filter(|title| !title.is_empty());
            let args = json!({ "notePath": note.path, "noteTitle": title });
            self.act_or(&chat.id, "note", args, refused).await?;
        }
        let update = |chat: &Chat, paths: Vec<String>| UpdateChatRequest {
            chat: Some(chat.clone()),
            update_mask: Some(prost_types::FieldMask { paths }),
            ..Default::default()
        };
        if !place.is_empty() {
            let all = place.len() == paths.len();
            let changed = Arc::clone(&self).update_chat(update(&chat, place)).await?;
            if all {
                return Ok(changed);
            }
        }
        if has("state") && !matches!(chat.state(), ChatState::Done | ChatState::Idle) {
            return Err(invalid("state can only be set to DONE or IDLE"));
        }
        if has("project_id") && has("repo_id") {
            return Err(invalid("move to a project or a repo, not both"));
        }
        let stored = self.stored(&chat.id).await?.ok_or_else(|| no_chat(&chat.id))?;
        // A move copies the chat into the target and archives the original.
        if let Some(target) = self.target(&chat, has("project_id"), has("repo_id")).await? {
            if target != Entry::whole(&stored)?.workspace {
                let copy = self.act(&chat.id, "move", json!({ "workspace": target })).await?;
                let copy = copy.as_str().ok_or_else(|| failed("moving the chat", "it has no id"));
                chat.id = copy?.to_owned();
            }
        }
        self.apply_settings(&chat, req.pad_revision, has).await?;
        if !record.is_empty() {
            let changed = Arc::clone(&self.reads).update(update(&chat, record)).await;
            changed.map_err(|answer| match answer {
                Answer::Decline => no_chat(&chat.id),
                answer => answer,
            })?;
        }
        let light = self.reads.light(chat.id.clone()).await?.ok_or_else(|| no_chat(&chat.id))?;
        Ok(UpdateChatResponse { chat: Some(light.chat) })
    }

    /// The workspace a chat is moved to, if it is.
    async fn target(&self, chat: &Chat, project: bool, repo: bool) -> Read<Option<String>> {
        let or_global = |id: &str| if id.is_empty() { GLOBAL_WORKSPACE } else { id }.to_owned();
        if !project {
            return Ok(repo.then(|| or_global(&chat.repo_id)));
        }
        let id = chat.project_id.clone();
        if !id.is_empty() {
            let store = self.reads.store()?;
            blocking(move || {
                let known = is_group_id(&id) && store.workspace(&id)?.group.is_some();
                known.then_some(()).ok_or_else(|| {
                    refuse(Code::NotFound, format!("project {id} not found"))
                })
            })
            .await?;
        }
        Ok(Some(or_global(&chat.project_id)))
    }

    /// What has a live setting, a timer or the chat's lock behind it.
    async fn apply_settings(
        &self,
        chat: &Chat,
        pad_revision: i64,
        has: impl Fn(&str) -> bool,
    ) -> Read<()> {
        let id = &chat.id;
        if has("metadata") {
            let metadata = chat.metadata.as_ref().map_or_else(|| Js::obj(vec![]), struct_json);
            self.act(id, "patch", json!({ "metadata": metadata.to_json() })).await?;
        }
        let auto = chat.auto_compact.clone().unwrap_or_default();
        if has("auto_compact") {
            let args =
                json!({ "enabled": auto.enabled, "thresholdTokens": auto.threshold_tokens });
            self.act(id, "auto-compact", args).await?;
        }
        if has("auto_compact.paused") && auto.paused_reason.is_empty() {
            self.act(id, "resume-auto-compact", Value::Null).await?;
        }
        for (cancels, act, waits_for) in [
            (
                has("restart_resume") && chat.restart_resume.is_none(),
                "cancel-restart-resume",
                "restart resume",
            ),
            (
                has("usage_limit") && chat.usage_limit.is_none(),
                "cancel-usage-limit-retry",
                "usage-limit retry",
            ),
        ] {
            if cancels && self.act(id, act, Value::Null).await? != Value::Bool(true) {
                let message = format!("the chat has no pending {waits_for}");
                return Err(refuse(Code::FailedPrecondition, message));
            }
        }
        if has("pad") {
            let pad = chat.pad.clone().unwrap_or_default();
            let rows = pad.rows.iter().map(|row| {
                let id = Some(&row.id).filter(|id| !id.is_empty());
                let mut stored = json!({ "key": row.key, "value": row.value });
                if let Some(id) = id {
                    stored["id"] = json!(id);
                }
                stored
            });
            let rows: Vec<Value> = rows.collect();
            let args = json!({ "rows": rows, "note": pad.note, "expectedRevision": pad_revision });
            self.act(id, "pad", args).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_edit_keeps_the_files_of_the_message() {
        let file = "<attached_file name=\"a.txt\" type=\"text/plain\" size=\"2\">\nhi\n</attached_file>";
        let before = format!("Look\n\n{file}");
        assert_eq!(edited("See", &before), format!("See\n\n{file}"));
        assert_eq!(edited(" ", &before), file);
        let other = format!("See\n\n{}", file.replace("a.txt", "b.txt"));
        assert_eq!(edited(&other, &before), other);
        assert_eq!(edited("See", "Look"), "See");
        assert_eq!(edited("", "Look"), "");
    }
}
