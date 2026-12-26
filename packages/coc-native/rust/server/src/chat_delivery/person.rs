//! What a person sends to a chat (`SendMessage`): the rules of
//! `ProcessMessageDeliveryService.deliver` in coc's
//! `processes/process-message-delivery-service.ts`, which Node still uses for
//! its own senders: change both.
//!
//! A turn that runs in this process takes the message if it can (`steer`). One
//! that runs in Node is left to Node, which names the message as here
//! (`messageId`). Otherwise the chat gets it in three steps, all with its lock:
//! 1. the message and its receipt are stored in the chat (`pendingMessages`);
//! 2. its task is queued, unless something still has to end before it;
//! 3. it becomes the chat's next turn, so everybody sees it at once.
//!
//! A restart after step 1 finds the receipt and goes on with step 2, and one
//! after step 2 with step 3 ([`finish`]). The task finds the turn by its receipt
//! when it starts.
//!
//! With a client's key the receipt is made of it, so a client that sends the
//! message again, after a restart too, gets the first one's answer.

use coc_api_core::chat_delivery::{route_follow_up, FollowUpFacts, Route};
use coc_native_core::attachments::remove_temp;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::processes::waiting_message::{self, session, turn_receipt};
use coc_native_core::queue_ops::create::chat_mode;
use coc_native_core::queue_ops::message::mode_refusal;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::conversation::claim_turn_index;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{
    append_turn, edit_pending_messages, update_process_json, PendingMessageEdit,
};
use coc_native_core::store::queue::is_waiting_task_of_message;
use coc_native_core::store::relay::relay_turn_index;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::steer::tell_joined;
use super::{
    head, tell_changed, waiting_messages, workspace, ChatDelivery, Waiting, COLLECTION, KEEP_MS,
};
use crate::chat_runner::ChatTurns;
use crate::rpc::{self, Upstream};
use crate::services::chat_delete::chat_of;
use crate::services::queue_rows::QUEUE_PREFIX;

const BUSY: &str = "Cannot switch providers while this conversation is busy. Wait for the current response to finish, then try again.";
/// What a message changes in its chat's metadata (`metadataUpdate`).
const METADATA: [&str; 3] = ["chatStyle", "browserMode", "timeZone"];
/// The states of a chat that works or is about to.
const WORKING: [&str; 4] = ["created", "queued", "running", "cancelling"];

/// Where a message went.
#[derive(Debug, PartialEq)]
pub enum Delivered {
    /// The chat has it: `{processId, turnIndex, delivery, …}`.
    Taken(Js),
    /// Node runs a turn of the chat, so nothing was done with it: Node gives it
    /// to the chat, under this name.
    Runs(String),
    /// The chat does not take it: the status and code apps know, and why.
    Refused(u16, &'static str, String),
}

/// What the queues have for a chat.
#[derive(Clone, Copy, Default)]
pub(super) struct Work {
    running: bool,
    queued: bool,
    ended: bool,
    /// A compaction runs or waits.
    pub(super) compacts: bool,
}

/// What came of storing a message.
enum Stored {
    Refused(u16, &'static str, String),
    /// Nothing yet: the turn that runs in this chat is to take it.
    Joins(Js),
    /// It waits in the chat, which is this now.
    New {
        chat: Js,
        message: Js,
        /// Its turn, when it is the next one.
        next: Option<i64>,
    },
}

impl ChatDelivery {
    /// Give `chat` the message `input`, what core `queue_ops::message` made of
    /// it. `key` is the client's name for it, or empty. An error leaves open how
    /// far it got: with a key, send it again.
    pub async fn deliver(
        &self,
        node: &Upstream,
        chat: &str,
        key: &str,
        input: &Js,
    ) -> Result<Delivered, String> {
        let receipt = receipt(chat, key);
        let (_held, contended) = self.locks.hold(chat).await;
        let read = {
            let (chat, receipt) = (chat.to_owned(), receipt.clone());
            self.chats.transaction(move |database| {
                let Some(head) = head(database, &chat)? else { return Ok(None) };
                Ok(Some((workspace(&head), known(database, &head, &receipt)?)))
            })
        };
        let Some((repo, known)) = read.await? else {
            return Ok(Delivered::Refused(404, "NOT_FOUND", "Process not found".into()));
        };
        if let Some(turn) = known {
            // The first one has files of its own.
            if let Js::Str(dir) = input.prop("imageTempDir") {
                let _ = tokio::task::spawn_blocking(move || remove_temp(&dir)).await;
            }
            return Ok(Delivered::Taken(answer(chat, turn, input)));
        }
        // Every change of the queues is here once this answers.
        let queue = self.queue_of(node, &repo).await?;
        let work = self.work_of(chat);
        let turns = self.turns_of(chat);
        if work.running && turns.is_none() {
            return Ok(Delivered::Runs(receipt));
        }

        let mut joins = turns.and_then(|turns| Some((turns, turns.joinable(chat)?)));
        let (chat_now, message, next) = loop {
            let idle = joins.as_ref().map(|(_, turn)| turn.idle);
            let stored = {
                let (chat, receipt, input) = (chat.to_owned(), receipt.clone(), input.clone());
                self.chats.transaction(move |database| {
                    store(database, &chat, &receipt, &input, work, contended, idle)
                })
            };
            match stored.await? {
                Stored::Refused(status, code, why) => {
                    return Ok(Delivered::Refused(status, code, why));
                }
                Stored::Joins(chat_now) => {
                    if let Some((turns, _)) = joins.take() {
                        let joined = self.join_turn(node, turns, &chat_now, &receipt, input);
                        if let Some(answer) = joined.await? {
                            return Ok(Delivered::Taken(answer));
                        }
                    }
                }
                Stored::New { chat, message, next } => break (chat, message, next),
            }
        };

        let mut turn = None;
        let starts = next.is_some();
        if starts || work.compacts || compacting(&chat_now) {
            let task = next
                .map(|index| waiting_message::next_task(&chat_now, &message, input, &repo, index));
            match self.queue_waiting(node, queue, &chat_now, &receipt, task).await {
                Ok(()) if starts => {
                    let (chat, message) = (chat.to_owned(), message.clone());
                    let begin = move |database: &Database| become_turn(database, &chat, &message);
                    turn = self.chats.transaction(begin).await.unwrap_or_else(|error| {
                        eprintln!("[coc-server] a message is left to its task: {error}");
                        None
                    });
                }
                Ok(()) => {}
                Err(error) => {
                    eprintln!("[coc-server] a message of chat {chat} has to wait: {error}");
                    let left = Waiting { chat: chat.to_owned(), receipt, wakes: starts };
                    tokio::spawn(self.clone().pay(node.clone(), left));
                }
            }
        }
        tell_delivered(node, chat, turn, &message, input).await;
        // The turn it was to join is still starting its agent, or just ends.
        if let Some(turns) = turns.filter(|_| {
            !starts && work.running && input.prop("deliveryMode") == Js::str("immediate")
        }) {
            let id = message.prop("id").js_string();
            tokio::spawn(self.clone().join_early(node.clone(), turns.clone(), chat.to_owned(), id));
        }
        Ok(Delivered::Taken(answer(chat, turn, input)))
    }

    /// Give the message to the running turn of `chat`, and answer its delivery;
    /// `None` when the turn does not take it.
    async fn join_turn(
        &self,
        node: &Upstream,
        turns: &ChatTurns,
        chat: &Js,
        receipt: &str,
        input: &Js,
    ) -> Result<Option<Js>, String> {
        let now = iso_from_millis(now_millis());
        let message = waiting_message::sent(input, receipt, &now, false);
        let sent_as = match input.prop("optimisticId") {
            Js::Str(id) => Some(id),
            _ => None,
        };
        let text = Some(input.prop("contentWithContext")).filter(|text| !text.is_nullish());
        let text = text.unwrap_or_else(|| input.prop("content"));
        let text = if text.is_nullish() { String::new() } else { text.js_string() };
        let steering_id = sent_as.as_deref().unwrap_or(receipt);
        let joined = self.steer(turns, chat, &message, steering_id, &text).await?;
        let Some(joined) = joined else { return Ok(None) };
        let id = chat.prop("id").js_string();
        let mode = input.prop("deliveryMode").js_string();
        tell_changed(node, &id).await;
        tell_joined(node, &id, &joined, &mode, sent_as.as_deref()).await;
        let mut answer = answer(&id, Some(joined.index), input);
        answer.set("delivery", Js::str("steered"));
        answer.set("boundary", joined.boundary);
        answer.set("userTurn", joined.turn);
        Ok(Some(answer))
    }

    /// Whether a task of `chat` runs or waits.
    pub fn works_on(&self, chat: &str) -> bool {
        let work = self.work_of(chat);
        work.running || work.queued
    }

    /// What the queues have for `chat`.
    pub(super) fn work_of(&self, chat: &str) -> Work {
        let mut work = Work::default();
        let own = |task: &&Js| {
            let first = || format!("{QUEUE_PREFIX}{}", task.prop("id").js_string());
            task.get("kind").is_none() && chat_of(task).unwrap_or_else(first) == chat
        };
        let compacts = |task: &Js| task.prop("payload").prop("kind") == Js::str("compact");
        self.queues.read(None, |queue| {
            for task in queue.tasks.running().filter(own) {
                work.running = true;
                work.compacts |= compacts(task);
            }
            for task in queue.tasks.items().filter(own) {
                work.queued = true;
                work.compacts |= compacts(task);
            }
            work.ended |= queue.tasks.history(None).any(|task| own(&task));
        });
        work
    }
}

/// The name of a message, the same whenever a client sends it with the same key.
fn receipt(chat: &str, key: &str) -> String {
    if key.is_empty() {
        return uuid::Uuid::new_v4().to_string();
    }
    let hash = Sha256::digest(json!([chat, key]).to_string());
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&hash[..16]);
    uuid::Builder::from_random_bytes(bytes).into_uuid().to_string()
}

pub(super) fn is_text(value: &Js, any: &[&str]) -> bool {
    matches!(value, Js::Str(text) if any.contains(&text.as_str()))
}

pub(super) fn compacting(chat: &Js) -> bool {
    let state = chat.prop("metadata").prop("compaction").prop("state");
    is_text(&state, &["queued", "running"])
}

/// Whether `chat` was given the message before, and then the index of its turn
/// if it has one.
fn known(database: &Database, chat: &Js, receipt: &str) -> Result<Option<Option<i64>>, Error> {
    let message = Js::obj(vec![("id", Js::str(receipt))]);
    let id = chat.prop("id").js_string();
    if let Some(turn) = relay_turn_index(database, &id, &turn_receipt(&message))? {
        return Ok(Some(Some(turn)));
    }
    let receipts = Documents::new(database.clone(), COLLECTION)?;
    let waits = waiting_messages(chat).iter().any(|waiting| waiting.prop("id") == Js::str(receipt));
    Ok((waits || receipts.get(&workspace(chat), receipt)?.is_some()).then_some(None))
}

/// Store the message with its receipt, unless the running turn is to take it.
/// `idle` is there when that can take messages: whether only background work
/// keeps it open.
fn store(
    database: &Database,
    chat: &str,
    receipt: &str,
    input: &Js,
    work: Work,
    contended: bool,
    idle: Option<bool>,
) -> Result<Stored, Error> {
    let Some(chat_now) = head(database, chat)? else {
        return Ok(Stored::Refused(404, "NOT_FOUND", "Process not found".into()));
    };
    let receipts = Documents::new(database.clone(), COLLECTION)?;
    let now = now_millis();
    receipts.delete_older_than(now - KEEP_MS)?;
    let repo = workspace(&chat_now);

    if let (Js::Bool(true), Js::Str(mode)) = (input.prop("modeBoundary"), input.prop("mode")) {
        if let Some(why) = mode_refusal(&chat_now, &mode) {
            return Ok(Stored::Refused(400, "UNSUPPORTED_MODE_TRANSITION", why.into()));
        }
    }
    let provider = input.prop("provider");
    let switches = provider.truthy() && provider != session(&chat_now).prop("provider");
    let mode = |of: &Js| chat_mode(&of.prop("mode")).unwrap_or("ask");
    let any = |key: &str| input.prop(key).prop("length").truthy();
    let facts = FollowUpFacts {
        has_queue: true,
        compaction_pending: work.compacts || compacting(&chat_now),
        task_exists: work.running || work.queued || work.ended,
        task_running: work.running,
        task_queued: work.queued,
        process_live: is_text(&chat_now.prop("status"), &WORKING),
        // Only a real change of mode needs a turn of its own.
        changes_mode: input.prop("modeBoundary").truthy()
            && mode(input) != mode(&chat_now.prop("metadata")),
        browser_demo: input.prop("browserDemo").truthy(),
        can_steer: idle.is_some(),
        immediate: input.prop("deliveryMode") == Js::str("immediate"),
        // The agent's reply is there, so waiting gains nothing.
        plain_while_idle: idle == Some(true)
            && !any("images")
            && !any("attachments")
            && !any("selectedSkillNames")
            && !input.prop("resumeSessionId").truthy()
            && !switches,
        review: false,
        waiting_input: false,
    };
    if switches {
        let asks = match chat_now.prop("pendingAskUser") {
            Js::Arr(questions) => questions.iter().any(|asked| !asked.prop("detached").truthy()),
            _ => false,
        };
        let live = work.running || work.queued || (!facts.task_exists && facts.process_live);
        if contended || live || asks {
            return Ok(Stored::Refused(409, "PROVIDER_SWITCH_REQUIRES_IDLE", BUSY.into()));
        }
    }

    let route = route_follow_up(&facts);
    let starts = matches!(route, Route::Enqueue);
    if let update @ Js::Obj(_) = input.prop("metadataUpdate") {
        let mut metadata = chat_now.prop("metadata");
        for key in METADATA {
            if let Some(value) = update.get(key) {
                metadata.set(key, value.clone());
            }
        }
        write(database, chat, "metadata", metadata)?;
    }
    if matches!(route, Route::Steer) {
        return Ok(Stored::Joins(head(database, chat)?.unwrap_or(chat_now)));
    }
    let message = waiting_message::sent(input, receipt, &iso_from_millis(now), starts);
    let json = message.stringify().unwrap_or_default();
    edit_pending_messages(database, chat, PendingMessageEdit::Append(&json))?;
    // One that waits for other work does not wake a chat stopped meanwhile.
    let kept = match starts {
        true => json!({ "chatId": chat, "wakes": true }),
        false => json!({ "chatId": chat }),
    };
    receipts.put(&repo, receipt, &kept.to_string(), now)?;
    let next = if starts { Some(claim_turn_index(database, chat, false)?) } else { None };
    let chat = head(database, chat)?.unwrap_or(chat_now);
    Ok(Stored::New { chat, message, next })
}

fn write(database: &Database, chat: &str, key: &str, value: Js) -> Result<(), Error> {
    let change = Js::obj(vec![(key, value)]).stringify().unwrap_or_default();
    update_process_json(database, chat, &change, &[key.to_owned()]).map(drop)
}

/// Make the waiting message the chat's next turn, which its queued task
/// answers; the turn's index, or `None` when it does not wait any more.
fn become_turn(database: &Database, chat: &str, message: &Js) -> Result<Option<i64>, Error> {
    let Some(chat_now) = head(database, chat)? else { return Ok(None) };
    let id = message.prop("id");
    if !waiting_messages(&chat_now).iter().any(|waiting| waiting.prop("id") == id) {
        return Ok(None);
    }
    let index = claim_turn_index(database, chat, false)?;
    let turn = waiting_message::turn(&chat_now, message, index);
    append_turn(database, chat, turn, &iso_from_millis(now_millis()))?;
    edit_pending_messages(database, chat, PendingMessageEdit::Remove(&id.js_string()))?;
    write(database, chat, "status", Js::str("running"))?;
    Ok(Some(index))
}

/// Make a message whose task a restart left queued its chat's turn. Other
/// senders would give it a second task if it went on waiting.
pub(super) fn finish(database: &Database, left: &Waiting) -> Result<(), Error> {
    let Some(chat) = head(database, &left.chat)? else { return Ok(()) };
    let waiting = waiting_messages(&chat);
    let message = waiting.iter().find(|message| message.prop("id") == Js::str(&*left.receipt));
    // Its task waits in the place of the chat's first one.
    let first = left.chat.strip_prefix(QUEUE_PREFIX).unwrap_or_default();
    match message {
        Some(message) if is_waiting_task_of_message(database, first, &left.receipt)? => {
            become_turn(database, &left.chat, message).map(drop)
        }
        _ => Ok(()),
    }
}

/// The delivery, as coc's `ChatMessageDelivery`.
fn answer(chat: &str, turn: Option<i64>, input: &Js) -> Js {
    let mut answer = Js::obj(vec![
        ("processId", Js::str(chat)),
        ("turnIndex", Js::Num(turn.unwrap_or(-1) as f64)),
        ("delivery", Js::str("queued")),
    ]);
    if input.prop("pasteExternalized").truthy() {
        answer.set("pasteExternalized", Js::Bool(true));
    }
    answer
}

/// Tell the pages, through Node's `emitDeliveryEvents`.
async fn tell_delivered(node: &Upstream, chat: &str, turn: Option<i64>, message: &Js, input: &Js) {
    let mut events = Vec::new();
    if turn.is_none() {
        events.push(Js::obj(vec![
            ("kind", Js::str("pending-message-added")),
            ("pendingMessage", message.clone()),
        ]));
    }
    let at_once = input.prop("deliveryMode") == Js::str("immediate");
    events.push(Js::obj(vec![
        ("kind", Js::str("message-queued")),
        ("turnIndex", Js::Num(turn.unwrap_or(-1) as f64)),
        ("deliveryMode", input.prop("deliveryMode")),
        ("delivered", Js::str("queued")),
        ("queuePosition", Js::Num(if at_once { 0.0 } else { 1.0 })),
        ("optimisticId", input.prop("optimisticId")),
    ]));
    tell_changed(node, chat).await;
    let events = Js::Arr(events).stringify();
    rpc::send_event(node, "message-delivered", &json!({ "chatId": chat, "events": events })).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_always_names_the_same_message() {
        assert_eq!(receipt("a", "key"), receipt("a", "key"));
        assert_ne!(receipt("a", "key"), receipt("b", "key"));
        assert_ne!(receipt("a", ""), receipt("a", ""));
        assert!(uuid::Uuid::parse_str(&receipt("a", "key")).is_ok());
    }
}
