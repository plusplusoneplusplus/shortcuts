//! The server's own messages to chats, which only this process sends (it needs
//! the chat database and the task queues here too): what a due cron or wake-up
//! says, and what a pull request watch, a canvas extension, a chat of another
//! project or a project thread (`thread_results`) does.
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
//! A pull request fix or a reply is only handed over
//! ([`ChatDelivery::hand_over`]): its sender hears of its end elsewhere. Node
//! drops a fix that is out of date by its turn.
//! [`ChatDelivery::post`] adds a line that no agent answers.
//!
//! What an agent says to a chat is accepted once it is stored
//! ([`ChatDelivery::accept`]): nobody sends it again, so this process sees to
//! its task. So is what a project on another server says
//! ([`ChatDelivery::receive`]); Node takes it from the channel between servers
//! and answers that server, which sends it again until then.
//!
//! A task that was cut off right after its start, before the message became
//! the turn, does not run again. So each start gives every message that still
//! waits in its chat its task ([`ChatDelivery::start`]), whoever sent it. The
//! cut-off task itself is gone by then, or failed when a request still needs it.
//!
//! What a person sends ([`ChatDelivery::deliver`], in `person`) waits in the
//! chat the same way for a moment, until its task is queued.
//!
//! What changes a chat's messages or its work does so with the chat's lock
//! ([`ChatLocks`]). Both processes take it: Node's `ProcessOperationAdmission`
//! holds `chat_delivery/lock`, a stream whose first line says that the lock is
//! held and whether it had to wait. It is free again once the stream ends,
//! however Node's side of it ended. Whoever holds the lock of a chat must not
//! call anything in the other process that takes it.
//!
//! A message can also join a turn that runs ([`ChatDelivery::join`], in
//! `steer`).
//!
//! Node still queues the task (`queue-change`), as it makes every change of a
//! queue first, and gives messages to the turns it runs itself.

mod person;
mod steer;

pub use steer::Joining;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::processes::waiting_message::{self, peer_refusal, task_id, Kind, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error, Row, Value as SqlValue};
use coc_native_core::store::conversation::{claim_turn_index, touch_process};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{
    edit_pending_messages, get_process_head_json, get_process_json, insert_turn_json,
    PendingMessageEdit,
};
use coc_native_core::store::queue::{get_request_task_row, has_open_task, has_task_of_message};
use coc_native_core::store::queue_persistence::INTERRUPTED_BY_RESTART;
use coc_native_core::store::relay::{has_relay_receipt_turn, has_relay_user_turn};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::{mpsc, OwnedMutexGuard};

use crate::chat_database::ChatDatabase;
use crate::internal::{argument, ChannelError, ErrorCode, Registry};
use crate::rpc::{self, Upstream};
use crate::task_queues::TaskQueues;

pub use person::Delivered;

/// The receipts, by the workspace of their chat.
const COLLECTION: &str = "chat-message-receipts";
/// How long a receipt is kept: longer than a sender goes on asking.
const KEEP_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// How long to wait after a message could not get its task; doubled each time.
const FIRST_RETRY: Duration = Duration::from_secs(1);
const LAST_RETRY: Duration = Duration::from_secs(60);
/// Why a message without a turn failed, as Node's `executeFollowUp` says it.
pub(crate) const CANCELLED: &str = "Follow-up cancelled";
/// Why a chat gets no fix or reply, as Node's `deliverOnce` says it.
pub(crate) const STOPPED: &str = "Review parent has been stopped";
/// Why a chat has no canvas extensions, as Node's `conversation-callbacks.ts` says it.
pub(crate) const NO_CANVASES: &str =
    "Canvas conversation is missing, archived or owned by another workspace";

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

/// What a project on another server says to a chat here.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FromPeer {
    workspace_id: String,
    chat_id: String,
    receipt: String,
    content: String,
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
    /// Set once Node is up.
    node: Arc<OnceLock<Upstream>>,
    /// The turns this process runs, if it runs any.
    turns: Arc<OnceLock<steer::Turns>>,
    /// The waiting messages that join their turn once its agent has started.
    early: Arc<Mutex<HashSet<String>>>,
}

impl ChatDelivery {
    pub fn new(chats: ChatDatabase, queues: TaskQueues) -> Self {
        Self {
            chats,
            queues,
            locks: ChatLocks::default(),
            node: Arc::default(),
            turns: Arc::default(),
            early: Arc::default(),
        }
    }

    /// The chats' locks, which Node's changes of a chat take too.
    pub fn locks(&self) -> ChatLocks {
        self.locks.clone()
    }

    /// The lock Node takes, and what it brings from other servers.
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
        let this = self.clone();
        registry.register(StoreId::ChatDelivery.as_str(), "receive", move |body| {
            let this = this.clone();
            async move {
                let received = this.receive(argument(body)?).await;
                let received =
                    received.map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                Ok(json!({ "refused": received.err() }))
            }
        });
    }

    /// [`Self::receive`] for a message that came over the event channel, in
    /// this process (`own_peers`).
    pub(crate) async fn receive_from_peer(
        &self,
        workspace: &str,
        chat: &str,
        receipt: &str,
        content: &str,
    ) -> Result<Result<(), String>, String> {
        let message = FromPeer {
            workspace_id: workspace.to_owned(),
            chat_id: chat.to_owned(),
            receipt: receipt.to_owned(),
            content: content.to_owned(),
        };
        self.receive(message).await
    }

    /// Whether `chat` was given the message with `receipt`; false for a chat
    /// that is not there.
    pub(crate) async fn knows(&self, chat: &str, receipt: &str) -> Result<bool, String> {
        let (chat, receipt) = (chat.to_owned(), receipt.to_owned());
        self.chats
            .transaction(move |database| match head(database, &chat)? {
                Some(head) => is_known(database, &head, &receipt),
                None => Ok(false),
            })
            .await
    }

    /// Take a message of a project on another server: it joins the chat's
    /// running turn if that can take it, and gets a turn of its own otherwise. The inner error is why the chat never takes it. An
    /// error leaves open how far it got: receive it again.
    async fn receive(&self, message: FromPeer) -> Result<Result<(), String>, String> {
        let node = self.node.get().ok_or("the Node server is not connected yet")?;
        let FromPeer { workspace_id, chat_id, receipt, content } = &message;
        if receipt.trim().is_empty() || content.trim().is_empty() {
            return Ok(Err("Invalid tracked follow-up".to_owned()));
        }
        let note =
            Note { receipt, text: content, model: None, source: Js::Undef, kind: Kind::Peer };
        let read = {
            let (workspace_id, chat, receipt) =
                (workspace_id.clone(), chat_id.clone(), receipt.clone());
            self.chats.transaction(move |database| {
                let chat_now = head(database, &chat)?.filter(|now| workspace(now) == workspace_id);
                let Some(chat_now) = chat_now else {
                    return Ok(Err("Remote follow-up owner is unavailable".to_owned()));
                };
                let known = is_known(database, &chat_now, &receipt)?;
                let refused = peer_refusal(&chat_now).filter(|_| !known);
                Ok(refused.map_or(Ok(known), |why| Err(why.to_owned())))
            })
        };
        match read.await? {
            Err(refused) => return Ok(Err(refused)),
            Ok(true) => {}
            Ok(false) => {
                let joining = Joining {
                    chat: chat_id,
                    workspace: workspace_id,
                    receipt,
                    text: content,
                    from: Js::Undef,
                };
                if self.join(node, &joining).await? {
                    return Ok(Ok(()));
                }
            }
        }
        self.accept(node, &Message { chat: chat_id, note, name: None }).await
    }

    /// Give `message` to its chat, unless its receipt says that this was done,
    /// and answer how its turn ended. An error leaves open how far it got:
    /// send it again.
    pub async fn send(&self, node: &Upstream, message: &Message<'_>) -> Result<Outcome, String> {
        self.send_then(node, message, || {}).await
    }

    /// [`ChatDelivery::send`], calling `handed_over` once the chat has the
    /// message (queued, waiting or already over) and before its turn is awaited.
    pub async fn send_then(
        &self,
        node: &Upstream,
        message: &Message<'_>,
        handed_over: impl FnOnce(),
    ) -> Result<Outcome, String> {
        // Before the first look, so that no end is missed.
        let mut ended = self.queues.listen();
        let receipt = message.note.receipt;
        if let Err(refused) = self.store(node, message, Js::Undef).await? {
            return Ok(Outcome::Failed(refused));
        }
        let mut handed_over = Some(handed_over);
        loop {
            let place = self.admit(node, message).await?;
            if let Some(handed_over) = handed_over.take() {
                handed_over();
            }
            match place {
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

    /// Give `message` to its chat as [`ChatDelivery::send`] does, but don't
    /// wait for its turn. The inner error is why the chat does not get it.
    pub async fn hand_over(
        &self,
        node: &Upstream,
        message: &Message<'_>,
    ) -> Result<Result<(), String>, String> {
        if let Err(refused) = self.store(node, message, Js::Undef).await? {
            return Ok(Err(refused));
        }
        Ok(match self.admit(node, message).await? {
            Place::NoChat => Err(no_chat(message.chat)),
            Place::Over(Outcome::Removed) => Err(CANCELLED.to_owned()),
            Place::Waits(_) | Place::Queued | Place::Over(_) => Ok(()),
        })
    }

    /// Take what an agent says to a chat. Once this answers, the message is in
    /// the chat, once, and gets its turn, whatever is restarted meanwhile. The
    /// inner error is why the chat does not get it.
    pub async fn accept(
        &self,
        node: &Upstream,
        message: &Message<'_>,
    ) -> Result<Result<(), String>, String> {
        self.accept_with(node, message, Js::Undef).await
    }

    /// [`ChatDelivery::accept`] of a message with `files`, which
    /// `queue_ops::create::save_attachments` saved. Its turn removes them;
    /// unless the chat has the message, the caller does.
    pub async fn accept_with(
        &self,
        node: &Upstream,
        message: &Message<'_>,
        files: Js,
    ) -> Result<Result<(), String>, String> {
        if let Err(refused) = self.store(node, message, files).await? {
            return Ok(Err(refused));
        }
        let (chat, receipt) = (message.chat.to_owned(), message.note.receipt.to_owned());
        match self.admit(node, message).await {
            Ok(Place::NoChat) => return Ok(Err(no_chat(&chat))),
            Ok(_) => {}
            Err(error) => {
                eprintln!("[coc-server] a message of chat {chat} has to wait: {error}");
                tokio::spawn(
                    self.clone().pay(node.clone(), Waiting { chat, receipt, wakes: true }),
                );
            }
        }
        Ok(Ok(()))
    }

    /// See to the messages a restart left without a task.
    pub async fn start(self, node: Upstream) {
        let _ = self.node.set(node.clone());
        let left = |database: &Database| {
            let left = left_waiting(database)?;
            left.iter().try_for_each(|message| person::finish(database, message))?;
            Ok(left)
        };
        match self.chats.transaction(left).await {
            Ok(left) => {
                for message in left {
                    tokio::spawn(self.clone().pay(node.clone(), message));
                }
            }
            Err(error) => {
                crate::startup_retry::say(format_args!(
                    "[coc-server] reading the messages of chats failed: {error}"
                ));
            }
        }
    }

    /// Give a stored message its task, however long that takes.
    async fn pay(self, node: Upstream, Waiting { chat, receipt, wakes }: Waiting) {
        let kind = if wakes { Kind::Chat { mode: None, effort: None } } else { Kind::Reply };
        let note = Note { receipt: &receipt, text: "", model: None, source: Js::Undef, kind };
        let message = Message { chat: &chat, note, name: None };
        let mut wait = FIRST_RETRY;
        while self.admit(&node, &message).await.is_err() {
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(LAST_RETRY);
        }
    }

    /// Give the stored `message` its task, if a restart left it without.
    pub async fn hand_on(&self, node: &Upstream, message: &Message<'_>) -> Result<(), String> {
        self.admit(node, message).await.map(drop)
    }

    /// Add to `chat` the messages that `messages` gives for it, in one step with
    /// what that changes itself, and see that each gets its turn. The caller
    /// gives a message once.
    pub async fn put_back(
        &self,
        node: &Upstream,
        chat: &str,
        messages: impl FnOnce(&Database, &Js) -> Result<Vec<Js>, Error> + Send + 'static,
    ) -> Result<(), String> {
        let last = {
            let _held = self.locks.hold(chat).await;
            let chat = chat.to_owned();
            let put = self.chats.transaction(move |database| {
                let Some(before) = head(database, &chat)? else { return Ok(None) };
                let messages = messages(database, &before)?;
                let Some(now) = head(database, &chat)? else { return Ok(None) };
                let (receipts, wakes) =
                    (Documents::new(database.clone(), COLLECTION)?, !is_stopped(&now));
                let stored = json!({ "chatId": chat, "wakes": wakes }).to_string();
                for message in &messages {
                    edit_pending_messages(
                        database,
                        &chat,
                        PendingMessageEdit::Append(&message.to_json()),
                    )?;
                    let receipt = message.prop("id").js_string();
                    receipts.put(&workspace(&now), &receipt, &stored, now_millis())?;
                }
                let last = messages.last().map(|message| message.prop("id").js_string());
                Ok(last.map(|receipt| Waiting { chat, receipt, wakes }))
            });
            put.await?
        };
        tell_changed(node, chat).await;
        if let Some(last) = last {
            self.chats.tell_server_message(chat);
            tokio::spawn(self.clone().pay(node.clone(), last));
        }
        Ok(())
    }

    /// [`Self::put_back`] of messages that came from another server; one the
    /// chat has already changes nothing.
    pub async fn take_over(
        &self,
        node: &Upstream,
        chat: &str,
        messages: Vec<Js>,
    ) -> Result<(), String> {
        let new = |database: &Database, chat: &Js| {
            let mut new = Vec::new();
            for message in messages {
                if !is_known(database, chat, &message.prop("id").js_string())? {
                    new.push(message);
                }
            }
            Ok(new)
        };
        self.put_back(node, chat, new).await
    }

    /// Add a line of the server's own to a chat, once per `receipt`, that the
    /// agent neither answers nor sees. Whether it is there: a chat that works
    /// or waits for an answer does not take it now.
    pub async fn post(
        &self,
        node: &Upstream,
        chat: &str,
        receipt: &str,
        text: &str,
    ) -> Result<bool, String> {
        let _held = self.locks.hold(chat).await;
        let read = {
            let chat = chat.to_owned();
            self.chats.transaction(move |database| head(database, &chat))
        };
        let head_now = read.await?.ok_or_else(|| no_chat(chat))?;
        self.queue_of(node, &workspace(&head_now)).await?;
        let (id, receipt, text) = (chat.to_owned(), receipt.to_owned(), text.to_owned());
        let posted = self.chats.transaction(move |database| {
            if has_relay_receipt_turn(database, &id, &receipt)? {
                return Ok((true, false));
            }
            let Some(head) = head(database, &id)? else { return Ok((false, false)) };
            if is_busy(database, &head)? {
                return Ok((false, false));
            }
            let now = iso_from_millis(now_millis());
            let turn = Js::obj(vec![
                ("role", Js::str("assistant")),
                ("content", Js::str(text)),
                ("timestamp", Js::str(&now)),
                ("turnIndex", Js::Num(claim_turn_index(database, &id, false)? as f64)),
                ("timeline", Js::Arr(Vec::new())),
                ("displayOnly", Js::Bool(true)),
                ("relayRequestId", Js::str(receipt)),
            ]);
            insert_turn_json(database, &id, &turn.to_json())?;
            touch_process(database, &id, &now, None)?;
            Ok((true, true))
        });
        let (there, new) = posted.await?;
        if new {
            tell_changed(node, chat).await;
        }
        Ok(there)
    }

    /// Node's number for the queue of `repo`, once every change of the queues
    /// is stored.
    async fn queue_of(&self, node: &Upstream, repo: &str) -> Result<Option<u64>, String> {
        let body = json!({ "repoId": repo, "create": true });
        let answer = rpc::query_as::<Context>(node, "queue-context", &body).await;
        Ok(answer.map_err(|error| error.to_string())?.queue)
    }

    /// Store the message in its chat, once; the inner error is why the chat
    /// does not take it.
    async fn store(
        &self,
        node: &Upstream,
        message: &Message<'_>,
        files: Js,
    ) -> Result<Result<(), String>, String> {
        let _held = self.locks.hold(message.chat).await;
        let chat = message.chat.to_owned();
        let note = message.note.clone();
        let (receipt, text, model) =
            (note.receipt.to_owned(), note.text.to_owned(), note.model.map(str::to_owned));
        let (source, kind) = (note.source, note.kind);
        let name = message.name.map(Js::str);
        let stored = self.chats.transaction(move |database| {
            let Some(head) = head(database, &chat)? else { return Ok(Ok(false)) };
            let receipts = Documents::new(database.clone(), COLLECTION)?;
            let now = now_millis();
            receipts.delete_older_than(now - KEEP_MS)?;
            if is_known(database, &head, &receipt)? {
                return Ok(Ok(false));
            }
            if let Some(refused) = peer_refusal(&head).filter(|_| kind == Kind::Peer) {
                return Ok(Err(refused.to_owned()));
            }
            if kind == Kind::Canvas && head.prop("archived").truthy() {
                return Ok(Err(NO_CANVASES.to_owned()));
            }
            if !kind.wakes_stopped() && is_stopped(&head) {
                return Ok(Err(STOPPED.to_owned()));
            }
            let model = model.as_deref();
            let note = Note { receipt: &receipt, text: &text, model, source, kind };
            let whole = match kind {
                Kind::Peer => get_process_json(database, &chat)?.as_deref().and_then(Js::parse),
                _ => None,
            };
            let chat_now = whole.as_ref().unwrap_or(&head);
            let mut waiting = waiting_message::waiting(chat_now, &note, &iso_from_millis(now));
            waiting_message::add_files(&mut waiting, &files);
            if let Some(name) = &name {
                waiting.set("taskName", name.clone());
            }
            let waiting = PendingMessageEdit::Append(&waiting.to_json());
            edit_pending_messages(database, &chat, waiting)?;
            let mut stored = json!({ "chatId": chat });
            if matches!(kind, Kind::Chat { .. } | Kind::Peer) {
                stored["wakes"] = true.into();
            }
            receipts.put(&workspace(&head), &receipt, &stored.to_string(), now)?;
            Ok(Ok(true))
        });
        Ok(match stored.await? {
            Err(refused) => Err(refused),
            Ok(new) => {
                if new {
                    tell_changed(node, message.chat).await;
                    self.chats.tell_server_message(message.chat);
                }
                Ok(())
            }
        })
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
        let queue = self.queue_of(node, &repo).await?;
        let place = |receipt: &str| {
            let (chat, receipt) = (chat.clone(), receipt.to_owned());
            self.chats.transaction(move |database| place(database, &chat, &receipt))
        };
        let Place::Waits(chat_now) = place(message.note.receipt).await? else {
            return place(message.note.receipt).await;
        };
        // It waits until somebody goes on with the chat.
        if !message.note.kind.wakes_stopped() && is_stopped(&chat_now) {
            return Ok(Place::Waits(chat_now));
        }
        let last = message.note.receipt;
        self.queue_waiting(node, queue, &chat_now, last, None).await?;
        place(message.note.receipt).await
    }

    /// Give the message `last` of `chat` its task in `queue`, and those that
    /// wait before it theirs first. `own` is its task, if not the usual one.
    async fn queue_waiting(
        &self,
        node: &Upstream,
        queue: Option<u64>,
        chat: &Js,
        last: &str,
        mut own: Option<Js>,
    ) -> Result<(), String> {
        let repo = workspace(chat);
        let queue = queue.ok_or_else(|| {
            format!("no queue for the repo of chat {}", chat.prop("id").js_string())
        })?;
        for waiting in waiting_messages(chat) {
            let is_last = waiting.prop("id") == Js::str(last);
            let task = own.take_if(|_| is_last);
            let task = task.unwrap_or_else(|| waiting_message::task(chat, &waiting, &repo));
            let of = (chat.prop("id").js_string(), waiting.prop("id").js_string());
            let queued = self.chats.transaction(move |database| {
                has_task_of_message(database, &task_id(&of.0, &of.1), &of.0, &of.1)
            });
            if !queued.await? {
                let args = Js::Arr(vec![task]).stringify();
                let body = json!({ "queue": queue, "op": "enqueue", "args": args });
                rpc::query_and_wait(node, "queue-change", &body)
                    .await
                    .map_err(|error| error.to_string())?;
            }
            if is_last {
                break;
            }
        }
        Ok(())
    }
}

async fn tell_changed(node: &Upstream, chat: &str) {
    let changed = json!({ "chatId": chat, "change": "updated" });
    rpc::send_event(node, "chat-changed", &changed).await;
}

fn is_stopped(chat: &Js) -> bool {
    matches!(&chat.prop("status"), Js::Str(status) if status == "cancelled" || status == "cancelling")
}

/// Whether the chat works, is about to, or waits for an answer.
fn is_busy(database: &Database, chat: &Js) -> Result<bool, Error> {
    let working = ["created", "queued", "running", "cancelling"];
    let waits = |key: &str| match chat.prop(key) {
        Js::Arr(questions) => !questions.is_empty(),
        other => other.truthy(),
    };
    Ok(matches!(&chat.prop("status"), Js::Str(status) if working.contains(&status.as_str()))
        || waits("pendingAskUser")
        || waits("pendingAskUserAnswer")
        || has_open_task(database, &chat.prop("id").js_string())?)
}

/// What Node says of a chat that is not there.
fn no_chat(chat: &str) -> String {
    format!("Process not found: {chat}")
}

fn head(database: &Database, chat: &str) -> Result<Option<Js>, Error> {
    Ok(get_process_head_json(database, chat, true)?.as_deref().and_then(Js::parse))
}

/// Whether a message of the server's own waits in `chat`: a thread's result, a
/// project's answer, a timer. Its id is its receipt; a person's message has
/// another id.
pub async fn has_server_message(chats: &ChatDatabase, chat: &str) -> bool {
    let chat = chat.to_owned();
    let Ok(Some(chat)) = chats.transaction(move |database| head(database, &chat)).await else {
        return false;
    };
    waiting_messages(&chat).iter().any(|message| {
        let id = message.prop("id");
        id.truthy() && message.prop("relayRequestId").strict_eq(&id)
    })
}

fn workspace(chat: &Js) -> String {
    match chat.prop("metadata").prop("workspaceId") {
        Js::Str(id) => id,
        _ => String::new(),
    }
}

/// Whether `chat` was given the message with `receipt` before.
fn is_known(database: &Database, chat: &Js, receipt: &str) -> Result<bool, Error> {
    let receipts = Documents::new(database.clone(), COLLECTION)?;
    // Without a receipt here, Node may have sent it before this front did.
    Ok(receipts.get(&workspace(chat), receipt)?.is_some()
        || !matches!(
            place(database, &chat.prop("id").js_string(), receipt)?,
            Place::Over(Outcome::Removed)
        ))
}

fn waiting_messages(chat: &Js) -> Vec<Js> {
    match chat.prop("pendingMessages") {
        Js::Arr(messages) => messages,
        _ => Vec::new(),
    }
}

/// A message in a chat, by its receipt.
struct Waiting {
    chat: String,
    receipt: String,
    /// Whether it gets its turn in a chat that was stopped, too.
    wakes: bool,
}

/// The messages with a receipt that wait in their chats, in the chats' order.
fn left_waiting(database: &Database) -> Result<Vec<Waiting>, Error> {
    let receipts = Documents::new(database.clone(), COLLECTION)?;
    let mut chats: HashMap<String, HashMap<String, bool>> = HashMap::new();
    for workspace in receipts.list_workspace_ids()? {
        for (receipt, json) in receipts.list(&workspace)? {
            let stored = Js::parse(&json).unwrap_or(Js::Undef);
            let chat = chats.entry(stored.prop("chatId").js_string()).or_default();
            chat.insert(receipt, stored.prop("wakes").truthy());
        }
    }
    let mut left = Vec::new();
    for (chat, receipts) in chats {
        let Some(head) = head(database, &chat)? else { continue };
        for message in waiting_messages(&head) {
            let receipt = message.prop("id").js_string();
            if let Some(&wakes) = receipts.get(&receipt) {
                left.push(Waiting { chat: chat.clone(), receipt, wakes });
            }
        }
    }
    Ok(left)
}

/// Where the message with `receipt` is, by what is stored.
fn place(database: &Database, chat: &str, receipt: &str) -> Result<Place, Error> {
    let column = |row: &Row, name: &str| match row.get(name) {
        Some(SqlValue::Text(text)) => Some(text.clone()),
        _ => None,
    };
    let waits = |chat: &Js| {
        waiting_messages(chat).iter().any(|message| message.prop("id") == Js::str(receipt))
    };
    if let Some(task) = get_request_task_row(database, receipt)? {
        if column(&task, "error").as_deref() == Some(INTERRUPTED_BY_RESTART) {
            // Cut off before the message became the turn.
            if let Some(chat) = head(database, chat)?.filter(waits) {
                return Ok(Place::Waits(chat));
            }
        }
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
    if waits(&head) {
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
