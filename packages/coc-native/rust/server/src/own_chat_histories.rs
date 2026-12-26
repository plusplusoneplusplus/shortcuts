//! Shortening a chat's history when no Node server runs (`without_node`): the
//! acts `compact`, `cancel-compaction` and `rewind` of `chat-act`, and the tasks
//! that compact a chat. The rules are those of coc's
//! `server/processes/compact-process.ts` and `rewind` in its
//! `turn-actions-ops.ts`; for the tasks those of `executeAdmitted` in its
//! `server/queue/queue-executor-bridge.ts`.
//!
//! A chat that does nothing is compacted at once, one that is busy by a task
//! behind what it has queued. [`crate::compaction`] does the work and tells the
//! chat. A chat's session has one user at a time: its task, or a compaction
//! that is no task. A chat app can ask for one too, and hears when a queued one
//! is done.
//!
//! A rewind takes the provider's session back first. Only then the chat's turns
//! go, all at once with the way back to a chat that does nothing.

use std::future::Future;
use std::sync::{Arc, OnceLock};

use coc_native_core::executors::process_lifecycle::is_terminal_status;
use coc_native_core::processes::auto_compact::{
    auto_compact_cancelled_metadata, plan_settle_auto_compaction, SettleResult,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{get_process_json, truncate_conversation_json};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};
use tokio::sync::OwnedMutexGuard;

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, ChatLocks};
use crate::chat_messages::values::text;
use crate::chat_runner::ChatTurns;
use crate::chat_turns::{CompactError, Rewind};
use crate::compaction::Request;
use crate::messaging::Messaging;
use crate::own_chat_edits::{
    answered, bad, change_held, found, metadata_of, refused, rule, save_metadata, Done, Fail,
};
use crate::own_providers::OwnProviders;
use crate::own_queues::OwnQueues;
use crate::running_work::update;
use crate::stores::Stores;
use crate::task_queues::TaskQueues;
use crate::turn_after::{is_compaction, is_open, pending_message_task, task_chat, waiting};
use crate::turn_end::{active_session, now_iso, spread, to_value};

const NOT_QUEUED: &str = "Compaction is no longer queued.";
const UNSUPPORTED: &str = "COMPACT_UNSUPPORTED";

#[derive(Clone)]
pub struct ChatHistories(Arc<Inner>);

struct Inner {
    chats: ChatDatabase,
    locks: ChatLocks,
    tasks: TaskQueues,
    queues: OwnQueues,
    providers: Arc<OwnProviders>,
    /// The chat apps, which hear how a queued compaction ends.
    messaging: Option<Messaging>,
    /// Held by whoever uses the chat's session. Taken before the chat's lock,
    /// which a turn needs too.
    sessions: ChatLocks,
    /// The turns this process runs, once it does.
    turns: OnceLock<ChatTurns>,
}

/// What a wish to compact a chat came to.
enum Compacted {
    /// `{state, taskId?}` of the one that waits or runs.
    Open(Value),
    /// It is done: what the provider said, and the chat's tokens before and
    /// after, as far as they are known.
    Done { result: Value, before: Js, after: Value },
}

fn or_empty(value: &Js) -> Js {
    if value.is_nullish() {
        Js::obj(Vec::new())
    } else {
        value.clone()
    }
}

/// `metadata` with this as its `compaction`.
fn with_compaction(metadata: &Js, compaction: Js) -> Js {
    let mut metadata = or_empty(metadata);
    if metadata.prop("type").is_nullish() {
        metadata.set("type", Js::str("chat"));
    }
    metadata.set("compaction", compaction);
    metadata
}

fn from_json(value: &Json) -> Js {
    Js::parse(&value.stringify()).unwrap_or(Js::Undef)
}

pub(crate) fn json_of(value: &Js) -> Option<Json> {
    Json::parse(&value.stringify()?)
}

/// The compaction of `metadata`, when it is the queued one of `task`.
fn queued_as(metadata: &Js, task: &str) -> Option<Js> {
    let compaction = metadata.prop("compaction");
    (text(&compaction, "state") == "queued" && text(&compaction, "taskId") == task)
        .then_some(compaction)
}

/// Record that the queued compaction `task` never ran.
fn settle_cancelled(database: &Database, chat: &str, task: &str) -> Done {
    let metadata = found(database, chat)?.prop("metadata");
    let now = now_iso();
    let automatic = json_of(&metadata)
        .and_then(|metadata| auto_compact_cancelled_metadata(&metadata, task, &now.js_string()));
    let mut settled = automatic.as_ref().map(from_json);
    if let Some(compaction) = queued_as(&metadata, task) {
        let ended = vec![("state", Js::str("cancelled")), ("completedAt", now)];
        let metadata = settled.as_ref().unwrap_or(&metadata);
        settled = Some(with_compaction(metadata, spread(&compaction, ended)));
    }
    if let Some(metadata) = settled {
        save_metadata(database, chat, metadata)?;
    }
    Ok(Value::Null)
}

/// Record how the compaction `task` ended, as far as the compaction itself did
/// not: why one never began, and what an automatic one means for the next.
fn settle(database: &Database, chat: &str, task: &str, auto: bool, end: &SettleResult) -> Done {
    let now = found(database, chat)?;
    let at = now_iso();
    let mut metadata = now.prop("metadata");
    if auto {
        let settled = plan_settle_auto_compaction(
            metadata_of(&now).as_ref(),
            Some(task),
            end,
            json_of(&now.prop("currentTokens")).as_ref(),
            json_of(&now.prop("tokenLimit")).as_ref(),
            &at.js_string(),
        );
        if let Some(settled) = settled {
            metadata = from_json(&settled.metadata);
        }
    }
    let compaction = metadata.prop("compaction");
    if let Some(error) = end.error.as_deref().filter(|_| text(&compaction, "state") != "failed") {
        let failed =
            vec![("state", Js::str("failed")), ("completedAt", at), ("error", Js::str(error))];
        metadata = with_compaction(&metadata, spread(&compaction, failed));
    }
    save_metadata(database, chat, metadata)?;
    Ok(Value::Null)
}

/// Whether the chat `now` can be compacted; the status it gets back after.
fn compactable(now: &Js, pending: usize) -> Result<String, Fail> {
    // One that waited in the queue is `queued` until its turn.
    let status = match text(now, "status") {
        "queued" => "completed",
        status => status,
    };
    rule(vec![
        ("op", Js::str("compactGuard")),
        ("status", Js::str(status)),
        ("pending", Js::Num(pending as f64)),
        ("sessionId", active_session(now)?.prop("sessionId")),
    ])?;
    Ok(status.to_owned())
}

/// The turn `index` of the chat `now` and its session, when it can go back
/// there.
fn rewindable(now: &Js, index: f64) -> Result<(Js, Js), Fail> {
    let turns = match now.prop("conversationTurns") {
        Js::Arr(turns) => turns,
        _ => Vec::new(),
    };
    let target = turns.into_iter().find(|turn| turn.prop("turnIndex").to_number() == index);
    let target = target.unwrap_or(Js::Undef);
    let binding = active_session(now)?;
    rule(vec![
        ("op", Js::str("rewindGuard")),
        ("status", now.prop("status")),
        ("pending", Js::Num(waiting(now).len() as f64)),
        ("bound", Js::Bool(now.prop("activeProviderSession").truthy())),
        ("binding", binding.clone()),
        ("target", target.clone()),
    ])?;
    Ok((target, binding))
}

/// End the rewind of `chat` to its turn `index`: back to `status`, and once the
/// provider went back, also without its later turns and in the session `fork`,
/// if any. How many turns went.
fn end_rewind(
    database: &Database,
    chat: &str,
    status: Js,
    went_back: Option<(i64, Option<String>)>,
) -> Done {
    let now = found(database, chat)?;
    let mut metadata = or_empty(&now.prop("metadata"));
    metadata.remove("rewind");
    let mut fields = vec![("status", status)];
    let Some((index, fork)) = went_back else {
        fields.push(("metadata", metadata));
        update(database, chat, fields)?;
        return Ok(json!(0));
    };
    if let Some(fork) = fork {
        let mut history = match metadata.prop("rewindHistory") {
            Js::Arr(history) => history,
            _ => Vec::new(),
        };
        history.push(Js::obj(vec![
            ("previousSessionId", active_session(&now)?.prop("sessionId")),
            ("newSessionId", Js::str(&*fork)),
            ("turnIndex", Js::Num(index as f64)),
            ("rewoundAt", now_iso()),
        ]));
        metadata.set("rewindHistory", Js::Arr(history));
        fields.push(("sdkSessionId", Js::Str(fork)));
    }
    fields.push(("metadata", metadata));
    update(database, chat, fields)?;
    let cut = truncate_conversation_json(database, chat, index)?;
    let removed = cut.as_deref().and_then(Js::parse).map(|cut| cut.prop("removed"));
    match removed {
        Some(Js::Arr(removed)) => Ok(json!(removed.len())),
        _ => Err(Fail::Failed("the chat is gone".to_owned())),
    }
}

impl ChatHistories {
    /// `None` unless this process owns the queues and the chats.
    pub fn new(
        stores: &Stores,
        queues: Option<OwnQueues>,
        providers: Arc<OwnProviders>,
    ) -> Option<Self> {
        Some(Self(Arc::new(Inner {
            chats: stores.chats.clone()?,
            locks: stores.chat_delivery.as_ref().map(ChatDelivery::locks).unwrap_or_default(),
            tasks: stores.queue.clone()?,
            queues: queues?,
            providers,
            messaging: stores.messaging.clone(),
            sessions: ChatLocks::default(),
            turns: OnceLock::new(),
        })))
    }

    /// `turns` are the ones that run in this process.
    pub fn runs_turns(&self, turns: &ChatTurns) {
        let _ = self.0.turns.set(turns.clone());
    }

    /// The answer to a `chat-act` that shortens a chat's history; `None` for
    /// any other.
    pub async fn act(&self, body: &Value) -> Option<Result<Value, String>> {
        let (chat, args) = (body["chatId"].as_str()?.to_owned(), &body["args"]);
        let this = self.0.clone();
        // On its own: a client that goes away must not leave it half done.
        let done = match body["act"].as_str()? {
            "compact" => {
                let asked =
                    args["instructions"].as_str().map(str::trim).filter(|text| !text.is_empty());
                let asked = asked.map(str::to_owned);
                tokio::spawn(async move {
                    this.compact(&chat, asked, None).await.map(|compacted| match compacted {
                        Compacted::Open(open) => open,
                        Compacted::Done { result, .. } => result,
                    })
                })
            }
            "cancel-compaction" => tokio::spawn(async move { this.cancel(&chat).await }),
            "rewind" => {
                let turn = args["turn"].as_i64()?;
                tokio::spawn(async move { this.rewind(&chat, turn).await })
            }
            _ => return None,
        };
        Some(done.await.map_err(|error| error.to_string()).and_then(answered))
    }

    /// `messaging-compact` `{chatId, instructions, origin}`: compact a chat for
    /// a chat app. The app of `origin` hears when one that is queued now is done.
    pub async fn compact_for_app(&self, body: &Value) -> Option<Result<Value, String>> {
        let chat = body["chatId"].as_str()?.to_owned();
        let asked = body["instructions"].as_str().map(str::trim).filter(|text| !text.is_empty());
        let asked = asked.map(str::to_owned);
        let origin = body.get("origin").filter(|origin| !origin.is_null()).map(Js::from_value);
        let this = self.0.clone();
        // On its own, as in `act`.
        let done = tokio::spawn(async move { this.compact(&chat, asked, origin).await }).await;
        Some(match done.map_err(|error| error.to_string()) {
            Ok(Ok(Compacted::Open(open))) => Ok(json!({ "outcome": open["state"] })),
            Ok(Ok(Compacted::Done { before, after, .. })) => Ok(json!({
                "outcome": "done", "tokensBefore": to_value(&before), "tokensAfter": after,
            })),
            Ok(Err(Fail::Refused { status: 400, .. })) => Ok(json!({ "outcome": "noSession" })),
            Ok(Err(Fail::Refused { status: 409, .. })) => Ok(json!({ "outcome": "busy" })),
            Ok(Err(Fail::Refused { status: 422, .. })) => Ok(json!({ "outcome": "unsupported" })),
            Ok(Err(Fail::Refused { message, .. })) => Err(message),
            Ok(Err(Fail::Failed(error))) | Err(error) => Err(error),
        })
    }

    /// The session of the chat that the task of `run-task` works in, once
    /// nobody else uses it.
    pub async fn hold_session(&self, body: &Value) -> Option<OwnedMutexGuard<()>> {
        let task = self.0.running(body)?;
        Some(self.0.sessions.hold(&task_chat(&task)).await.0)
    }

    /// Run the task that `body` of `run-task` names to its end, when it
    /// compacts a chat: the chat, and the last line of the stream. The caller
    /// holds the chat's session.
    pub async fn run(&self, body: &Value) -> Option<(String, Value)> {
        let task = self.0.running(body).filter(is_compaction)?;
        let chat = task_chat(&task);
        let end = match self.0.run_compaction(body["queue"].as_u64()?, &chat, &task).await {
            Ok(result) => json!({ "outcome": "done", "result": result.to_string() }),
            Err(message) => json!({ "outcome": "failed", "message": message }),
        };
        Some((chat, end))
    }

    /// Record the compactions that are taken out of a queue before they run,
    /// from now on. `changed` hears of their chats.
    pub fn watch(self, changed: impl Fn(&str) + Send) -> impl Future<Output = ()> + Send {
        let mut ended = self.0.tasks.listen();
        async move {
            while let Some(ended) = ended.recv().await {
                let compacts = text(&ended.payload, "kind") == "compact";
                if !compacts || ended.started {
                    continue;
                }
                let (chat, task) = (ended.chat_id, ended.task_id);
                let _held = self.0.locks.hold(&chat).await;
                let settled = move |database: &_, chat: &_| settle_cancelled(database, chat, &task);
                match change_held(&self.0.chats, &chat, settled).await {
                    Ok(_) => changed(&chat),
                    // The chat may be gone too.
                    Err(Fail::Refused { .. }) => {}
                    Err(Fail::Failed(error)) => {
                        eprintln!("[Queue] could not settle a cancelled compaction: {error}");
                    }
                }
            }
        }
    }
}

impl Inner {
    /// The task that `body` of `run-task` names, while it runs.
    fn running(&self, body: &Value) -> Option<Js> {
        let (queue, id) = (body["queue"].as_u64()?, body["task"].as_str()?);
        let task = self.tasks.read(Some(queue), |queue| queue.tasks.task(id).cloned());
        task.into_iter().flatten().next().filter(|task| text(task, "status") == "running")
    }

    /// A task of `chat` that waits or runs and that `pick` takes, and its queue.
    fn open(&self, chat: &str, pick: impl Fn(&Js) -> bool) -> Option<(u64, Js)> {
        let found = self.tasks.read(None, |queue| {
            let mut tasks = queue.tasks.running().chain(queue.tasks.items());
            let task = tasks.find(|task| is_open(task) && task_chat(task) == chat && pick(task));
            task.map(|task| (queue.id, task.clone()))
        });
        found.into_iter().flatten().next()
    }

    /// The whole chat, which has to be there.
    async fn read(&self, chat: &str) -> Result<Js, Fail> {
        let id = chat.to_owned();
        let chat = self.chats.transaction(move |database| get_process_json(database, &id)).await?;
        let chat = chat.as_deref().and_then(Js::parse);
        chat.ok_or_else(|| refused(404, Some("NOT_FOUND"), "Process not found"))
    }

    /// Compact `chat`, or queue it. The app of `origin` hears when one that is
    /// queued now is done.
    async fn compact(
        &self,
        chat: &str,
        instructions: Option<String>,
        origin: Option<Js>,
    ) -> Result<Compacted, Fail> {
        let mut session = None;
        let (now, prior_status) = loop {
            let _held = self.locks.hold(chat).await;
            let now = self.read(chat).await?;
            if let Some((_, task)) = self.open(chat, is_compaction) {
                let open = json!({ "state": text(&task, "status"), "taskId": text(&task, "id") });
                return Ok(Compacted::Open(open));
            }
            let open = self.open(chat, |_| true);
            let status = text(&now, "status");
            let compacts = text(&now.prop("metadata").prop("compaction"), "state") == "running";
            if open.is_none() && compacts && !is_terminal_status(status) {
                return Ok(Compacted::Open(json!({ "state": "running" })));
            }
            let pending = waiting(&now).len();
            if open.is_some() || pending > 0 || !is_terminal_status(status) {
                let queue = open.map(|(queue, _)| queue);
                let queued = self.queue_compaction(&now, queue, instructions, origin).await;
                return queued.map(Compacted::Open);
            }
            let prior = compactable(&now, pending)?;
            if session.is_some() {
                break (now, prior);
            }
            // The chat's last turn may still be ending. Look again after it.
            drop(_held);
            session = Some(self.sessions.hold(chat).await);
        };
        let mut compacted = self.compact_now(&now, prior_status, instructions).await?;
        Ok(Compacted::Done {
            result: compacted["result"].take(),
            before: now.prop("currentTokens"),
            after: compacted["usage"]["currentTokens"].take(),
        })
    }

    /// Compact the chat `now`, whose session the caller holds: `{result, usage}`.
    async fn compact_now(
        &self,
        now: &Js,
        prior_status: String,
        instructions: Option<String>,
    ) -> Done {
        let failed =
            |error: &str| refused(500, None, format!("Failed to compact SDK session: {error}"));
        let turns = self.turns.get().ok_or_else(|| failed("no chats run here yet"))?;
        let process_id = text(now, "id").to_owned();
        let codex_base_url = self.providers.base_url("codex").map_err(|error| failed(&error))?;
        let request = Request { process_id, prior_status, instructions, codex_base_url };
        let compacted = turns.compact_chat(request).await;
        let compacted = compacted.map_err(|error| failed(&error))?;
        match compacted["error"].as_str() {
            Some(error) if compacted["unsupported"] == true => {
                Err(refused(422, Some(UNSUPPORTED), error))
            }
            Some(error) => Err(failed(error)),
            None => Ok(compacted),
        }
    }

    /// Queue the compaction of the busy chat `now`, behind what it has queued
    /// and what waits in it. The chat's lock is held. `queue` has its tasks.
    async fn queue_compaction(
        &self,
        now: &Js,
        queue: Option<u64>,
        instructions: Option<String>,
        origin: Option<Js>,
    ) -> Done {
        // A chat's first turn may not have said yet what its session is.
        if queue.is_none() && !active_session(now)?.prop("sessionId").truthy() {
            return Err(bad("Process has no SDK session to compact"));
        }
        for message in waiting(now) {
            let task = pending_message_task(now, &message);
            let id = text(&task, "id");
            let known = self.tasks.read(None, |queue| queue.tasks.task(id).is_some());
            if !known.contains(&true) {
                self.enqueue(queue, task).await?;
            }
        }
        let chat = text(now, "id");
        let id = uuid::Uuid::new_v4().to_string();
        let mut payload = vec![
            ("kind", Js::str("compact")),
            ("processId", Js::str(chat)),
            ("workspaceId", now.prop("metadata").prop("workspaceId")),
            ("workingDirectory", now.prop("workingDirectory")),
            ("customInstructions", Js::opt_str(instructions.as_deref())),
        ];
        payload.retain(|(_, value)| !value.is_nullish());
        let task = Js::obj(vec![
            ("id", Js::str(&*id)),
            ("processId", Js::str(chat)),
            ("type", Js::str("chat")),
            ("priority", Js::str("normal")),
            ("payload", Js::obj(payload)),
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
        // It does not begin before the chat's lock is free.
        self.enqueue(queue, task).await?;
        let mut compaction = vec![
            ("state", Js::str("queued")),
            ("taskId", Js::str(&*id)),
            ("priorStatus", now.prop("status")),
            ("startedAt", now_iso()),
        ];
        compaction.extend(instructions.map(|text| ("customInstructions", Js::Str(text))));
        let noted = change_held(&self.chats, chat, move |database, chat| {
            let metadata = found(database, chat)?.prop("metadata");
            save_metadata(database, chat, with_compaction(&metadata, Js::obj(compaction)))?;
            Ok(Value::Null)
        });
        let tracked = match (noted.await, origin) {
            (Ok(_), Some(origin)) => self.track(now, &id, origin).await.map_err(Fail::from),
            (noted, _) => noted.map(drop),
        };
        if let Err(error) = tracked {
            self.cancel_task(&id)?;
            return Err(error);
        }
        Ok(json!({ "state": "queued", "taskId": id }))
    }

    /// Tell the chat app of `origin` when the compaction `task` of the chat `now`
    /// is done.
    async fn track(&self, now: &Js, task: &str, origin: Js) -> Result<(), String> {
        let messaging = self.messaging.as_ref().ok_or("the chat apps are not this server's")?;
        let job = Js::obj(vec![
            ("processId", now.prop("id")),
            ("workspaceId", now.prop("metadata").prop("workspaceId")),
            ("origin", origin),
            ("taskId", Js::str(task)),
        ]);
        messaging.track(&job).await
    }

    /// Add `task` to `queue`, or to the one of its folder.
    async fn enqueue(&self, queue: Option<u64>, task: Js) -> Result<(), Fail> {
        match queue {
            Some(queue) => self.tasks.make(queue, "enqueue", &[task]).map(drop)?,
            None => self.queues.add(task).await?.map(drop)?,
        }
        Ok(())
    }

    /// Take a task that waits out of its queue; false when it does not wait.
    fn cancel_task(&self, id: &str) -> Result<bool, String> {
        let queue = self.tasks.read(None, |queue| {
            let task = queue.tasks.task(id).filter(|task| text(task, "status") == "queued");
            task.map(|_| queue.id)
        });
        let Some(queue) = queue.into_iter().flatten().next() else { return Ok(false) };
        Ok(self.tasks.make(queue, "cancelTask", &[Js::str(id)])? == Js::Bool(true))
    }

    async fn cancel(&self, chat: &str) -> Done {
        let _held = self.locks.hold(chat).await;
        let metadata = self.read(chat).await?.prop("metadata");
        let task = text(&metadata.prop("compaction"), "taskId").to_owned();
        if queued_as(&metadata, &task).is_none() || !self.cancel_task(&task)? {
            return Err(refused(409, Some("COMPACTION_NOT_QUEUED"), NOT_QUEUED));
        }
        let settled = move |database: &_, chat: &_| settle_cancelled(database, chat, &task);
        change_held(&self.chats, chat, settled).await
    }

    /// Run the compaction `task` of `chat`; what the provider said, or why it
    /// failed.
    async fn run_compaction(&self, queue: u64, chat: &str, task: &Js) -> Result<Value, String> {
        let id = text(task, "id").to_owned();
        let payload = task.prop("payload");
        let auto = text(&payload, "trigger") == "auto";
        let now = {
            // Whoever queued it has noted it in the chat by then.
            let _held = self.locks.hold(chat).await;
            self.read(chat).await
        };
        let now = now.map_err(|fail| match fail {
            Fail::Refused { .. } => "Conversation is unavailable".to_owned(),
            Fail::Failed(error) => error,
        })?;
        if queued_as(&now.prop("metadata"), &id).is_none() {
            return Err("Compaction admission was not completed".to_owned());
        }
        let instructions = payload.prop("customInstructions");
        let instructions = matches!(instructions, Js::Str(_)).then(|| instructions.js_string());
        // What came in since follows it, and does not keep it from running.
        let done = match compactable(&now, 0) {
            Ok(prior) => self.compact_now(&now, prior, instructions).await,
            Err(fail) => Err(fail),
        };
        let done = done.map(|mut compacted| compacted["result"].take());
        let mut end = SettleResult::default();
        let done = done.map_err(|fail| match fail {
            Fail::Refused { code, message, .. } => {
                end.unsupported = code.as_deref() == Some(UNSUPPORTED);
                message
            }
            Fail::Failed(error) => error,
        });
        match &done {
            Ok(_) => {
                end.tokens_before = match now.prop("currentTokens") {
                    Js::Num(tokens) if tokens.is_finite() && tokens >= 0.0 => Some(tokens),
                    _ => None,
                };
            }
            Err(message) => end.error = Some(message.clone()),
        }
        if auto || end.error.is_some() {
            let _held = self.locks.hold(chat).await;
            let settled = change_held(&self.chats, chat, move |database, chat| {
                settle(database, chat, &id, auto, &end)
            });
            if let Err(Fail::Failed(error)) = settled.await {
                eprintln!("[coc-server] could not record how a compaction ended: {error}");
            }
        }
        if let Some(turns) = self.turns.get() {
            turns.hand_on(queue, chat).await;
        }
        done
    }

    async fn rewind(&self, chat: &str, index: i64) -> Done {
        let _held = self.locks.hold(chat).await;
        let now = self.read(chat).await?;
        let (target, binding) = rewindable(&now, index as f64)?;
        let name = text(&binding, "provider");
        let unsupported = || {
            let message = format!("Rewind is not supported for provider '{name}'.");
            refused(409, Some("REWIND_UNSUPPORTED"), message)
        };
        let provider = self.turns.get().and_then(|turns| turns.provider(name));
        let provider = provider.ok_or_else(unsupported)?;

        let status = now.prop("status");
        let rewind = Js::obj(vec![
            ("state", Js::str("running")),
            ("priorStatus", status.clone()),
            ("startedAt", now_iso()),
            ("turnIndex", Js::Num(index as f64)),
        ]);
        change_held(&self.chats, chat, move |database, chat| {
            let mut metadata = or_empty(&found(database, chat)?.prop("metadata"));
            metadata.set("rewind", rewind);
            update(database, chat, vec![("status", Js::str("running")), ("metadata", metadata)])?;
            Ok(Value::Null)
        })
        .await?;
        let back_to = Rewind {
            chat: chat.to_owned(),
            session_id: text(&binding, "sessionId").to_owned(),
            working_directory: text(&now, "workingDirectory").to_owned(),
            event_id: text(&target, "sdkEventId").to_owned(),
        };
        let (went_back, error) = match provider.rewind(&back_to).await {
            Ok(fork) => (Some((index, fork)), None),
            Err(CompactError::Unsupported) => (None, Some(unsupported())),
            Err(CompactError::Failed(error)) => {
                let message = format!("Failed to rewind SDK session: {error}");
                (None, Some(refused(500, None, message)))
            }
        };
        let ended = change_held(&self.chats, chat, move |database, chat| {
            end_rewind(database, chat, status, went_back)
        });
        let ended = ended.await;
        if let Some(error) = error {
            if let Err(Fail::Failed(problem)) = ended {
                eprintln!("[coc-server] a chat still says that it goes back: {problem}");
            }
            return Err(error);
        }
        let removed = ended.map_err(|fail| {
            let (Fail::Failed(error) | Fail::Refused { message: error, .. }) = fail;
            let message = "SDK history was truncated but CoC turns could not be removed";
            refused(500, None, format!("{message}: {error}"))
        })?;
        let mut restored = json!({ "content": text(&target, "content") });
        if matches!(target.prop("images"), Js::Arr(images) if !images.is_empty()) {
            restored["images"] = to_value(&target.prop("images"));
        }
        Ok(json!({ "restored": restored, "turnsRemoved": removed }))
    }
}
