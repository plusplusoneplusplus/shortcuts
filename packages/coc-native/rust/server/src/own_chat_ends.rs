//! Ending a chat's work when no Node server runs (`without_node`): the acts
//! `stop`, `force-fail` and `force-fail-running` of `chat-act`. The rules of a
//! stop are those of coc's `server/processes/cancel-conversation.ts`, and of the
//! others those of `forceFail` and `forceFailRunning` in its
//! `server/queue/queue-ops.ts`.
//!
//! A stop takes the chat's tasks out of the queue and ends the turn that runs.
//! What the person sent that still waits goes back to them; what CoC itself has
//! for the chat stays there for its next turn.

use std::sync::OnceLock;

use coc_native_core::forge_utils::js_trim;
use coc_native_core::queue_ops::input::{fail_reason, JsInput};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::process_ops::{edit_pending_messages, PendingMessageEdit};
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, ChatLocks};
use crate::chat_messages::values::{string, text};
use crate::chat_runner::ChatTurns;
use crate::running_work::{head, update, RunningWork};
use crate::services::chat_delete::chat_of;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::stores::Stores;
use crate::task_queues::TaskQueues;
use crate::turn_end::now_iso;

/// The states of a chat that does nothing.
const OVER: [&str; 3] = ["completed", "failed", "cancelled"];

pub struct ChatEnds {
    chats: ChatDatabase,
    queues: TaskQueues,
    locks: ChatLocks,
    running_work: RunningWork,
    /// The turns this process runs, once it does.
    pub turns: OnceLock<ChatTurns>,
}

/// What a stop came to.
pub enum Stopped {
    /// `{restoredMessages?}`
    Done(Value),
    /// The chat did nothing; its status.
    Idle(String),
    Refused {
        status: u16,
        code: &'static str,
        message: String,
    },
}

/// A task of a chat that waits or runs.
struct Open {
    queue: u64,
    id: String,
    running: bool,
    compacts: bool,
    /// False for work that must not be stopped (`config.cancelRunning`).
    stoppable: bool,
}

fn refused(status: u16, code: &'static str, message: impl Into<String>) -> Stopped {
    Stopped::Refused { status, code, message: message.into() }
}

/// Whether the person typed this waiting message into the chat. What CoC
/// queued itself says where it is from.
fn is_typed(message: &Js) -> bool {
    message.prop("relayRequestId") == Js::Undef
        && !message.prop("relayFrom").truthy()
        && message.prop("context").prop("source") == Js::Undef
}

/// What the person typed into `chat` that still waits, oldest first.
fn typed(chat: &Js) -> Vec<Js> {
    let Js::Arr(mut waiting) = chat.prop("pendingMessages") else { return Vec::new() };
    waiting.retain(is_typed);
    waiting
}

/// Take what the person sent out of `chat`, oldest first, and leave it stopped.
fn give_back(database: &Database, chat: &str) -> Result<Vec<String>, Error> {
    let Some(now) = head(database, chat)? else { return Ok(Vec::new()) };
    let mut back = Vec::new();
    for message in &typed(&now) {
        edit_pending_messages(database, chat, PendingMessageEdit::Remove(text(message, "id")))?;
        let shown = string(message, "displayContent").unwrap_or_else(|| text(message, "content"));
        back.extend(Some(js_trim(shown).to_owned()).filter(|shown| !shown.is_empty()));
    }
    if !OVER.contains(&text(&now, "status")) {
        update(database, chat, vec![("status", Js::str("cancelled")), ("endTime", now_iso())])?;
    }
    Ok(back)
}

impl ChatEnds {
    /// `None` unless this process owns the queues, the chats and what they run.
    pub fn new(stores: &Stores) -> Option<Self> {
        Some(Self {
            chats: stores.chats.clone()?,
            queues: stores.queue.clone()?,
            locks: stores.chat_delivery.as_ref().map(ChatDelivery::locks).unwrap_or_default(),
            running_work: stores.running_work.clone()?,
            turns: OnceLock::new(),
        })
    }

    /// The answer to a `chat-act` that ends work; `None` for any other.
    pub async fn act(&self, body: &Value) -> Option<Result<Value, String>> {
        let args = &body["args"];
        let reason = || {
            fail_reason(&match args["reason"].as_str() {
                Some(reason) => {
                    JsInput { kind: "string".to_owned(), number: None, text: reason.to_owned() }
                }
                None => JsInput::undefined(),
            })
        };
        Some(match body["act"].as_str()? {
            "stop" => self.stop(body["chatId"].as_str()?).await.map(|stopped| match stopped {
                Stopped::Done(done) => json!({ "done": done }),
                Stopped::Idle(status) => json!({ "refused": {
                    "status": 409, "code": "CONFLICT",
                    "message": format!("Process is already in terminal state: {status}"),
                } }),
                Stopped::Refused { status, code, message } => {
                    json!({ "refused": { "status": status, "code": code, "message": message } })
                }
            }),
            "force-fail" => self.force_fail(args["task"].as_str()?, &reason()).await,
            "force-fail-running" => self.force_fail_running(&reason()).await,
            _ => return None,
        })
    }

    /// Whether a task of `chat` waits or runs, or a stopped turn of it has not
    /// stored its end yet.
    pub fn is_active(&self, chat: &str) -> bool {
        !self.open(chat).is_empty() || self.turns.get().is_some_and(|turns| turns.is_running(chat))
    }

    /// The tasks of `chat` that wait or run.
    fn open(&self, chat: &str) -> Vec<Open> {
        let of = self.queues.read(None, |queue| {
            let waiting = queue.tasks.items().filter(|item| item.get("kind").is_none());
            let all = waiting.map(|task| (task, false));
            let all = all.chain(queue.tasks.running().map(|task| (task, true)));
            let open = all.filter_map(|(task, running)| {
                let id = text(task, "id").to_owned();
                let of = chat_of(task).unwrap_or_else(|| format!("{QUEUE_PREFIX}{id}"));
                (of == chat).then(|| Open {
                    queue: queue.id,
                    id,
                    running,
                    compacts: text(&task.prop("payload"), "kind") == "compact",
                    stoppable: task.prop("config").prop("cancelRunning") != Js::Bool(false),
                })
            });
            open.collect::<Vec<_>>()
        });
        of.into_iter().flatten().collect()
    }

    /// Stop `chat` as its Stop button does. A turn that ran has stored its end
    /// by then, unless that takes long.
    pub async fn stop(&self, chat: &str) -> Result<Stopped, String> {
        let _held = self.locks.hold(chat).await;
        let id = chat.to_owned();
        let now = self.chats.transaction(move |database| head(database, &id)).await?;
        let open = self.open(chat);
        if now.is_none() && open.is_empty() {
            return Ok(refused(404, "NOT_FOUND", "Conversation not found"));
        }
        let status = now.as_ref().map_or("queued", |now| text(now, "status")).to_owned();
        let over = OVER.contains(&&*status);
        let sent = now.as_ref().is_some_and(|now| !typed(now).is_empty());
        if open.iter().any(|task| task.running && (task.compacts || !task.stoppable)) {
            return Ok(refused(409, "CONFLICT", "This running operation cannot be cancelled."));
        }
        let commands = match self.running_work.stop(chat).await {
            Ok(stopped) => stopped,
            Err(error) => return Ok(refused(409, "BACKGROUND_STOP_FAILED", error)),
        };
        if over && open.is_empty() && !sent {
            return Ok(match commands {
                true => Stopped::Done(json!({ "backgroundTasksStopped": true })),
                false => Stopped::Idle(status),
            });
        }
        if now.is_some() && !over {
            let id = chat.to_owned();
            let stopping = vec![("status", Js::str("cancelling"))];
            self.chats.transaction(move |database| update(database, &id, stopping)).await?;
        }
        eprintln!("[Process] cancel id={chat} prevStatus={status}");
        for task in &open {
            self.queues.make(task.queue, "cancelTask", &[Js::str(&*task.id)])?;
        }
        if let Some(turns) = self.turns.get() {
            turns.stop_turn(chat).await;
        }
        let id = chat.to_owned();
        let back = self.chats.transaction(move |database| give_back(database, &id)).await?;
        if !self.open(chat).is_empty() {
            return Err("Conversation task was not cancelled.".into());
        }
        Ok(Stopped::Done(match back.is_empty() {
            true => json!({}),
            false => json!({ "restoredMessages": back }),
        }))
    }

    /// Mark the running `task` failed, and end its work.
    async fn force_fail(&self, task: &str, reason: &str) -> Result<Value, String> {
        let has = |queue: crate::task_queues::RepoQueue| {
            queue.tasks.task(task).is_some().then_some(queue.id)
        };
        let queue = self.queues.read(None, has).into_iter().flatten().next();
        let failed = match queue {
            Some(queue) => {
                let args = [Js::str(task), Js::str(reason)];
                self.queues.make(queue, "forceFailTask", &args)? == Js::Bool(true)
            }
            None => false,
        };
        if !failed {
            let message = "Task not found or not running";
            return Ok(json!({ "refused": { "status": 404, "message": message } }));
        }
        eprintln!("[Queue] force-fail task={task}");
        self.running_work.failed(task, reason).await;
        Ok(json!({ "done": { "forceFailed": true } }))
    }

    /// Mark every running task failed, and end their work; how many.
    async fn force_fail_running(&self, reason: &str) -> Result<Value, String> {
        let running = self.queues.read(None, |queue| {
            let tasks = queue.tasks.running().map(|task| text(task, "id").to_owned());
            (queue.id, tasks.collect::<Vec<_>>())
        });
        let mut count = 0.0;
        for (queue, tasks) in &running {
            if !tasks.is_empty() {
                let failed = self.queues.make(*queue, "forceFailRunning", &[Js::str(reason)])?;
                count += failed.to_number();
            }
        }
        eprintln!("[Queue] force-fail-running count={count}");
        let tasks = running.iter().flat_map(|(_, tasks)| tasks);
        let ends = tasks.map(|task| self.running_work.failed(task, reason));
        futures_util::future::join_all(ends).await;
        Ok(json!({ "done": count as u64 }))
    }
}
