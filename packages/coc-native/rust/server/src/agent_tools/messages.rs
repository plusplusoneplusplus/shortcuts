//! What `send_message` and `cancel_thread` read and do: the chats they name,
//! the message one chat gives another, and the chat that is started.
//!
//! A message goes through [`ChatDelivery`] when this process owns that. It
//! joins the chat's running turn if that can take it, which Node knows, and
//! waits for the next turn otherwise. Once `chats.post` answers, the chat has
//! the message, once, whatever is restarted. A new chat is a task in the
//! queue, when this process owns that; its id is chosen first, so that an add
//! whose answer got lost is not made twice.
//!
//! Left to Node (`agent-tool-op`): a message with images to a chat whose turns
//! Node runs; the running turn a cancel stops; sandboxes and Ralph here. Chats
//! on other servers are started and followed up by the workspace directory when
//! this process keeps the servers and the channel, and by Node otherwise.

use std::sync::Arc;

use coc_native_core::attachments::remove_temp;
use coc_native_core::processes::relay_sender::{facts, is_orchestrator, sender};
use coc_native_core::processes::waiting_message::{Kind, Note};
use coc_native_core::queue_ops::create::{chat_mode, save_attachments, EFFORTS};
use coc_native_core::queue_ops::message::mode_refusal;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::store::process_ops::{get_conversation_turns_json, get_workspaces_json};
use coc_native_core::store::relay::relay_turn_index;
use serde::Deserialize;
use serde_json::json;

use super::{head, lock, parsed, text, BoundHost, ToolError, ToolResult};
use crate::chat_delivery::{ChatDelivery, Joining, Message};
use crate::rpc;
use crate::services::chat_queue::ChatQueue;
use crate::services::chat_reads::ChatReads;
use crate::services::chat_send::Sends;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::services::sandbox_thread_asks::chat_images;
use crate::services::{Answer, Code};
use crate::task_queues::TaskQueues;

/// What this process owns of the way to a chat; Node has the rest.
#[derive(Clone, Default)]
pub struct Messages {
    pub delivery: Option<ChatDelivery>,
    pub queues: Option<TaskQueues>,
}

/// Node's `message-prepare`: why the chat's folder can't be used.
#[derive(Deserialize)]
struct Prepared {
    refused: Option<String>,
}

/// The images a call sends along.
#[derive(Default)]
pub(super) struct Images {
    ids: Js,
    found: Vec<Js>,
}

impl BoundHost<'_> {
    /// `None`: Node answers it.
    pub(super) async fn message_answer(&self, op: &str, args: &[Js]) -> Option<ToolResult> {
        let first = args.first().cloned().unwrap_or(Js::Undef);
        let messages = self.host.tools.0.messages.get();
        Some(match op {
            "chats.get" => {
                let workspace = args.get(1).filter(|id| id.truthy()).map(Js::js_string);
                self.record(first.js_string(), workspace).await.map(facts)
            }
            "chats.find" => self.find(first.js_string()).await.map(facts),
            "chats.firstTask" => self.first_task(first.js_string()).await,
            "chats.sender" => match text(self.context, "parentProcessId") {
                Some(chat) => {
                    let workspace = text(self.context, "workspaceId");
                    self.record(chat, workspace).await.or(Ok(None)).map(sender)
                }
                None => Ok(Js::Undef),
            },
            "chats.isOrchestrator" => self.is_orchestrator().await,
            "workspaces.registered" => self.is_registered(first).await,
            "chats.images" => self.find_images(first).await,
            "chats.post" => match messages.and_then(|messages| messages.delivery.as_ref()) {
                Some(delivery)
                    if !self.has_images()
                        || delivery.runs(&first.prop("processId").js_string()) =>
                {
                    self.post(delivery, &first).await
                }
                _ => self.host.node(op, vec![first, self.images()]).await,
            },
            "chats.start" => {
                let id = args.get(1).cloned().unwrap_or(Js::Undef);
                match messages.and_then(|messages| messages.queues.as_ref()) {
                    Some(queues) => {
                        let mut spec = first;
                        spec.set("payload", self.with_images(spec.prop("payload")));
                        self.start(queues, spec, &id).await
                    }
                    _ => self.host.node(op, vec![first, id, self.images()]).await,
                }
            }
            "directory.postChat" | "directory.startChat" => {
                let remotes =
                    self.host.tools.0.machines.get().and_then(|machines| machines.remotes());
                match remotes {
                    Some(remotes) => {
                        let done = match op {
                            "directory.postChat" => {
                                remotes.post_chat(&self.with_images(first)).await
                            }
                            _ => {
                                let (mut request, mut body) = (first.clone(), first.prop("body"));
                                let payload = body.prop("payload");
                                if payload.truthy() {
                                    body.set("payload", self.with_images(payload));
                                    match self.with_time_zone(body).await {
                                        Ok(body) => request.set("body", body),
                                        Err(error) => return Some(Err(error)),
                                    }
                                }
                                remotes.start_chat(&request).await
                            }
                        };
                        Ok(done.unwrap_or_else(|failed| failed.js()))
                    }
                    _ => self.host.node(op, vec![first, self.images()]).await,
                }
            }
            _ => return None,
        })
    }

    /// `chats.images`: the images of this chat that the call sends along.
    async fn find_images(&self, ids: Js) -> ToolResult {
        let chat = text(self.context, "parentProcessId").unwrap_or_default();
        let asked = ids.clone();
        let find = move |database: &_| Ok(chat_images(database, &chat, &asked));
        Ok(match self.host.tools.database(find).await?.map_err(ToolError::new)? {
            Err(refused) => Js::obj(vec![("error", Js::Str(refused))]),
            Ok(found) => {
                let count = Js::Num(found.len() as f64);
                *lock(&self.images) = Images { ids, found };
                Js::obj(vec![("count", count)])
            }
        })
    }

    /// Their ids: Node finds them again.
    fn images(&self) -> Js {
        lock(&self.images).ids.clone()
    }

    fn has_images(&self) -> bool {
        !lock(&self.images).found.is_empty()
    }

    /// `of` with them as its attachments.
    fn with_images(&self, mut of: Js) -> Js {
        let found = lock(&self.images).found.clone();
        if !found.is_empty() {
            of.set("attachments", Js::Arr(found));
        }
        of
    }

    /// The task of a chat that this one starts, whose user is in the same time zone.
    async fn with_time_zone(&self, mut spec: Js) -> ToolResult {
        if let Some(chat) = text(self.context, "parentProcessId") {
            let chat = self.record(chat, None).await?.unwrap_or(Js::Undef);
            if let Some(zone) = text(&chat.prop("metadata"), "timeZone") {
                let mut payload = spec.prop("payload");
                payload.set("timeZone", Js::Str(zone));
                spec.set("payload", payload);
            }
        }
        Ok(spec)
    }

    /// Save them for a message, which then names them (`add_files`); `Undef`
    /// without any.
    async fn save_images(&self) -> ToolResult {
        if !self.has_images() {
            return Ok(Js::Undef);
        }
        let mut files = self.with_images(Js::obj(vec![("kind", Js::str("chat"))]));
        let saved = tokio::task::spawn_blocking(move || {
            save_attachments(&mut files, &std::env::temp_dir()).map(|()| files)
        });
        saved.await.map_err(|error| error.to_string()).flatten().map_err(ToolError::new)
    }

    /// The chat's record without its turns, if it is in `workspace`.
    async fn record(&self, id: String, workspace: Option<String>) -> Result<Option<Js>, ToolError> {
        let chat = self.host.tools.database(move |database| head(database, &id)).await?;
        Ok(chat.filter(|chat| {
            workspace.is_none_or(|id| chat.prop("metadata").prop("workspaceId") == Js::Str(id))
        }))
    }

    /// A chat by its id, or by that of the task it came from.
    async fn find(&self, id: String) -> Result<Option<Js>, ToolError> {
        let find = move |database: &_| match (head(database, &id)?, id.strip_prefix(QUEUE_PREFIX)) {
            (None, Some(task)) => head(database, task),
            (found, _) => Ok(found),
        };
        self.host.tools.database(find).await
    }

    async fn first_task(&self, id: String) -> ToolResult {
        let Some(chat) = self.find(id).await? else { return Ok(Js::Undef) };
        let id = chat.prop("id").js_string();
        let read = move |database: &_| get_conversation_turns_json(database, &id);
        let Js::Arr(turns) = parsed(&self.host.tools.database(read).await?) else {
            return Ok(Js::Undef);
        };
        let first = turns.iter().find(|turn| turn.prop("role") == Js::str("user"));
        Ok(first.map_or(Js::Undef, |turn| turn.prop("content")))
    }

    async fn is_orchestrator(&self) -> ToolResult {
        let Some(chat) = text(self.context, "parentProcessId") else { return Ok(Js::Bool(false)) };
        let workspace = text(self.context, "workspaceId");
        let in_project = workspace.as_deref().is_some_and(is_group_id);
        match self.record(chat, workspace).await {
            Ok(Some(chat)) => Ok(Js::Bool(is_orchestrator(&chat))),
            Ok(None) if in_project => Err(ToolError::new("Invoking chat not found")),
            Err(error) if in_project => Err(error),
            _ => Ok(Js::Bool(false)),
        }
    }

    async fn is_registered(&self, id: Js) -> ToolResult {
        let workspaces = self.host.tools.database(get_workspaces_json).await?;
        let Js::Arr(workspaces) = parsed(&workspaces) else { return Ok(Js::Bool(false)) };
        Ok(Js::Bool(workspaces.iter().any(|workspace| workspace.prop("id") == id)))
    }

    /// Give a chat a message, as coc's `createSendMessageCapability`.
    async fn post(&self, delivery: &ChatDelivery, input: &Js) -> ToolResult {
        let node = self.host.tools.node()?;
        let asked = input.prop("processId").js_string();
        let chat = self.find(asked.clone()).await?;
        let chat = chat.ok_or_else(|| ToolError::new(format!("Process '{asked}' not found.")))?;
        let id = chat.prop("id").js_string();
        let workspace = text(&chat.prop("metadata"), "workspaceId");
        // A sandbox that was put aside comes back, or nothing is sent.
        let asked = json!({ "workspaceId": workspace });
        let prepared = rpc::query_and_wait(node, "message-prepare", &asked).await;
        let prepared: Prepared = prepared
            .map_err(|error| error.to_string())
            .and_then(|answer| serde_json::from_value(answer).map_err(|error| error.to_string()))
            .map_err(ToolError::new)?;
        if let Some(refused) = prepared.refused {
            return Err(ToolError::new(refused));
        }

        let mode = chat_mode(&input.prop("mode"));
        if let Some(refused) = mode.and_then(|mode| mode_refusal(&chat, mode)) {
            return Err(ToolError::new(refused));
        }
        let own = chat_mode(&chat.prop("metadata").prop("mode")).unwrap_or("ask");
        // Only a real change of mode needs a turn of its own.
        let steers =
            input.prop("deliveryMode") != Js::str("enqueue") && mode.is_none_or(|mode| mode == own);
        let receipt =
            text(input, "relayRequestId").unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let (content, from) = (input.prop("content").js_string(), input.prop("relayFrom"));
        let known = delivery.knows(&id, &receipt).await.map_err(ToolError::new)?;
        // The first one has files of its own.
        let files = if known { Js::Undef } else { self.save_images().await? };
        let sent = |index: i64, delivery: &str| {
            Js::obj(vec![("turnIndex", Js::Num(index as f64)), ("delivery", Js::str(delivery))])
        };
        if let (true, Some(workspace)) = (steers, workspace) {
            let joining = Joining {
                chat: &id,
                workspace: &workspace,
                receipt: &receipt,
                text: &content,
                from: from.clone(),
            };
            // If Node went away the message is stored below, unless its turn took it.
            if delivery.join_with(node, &joining, &files).await == Ok(true) {
                let index = move |database: &_| relay_turn_index(database, &id, &receipt);
                // It is in the chat, wherever that is.
                let index = self.host.tools.database(index).await.ok().flatten();
                return Ok(sent(index.unwrap_or(-1), "steered"));
            }
        }
        let effort = input.prop("effort");
        let effort = EFFORTS.into_iter().find(|known| effort == Js::str(*known));
        let model = text(input, "model");
        let note = Note {
            receipt: &receipt,
            text: &content,
            model: model.as_deref(),
            source: from,
            kind: Kind::Chat { mode, effort },
        };
        let dir = files.prop("imageTempDir");
        let message = Message { chat: &id, note, name: None };
        let accepted = delivery.accept_with(node, &message, files).await;
        if let Err(error) = accepted.and_then(|accepted| accepted) {
            if let Js::Str(dir) = dir {
                let _ = tokio::task::spawn_blocking(move || remove_temp(&dir)).await;
            }
            return Err(ToolError::new(error));
        }
        // Its turn gets an index once it starts.
        Ok(sent(-1, "queued"))
    }

    /// Queue a new chat; `id` is the id its task gets, if the tool chose one.
    async fn start(&self, queues: &TaskQueues, spec: Js, id: &Js) -> ToolResult {
        let spec = self.with_time_zone(spec).await?;
        let tools = self.host.tools;
        let node = tools.node()?.clone();
        let reads = ChatReads::new(tools.0.chats.clone(), node, tools.0.transforms.clone());
        let queue = Arc::new(ChatQueue {
            reads,
            queues: queues.clone(),
            sends: Sends::default(),
            delivery: None,
        });
        let id = match id {
            Js::Str(id) if !id.is_empty() => id.clone(),
            _ => uuid::Uuid::new_v4().to_string(),
        };
        match queue.add_task(spec, Some(&id)).await {
            Ok(task) => Ok(Js::obj(vec![("taskId", Js::Str(task))])),
            Err(Answer::Error(error)) if error.code == Code::InvalidArgument => {
                Ok(Js::obj(vec![("error", Js::Str(error.message))]))
            }
            Err(Answer::Error(error)) => Err(ToolError::new(error.message)),
            Err(_) => Err(ToolError::new("the chat could not be queued")),
        }
    }
}
