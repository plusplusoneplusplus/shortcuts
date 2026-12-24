//! Sends the answer to each request that came from WhatsApp back to it, as a
//! reply to the message: the Rust side of coc's
//! `server/messaging/whatsapp-answer-relay.ts`. The requests are the
//! [`Receipts`].
//!
//! An answer longer than a message goes in parts, and each is recorded before
//! and after it is sent. A part whose fate is unknown is never sent again; the
//! rest of an answer goes on where it stopped when WhatsApp connects again.

mod notices;
mod questions;
pub mod requests;

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;
use coc_native_core::connector::whatsapp::chunk_text;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::messaging::request_answer::{
    is_terminal, request_answer, request_failure, request_turn, CANCELLED, EMPTY,
};
use coc_native_core::messaging::whatsapp::format_answer;
use coc_native_core::messaging::whatsapp_receipts::{Receipt, ReceiptKey, Receipts};
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::{get_process_json, get_workspaces_json};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::text;
use crate::messaging_channel::{MessagingChannel, SendFailure};
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::task_queues::{Ended, TaskQueues};
use crate::whatsapp_connection::{Failure, WhatsAppConnection};

/// The longest message, in UTF-16 units.
const MESSAGE_LIMIT: usize = 4096;
/// The longest line above an answer that names its chat.
const HEADER_LIMIT: usize = 140;

#[async_trait]
impl MessagingChannel for WhatsAppConnection {
    fn enabled(&self) -> bool {
        self.is_enabled()
    }

    fn connected(&self) -> bool {
        self.is_ready()
    }

    fn chat_key(&self) -> Option<String> {
        self.group()
    }

    async fn send(&self, text: &str, reply_to: Option<&str>) -> Result<String, SendFailure> {
        Ok(WhatsAppConnection::send(self, text, reply_to).await?)
    }

    async fn react(&self, message_id: &str) -> Result<(), SendFailure> {
        Ok(WhatsAppConnection::react(self, message_id).await?)
    }
}

impl From<Failure> for SendFailure {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::NotConnected => SendFailure::NotConnected,
            failure => SendFailure::Failed(failure.to_string()),
        }
    }
}

/// The chats and tasks the requests went to.
#[async_trait]
pub trait Chats: Send + Sync {
    fn task(&self, id: &str) -> Option<Js>;
    /// A chat with its turns.
    async fn chat(&self, id: &str) -> Result<Option<Js>, String>;
    async fn workspaces(&self) -> Result<Vec<Js>, String>;
}

/// The ones this process has.
pub struct OwnChats {
    pub chats: ChatDatabase,
    pub queues: TaskQueues,
}

#[async_trait]
impl Chats for OwnChats {
    fn task(&self, id: &str) -> Option<Js> {
        self.queues.read(None, |queue| queue.tasks.task(id).cloned()).into_iter().flatten().next()
    }

    async fn chat(&self, id: &str) -> Result<Option<Js>, String> {
        self.chats.chat(id).await
    }

    async fn workspaces(&self) -> Result<Vec<Js>, String> {
        self.chats.workspaces().await
    }
}

/// The saved ones; a database has no tasks.
#[async_trait]
impl Chats for ChatDatabase {
    fn task(&self, _: &str) -> Option<Js> {
        None
    }

    async fn chat(&self, id: &str) -> Result<Option<Js>, String> {
        let id = id.to_owned();
        let chat = self.transaction(move |database| get_process_json(database, &id)).await?;
        Ok(chat.as_deref().and_then(Js::parse))
    }

    async fn workspaces(&self) -> Result<Vec<Js>, String> {
        let workspaces = self.transaction(get_workspaces_json).await?;
        Ok(match Js::parse(&workspaces) {
            Some(Js::Arr(workspaces)) => workspaces,
            _ => Vec::new(),
        })
    }
}

#[derive(Clone)]
pub struct WhatsAppAnswers(Arc<Shared>);

struct Shared {
    receipts: Mutex<Receipts>,
    channel: Arc<dyn MessagingChannel>,
    chats: Arc<dyn Chats>,
    /// The requests whose answer is being sent.
    active: Mutex<HashSet<ReceiptKey>>,
    /// The requests on their way to a chat.
    admitting: Mutex<HashSet<ReceiptKey>>,
    /// Told after each try to send an answer: a notice may follow it now.
    settled: mpsc::UnboundedSender<()>,
}

/// A request on its way to its chat, until this is dropped.
struct Admitting {
    answers: WhatsAppAnswers,
    key: ReceiptKey,
}

impl Drop for Admitting {
    fn drop(&mut self) {
        self.answers.0.admitting().remove(&self.key);
    }
}

/// Ends a try to send an answer, also one that failed.
struct Sending<'a>(&'a Shared, ReceiptKey);

impl Drop for Sending<'_> {
    fn drop(&mut self) {
        self.0.active().remove(&self.1);
        let _ = self.0.settled.send(());
    }
}

impl Shared {
    fn receipts(&self) -> MutexGuard<'_, Receipts> {
        self.receipts.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn active(&self) -> MutexGuard<'_, HashSet<ReceiptKey>> {
        self.active.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn admitting(&self) -> MutexGuard<'_, HashSet<ReceiptKey>> {
        self.admitting.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether what is left of an answer may go to `group` now.
    fn may_send(&self, key: ReceiptKey, group: &str) -> bool {
        self.receipts().get(key).is_some_and(|receipt| !receipt.released())
            && self.channel.connected()
            && self.channel.chat_key().as_deref() == Some(group)
    }
}

/// Whether `value`, when there is one, is `expected`.
fn is_or_absent(value: &str, expected: &str) -> bool {
    value.is_empty() || value == expected
}

impl WhatsAppAnswers {
    pub fn new(
        receipts: Receipts,
        channel: Arc<dyn MessagingChannel>,
        chats: Arc<dyn Chats>,
        settled: mpsc::UnboundedSender<()>,
    ) -> Self {
        let (active, admitting) = (Mutex::default(), Mutex::default());
        let receipts = Mutex::new(receipts);
        Self(Arc::new(Shared { receipts, channel, chats, active, admitting, settled }))
    }

    pub fn receipts(&self) -> MutexGuard<'_, Receipts> {
        self.0.receipts()
    }

    /// Saves the receipt of a request that goes to its chat now; `None` if its
    /// message is known.
    fn start_admission(&self, receipt: Receipt) -> Result<Option<Admitting>, String> {
        // One lock, so that `restore` never takes it for one a crash cut off.
        let mut receipts = self.receipts();
        let Some(key) = receipts.add(receipt)? else { return Ok(None) };
        self.0.admitting().insert(key);
        Ok(Some(Admitting { answers: self.clone(), key }))
    }

    /// Whether the answer to this message is being sent.
    pub fn is_delivering(&self, message_id: &str) -> bool {
        let active = self.0.active().clone();
        let receipts = self.0.receipts();
        let mut sending = active.iter().filter_map(|key| receipts.get(*key));
        sending.any(|receipt| receipt.text("inboundId") == message_id)
    }

    /// Reads the receipts of every workspace, and settles the requests a crash
    /// cut off on their way to a chat: one that did not arrive is forgotten.
    pub async fn restore(&self) -> Result<(), String> {
        for workspace in self.0.chats.workspaces().await? {
            self.receipts().load(text(&workspace, "id"))?;
        }
        let pending: Vec<_> = {
            let receipts = self.receipts();
            let admitting = self.0.admitting();
            let cut_off = |key: &ReceiptKey, row: &Receipt| {
                row.flag("admissionPending") && !row.released() && !admitting.contains(key)
            };
            receipts.entries().filter(|(key, row)| cut_off(key, row)).map(|(key, _)| key).collect()
        };
        let mut unknown = Ok(());
        for key in pending {
            let settled = match self.settle(key).await {
                Ok(false) => self.receipts().discard(key),
                settled => settled.map(drop),
            };
            if settled.is_err() {
                unknown = Err("WhatsApp request admission is unconfirmed; \
                               check the conversation before retrying."
                    .to_owned());
            }
        }
        unknown
    }

    /// Whether a request reached its chat, which its receipt then says.
    async fn settle(&self, key: ReceiptKey) -> Result<bool, String> {
        let Some(receipt) = self.receipts().get(key).cloned() else { return Ok(false) };
        if !receipt.flag("admissionPending") {
            return Ok(true);
        }
        if !self.arrived(&receipt).await? {
            return Ok(false);
        }
        self.receipts().admitted(key).map(|()| true)
    }

    /// Its task is there, or its message is in the chat.
    async fn arrived(&self, receipt: &Receipt) -> Result<bool, String> {
        let (id, workspace) = (receipt.text("taskId"), receipt.text("workspaceId"));
        let chat = receipt.text("processId");
        let notice = receipt.flag("notice");
        let is_its_task = |task: &Js| {
            let payload = task.prop("payload");
            let absent =
                |key: &str| payload.get(key).is_none_or(|value| matches!(value, Js::Undef));
            let own = |key: &str, expected: &str| text(&payload, key) == expected;
            let starts = absent("relayRequestId")
                && absent("processId")
                && format!("{QUEUE_PREFIX}{id}") == chat;
            (notice || text(task, "type") == "chat" && own("kind", "chat"))
                && text(task, "repoId") == workspace
                && text(task, "processId") == chat
                && own("workspaceId", workspace)
                && (absent("processId") || own("processId", chat))
                && (own("relayRequestId", id) || starts)
        };
        if self.0.chats.task(id).as_ref().is_some_and(is_its_task) {
            return Ok(true);
        }
        let Some(found) = self.0.chats.chat(chat).await? else { return Ok(false) };
        let waits = match found.prop("pendingMessages") {
            Js::Arr(messages) => messages.iter().any(|sent| text(sent, "relayRequestId") == id),
            _ => false,
        };
        let is_there = || request_turn(&turns(&found), id).is_some();
        Ok(text(&found.prop("metadata"), "workspaceId") == workspace && (waits || is_there()))
    }

    /// Answers each request as its task ends.
    pub async fn follow(self, mut ended: mpsc::UnboundedReceiver<Ended>) {
        while let Some(task) = ended.recv().await {
            if !is_terminal(&task.status) {
                continue;
            }
            let answers = self.clone();
            tokio::spawn(async move {
                if let Err(error) = answers.finished(&task.task_id).await {
                    eprintln!("[whatsapp-answer-relay] Failed to deliver answer: {error}");
                }
            });
        }
    }

    /// WhatsApp connected: sends what it could not take until now.
    pub async fn reconnected(&self) -> Result<(), String> {
        let tasks: Vec<_> = {
            let receipts = self.receipts();
            receipts.entries().map(|(_, row)| row.text("taskId").to_owned()).collect()
        };
        for task in tasks {
            self.finished(&task).await?;
        }
        Ok(())
    }

    /// Sends the answers to the requests of a task that ended.
    pub async fn finished(&self, task: &str) -> Result<(), String> {
        let shared = &*self.0;
        if !shared.channel.connected() {
            return Ok(());
        }
        let keys: Vec<_> = self.receipts().entries().map(|(key, _)| key).collect();
        for key in keys {
            let group = shared.channel.chat_key();
            let waits = self.receipts().get(key).is_some_and(|row| {
                !row.released()
                    && row.text("taskId") == task
                    && row.text("status") == "queued"
                    && Some(row.text("groupJid")) == group.as_deref()
            });
            if !waits || shared.active().contains(&key) || !self.settle(key).await? {
                continue;
            }
            // Two events of one task may both get here.
            if !shared.active().insert(key) {
                continue;
            }
            let _sending = Sending(shared, key);
            self.deliver(key).await?;
        }
        Ok(())
    }

    async fn deliver(&self, key: ReceiptKey) -> Result<(), String> {
        let shared = &*self.0;
        let Some(receipt) = self.receipts().get(key).cloned() else { return Ok(()) };
        let (id, workspace) = (receipt.text("taskId"), receipt.text("workspaceId"));
        let task = shared.chats.task(id);
        if let Some(task) = &task {
            let request = text(&task.prop("payload"), "relayRequestId").to_owned();
            if text(task, "repoId") != workspace
                || !is_or_absent(text(task, "processId"), receipt.text("processId"))
                || !is_or_absent(&request, id)
            {
                return Ok(());
            }
        }
        let chat = shared.chats.chat(receipt.text("processId")).await?.unwrap_or_default();
        if !is_or_absent(text(&chat.prop("metadata"), "workspaceId"), workspace) {
            return Ok(());
        }
        let Some(answer) = answer(&receipt, task.as_ref(), &chat) else { return Ok(()) };
        let header = match receipt.optional("header") {
            Some(header) => header.to_owned(),
            None => header(&receipt, &chat, &shared.chats.workspaces().await?),
        };
        let parts = chunk_text(&format!("{header}\n\n{}", format_answer(&answer)), MESSAGE_LIMIT);
        let hash = format!("{:x}", Sha256::digest(parts.concat()));
        if receipt.optional("answerHash").is_some_and(|sent| !sent.is_empty() && sent != hash) {
            eprintln!("[whatsapp-answer-relay] Answer changed during delivery");
            return Ok(());
        }
        self.receipts().change(key, |row| {
            row.set("answerHash", hash);
            row.set("header", header);
        })?;
        for (index, part) in parts.iter().enumerate().skip(receipt.next_part()) {
            if !shared.may_send(key, receipt.text("groupJid")) {
                return Ok(());
            }
            // After a crash from here on nobody knows whether it was sent.
            self.receipts().change(key, |row| row.set("status", "sending"))?;
            let sent = shared.channel.send(part, Some(receipt.text("inboundId"))).await;
            let sent = match sent {
                Ok(sent) => sent,
                Err(SendFailure::NotConnected) => {
                    return self.receipts().change(key, |row| row.set("status", "queued"));
                }
                Err(SendFailure::Failed(error)) => return Err(error),
            };
            if sent.is_empty() {
                eprintln!(
                    "[whatsapp-answer-relay] Send confirmation missing; manual reconciliation required"
                );
                return Ok(());
            }
            let next = index + 1;
            self.receipts().change(key, |row| row.sent(&sent, next, next == parts.len()))?;
        }
        Ok(())
    }
}

fn turns(chat: &Js) -> Vec<Js> {
    match chat.prop("conversationTurns") {
        Js::Arr(turns) => turns,
        _ => Vec::new(),
    }
}

/// What to say of a request, once its task ended.
fn answer(receipt: &Receipt, task: Option<&Js>, chat: &Js) -> Option<String> {
    let id = receipt.text("taskId");
    let status = text(task.unwrap_or(chat), "status");
    let completed = status == "completed";
    if !is_terminal(status) {
        return None;
    }
    let turns = turns(chat);
    let user = request_turn(&turns, id).or_else(|| {
        let first = turns.first().is_some_and(|turn| text(turn, "role") == "user");
        (first && text(&chat.prop("metadata"), "queueTaskId") == id).then_some(0)
    });
    if status == "failed" {
        let error = (text(chat, "status") == "failed").then(|| text(chat, "error"));
        return Some(request_failure(&turns, user, error));
    }
    if completed && user.is_none() {
        return None;
    }
    if !completed {
        return Some(CANCELLED.into());
    }
    let content = text(request_answer(&turns, user)?, "content").to_owned();
    let content = js_trim(&content);
    Some(if content.is_empty() { EMPTY } else { content }.to_owned())
}

/// The line above an answer: its project and chat.
fn header(receipt: &Receipt, chat: &Js, workspaces: &[Js]) -> String {
    let (id, workspace) = (receipt.text("processId"), receipt.text("workspaceId"));
    let named = |value: &Js, key: &str| match value.get(key) {
        Some(Js::Str(name)) => Some(name.clone()),
        _ => None,
    };
    let of = workspaces.iter().find(|of| text(of, "id") == workspace);
    let project = of.and_then(|of| named(of, "name")).unwrap_or_else(|| workspace.to_owned());
    let title = named(chat, "title").or_else(|| named(chat, "customTitle"));
    let title = title.unwrap_or_else(|| start(id, 8));
    start(&format!("{project} · {title}"), HEADER_LIMIT)
}

/// The first `units` UTF-16 units.
pub(crate) fn start(text: &str, units: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&units)
}
