//! `SendMessage`, for `chat_queue`: a message to a chat that is there already.
//! The rules are those of coc's `server/rpc/chat-service.ts`; the ones of the
//! message itself are in core `queue_ops::message`.
//!
//! The chat gets it from
//! [`ChatDelivery::deliver`](crate::chat_delivery::ChatDelivery::deliver), when
//! this process delivers messages (`COC_STORE_OWNER_CHAT_DELIVERY=server`) and
//! no turn of the chat runs in Node.
//! Otherwise Node does (`message-deliver`, coc's `processes/chat-message-ops.ts`):
//! whether the message joins the running turn or waits behind it is decided
//! under a lock per chat that all senders share, next to the turn itself.
//!
//! Left to Node: side notes, which it answers itself.

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};

use coc_api::v1::{
    ChatMode, DeliveryMode, Message, Role, SendMessageRequest, SendMessageResponse,
};
use coc_native_core::attachments::remove_temp;
use coc_native_core::chat_tools::thread_resolve::ThreadResolveRequests;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::queue_ops::message::{prepare, Settings};
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::get_process_json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::chat_create::{attachments, text_parts};
use super::chat_queue::{head, refuse, workspace_of, ChatQueue};
use super::chat_reads::blocking;
use super::chat_service::resolve_with;
use super::{failed, node_query_failed, watch_messages, Answer, Code, ConnectError};
use crate::chat_delivery::Delivered;
use crate::chat_messages::values::{number, string, text, Read};
use crate::queue_place::SANDBOX_PREFIX;
use crate::json::{json_struct, struct_json};
use crate::rpc::{query_as, query_and_wait};

/// Sends kept, for a client that asks again with the same key.
const MAX_SENDS: usize = 500;
/// The newest turns, which hold the message just sent.
const NEWEST: i64 = 4;

/// A message its chat has taken.
struct Accepted {
    /// How: `{delivery, turnIndex, …}`.
    delivery: Js,
    /// The messages that waited before it.
    waited: HashSet<String>,
}

/// How far a send got. Its lock makes another request with the same key wait.
#[derive(Default)]
struct Sent {
    accepted: Option<Accepted>,
    response: Option<SendMessageResponse>,
}

type Entry = Arc<tokio::sync::Mutex<Sent>>;

/// The newest sends that have a key, by chat and key, oldest first.
#[derive(Default)]
pub struct Sends(Mutex<VecDeque<((String, String), Entry)>>);

impl Sends {
    fn entry(&self, chat: &str, key: &str) -> Entry {
        if key.is_empty() {
            return Entry::default();
        }
        let mut sends = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let known = sends.iter().find(|((of, own), _)| of == chat && own == key);
        if let Some((_, entry)) = known {
            return Arc::clone(entry);
        }
        if sends.len() == MAX_SENDS {
            sends.pop_front();
        }
        let entry = Entry::default();
        sends.push_back(((chat.to_owned(), key.to_owned()), Arc::clone(&entry)));
        entry
    }
}

/// What Node says of the message's defaults.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Known {
    chat_style: String,
    browser: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum FromNode {
    Delivery(Value),
    Refused(Refused),
}

#[derive(Deserialize)]
struct Refused {
    status: u16,
    message: String,
    code: Option<String>,
}

/// A refusal with the status and code apps know it by.
pub(super) fn refused(status: u16, message: String, code: Option<String>) -> Answer {
    let connect = match status {
        400 => Code::InvalidArgument,
        403 => Code::PermissionDenied,
        404 => Code::NotFound,
        409 | 410 => Code::FailedPrecondition,
        429 => Code::ResourceExhausted,
        501 => Code::Unimplemented,
        502 | 503 => Code::Unavailable,
        _ => Code::Internal,
    };
    ConnectError::new(connect, message).with_status(status, code).into()
}

/// The message as coc's `sendMessage` op takes it.
fn body(req: &SendMessageRequest) -> Read<Js> {
    let mut body = req.options.as_ref().map_or_else(|| Js::obj(vec![]), struct_json);
    body.set("content", Js::str(&*req.text));
    let mode = match req.mode() {
        ChatMode::Ask => "ask",
        ChatMode::Autopilot => "autopilot",
        ChatMode::Ralph => "ralph",
        ChatMode::Unspecified => "",
    };
    let delivery = match req.delivery() {
        DeliveryMode::Steer => "immediate",
        DeliveryMode::Unspecified if string(&body, "deliveryMode").is_some() => "",
        DeliveryMode::Queue | DeliveryMode::Unspecified => "enqueue",
    };
    let model = req.model.clone().unwrap_or_default();
    for (key, value) in [
        ("provider", &*model.provider),
        ("model", &model.model),
        ("reasoningEffort", &model.effort),
        ("mode", mode),
        ("deliveryMode", delivery),
        ("timeZone", &req.time_zone),
    ] {
        if !value.is_empty() {
            body.set(key, Js::str(value));
        }
    }
    if !req.attachments.is_empty() {
        body.set("attachments", attachments(&req.attachments)?);
    }
    if !req.skills.is_empty() {
        let skills = req.skills.iter().map(|skill| Js::str(&**skill));
        body.set("skillNames", Js::Arr(skills.collect()));
    }
    Ok(body)
}

pub(super) fn no_chat(id: &str) -> Answer {
    refuse(Code::NotFound, format!("chat {id} not found"))
}

fn waiting_ids(chat: &Js) -> HashSet<String> {
    match chat.prop("pendingMessages") {
        Js::Arr(messages) => {
            messages.iter().map(|message| text(message, "id").to_owned()).collect()
        }
        _ => HashSet::new(),
    }
}

impl ChatQueue {
    pub async fn send(
        self: Arc<Self>,
        req: SendMessageRequest,
    ) -> Result<SendMessageResponse, Answer> {
        if req.side_note.is_some() {
            return self.reads.ask_side_note(req).await;
        }
        let entry = self.sends.entry(&req.chat_id, &req.idempotency_key);
        // On its own: a client that goes away must not cut it short, or asking
        // again would send the message twice.
        let sent = tokio::spawn(async move { self.send_once(entry, req).await }).await;
        sent.unwrap_or_else(|error| Err(failed("sending the message", error)))
    }

    async fn send_once(
        &self,
        entry: Entry,
        req: SendMessageRequest,
    ) -> Result<SendMessageResponse, Answer> {
        let mut sent = entry.lock().await;
        if let Some(response) = &sent.response {
            return Ok(response.clone());
        }
        let body = body(&req)?;
        let has_images = matches!(body.prop("images"), Js::Arr(images) if !images.is_empty());
        if js_trim(&req.text).is_empty() && req.attachments.is_empty() && !has_images {
            let message = "text or an attachment is required";
            return Err(refuse(Code::InvalidArgument, message));
        }
        let accepted = match sent.accepted.take() {
            Some(accepted) => accepted,
            None => self.deliver(&req, body).await?,
        };
        let accepted = sent.accepted.insert(accepted);
        self.keep_open(&req.chat_id).await;
        let response = self.answer(req, accepted).await?;
        sent.response = Some(response.clone());
        Ok(response)
    }

    /// Check the message and hand it to its chat.
    async fn deliver(&self, req: &SendMessageRequest, body: Js) -> Read<Accepted> {
        let database = self.reads.store()?.database;
        let (id, workspace, brief) =
            (req.chat_id.clone(), req.workspace_id.clone(), req.delivery_only);
        let (chat, waited) = blocking(move || {
            let waited = match brief {
                true => HashSet::new(),
                false => waiting_ids(&head(&database, &id)?.ok_or_else(|| no_chat(&id))?),
            };
            let found = resolve_with(&id, &workspace, |id| get_process_json(&database, id))?;
            let gone = || refused(404, "Process not found".into(), Some("NOT_FOUND".into()));
            Ok((found.ok_or_else(gone)?.1, waited))
        })
        .await?;
        let (id, workspace) = (text(&chat, "id").to_owned(), workspace_of(&chat).to_owned());

        let known: Known =
            query_as(&self.reads.node, "message-settings", &json!({ "workspaceId": workspace }))
                .await
                .map_err(|error| node_query_failed("asking Node for the message's settings", error))?;
        let input = blocking(move || {
            let settings = Settings { style: known.chat_style, browser: known.browser };
            prepare(&chat, &body, &settings, &std::env::temp_dir())
                .map_err(|no| refused(no.status, no.message, no.code.map(str::to_owned)))
        })
        .await?;
        let delivery = self.hand_over(&id, &workspace, &req.idempotency_key, &input).await?;
        Ok(Accepted { delivery, waited })
    }

    /// Give a stored chat a message that is ready: `input` is coc's
    /// `FollowUpMessageInput`, and `key` the client's name for it.
    /// Answers the delivery: `{processId, turnIndex, delivery, …}`.
    async fn hand_over(
        &self,
        id: &str,
        workspace: &str,
        key: &str,
        input: &Js,
    ) -> Result<Js, Answer> {
        let what = "delivering the message";
        let mut message = input.clone();
        if let Some(delivery) = &self.delivery {
            if let Some(refused) = self.workspace_refusal(workspace).await? {
                return Err(self.refuse_message(input, refused).await);
            }
            let given = delivery.deliver(&self.reads.node, id, key, input).await;
            match given.map_err(|error| failed(what, error))? {
                Delivered::Taken(delivery) => return Ok(delivery),
                Delivered::Refused(status, code, message) => {
                    let refused = Refused { status, message, code: Some(code.to_owned()) };
                    return Err(self.refuse_message(input, refused).await);
                }
                Delivered::Runs(name) => message.set("messageId", Js::Str(name)),
            }
        }
        let request = json!({ "chatId": id, "workspaceId": workspace, "message": message.to_json() });
        let answer = query_and_wait(&self.reads.node, "message-deliver", &request)
            .await
            .map_err(|error| node_query_failed(what, error))?;
        match serde_json::from_value(answer).map_err(|error| failed(what, error))? {
            FromNode::Delivery(delivery) => Ok(Js::from_value(&delivery)),
            FromNode::Refused(refused) => Err(self.refuse_message(input, refused).await),
        }
    }

    /// Bring back the sandbox of a chat that was put aside, or answer why it
    /// can't be.
    async fn workspace_refusal(&self, workspace: &str) -> Read<Option<Refused>> {
        #[derive(Deserialize)]
        struct Prepared {
            refused: Option<String>,
            status: Option<u16>,
            code: Option<String>,
        }
        if !workspace.starts_with(SANDBOX_PREFIX) {
            return Ok(None);
        }
        let asked = json!({ "workspaceId": workspace });
        let what = "preparing the chat's sandbox";
        let prepared = query_and_wait(&self.reads.node, "message-prepare", &asked)
            .await
            .map_err(|error| node_query_failed(what, error))?;
        let Prepared { refused, status, code } =
            serde_json::from_value(prepared).map_err(|error| failed(what, error))?;
        Ok(refused.map(|message| Refused { status: status.unwrap_or(500), message, code }))
    }

    /// Nothing took the message, so nothing needs its files.
    async fn refuse_message(&self, input: &Js, no: Refused) -> Answer {
        let files = string(input, "imageTempDir").map(str::to_owned);
        if let Some(dir) = files.filter(|_| no.status < 500) {
            let _ = tokio::task::spawn_blocking(move || remove_temp(&dir)).await;
        }
        refused(no.status, no.message, no.code)
    }

    /// The user asked for more: a thread's earlier wish to be resolved when its
    /// pull requests merge no longer holds. The message is sent already, so a
    /// failure here is only logged.
    async fn keep_open(&self, chat: &str) {
        let (store, chat) = (self.reads.store(), chat.to_owned());
        let cancelled = async {
            let database = store?.database;
            blocking(move || {
                ThreadResolveRequests::new(database)
                    .and_then(|requests| requests.cancel(&chat))
                    .map_err(|error| failed("keeping the thread open", error))
            })
            .await
        };
        let _ = cancelled.await;
    }

    /// The message as it is stored or waits, and its chat.
    async fn answer(
        &self,
        req: SendMessageRequest,
        accepted: &Accepted,
    ) -> Result<SendMessageResponse, Answer> {
        let delivery = Some(json_struct(&accepted.delivery));
        if req.delivery_only {
            return Ok(SendMessageResponse { delivery, ..Default::default() });
        }
        let id = req.chat_id;
        let read = watch_messages::read(&self.reads, &id, NEWEST).await?;
        let (chat, history) = read.ok_or_else(|| no_chat(&id))?;
        let user = Role::User as i32;
        let waiting = chat.queued.iter().find(|message| !accepted.waited.contains(&message.id));
        let message = if let Some(waiting) = waiting {
            Message {
                id: waiting.id.clone(),
                chat_id: id,
                role: user,
                created_at: waiting.created_at,
                parts: text_parts(req.text),
                ..Default::default()
            }
        } else {
            let mut messages = watch_messages::messages(&history)?;
            let turn = number(&accepted.delivery, "turnIndex").map(|turn| format!("t{turn}"));
            let own = messages.iter().position(|message| Some(&message.id) == turn.as_ref());
            let own = own.or_else(|| messages.iter().rposition(|message| message.role == user));
            own.map(|at| messages.swap_remove(at)).unwrap_or_else(|| Message {
                chat_id: id,
                role: user,
                parts: text_parts(req.text),
                ..Default::default()
            })
        };
        Ok(SendMessageResponse { message: Some(message), chat: Some(chat), delivery })
    }
}

#[cfg(test)]
mod tests {
    use coc_api::v1::ModelChoice;

    use super::*;

    #[test]
    fn a_key_finds_its_send_until_many_came_after() {
        let sends = Sends::default();
        let first = sends.entry("chat", "key");
        assert!(Arc::ptr_eq(&first, &sends.entry("chat", "key")));
        assert!(!Arc::ptr_eq(&first, &sends.entry("other", "key")));
        assert!(!Arc::ptr_eq(&sends.entry("chat", ""), &sends.entry("chat", "")));
        for key in 0..MAX_SENDS {
            sends.entry("chat", &key.to_string());
        }
        assert!(!Arc::ptr_eq(&first, &sends.entry("chat", "key")));
    }

    #[test]
    fn typed_fields_win_over_the_options() {
        let options = Js::parse(r#"{"deliveryMode":"steer","model":"old","chatStyle":"terse"}"#);
        let mut req = SendMessageRequest {
            text: "Hi".into(),
            options: options.as_ref().map(json_struct),
            model: Some(ModelChoice { model: "new".into(), ..Default::default() }),
            time_zone: "America/Phoenix".into(),
            ..Default::default()
        };
        let sent = body(&req).unwrap();
        assert_eq!(
            sent.to_json(),
            r#"{"deliveryMode":"steer","model":"new","chatStyle":"terse","content":"Hi","timeZone":"America/Phoenix"}"#
        );
        req.set_delivery(DeliveryMode::Queue);
        assert_eq!(body(&req).unwrap().prop("deliveryMode"), Js::str("enqueue"));
    }
}
