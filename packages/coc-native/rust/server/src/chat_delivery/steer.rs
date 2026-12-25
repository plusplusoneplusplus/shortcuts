//! Messages into a turn that runs: the rules of coc's `steerNoticeOnce`
//! (`processes/process-message-delivery-service.ts`), `steerProcess`
//! (`queue/queue-executor-bridge.ts`) and `steerPendingMessagesWhileIdle`
//! (`processes/idle-pending-delivery.ts`), which Node still uses for its own
//! senders: change both.
//!
//! A turn that this process runs ([`ChatTurns`]) gets them here, with the
//! chat's lock. The message is stored as the chat's turn before the reply it
//! joined can end, so it comes before that in the chat. Node is asked for a
//! turn that it runs (`message-steer`).
//!
//! Without Node this process also gives a running turn what waits behind it
//! ([`ChatDelivery::join_waiting`]), at once when the agent is done and only
//! background work keeps the turn open, else after [`STEER_AFTER_MS`]. What
//! still waits once a task is over gets the next turn ([`take_up_left`]), as
//! Node's `takeUpMessages` does.

use std::collections::HashSet;
use std::sync::PoisonError;
use std::time::{Duration, Instant};

use coc_base::workspace::{ExecutionContext, Host};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::llm_tools::ask_user::open_questions_block;
use coc_native_core::processes::chat_rules::steer_refusal;
use coc_native_core::processes::waiting_message::{add_files, steered_turn, turn_receipt};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::process_ops::{
    append_turn_at, edit_pending_messages, PendingMessageEdit,
};
use coc_native_core::store::relay::relay_turn_index;
use serde_json::{json, Value};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::mpsc::UnboundedReceiver;

use super::person::{compacting, is_text};
use super::{head, tell_changed, waiting_messages, workspace, ChatDelivery};
use crate::chat_runner::{ChatTurns, Joinable};
use crate::rpc::{self, Upstream};
use crate::task_queues::Ended;

/// A message that waited this long behind a turn joins it. An ordinary reply
/// is over by then, and the message its next turn.
const STEER_AFTER_MS: i64 = 3 * 60_000;
/// How often the messages behind running turns are looked at.
const LOOK_EVERY: Duration = Duration::from_secs(30);
/// How long a message that was to join a turn asks one that is still starting.
const EARLY_FOR: Duration = Duration::from_secs(60);
const EARLY_LOOK: Duration = Duration::from_millis(100);
/// How soon an idle agent is asked again when it did not take a message.
const ASK_AGAIN_MS: [u64; 4] = [300, 1_000, 3_000, 8_000];

/// The turns that run in this process.
pub(super) struct Turns {
    turns: ChatTurns,
    /// No other process runs any.
    alone: bool,
}

/// A message of the server's own for a turn that runs.
pub struct Joining<'a> {
    pub chat: &'a str,
    pub workspace: &'a str,
    pub receipt: &'a str,
    pub text: &'a str,
    /// The chat that sent it (`relayFrom`), or `Undef`.
    pub from: Js,
}

/// A message that the running turn took, as it is stored.
pub(super) struct Joined {
    pub index: i64,
    pub boundary: Js,
    pub turn: Js,
}

fn js(value: &Value) -> Js {
    Js::from_value(value)
}

/// Whether the chat waits for an answer that a tool call of its turn needs.
fn asks(chat: &Js) -> bool {
    match chat.prop("pendingAskUser") {
        Js::Arr(questions) => questions.iter().any(|asked| !asked.prop("detached").truthy()),
        _ => false,
    }
}

impl ChatDelivery {
    /// `turns` are the ones this process runs; `alone` when nobody else runs
    /// any. Then it sees to the messages that wait behind them, too.
    pub fn runs_turns(&self, node: &Upstream, turns: ChatTurns, alone: bool) {
        if self.turns.set(Turns { turns: turns.clone(), alone }).is_ok() && alone {
            let ended = self.queues.listen();
            tokio::spawn(take_up_left(ended, turns.clone()));
            tokio::spawn(self.clone().see_to_waiting(node.clone(), turns));
        }
    }

    /// The turns of this process, if a turn of `chat` is or would be there.
    pub(super) fn turns_of(&self, chat: &str) -> Option<&ChatTurns> {
        let Turns { turns, alone } = self.turns.get()?;
        (*alone || turns.runs(chat)).then_some(turns)
    }

    /// Whether a turn of `chat` that runs does so in this process.
    pub fn runs(&self, chat: &str) -> bool {
        self.turns_of(chat).is_some()
    }

    /// Give the running turn of `chat` the message `waiting`, which is made as
    /// one that waits in the chat, and store it. `None` when the turn does not
    /// take it. The caller holds the chat's lock.
    pub(super) async fn steer(
        &self,
        turns: &ChatTurns,
        chat: &Js,
        waiting: &Js,
        steering_id: &str,
        text: &str,
    ) -> Result<Option<Joined>, String> {
        let id = chat.prop("id").js_string();
        let Some(Joinable { asks, .. }) = turns.joinable(&id) else { return Ok(None) };
        let attachments = match waiting.prop("attachments") {
            Js::Arr(files) => files.iter().map(crate::turn_end::to_value).collect(),
            _ => Vec::new(),
        };
        if !attachments.is_empty() {
            // Their paths would have to be the distribution's.
            let folder = chat.prop("workingDirectory").js_string();
            if matches!(
                Host::current().resolve_context(Some(&folder)),
                ExecutionContext::Wsl { .. }
            ) {
                return Ok(None);
            }
        }
        // The message starts no turn, so it says itself what is still asked: the
        // user may answer it here. Only the agent sees that.
        let open = match asks {
            true => open_questions_block(&chat.prop("pendingAskUser")),
            false => Js::Undef,
        };
        let text = match open {
            Js::Str(open) => format!("{open}\n\n{text}"),
            _ => text.to_owned(),
        };
        let Some(taken) = turns.steer(&id, Some(steering_id), text, attachments).await else {
            return Ok(None);
        };
        let boundary = js(taken.boundary.as_ref().unwrap_or(&Value::Null));
        let now = iso_from_millis(now_millis());
        let mut turn = steered_turn(chat, waiting, &boundary, &now);
        let (stored, waits) = (turn.clone(), waiting.prop("id").js_string());
        let index = self.chats.transaction(move |database| {
            let index = append_turn_at(database, &id, stored, &now)?;
            edit_pending_messages(database, &id, PendingMessageEdit::Remove(&waits))?;
            Ok(index)
        });
        // The turn may end from here on.
        let index = index.await;
        drop(taken);
        let index = index?.ok_or("the chat is gone")?;
        turn.set("turnIndex", Js::Num(index as f64));
        Ok(Some(Joined { index, boundary, turn }))
    }

    /// Give `message` to the running turn of its chat, once per receipt; whether
    /// the turn took it, now or before. It never goes ahead of messages that
    /// wait, and starts no turn.
    pub async fn join(&self, node: &Upstream, message: &Joining<'_>) -> Result<bool, String> {
        self.join_with(node, message, &Js::Undef).await
    }

    /// [`ChatDelivery::join`] of a message with `files`, as
    /// [`ChatDelivery::accept_with`] takes them. Only a turn that this process
    /// runs takes those.
    pub async fn join_with(
        &self,
        node: &Upstream,
        message: &Joining<'_>,
        files: &Js,
    ) -> Result<bool, String> {
        let &Joining { chat, workspace: repo, receipt, text, ref from } = message;
        let Some(turns) = self.turns_of(chat) else {
            if files.truthy() {
                return Ok(false);
            }
            let mut body =
                json!({ "workspaceId": repo, "chatId": chat, "receipt": receipt, "content": text });
            if from.truthy() {
                body["relayFrom"] = crate::turn_end::to_value(from);
            }
            let taken = rpc::query_and_wait(node, "message-steer", &body).await;
            return taken.map(|taken| taken == true).map_err(|error| error.to_string());
        };
        let _held = self.locks.hold(chat).await;
        let read = {
            let (chat, receipt) = (chat.to_owned(), receipt.to_owned());
            self.chats.transaction(move |database| {
                Ok((head(database, &chat)?, relay_turn_index(database, &chat, &receipt)?))
            })
        };
        let (chat_now, known) = read.await?;
        let chat_now = chat_now.filter(|chat| workspace(chat) == repo);
        let chat_now = chat_now.ok_or("the chat is not in its repo any more")?;
        if known.is_some() {
            return Ok(true);
        }
        let takes = is_text(&chat_now.prop("status"), &["running"])
            && waiting_messages(&chat_now).is_empty()
            && !compacting(&chat_now)
            && !self.work_of(chat).compacts
            && !asks(&chat_now)
            && !chat_now.prop("pendingAskUserAnswer").truthy();
        if !takes {
            return Ok(false);
        }
        let mut waiting = Js::obj(vec![
            ("id", Js::str(receipt)),
            ("relayRequestId", Js::str(receipt)),
            ("content", Js::str(text)),
        ]);
        if from.truthy() {
            waiting.set("relayFrom", from.clone());
        }
        add_files(&mut waiting, files);
        let joined = self.steer(turns, &chat_now, &waiting, receipt, text).await?;
        if let Some(joined) = &joined {
            tell_joined(node, chat, joined, "immediate", Some(receipt)).await;
        }
        Ok(joined.is_some())
    }

    /// Give the running turn of `chat` the messages that wait behind it, the
    /// oldest first, up to one it can't take or that came less than `age` ago;
    /// with `only`, just the messages of these ids. Whether one that it could take
    /// still waits.
    async fn join_waiting(
        &self,
        node: &Upstream,
        turns: &ChatTurns,
        chat: &str,
        age: i64,
        only: Option<HashSet<String>>,
    ) -> Result<bool, String> {
        let _held = self.locks.hold(chat).await;
        loop {
            let Some(Joinable { provider, .. }) = turns.joinable(chat) else { return Ok(false) };
            let read = {
                let (chat, only) = (chat.to_owned(), only.clone());
                self.chats.transaction(move |database| next_waiting(database, &chat, only.as_ref()))
            };
            let Some((chat_now, message)) = read.await? else { return Ok(false) };
            let came = match message.prop("createdAt") {
                Js::Str(at) => chrono::DateTime::parse_from_rfc3339(&at).ok(),
                _ => None,
            };
            let waited = came.map_or(0, |came| now_millis() - came.timestamp_millis());
            let takes = is_text(&chat_now.prop("status"), &["running"])
                && !compacting(&chat_now)
                && !self.work_of(chat).compacts
                && waited >= age
                && steer_refusal(&message, &Js::Str(provider)).is_none();
            if !takes {
                return Ok(false);
            }
            let id = message.prop("id").js_string();
            let text = message.prop("content").js_string();
            let Some(joined) = self.steer(turns, &chat_now, &message, &id, &text).await? else {
                return Ok(true);
            };
            tell_changed(node, chat).await;
            tell_joined(node, chat, &joined, "immediate", Some(&id)).await;
        }
    }

    /// Give the turns that run what waits behind them, for as long as this
    /// process runs.
    async fn see_to_waiting(self, node: Upstream, turns: ChatTurns) {
        let mut idle = turns.idle();
        let mut look = tokio::time::interval(LOOK_EVERY);
        look.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                chat = idle.recv() => match chat {
                    Ok(chat) => {
                        let (this, node, turns) = (self.clone(), node.clone(), turns.clone());
                        tokio::spawn(async move { this.join_idle(&node, &turns, &chat).await });
                    }
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => return,
                },
                _ = look.tick() => {
                    for chat in turns.chats() {
                        let idle = turns.joinable(&chat).is_some_and(|turn| turn.idle);
                        let age = if idle { 0 } else { STEER_AFTER_MS };
                        if let Err(error) = self.join_waiting(&node, &turns, &chat, age, None).await {
                            not_joined(&chat, &error);
                        }
                    }
                }
            }
        }
    }

    /// Give the message `id`, which was to join the turn of `chat`, to it once
    /// its agent has started, after those that came before it for the same.
    pub(super) async fn join_early(
        self,
        node: Upstream,
        turns: ChatTurns,
        chat: String,
        id: String,
    ) {
        let early = || self.early.lock().unwrap_or_else(PoisonError::into_inner);
        early().insert(id.clone());
        let (since, mut wait) = (Instant::now(), EARLY_LOOK);
        while since.elapsed() < EARLY_FOR && turns.runs(&chat) {
            tokio::time::sleep(wait).await;
            if turns.joinable(&chat).is_none() {
                continue;
            }
            let only = early().clone();
            match self.join_waiting(&node, &turns, &chat, 0, Some(only)).await {
                Ok(true) => wait = (wait * 2).min(Duration::from_secs(1)),
                Ok(false) => break,
                Err(error) => {
                    not_joined(&chat, &error);
                    break;
                }
            }
        }
        early().remove(&id);
    }

    /// The agent of `chat` just became idle. It may not take a message for a
    /// moment, while its reply settles.
    async fn join_idle(&self, node: &Upstream, turns: &ChatTurns, chat: &str) {
        for wait in ASK_AGAIN_MS.map(Some).into_iter().chain([None]) {
            if !turns.joinable(chat).is_some_and(|turn| turn.idle) {
                return;
            }
            let left = self.join_waiting(node, turns, chat, 0, None).await;
            if let Err(error) = &left {
                not_joined(chat, error);
            }
            match wait {
                Some(wait) if left != Ok(false) => {
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                }
                _ => return,
            }
        }
    }
}

/// Give the messages that waited behind each task that ends their turn, when
/// the turn did not see them any more. Those behind a chat's failed first turn
/// stay, as the turn left them; a stopped chat does not go on by itself.
async fn take_up_left(mut ended: UnboundedReceiver<Ended>, turns: ChatTurns) {
    while let Some(ended) = ended.recv().await {
        let later = ended.payload.prop("processId").truthy();
        if ended.started && (ended.status == "completed" || (ended.status == "failed" && later)) {
            let turns = turns.clone();
            tokio::spawn(async move { turns.take_up(ended.queue, &ended.chat_id).await });
        }
    }
}

fn not_joined(chat: &str, error: &str) {
    eprintln!("[coc-server] what waits in chat {chat} did not join its turn: {error}");
}

/// The chat and its first waiting message, or the first of `only`, without
/// those that a turn took already.
fn next_waiting(
    database: &Database,
    chat: &str,
    only: Option<&HashSet<String>>,
) -> Result<Option<(Js, Js)>, Error> {
    let Some(chat_now) = head(database, chat)? else { return Ok(None) };
    let asked =
        |message: &Js| only.is_none_or(|only| only.contains(&message.prop("id").js_string()));
    for message in waiting_messages(&chat_now).into_iter().filter(asked) {
        if relay_turn_index(database, chat, &turn_receipt(&message))?.is_none() {
            return Ok(Some((chat_now, message)));
        }
        let id = message.prop("id").js_string();
        edit_pending_messages(database, chat, PendingMessageEdit::Remove(&id))?;
    }
    Ok(None)
}

/// Tell the pages that a message joined the running turn.
pub(super) async fn tell_joined(
    node: &Upstream,
    chat: &str,
    joined: &Joined,
    mode: &str,
    sent_as: Option<&str>,
) {
    let index = Js::Num(joined.index as f64);
    let place = if mode == "immediate" { 0.0 } else { 1.0 };
    let mut queued = Js::obj(vec![
        ("kind", Js::str("message-queued")),
        ("turnIndex", index.clone()),
        ("deliveryMode", Js::str(mode)),
        ("delivered", Js::str("steered")),
        ("queuePosition", Js::Num(place)),
    ]);
    if let Some(id) = sent_as {
        queued.set("optimisticId", Js::str(id));
    }
    let steering = Js::obj(vec![
        ("kind", Js::str("message-steering")),
        ("turnIndex", index),
        ("optimisticId", joined.boundary.prop("steeringId")),
        ("boundary", joined.boundary.clone()),
        ("userTurn", joined.turn.clone()),
    ]);
    let events = Js::Arr(vec![queued, steering]).stringify();
    rpc::send_event(node, "message-delivered", &json!({ "chatId": chat, "events": events })).await;
}
