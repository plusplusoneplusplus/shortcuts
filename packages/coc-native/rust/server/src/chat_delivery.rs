//! The server's own messages to chats, when this front owns them
//! (`COC_STORE_OWNER_CHAT_DELIVERY=server`, which needs the chat database and
//! the task queues here too): what a due cron or wake-up says.
//!
//! A message has a receipt, a name that is the same whenever the same message
//! is sent again. [`ChatDelivery::send`] stores the message in its chat
//! (`pendingMessages`) and the receipt, in one transaction, and then queues
//! the task that gives it its turn. When the task starts, the message becomes
//! the turn, again in one transaction. So a sender that can't tell how far it
//! got, because either process went away, sends again with the same receipt,
//! and the message arrives once.
//!
//! A task's end is read from the stored queue, so [`ChatDelivery::outcome`]
//! can be asked after a restart too.
//!
//! What changes a chat's messages or its work does so with the chat's lock
//! ([`ChatLocks`]). Both processes take it: Node's `ProcessOperationAdmission`
//! holds `chat_delivery/lock`, a stream whose first line says that the lock is
//! held and whether it had to wait. It is free again once the stream ends,
//! however Node's side of it ended. Whoever holds the lock of a chat must not
//! call anything in the other process that takes it.
//!
//! Node still queues the task (`queue-change`), as it makes every change of a
//! queue first, and a message a person sends still goes through Node.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use coc_base::store_owner::StoreId;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::processes::waiting_message::{self, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error, Parameters, Row, Value as SqlValue};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{
    edit_pending_messages, get_process_head_json, PendingMessageEdit,
};
use coc_native_core::store::queue::get_request_task_row;
use coc_native_core::store::relay::has_relay_user_turn;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::{mpsc, OwnedMutexGuard};

use crate::chat_database::ChatDatabase;
use crate::internal::{argument, Registry};
use crate::rpc::{self, Upstream};
use crate::task_queues::TaskQueues;

/// The receipts, by the workspace of their chat.
const COLLECTION: &str = "chat-message-receipts";
/// How long a receipt is kept: longer than a sender goes on asking.
const KEEP_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// Why a message without a turn failed, as Node's `executeFollowUp` says it.
const CANCELLED: &str = "Follow-up cancelled";

/// The lock of each chat that is changed now or waited for.
#[derive(Clone, Default)]
pub struct ChatLocks(Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>);

impl ChatLocks {
    /// The lock of `chat`, held until it is dropped, and whether another held
    /// it before. Who asked first gets it first.
    pub async fn hold(&self, chat: &str) -> (OwnedMutexGuard<()>, bool) {
        let lock = {
            let mut locks = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            // Those that nobody holds or waits for.
            locks.retain(|_, lock| Arc::strong_count(lock) > 1);
            Arc::clone(locks.entry(chat.to_owned()).or_default())
        };
        match Arc::clone(&lock).try_lock_owned() {
            Ok(held) => (held, false),
            Err(_) => (lock.lock_owned().await, true),
        }
    }
}

/// How the turn of a message ended.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Completed,
    Failed(String),
    /// Stopped while it ran.
    Stopped,
    /// Taken out of the chat before it ran.
    Removed,
}

impl Outcome {
    /// Why the message has no good turn.
    pub fn failure(self) -> Option<String> {
        match self {
            Self::Completed => None,
            Self::Failed(error) => Some(error),
            Self::Stopped | Self::Removed => Some(CANCELLED.to_owned()),
        }
    }
}

/// A message to `chat`. `name` is what the queue calls its task.
pub struct Message<'a> {
    pub chat: &'a str,
    pub note: Note<'a>,
    pub name: Option<&'a str>,
}

/// Where a message is.
enum Place {
    /// The chat does not exist.
    NoChat,
    /// In the chat, without a task.
    Waits(Js),
    /// Its task waits or runs.
    Queued,
    Over(Outcome),
}

#[derive(Deserialize)]
struct Context {
    queue: Option<u64>,
}

#[derive(Clone)]
pub struct ChatDelivery {
    chats: ChatDatabase,
    queues: TaskQueues,
    locks: ChatLocks,
}

impl ChatDelivery {
    pub fn new(chats: ChatDatabase, queues: TaskQueues) -> Self {
        Self { chats, queues, locks: ChatLocks::default() }
    }

    /// The lock Node takes.
    pub fn register(&self, registry: &mut Registry) {
        let locks = self.locks.clone();
        registry.register_stream(StoreId::ChatDelivery.as_str(), "lock", move |body| {
            let locks = locks.clone();
            async move {
                #[derive(Deserialize)]
                struct Lock {
                    chat: String,
                }
                let Lock { chat } = argument(body)?;
                // Node going away while this waits drops it.
                let (held, contended) = locks.hold(&chat).await;
                let (lines, answer) = mpsc::channel(1);
                let _ = lines.try_send(json!({ "contended": contended }));
                tokio::spawn(async move {
                    lines.closed().await;
                    drop(held);
                });
                Ok(answer)
            }
        });
    }

    /// Give `message` to its chat, unless its receipt says that this was done,
    /// and answer how its turn ended. An error leaves open how far it got:
    /// send it again.
    pub async fn send(&self, node: &Upstream, message: &Message<'_>) -> Result<Outcome, String> {
        // Before the first look, so that no end is missed.
        let mut ended = self.queues.listen();
        let receipt = message.note.receipt;
        self.store(node, message).await?;
        loop {
            match self.admit(node, message).await? {
                Place::NoChat => return Ok(Outcome::Failed(no_chat(message.chat))),
                Place::Over(outcome) => return Ok(outcome),
                Place::Waits(_) | Place::Queued => {}
            }
            loop {
                let task = ended.recv().await.ok_or("the task queue closed")?;
                if task.payload.prop("relayRequestId") == Js::str(receipt) {
                    break;
                }
            }
        }
    }

    /// Store the message in its chat, once.
    async fn store(&self, node: &Upstream, message: &Message<'_>) -> Result<(), String> {
        let _held = self.locks.hold(message.chat).await;
        let chat = message.chat.to_owned();
        let note = message.note.clone();
        let (receipt, text, model) =
            (note.receipt.to_owned(), note.text.to_owned(), note.model.map(str::to_owned));
        let source = note.source;
        let stored = self.chats.transaction(move |database| {
            let Some(head) = head(database, &chat)? else { return Ok(false) };
            let receipts = Documents::new(database.clone(), COLLECTION)?;
            let now = now_millis();
            receipts.delete_older_than(now - KEEP_MS)?;
            let workspace = workspace(&head);
            if receipts.get(&workspace, &receipt)?.is_some() {
                return Ok(false);
            }
            let note = Note { receipt: &receipt, text: &text, model: model.as_deref(), source };
            let waiting = waiting_message::waiting(&head, &note, &iso_from_millis(now)).to_json();
            edit_pending_messages(database, &chat, PendingMessageEdit::Append(&waiting))?;
            receipts.put(&workspace, &receipt, &json!({ "chatId": chat }).to_string(), now)?;
            Ok(true)
        });
        if stored.await? {
            let changed = json!({ "chatId": message.chat, "change": "updated" });
            rpc::send_event(node, "chat-changed", &changed).await;
        }
        Ok(())
    }

    /// Where the message is, once it has its task if it can have one.
    async fn admit(&self, node: &Upstream, message: &Message<'_>) -> Result<Place, String> {
        let _held = self.locks.hold(message.chat).await;
        let chat = message.chat.to_owned();
        let read = {
            let chat = chat.clone();
            self.chats.transaction(move |database| head(database, &chat))
        };
        let Some(head) = read.await? else { return Ok(Place::NoChat) };
        let repo = workspace(&head);
        // Answers once every change of the queues is stored.
        let context = json!({ "repoId": repo, "create": true });
        let Context { queue } = rpc::query_as(node, "queue-context", &context)
            .await
            .map_err(|error| error.to_string())?;
        let place = |receipt: &str| {
            let (chat, receipt) = (chat.clone(), receipt.to_owned());
            self.chats.transaction(move |database| place(database, &chat, &receipt))
        };
        let Place::Waits(chat_now) = place(message.note.receipt).await? else {
            return place(message.note.receipt).await;
        };
        let queue = queue.ok_or_else(|| format!("no queue for the repo of chat {chat}"))?;
        // Those that came before it go first.
        for waiting in waiting_messages(&chat_now) {
            let own = waiting.prop("id") == Js::str(message.note.receipt);
            let name = message.name.filter(|_| own);
            let task = waiting_message::task(&chat_now, &waiting, &repo, name);
            let id = task.prop("id").js_string();
            if !self.chats.transaction(move |database| has_task(database, &id)).await? {
                let args = Js::Arr(vec![task]).stringify();
                let body = json!({ "queue": queue, "op": "enqueue", "args": args });
                rpc::query_and_wait(node, "queue-change", &body)
                    .await
                    .map_err(|error| error.to_string())?;
            }
            if own {
                break;
            }
        }
        place(message.note.receipt).await
    }
}

/// What Node says of a chat that is not there.
fn no_chat(chat: &str) -> String {
    format!("Process not found: {chat}")
}

fn head(database: &Database, chat: &str) -> Result<Option<Js>, Error> {
    Ok(get_process_head_json(database, chat, true)?.as_deref().and_then(Js::parse))
}

fn workspace(chat: &Js) -> String {
    match chat.prop("metadata").prop("workspaceId") {
        Js::Str(id) => id,
        _ => String::new(),
    }
}

fn waiting_messages(chat: &Js) -> Vec<Js> {
    match chat.prop("pendingMessages") {
        Js::Arr(messages) => messages,
        _ => Vec::new(),
    }
}

fn has_task(database: &Database, id: &str) -> Result<bool, Error> {
    let id = Parameters::Positional(vec![SqlValue::Text(id.to_owned())]);
    Ok(database.prepare("SELECT 1 FROM queue_tasks WHERE id = ?").get(&id)?.is_some())
}

/// Where the message with `receipt` is, by what is stored.
fn place(database: &Database, chat: &str, receipt: &str) -> Result<Place, Error> {
    let column = |row: &Row, name: &str| match row.get(name) {
        Some(SqlValue::Text(text)) => Some(text.clone()),
        _ => None,
    };
    if let Some(task) = get_request_task_row(database, receipt)? {
        let ran = !matches!(task.get("started_at"), None | Some(SqlValue::Null));
        return Ok(match column(&task, "status").unwrap_or_default().as_str() {
            "completed" => Place::Over(Outcome::Completed),
            "failed" => {
                let error = column(&task, "error").unwrap_or_else(|| CANCELLED.to_owned());
                Place::Over(Outcome::Failed(error))
            }
            "cancelled" if ran => Place::Over(Outcome::Stopped),
            "cancelled" => Place::Over(Outcome::Removed),
            _ => Place::Queued,
        });
    }
    let Some(head) = head(database, chat)? else { return Ok(Place::NoChat) };
    let own = |message: &Js| message.prop("id") == Js::str(receipt);
    if waiting_messages(&head).iter().any(own) {
        return Ok(Place::Waits(head));
    }
    // Its task has left the history.
    let ran = has_relay_user_turn(database, chat, receipt)?;
    Ok(Place::Over(if ran { Outcome::Completed } else { Outcome::Removed }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_chat_has_one_holder_at_a_time_and_others_wait_in_turn() {
        let locks = ChatLocks::default();
        let (first, contended) = locks.hold("a").await;
        assert!(!contended);
        assert!(!locks.hold("b").await.1, "each chat has its own");
        let (told, mut order) = mpsc::unbounded_channel();
        for name in ["second", "third"] {
            let (locks, told) = (locks.clone(), told.clone());
            tokio::spawn(async move {
                let held = locks.hold("a").await;
                let _ = told.send((name, held.1));
            });
            tokio::task::yield_now().await;
        }
        assert!(order.try_recv().is_err());
        drop(first);
        assert_eq!(order.recv().await, Some(("second", true)));
        assert_eq!(order.recv().await, Some(("third", true)));
        assert!(!locks.hold("a").await.1);
        assert_eq!(locks.0.lock().unwrap().len(), 1, "locks nobody needs are dropped");
    }
}
