//! What follows a chat turn that ran here, when this process owns it
//! (`COC_STORE_OWNER_TURN_AFTER=server`, which needs the chat database, the
//! queues, chat delivery, crons and pull request watches here too). For `node`
//! it is the end of coc's `server/executors/process-lifecycle-runner.ts` and
//! the callbacks of `server/queue/queue-executor-bridge.ts` it calls.
//!
//! [`TurnAfter::after_turn`] runs once the turn's end is stored, just before
//! Node hears of it (`turn-ended`), and does in Node's order:
//!
//! - A chat's first turn, unless it failed, and only when it completed:
//!   1. the automatic compaction (`checkAutoCompact`): when the response took
//!      the chat over its threshold, a compaction is queued ahead of what the
//!      chat has queued;
//!   2. the messages that waited (`drainPendingMessages`): those that went out
//!      of date are dropped, and the next one gets its turn;
//!
//!   then, whatever its status, 3. the plan file: a chat in `ask` mode that
//!   wrote a `.plan.md` keeps its path (`metadata.planFilePath`).
//! - A later turn: 1. the compaction, when it completed and nobody stopped
//!   it; 2. the messages that waited, unless the chat was stopped; 3. the cron
//!   or the pull request watch that sent the message hears whether the turn
//!   went well (`chat_timers/cron_done`, `pr_watches/done`). A turn that failed
//!   before it was stored skips 1 and 2. A Ralph check's repair that did not
//!   complete tells nobody.
//!
//! What a Ralph task leads to is [`crate::services::ralph_follow`]'s, after the
//! task: Node's `onRalphNext` does nothing while the queue is here. The chat's
//! title is named here too, after each turn ([`TurnAfter::name_chat`]). Node
//! still binds the pull requests the chat opened and does what only it keeps
//! (live status lines, questions, background tasks).
//!
//! Node does none of this for a turn that ran here while the switch is on,
//! and nothing here falls back to Node: a step that fails is logged, as Node
//! logs it, and the others still run. The chat's lock is the one Node's
//! `ProcessOperationAdmission` takes ([`ChatLocks`]); queue changes are made
//! by Node first (`queue-change`), as every change of a queue is.

use std::sync::{Arc, OnceLock};

use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::executors::process_lifecycle::{
    follow_up_failure, is_terminal_status, scan_for_plan_file,
};
use coc_native_core::forge_queue::to_queue_process_id;
use coc_native_core::processes::auto_compact::{
    plan_auto_compact_check, plan_settle_auto_compaction, CheckInput, CheckOutcome, CheckTurn,
    SettleResult,
};
use coc_native_core::processes::{chat_rules, waiting_message};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::process_ops::{
    append_turn_at, change_process_json, edit_pending_messages, get_process_json,
    PendingMessageEdit,
};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, ChatLocks};
use crate::chat_timers::ChatTimers;
use crate::pr_watches::PrWatches;
use crate::rpc::{self, Upstream};
use crate::task_queues::TaskQueues;
use crate::turns::Turn;
use crate::watch_checks::WatchChecks;

/// What a turn's message says when it was queued again for a review.
const RECEIPT_CONFLICT: &str = "Pending review receipt conflicts with another queue task";
/// The error of an automatic compaction of a chat that has no session yet.
const NO_SESSION: &str = "Process has no SDK session to compact";
/// The longest name a drained message's task gets before `...`, in UTF-16 units.
const NAME_LENGTH: usize = 57;

/// Does what follows the chat turns that ran here.
#[derive(Clone)]
pub struct TurnAfter(Arc<Inner>);

struct Inner {
    chats: ChatDatabase,
    queues: TaskQueues,
    locks: ChatLocks,
    timers: ChatTimers,
    watches: PrWatches,
    /// Reads a pull request again for a fix that waited; made with the first turn.
    checks: OnceLock<WatchChecks>,
    /// The chats being named now.
    naming: title::Busy,
}

/// A turn's end as Node hears it (`ServerTurnEnd`).
pub struct Ended<'a> {
    /// The task's payload as Node had it when the turn began (`Begun.payload`).
    pub payload: &'a str,
    /// The user stopped the turn (Node's `cancelledTasks`).
    pub stopped: bool,
    /// `{outcome, message?, response?, sessionId?}`.
    pub end: &'a Value,
}

impl TurnAfter {
    pub fn new(
        chats: ChatDatabase,
        queues: TaskQueues,
        delivery: &ChatDelivery,
        timers: ChatTimers,
        watches: PrWatches,
    ) -> Self {
        let locks = delivery.locks();
        let (checks, naming) = (OnceLock::new(), title::Busy::default());
        Self(Arc::new(Inner { chats, queues, locks, timers, watches, checks, naming }))
    }

    /// Do what follows the turn of `task` that ended as `ended`, in Node's order.
    pub async fn after_turn(&self, node: &Upstream, task: &Turn, ended: Ended<'_>) {
        let payload = Js::parse(ended.payload).unwrap_or(Js::Undef);
        let outcome = ended.end["outcome"].as_str().unwrap_or("failed");
        let after = After { this: &self.0, node, queue: task.queue, chat: &task.process_id };
        // Node's `isChatFollowUp`.
        if payload.prop("kind") == Js::str("chat") && payload.prop("processId").truthy() {
            after.later_turn(&payload, outcome, ended.stopped).await;
        } else if outcome != "failed" {
            after.first_turn().await;
        }
        // Node's backstop at the end of every turn, also a failed one: the pull
        // requests the chat opened are bound to it, and a project thread's are
        // watched.
        let (chat, fix) = (task.process_id.clone(), auto_repair_project_threads(&self.0.chats));
        if let Err(error) = self.0.watches.turn_ended(chat, fix).await {
            eprintln!(
                "[coc-server] cannot bind the pull requests of chat {}: {error}",
                task.process_id
            );
        }
    }

    /// Give the next message that waits in `chat` its turn in `queue`.
    pub(crate) async fn hand_on(&self, node: &Upstream, queue: u64, chat: &str) {
        After { this: &self.0, node, queue, chat }.drain().await;
    }

    /// Look once more for messages that wait in `chat`, now that its task in
    /// `queue` is over: one that was sent after the turn had looked, but still
    /// saw its task running, waits for nobody. For `node` it is
    /// `takeUpMessages` and `recoverPendingMessages`.
    pub(crate) async fn take_up(&self, node: &Upstream, queue: u64, chat: &str) {
        let after = After { this: &self.0, node, queue, chat };
        if let Err(error) = after.try_take_up().await {
            eprintln!(
                "[coc-server] messages that wait in the chat {chat} were not taken up: {error}"
            );
        }
    }

    /// A later message of a chat failed before its turn began: the cron or the
    /// watch that sent it hears so.
    pub(crate) async fn never_ran(&self, payload: &Js) {
        self.0.tell(&payload.prop("context"), false).await;
    }

    /// Whether `message`, whose turn it is, is a fix that went out of date; it
    /// is dropped then.
    pub(crate) async fn drop_stale_fix(&self, queue: u64, chat: &str, message: &str) -> bool {
        // Without a clock nothing here sent a fix.
        let Some(node) = self.0.watches.node() else { return false };
        After { this: &self.0, node, queue, chat }.drop_stale_fixes(Some(message)).await > 0
    }
}

impl Inner {
    /// `notifyCronTickComplete` and `notifyTriggerActionComplete`.
    async fn tell(&self, context: &Js, success: bool) {
        let id = |key: &str| match context.prop(key) {
            Js::Str(id) if !id.is_empty() => Some(id),
            _ => None,
        };
        match context.prop("source") {
            Js::Str(source) if source == "cron" => {
                let Some(cron) = id("cronId") else { return };
                if let Err(error) = self.timers.turn_done(cron.clone(), success).await {
                    eprintln!(
                        "[coc-server] onCronTickComplete({cron}, success={success}) failed: {error}"
                    );
                }
            }
            Js::Str(source) if source == "trigger" => {
                let Some(watch) = id("triggerId") else { return };
                let delivery = match context.prop("deliveryId") {
                    Js::Str(delivery) => Some(delivery),
                    _ => None,
                };
                let done = self.watches.action_done(watch.clone(), success, delivery).await;
                if let Err(error) = done {
                    eprintln!(
                        "[coc-server] onTriggerActionComplete({watch}, success={success}) failed: {error}"
                    );
                }
            }
            _ => {}
        }
    }
}

/// One turn's after.
struct After<'a> {
    this: &'a Inner,
    node: &'a Upstream,
    /// The queue of the turn's task, which the chat's next tasks go to.
    queue: u64,
    chat: &'a str,
}

impl After<'_> {
    async fn first_turn(&self) {
        let chat = match self.read().await {
            Ok(Some(chat)) => chat,
            Ok(None) => return,
            Err(error) => {
                let id = self.chat;
                eprintln!("[coc-server] what follows the turn of chat {id} failed: {error}");
                return;
            }
        };
        let status = chat.prop("status").js_string();
        // Failed already: the task was force-failed while it ran.
        if !matches!(status.as_str(), "cancelled" | "failed") {
            self.compact().await;
            self.drain().await;
        }
        self.plan_file(&chat).await;
    }

    async fn later_turn(&self, payload: &Js, outcome: &str, stopped: bool) {
        let context = payload.prop("context");
        let chat = match self.read().await {
            Ok(chat) => chat,
            Err(error) => {
                eprintln!(
                    "[coc-server] what follows the turn of chat {} failed: {error}",
                    self.chat
                );
                return self.this.tell(&context, false).await;
            }
        };
        let status = chat.as_ref().map(|chat| chat.prop("status").js_string());
        // coc-server could not run the turn and did not store that.
        if outcome == "failed" && !status.as_deref().is_some_and(is_terminal_status) {
            return self.this.tell(&context, false).await;
        }
        let error = chat.as_ref().and_then(|chat| serde_value(&chat.prop("error")));
        let failure = follow_up_failure(status.as_deref(), error.as_ref());
        if !stopped && status.as_deref() == Some("completed") {
            self.compact().await;
        }
        self.drain().await;
        if failure.is_some() {
            return self.this.tell(&context, false).await;
        }
        if is_ralph_repair(payload) {
            let status = match self.read().await {
                Ok(chat) => chat.map(|chat| chat.prop("status").js_string()),
                Err(error) => {
                    eprintln!(
                        "[coc-server] the Ralph check repair of chat {} was not read: {error}",
                        self.chat
                    );
                    Some("completed".to_owned())
                }
            };
            if status.as_deref() != Some("completed") || stopped {
                return;
            }
        }
        self.this.tell(&context, true).await;
    }

    /// The whole chat; `None` when it is gone.
    async fn read(&self) -> Result<Option<Js>, String> {
        let chat = self.chat.to_owned();
        self.this.chats.transaction(move |database| whole(database, &chat)).await
    }

    async fn changed(&self) {
        let changed = json!({ "chatId": self.chat, "change": "updated" });
        rpc::send_event(self.node, "chat-changed", &changed).await;
    }

    // ------------------------------------------------------------------
    // The plan file
    // ------------------------------------------------------------------

    /// A chat in `ask` mode that wrote a `.plan.md` records it (`chat` as it
    /// was before the compaction and the messages).
    async fn plan_file(&self, chat: &Js) {
        let metadata = chat.prop("metadata");
        if metadata.prop("mode") != Js::str("ask") || metadata.prop("planFilePath").truthy() {
            return;
        }
        let mut calls = Vec::new();
        if let Js::Arr(turns) = chat.prop("conversationTurns") {
            for turn in &turns {
                let Js::Arr(items) = turn.prop("timeline") else { continue };
                for item in &items {
                    let call = item.prop("toolCall");
                    if item.prop("type") != Js::str("tool-complete") || !call.truthy() {
                        continue;
                    }
                    let picked = Js::obj(vec![
                        ("toolName", call.prop("toolName")),
                        ("name", call.prop("name")),
                        ("args", call.prop("args")),
                        ("result", call.prop("result")),
                    ]);
                    calls.extend(serde_value(&picked));
                }
            }
        }
        let Some(path) = scan_for_plan_file(&calls) else { return };
        let mut next = metadata.clone();
        next.set("planFilePath", Js::str(path));
        if let Err(error) = self.set_metadata(&next, &metadata).await {
            let id = self.chat;
            eprintln!("[coc-server] Failed to persist planFilePath for {id}: {error}");
        }
    }

    /// Store `metadata`, made from `made_from`, which was read before.
    async fn set_metadata(&self, metadata: &Js, made_from: &Js) -> Result<(), String> {
        let (chat, updates) = (self.chat.to_owned(), Js::obj(vec![("metadata", metadata.clone())]));
        let (updates, made_from) = (updates.to_json(), made_from.to_json());
        self.this
            .chats
            .transaction(move |database| {
                let keys = ["metadata".to_owned()];
                change_process_json(database, &chat, &updates, &keys, &made_from)
            })
            .await?;
        self.changed().await;
        Ok(())
    }

    // ------------------------------------------------------------------
    // The automatic compaction
    // ------------------------------------------------------------------

    /// `checkAutoCompact`: never fails.
    async fn compact(&self) {
        if let Err(error) = self.try_compact().await {
            eprintln!("[coc-server] [AutoCompact] Check failed for {}: {error}", self.chat);
        }
    }

    /// `maybeAutoCompactAfterResponse`.
    async fn try_compact(&self) -> Result<(), String> {
        let native = codex_background_compaction(&self.this.chats);
        let claimed = {
            let _held = self.this.locks.hold(self.chat).await;
            let Some(chat) = self.read().await? else { return Ok(()) };
            let metadata = chat.prop("metadata");
            let metadata_json = to_json(&metadata);
            let session = active_session(&chat);
            let turns = check_turns(&chat.prop("conversationTurns"));
            let recorded = metadata.prop("autoCompact").prop("taskId");
            let status = match recorded.truthy() {
                true => {
                    self.task(&recorded.js_string()).map(|task| task.prop("status").js_string())
                }
                false => None,
            };
            let now = iso_from_millis(now_millis());
            let current_tokens = to_json(&chat.prop("currentTokens"));
            let plan = plan_auto_compact_check(&CheckInput {
                metadata: metadata_json.as_ref(),
                provider: &session.prop("provider").js_string(),
                codex_background_compaction: native,
                current_tokens: current_tokens.as_ref(),
                turns: &turns,
                bridge_task_status: Some(status),
                bridge_has_compaction_task: self.compaction_task().is_some(),
                now: &now,
            });
            if let CheckOutcome::Failed { error } = &plan.outcome {
                eprintln!("[coc-server] [AutoCompact] Check failed for {}: {error}", self.chat);
                return Ok(());
            }
            if let Some(reconciled) = &plan.reconciled {
                self.set_metadata(&planned(&metadata, reconciled), &metadata).await?;
            }
            let claim = match &plan.outcome {
                CheckOutcome::Skip { write, .. } => {
                    if let Some(write) = write {
                        self.set_metadata(&planned(&metadata, write), &metadata).await?;
                    }
                    return Ok(());
                }
                CheckOutcome::Claim { metadata: write } => planned(&metadata, write),
                CheckOutcome::Failed { .. } => unreachable!("answered above"),
            };
            self.set_metadata(&claim, &metadata).await?;
            let mut claimed = chat;
            claimed.set("metadata", claim);
            match self.queue_compaction(claimed).await {
                Ok(()) => return Ok(()),
                Err(error) => error,
            }
        };
        self.settle_failed_admission(claimed).await
    }

    /// `admitCompaction` of an automatic compaction, with the chat's lock held.
    async fn queue_compaction(&self, claimed: Js) -> Result<(), String> {
        let current = self.read().await?.unwrap_or(claimed);
        let metadata = current.prop("metadata");
        let pending = metadata.prop("compaction").prop("taskId");
        let task = self.compaction_task().or_else(|| match pending.truthy() {
            true => self.task(&pending.js_string()),
            false => None,
        });
        if task.is_some_and(|task| is_open(&task)) {
            return Ok(());
        }
        let owning = self.open_task(|task| !is_compaction(task));
        if !active_session(&current).prop("sessionId").truthy() && owning.is_none() {
            return Err(NO_SESSION.to_owned());
        }
        let task_id = uuid::Uuid::new_v4().to_string();
        let input = Js::obj(vec![
            ("id", Js::str(&task_id)),
            ("processId", current.prop("id")),
            ("type", Js::str("chat")),
            ("priority", Js::str("normal")),
            (
                "payload",
                Js::obj(vec![
                    ("kind", Js::str("compact")),
                    ("processId", current.prop("id")),
                    ("workspaceId", metadata.prop("workspaceId")),
                    ("workingDirectory", current.prop("workingDirectory")),
                    ("trigger", Js::str("auto")),
                ]),
            ),
            (
                "config",
                Js::obj(vec![
                    ("retryOnFailure", Js::Bool(false)),
                    ("retryAttempts", Js::Num(0.0)),
                    ("pauseOnFailure", Js::Bool(false)),
                    ("timeoutMs", Js::Num(0.0)),
                    ("cancelRunning", Js::Bool(false)),
                ]),
            ),
            ("displayName", Js::str("Compact conversation")),
        ]);
        let mut queued = metadata.clone();
        let admitted = async {
            self.enqueue(&input, true).await?;
            if !metadata.prop("type").truthy() {
                queued.set("type", Js::str("chat"));
            }
            queued.set(
                "compaction",
                Js::obj(vec![
                    ("state", Js::str("queued")),
                    ("taskId", Js::str(&task_id)),
                    ("priorStatus", current.prop("status")),
                    ("startedAt", Js::str(iso_from_millis(now_millis()))),
                ]),
            );
            let auto_compact = metadata.prop("autoCompact");
            if auto_compact.truthy() {
                let mut auto_compact = auto_compact.clone();
                auto_compact.set("taskId", Js::str(&task_id));
                queued.set("autoCompact", auto_compact);
            }
            self.set_metadata(&queued, &metadata).await?;
            // What waited follows the compaction, in its order.
            for message in waiting(&current) {
                let input = pending_message_task(&current, &message);
                if self.task(&input.prop("id").js_string()).is_none() {
                    self.enqueue(&input, false).await?;
                }
            }
            Ok::<(), String>(())
        };
        if let Err(error) = admitted.await {
            if self.task(&task_id).is_some_and(|task| task.prop("status") == Js::str("queued")) {
                let cancel = self.change("cancelTask", vec![Js::str(&task_id)]).await;
                if let Err(cancelled) = cancel {
                    eprintln!("[coc-server] [AutoCompact] the compaction {task_id} stays queued: {cancelled}");
                }
            }
            let _ = self.set_metadata(&metadata, &queued).await;
            return Err(error);
        }
        Ok(())
    }

    /// `settleAutoCompaction` of an automatic compaction that could not be queued.
    async fn settle_failed_admission(&self, error: String) -> Result<(), String> {
        let settled = async {
            let _held = self.this.locks.hold(self.chat).await;
            let Some(chat) = self.read().await? else { return Ok(()) };
            let metadata = chat.prop("metadata");
            let metadata_json = to_json(&metadata);
            let result = SettleResult { error: Some(error.clone()), ..SettleResult::default() };
            let write = plan_settle_auto_compaction(
                metadata_json.as_ref(),
                None,
                &result,
                to_json(&chat.prop("currentTokens")).as_ref(),
                to_json(&chat.prop("tokenLimit")).as_ref(),
                &iso_from_millis(now_millis()),
            );
            let Some(write) = write else { return Ok(()) };
            self.set_metadata(&from_json(&write.metadata), &metadata).await
        };
        match settled.await {
            Ok(()) => Err(error),
            Err(settling) => Err(format!("{error}; recording that failed too: {settling}")),
        }
    }

    // ------------------------------------------------------------------
    // The messages that waited
    // ------------------------------------------------------------------

    /// `drainPendingMessages`: never fails.
    async fn drain(&self) {
        if let Err(error) = self.try_drain().await {
            let id = self.chat;
            eprintln!(
                "[coc-server] Failed to drain pending messages for {id} — messages may be stranded: {error}"
            );
        }
    }

    async fn try_drain(&self) -> Result<(), String> {
        self.drop_stale_fixes(None).await;
        let _held = self.this.locks.hold(self.chat).await;
        let chat = self.read().await?;
        if chat.as_ref().is_some_and(|chat| chat.prop("status") == Js::str("cancelled")) {
            return Ok(());
        }
        let Some(chat) = chat else { return Ok(()) };
        self.drain_held(chat).await
    }

    async fn try_take_up(&self) -> Result<(), String> {
        let left = |chat: Option<Js>| {
            // It has something to do, or does not go on by itself.
            let open = self.open_task(|_| true).is_some();
            chat.filter(|chat| !open && takes_up(chat))
        };
        // A send that saw the task running may be about to store its message.
        let any = {
            let _held = self.this.locks.hold(self.chat).await;
            left(self.read().await?).is_some()
        };
        if !any {
            return Ok(());
        }
        self.drop_stale_fixes(None).await;
        let _held = self.this.locks.hold(self.chat).await;
        let mut count = usize::MAX;
        // One that was handed on already is only taken away.
        while let Some(chat) = left(self.read().await?) {
            let waits = waiting(&chat).len();
            if waits >= count {
                break;
            }
            count = waits;
            self.drain_held(chat).await?;
        }
        Ok(())
    }

    /// `drainPendingMessageAdmitted`: the chat's lock is held.
    async fn drain_held(&self, chat: Js) -> Result<(), String> {
        let pending = waiting(&chat);
        if pending.is_empty() {
            return Ok(());
        }
        let turns = chat.prop("conversationTurns");
        let obsolete: Vec<bool> =
            pending.iter().map(|message| was_steered_already(&turns, message)).collect();
        let next = coc_api_core::chat_delivery::next_to_drain(&obsolete, false);
        for message in &pending[..next.unwrap_or(pending.len())] {
            self.remove_waiting(&message.prop("id").js_string()).await?;
        }
        let Some(next) = next else { return Ok(()) };
        let message = &pending[next];
        let id = message.prop("id").js_string();
        let receipt = (message.prop("relayRequestId") == Js::str(&id)).then_some(id.as_str());
        let workspace = chat.prop("metadata").prop("workspaceId");
        if let Some(accepted) = receipt.and_then(|receipt| self.task(receipt)) {
            if !admits(&accepted, self.chat, &id, &workspace) {
                return Err(RECEIPT_CONFLICT.to_owned());
            }
            return self.remove_waiting(&id).await;
        }
        let deferred = pending_message_task(&chat, message);
        if self.task(&deferred.prop("id").js_string()).is_some() {
            return Ok(());
        }
        let compaction = chat.prop("metadata").prop("compaction").prop("state");
        let compacting =
            matches!(&compaction, Js::Str(state) if state == "queued" || state == "running");
        if compacting || self.compaction_task().is_some() {
            return self.enqueue(&deferred, false).await.map(drop);
        }
        let model = waiting_model(&chat, message)?;
        let request = waiting_request(message);
        let mode = normalize_chat_mode(&message.prop("mode"));
        let existing = user_turn_of(&turns, &request);
        let cutoff = match existing {
            Some(turn) => turn.prop("turnIndex"),
            None => {
                let turn = waiting_turn(&chat, message, &request, &model);
                let (id, turn) = (self.chat.to_owned(), turn);
                let now = iso_from_millis(now_millis());
                let index = self
                    .this
                    .chats
                    .transaction(move |database| append_turn_at(database, &id, turn, &now))
                    .await?;
                self.changed().await;
                index.map_or(Js::Undef, |index| Js::Num(index as f64))
            }
        };
        let mut payload = vec![("kind", Js::str("chat")), ("processId", Js::str(self.chat))];
        if workspace.truthy() {
            payload.push(("workspaceId", workspace.clone()));
        }
        payload.push(("prompt", message.prop("content")));
        payload.push(("relayRequestId", request));
        if let Some(mode) = mode {
            payload.push(("mode", Js::str(mode)));
        }
        if model.truthy() {
            payload.push(("model", model));
        }
        for key in ["provider", "chatStyle"] {
            if message.prop(key).truthy() {
                payload.push((key, message.prop(key)));
            }
        }
        if !cutoff.is_nullish() {
            payload.push(("historyCutoffTurnIndex", cutoff));
        }
        for key in
            ["reasoningEffort", "attachments", "imageTempDir", "images", "fileAttachmentMeta"]
        {
            if message.prop(key).truthy() {
                payload.push((key, message.prop(key)));
            }
        }
        let mut context = Js::obj(Vec::new());
        for (key, value) in message.prop("context").spread_entries() {
            context.set(&key, value);
        }
        if matches!(message.prop("skillNames"), Js::Arr(names) if !names.is_empty()) {
            context.set("skills", message.prop("skillNames"));
        }
        if !context.spread_entries().is_empty() {
            payload.push(("context", context));
        }
        let mut input = Vec::new();
        if let Some(receipt) = receipt {
            input.push(("id", Js::str(receipt)));
        }
        let text = message.prop("content").js_string();
        input.extend([
            ("processId", Js::str(self.chat)),
            ("type", Js::str("chat")),
            ("priority", deferred.prop("priority")),
            ("payload", Js::obj(payload)),
            ("config", deferred.prop("config")),
            ("displayName", Js::str(display_name(&text))),
        ]);
        if let Err(error) = self.enqueue(&Js::obj(input), false).await {
            let admitted = receipt.and_then(|receipt| self.task(receipt));
            if !admitted.is_some_and(|task| admits(&task, self.chat, &id, &workspace)) {
                return Err(error);
            }
        }
        self.remove_waiting(&id).await
    }

    /// `dropStalePrRepairs`: drop the fixes that waited and went out of date
    /// (the pull request merged, closed or moved on), all or only that of the
    /// message `only`. Answers how many. Never fails.
    async fn drop_stale_fixes(&self, only: Option<&str>) -> usize {
        let checks = self.this.checks.get_or_init(|| WatchChecks::new(self.node.clone()));
        let chat = match self.read().await {
            Ok(Some(chat)) => chat,
            Ok(None) => return 0,
            Err(error) => {
                let id = self.chat;
                eprintln!("[coc-server] Could not drop outdated fix requests for {id}: {error}");
                return 0;
            }
        };
        let mut stale = Vec::new();
        for message in waiting(&chat) {
            let context = message.prop("context");
            let picked = only.is_none_or(|only| message.prop("id") == Js::str(only));
            if !picked || context.prop("source") != Js::str("trigger") {
                continue;
            }
            let (Js::Str(watch), Js::Str(delivery)) =
                (context.prop("triggerId"), context.prop("deliveryId"))
            else {
                continue;
            };
            match self.this.watches.stale_repair(checks, &watch, &delivery).await {
                Ok(Some(reason)) => {
                    stale.push((message.prop("id").js_string(), watch, delivery, reason))
                }
                Ok(None) => {}
                Err(error) => eprintln!("[coc-server] Could not check {watch}: {error}"),
            }
        }
        if stale.is_empty() {
            return 0;
        }
        let _held = self.this.locks.hold(self.chat).await;
        let mut count = 0;
        let dropped = async {
            let current = self.read().await?;
            let ids: Vec<String> = current
                .as_ref()
                .map(waiting)
                .unwrap_or_default()
                .iter()
                .map(|message| message.prop("id").js_string())
                .collect();
            for (id, watch, delivery, reason) in stale {
                if !ids.contains(&id) {
                    continue;
                }
                self.remove_waiting(&id).await?;
                count += 1;
                self.this.watches.release_stale(watch, delivery, reason).await?;
            }
            Ok::<(), String>(())
        };
        if let Err(error) = dropped.await {
            let id = self.chat;
            eprintln!("[coc-server] Could not drop outdated fix requests for {id}: {error}");
        }
        count
    }

    async fn remove_waiting(&self, message: &str) -> Result<(), String> {
        let (chat, message) = (self.chat.to_owned(), message.to_owned());
        self.this
            .chats
            .transaction(move |database| {
                edit_pending_messages(database, &chat, PendingMessageEdit::Remove(&message))
            })
            .await?;
        self.changed().await;
        Ok(())
    }

    // ------------------------------------------------------------------
    // The queue
    // ------------------------------------------------------------------

    /// A task of the turn's queue, by id (`queueManager.getTask`).
    fn task(&self, id: &str) -> Option<Js> {
        let found = self.this.queues.read(Some(self.queue), |queue| queue.tasks.task(id).cloned());
        found.into_iter().flatten().next()
    }

    /// A queued or running task of the chat that `pick` takes.
    fn open_task(&self, pick: impl Fn(&Js) -> bool) -> Option<Js> {
        let found = self.this.queues.read(Some(self.queue), |queue| {
            let mut tasks = queue.tasks.items().chain(queue.tasks.running());
            tasks.find(|task| is_open(task) && task_chat(task) == self.chat && pick(task)).cloned()
        });
        found.into_iter().flatten().next()
    }

    /// The chat's queued or running compaction (`findCompactionTask`).
    fn compaction_task(&self) -> Option<Js> {
        self.open_task(is_compaction)
    }

    /// `enqueue`, ahead of the chat's queued tasks for a compaction.
    async fn enqueue(&self, input: &Js, ahead: bool) -> Result<Value, String> {
        let options = Js::obj(vec![("beforeQueuedProcessTasks", Js::Bool(ahead))]);
        self.change("enqueue", vec![input.clone(), options]).await
    }

    async fn change(&self, op: &str, args: Vec<Js>) -> Result<Value, String> {
        let args = Js::Arr(args).stringify().unwrap_or_default();
        let body = json!({ "queue": self.queue, "op": op, "args": args });
        rpc::query_and_wait(self.node, "queue-change", &body)
            .await
            .map_err(|error| error.to_string())
    }
}

// ----------------------------------------------------------------------
// Rules
// ----------------------------------------------------------------------

mod models {
    use coc_native_core::agent_rules::models::resolve_for_provider;
    use coc_native_core::ralph::json::Js;

    /// `resolveModelForProvider`.
    pub fn resolve(provider: &str, requested: &Js) -> Result<Js, String> {
        resolve_for_provider(&Js::str(provider), requested)
    }
}

fn whole(database: &Database, chat: &str) -> Result<Option<Js>, Error> {
    Ok(get_process_json(database, chat)?.as_deref().and_then(Js::parse))
}

/// The messages that wait in the chat.
pub(crate) fn waiting(chat: &Js) -> Vec<Js> {
    match chat.prop("pendingMessages") {
        Js::Arr(messages) => messages,
        _ => Vec::new(),
    }
}

/// `pendingMessageTask`: the task of a waiting message, without a repo, which
/// the queue the turn ran in gives it.
pub(crate) fn pending_message_task(chat: &Js, message: &Js) -> Js {
    let mut task = waiting_message::task(chat, message, "", None);
    task.remove("repoId");
    task
}

/// What a waiting message is known by once it is a turn.
pub(crate) fn waiting_request(message: &Js) -> Js {
    match message.prop("relayRequestId") {
        Js::Undef | Js::Null => Js::str(format!("pending:{}", message.prop("id").js_string())),
        request => request,
    }
}

/// The model a waiting message runs with: its own, if its provider has it.
pub(crate) fn waiting_model(chat: &Js, message: &Js) -> Result<Js, String> {
    // The provider the message was accepted for wins over the chat's.
    let provider = known_provider(&message.prop("provider"))
        .or_else(|| known_provider(&chat.prop("metadata").prop("provider")))
        .unwrap_or("copilot");
    let model = models::resolve(provider, &message.prop("model"))?;
    if model.prop("coerced") == Js::Bool(true) {
        eprintln!(
            "[coc-server] Dropping buffered model '{}' for process {} because provider '{provider}' does not support it; using provider default.",
            model.prop("requestedModel").js_string(),
            chat.prop("id").js_string()
        );
    }
    Ok(model.prop("model"))
}

/// The user's turn that a waiting message of `chat` becomes.
pub(crate) fn waiting_turn(chat: &Js, message: &Js, request: &Js, model: &Js) -> Js {
    let content = message.prop("displayContent");
    let content = if content.is_nullish() { message.prop("content") } else { content };
    let source = chat_rules::automation_source(&message.prop("context"));
    let source = source.unwrap_or_else(|| message.prop("relayFrom"));
    let mut turn = vec![
        ("role", Js::str("user")),
        ("content", content),
        ("timestamp", js_date(&message.prop("createdAt"))),
        ("turnIndex", Js::Num(0.0)),
        ("relayRequestId", request.clone()),
    ];
    if source.truthy() {
        turn.push(("turnSource", source));
    }
    turn.push(("timeline", Js::Arr(Vec::new())));
    let images = message.prop("images");
    if images.truthy() {
        turn.push(("images", images));
    }
    if message.prop("pasteExternalized").truthy() {
        turn.push(("pasteExternalized", Js::Bool(true)));
    }
    if model.truthy() {
        turn.push(("model", model.clone()));
    }
    if let Some(mode) = normalize_chat_mode(&message.prop("mode")) {
        turn.push(("mode", Js::str(mode)));
    }
    let binding = active_session(chat);
    let (segment, provider) = (binding.prop("segmentId"), message.prop("provider"));
    if provider.truthy() {
        turn.push(("provider", provider.clone()));
        if provider == binding.prop("provider") && segment.truthy() {
            turn.push(("segmentId", segment));
        }
    }
    Js::obj(turn)
}

/// `wasSteeredAlready`: the message is in the chat already, as a message steered
/// into a turn.
pub(crate) fn was_steered_already(turns: &Js, message: &Js) -> bool {
    let Js::Arr(turns) = turns else { return false };
    let id = message.prop("id");
    turns.iter().any(|turn| {
        if turn.prop("role") != Js::str("user") {
            return false;
        }
        let steered = turn.prop("steered") == Js::Bool(true) && turn.prop("optimisticId") == id;
        let in_timeline = match turn.prop("timeline") {
            Js::Arr(items) => items.iter().any(|item| {
                item.prop("type") == Js::str("steering") && item.prop("steeringId") == id
            }),
            _ => false,
        };
        steered || in_timeline
    })
}

/// The user's turn a message already became.
pub(crate) fn user_turn_of(turns: &Js, request: &Js) -> Option<Js> {
    let Js::Arr(turns) = turns else { return None };
    turns
        .iter()
        .find(|turn| {
            turn.prop("role") == Js::str("user") && turn.prop("relayRequestId") == *request
        })
        .cloned()
}

/// Whether the queued task `task` is the message `id` of the chat.
fn admits(task: &Js, chat: &str, id: &str, workspace: &Js) -> bool {
    task.prop("processId") == Js::str(chat)
        && task.prop("payload").prop("relayRequestId") == Js::str(id)
        && task.prop("payload").prop("workspaceId") == *workspace
}

/// Whether messages wait in `chat` that nothing else will give their turn.
fn takes_up(chat: &Js) -> bool {
    let asks = match chat.prop("pendingAskUser") {
        Js::Arr(questions) => questions.iter().any(|asked| !asked.prop("detached").truthy()),
        _ => false,
    };
    matches!(chat.prop("status").js_string().as_str(), "completed" | "failed")
        && !asks
        && !chat.prop("pendingAskUserAnswer").truthy()
        && !waiting(chat).is_empty()
}

pub(crate) fn is_open(task: &Js) -> bool {
    matches!(&task.prop("status"), Js::Str(status) if status == "queued" || status == "running")
}

pub(crate) fn is_compaction(task: &Js) -> bool {
    task.prop("payload").prop("kind") == Js::str("compact")
}

/// The chat a task works on.
pub(crate) fn task_chat(task: &Js) -> String {
    for value in [task.prop("processId"), task.prop("payload").prop("processId")] {
        if !value.is_nullish() {
            return value.js_string();
        }
    }
    to_queue_process_id(&task.prop("id").js_string())
}

/// `isRalphFinalCheckRepairTurn`.
fn is_ralph_repair(payload: &Js) -> bool {
    payload.prop("kind") == Js::str("chat")
        && payload.prop("mode") == Js::str("ralph")
        && payload.prop("context").prop("ralph").prop("finalCheck").prop("repairTurn")
            == Js::Bool(true)
}

/// `readActiveProviderSession`.
fn active_session(chat: &Js) -> Js {
    let op = Js::obj(vec![
        ("op", Js::str("activeSession")),
        ("stored", chat.prop("activeProviderSession")),
        ("provider", chat.prop("metadata").prop("provider")),
        ("sessionId", chat.prop("sdkSessionId")),
    ]);
    chat_rules::run(&op).unwrap_or(Js::Undef)
}

/// `resolveChatProvider`.
pub(crate) fn known_provider(value: &Js) -> Option<&'static str> {
    ["copilot", "codex", "claude", "freehand"].into_iter().find(|name| *value == Js::str(*name))
}

/// `normalizeChatMode`.
pub(crate) fn normalize_chat_mode(value: &Js) -> Option<&'static str> {
    match value {
        Js::Str(mode) => match mode.as_str() {
            "ask" | "plan" | "sentinel" => Some("ask"),
            "autopilot" => Some("autopilot"),
            "ralph" => Some("ralph"),
            _ => None,
        },
        _ => None,
    }
}

/// `new Date(value)` as JSON has it: its ISO time, `null` when it is no time.
fn js_date(value: &Js) -> Js {
    let millis = match value {
        Js::Num(millis) => *millis,
        Js::Str(text) => date_parse(text),
        _ => f64::NAN,
    };
    if millis.is_finite() {
        Js::str(iso_from_millis(millis as i64))
    } else {
        Js::Null
    }
}

/// A drained message's name in the queue: its text, cut at 57 units with `...`.
fn display_name(text: &str) -> String {
    let trimmed = coc_native_core::forge_utils::js_trim(text);
    let length = trimmed.encode_utf16().count();
    let mut name = waiting_message::start_of(trimmed, NAME_LENGTH);
    if length > NAME_LENGTH {
        name.push_str("...");
    }
    name
}

/// The turns as the compaction check reads them.
fn check_turns(turns: &Js) -> Vec<CheckTurn> {
    let Js::Arr(turns) = turns else { return Vec::new() };
    turns
        .iter()
        .map(|turn| CheckTurn {
            role: turn.prop("role").js_string(),
            display_only: turn.prop("displayOnly").truthy(),
            streaming: turn.prop("streaming").truthy(),
            turn_index: turn.prop("turnIndex").to_number(),
        })
        .collect()
}

/// `{ ...metadata, autoCompact }` with the planned state of `write`.
fn planned(metadata: &Js, write: &Json) -> Js {
    let state = from_json(write).prop("autoCompact");
    let mut next = match metadata {
        Js::Obj(_) => metadata.clone(),
        _ => Js::obj(vec![("type", Js::str("chat"))]),
    };
    next.set("autoCompact", state);
    next
}

/// The data directory's `config.yaml`, when there is one that reads.
fn config_file(chats: &ChatDatabase) -> Option<Js> {
    let file = chats.data_dir()?.join("config.yaml");
    let text = std::fs::read_to_string(&file).ok()?;
    coc_native_core::config_file::parse(&text, &file.to_string_lossy()).ok()?.config
}

/// `codex.backgroundCompaction` of the config file (`readNativeCompactionSettings`).
fn codex_background_compaction(chats: &ChatDatabase) -> bool {
    let config = config_file(chats);
    config.is_some_and(|config| config.prop("codex").prop("backgroundCompaction") == Js::Bool(true))
}

/// `pullRequests.autoRepairProjectThreads` of the config file, which is on
/// unless it says `false`.
fn auto_repair_project_threads(chats: &ChatDatabase) -> bool {
    let config = config_file(chats);
    !config
        .is_some_and(|c| c.prop("pullRequests").prop("autoRepairProjectThreads") == Js::Bool(false))
}

fn to_json(value: &Js) -> Option<Json> {
    value.stringify().and_then(|text| Json::parse(&text))
}

fn from_json(value: &Json) -> Js {
    Js::parse(&value.stringify()).unwrap_or(Js::Undef)
}

fn serde_value(value: &Js) -> Option<Value> {
    value.stringify().and_then(|text| serde_json::from_str(&text).ok())
}

mod title;
pub use title::Naming;

#[cfg(test)]
mod tests;
