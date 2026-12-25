//! Work that goes on after nobody waits for it, when this front looks after it
//! (`COC_STORE_OWNER_RUNNING_WORK=server`, which needs the chat database and the
//! queue): commands a chat's agent left running when its turn ended, tasks that
//! hang, and tasks marked failed from outside. For `node` they are coc's
//! `BackgroundCommandsTracker`, `stale-task-detector.ts` and
//! `end-force-failed.ts`.
//!
//! - **Commands** are known by the PID their provider gave, from the end of the
//!   turn until the process exits; one without a PID can't be followed. Only
//!   this process has them, so after a restart there are none (which normally
//!   ends them too). While some run, an idle chat's status line names them.
//!   Node, which still shows and counts them, hears of a chat's when they
//!   change (`background-commands`). Without Node nobody else needs to: the
//!   status line is written here and [`RunningWork::total`] counts them.
//! - **Tasks that hang**: one that ran past its time limit and
//!   [`GRACE_MS`] more is marked failed.
//! - **Tasks marked failed**, by that or by a person: the work is stopped and
//!   the chat shows the failure. The task keeps its slot until its work has
//!   really ended, so the repo's next task never runs beside it.
//!
//! Operations, on the internal channel as `store/running_work/<op>`:
//!
//! - `set` `{processId, commands: [{id, description?, pid}]}`: what a chat's
//!   turn left running, in place of what it had.
//! - `stop` `{processId}` → `{stopped, error?}`: end a chat's commands. False
//!   when it has none; `error` says why one still runs.
//! - `failed` `{task, reason}`: the task was marked failed. Answers once its
//!   work has ended or its chat says that it goes on.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_queue::executor::DEFAULT_TASK_TIMEOUT_MS;
use coc_native_core::process_tree::SystemHost;
use coc_native_core::processes::background_commands::{self, CommandHost, Tree};
use coc_native_core::processes::stale_tasks::{stale_verdict, RunningTask, StaleVerdict};
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_runtime;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::conversation::{claim_turn_index, touch_process};
use coc_native_core::store::process_ops::{
    get_process_head_json, get_turns_json, insert_turn_json, update_process_json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::OnceCell;

use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::{self, send_event, Upstream};
use crate::services::chat_delete::chat_of;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::task_queues::{self, TaskQueues};
use crate::turn_end::ordered;

const LOOK_AT_COMMANDS: Duration = Duration::from_secs(5);
const LOOK_AT_TASKS: Duration = Duration::from_secs(60);
/// How long a task may run past its time limit.
const GRACE_MS: f64 = 5.0 * 60_000.0;
/// How long stopped work may take before its chat says that it still runs.
const STOP_WAIT: Duration = Duration::from_secs(10);
const STILL_RUNNING: &str = "Its work could not be stopped and may still be changing files. The next task in this repository starts when it ends.";

/// A command as its provider and Node name it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
struct Named {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    pid: u32,
}

struct Command {
    named: Named,
    /// Read once, as soon as the command is known.
    tree: OnceCell<Arc<Tree>>,
    unstoppable: AtomicBool,
}

impl Command {
    async fn tree(&self) -> Result<Arc<Tree>, String> {
        let pid = self.named.pid;
        let read = move || Arc::new(background_commands::capture(pid, &SystemHost));
        let tree = self.tree.get_or_try_init(|| tokio::task::spawn_blocking(read)).await;
        tree.cloned().map_err(|error| error.to_string())
    }

    fn shown(&self) -> Named {
        let mut named = self.named.clone();
        if self.unstoppable.load(Ordering::Relaxed) {
            let name = named.description.as_deref().unwrap_or("Command");
            named.description = Some(format!("{name} (cannot be stopped here)"));
        }
        named
    }

    fn runs(&self) -> bool {
        SystemHost.is_running(self.named.pid)
    }
}

type Commands = BTreeMap<String, Vec<Arc<Command>>>;

#[derive(Clone)]
pub struct RunningWork(Arc<Inner>);

struct Inner {
    chats: ChatDatabase,
    queues: TaskQueues,
    /// Once the Node server is there.
    node: OnceLock<Upstream>,
    /// By chat; a chat without any has no entry.
    commands: Mutex<Commands>,
    /// Held while a chat's commands are shown, so that the newest come last.
    showing: tokio::sync::Mutex<()>,
}

fn text(body: &Value, name: &str) -> Result<String, ChannelError> {
    let missing = || ChannelError::new(ErrorCode::InvalidArgument, format!("`{name}` is required"));
    body[name].as_str().filter(|text| !text.is_empty()).map(str::to_owned).ok_or_else(missing)
}

impl RunningWork {
    pub fn new(chats: ChatDatabase, queues: TaskQueues) -> Self {
        Self(Arc::new(Inner {
            chats,
            queues,
            node: OnceLock::new(),
            commands: Mutex::default(),
            showing: tokio::sync::Mutex::default(),
        }))
    }

    pub fn register(&self, registry: &mut Registry) {
        let store = StoreId::RunningWork.as_str();
        let work = self.clone();
        registry.register(store, "set", move |mut body| {
            let work = work.clone();
            async move {
                let chat = text(&body, "processId")?;
                let commands =
                    serde_json::from_value(body["commands"].take()).map_err(|error| {
                        ChannelError::new(ErrorCode::InvalidArgument, error.to_string())
                    })?;
                work.set(&chat, commands);
                Ok(Value::Null)
            }
        });
        let work = self.clone();
        registry.register(store, "stop", move |body| {
            let work = work.clone();
            async move {
                let stopped = work.stop(&text(&body, "processId")?).await;
                Ok(json!({ "stopped": stopped == Ok(true), "error": stopped.err() }))
            }
        });
        let work = self.clone();
        registry.register(store, "failed", move |body| {
            let work = work.clone();
            async move {
                let (task, reason) = (text(&body, "task")?, text(&body, "reason")?);
                work.failed(&task, &reason).await;
                Ok(Value::Null)
            }
        });
    }

    /// Follow the commands and the running tasks from now on.
    pub async fn watch(self, node: Upstream) {
        self.0.node.get_or_init(|| node);
        let mut commands = tokio::time::interval(LOOK_AT_COMMANDS);
        let mut tasks = tokio::time::interval(LOOK_AT_TASKS);
        loop {
            tokio::select! {
                _ = commands.tick() => self.sweep().await,
                _ = tasks.tick() => self.fail_hanging(now_millis() as f64).await,
            }
        }
    }

    fn commands(&self) -> MutexGuard<'_, Commands> {
        self.0.commands.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn of(&self, chat: &str) -> Vec<Arc<Command>> {
        self.commands().get(chat).cloned().unwrap_or_default()
    }

    /// The commands `chat` left running: id, description and PID, oldest first.
    pub fn of_chat(&self, chat: &str) -> Vec<(String, Option<String>, u32)> {
        let shown = self.of(chat).into_iter().map(|command| command.shown());
        shown.map(|named| (named.id, named.description, named.pid)).collect()
    }

    /// The chats that left commands running.
    pub fn chats(&self) -> Vec<String> {
        self.commands().keys().cloned().collect()
    }

    /// How many commands all chats left running: the server's
    /// `runningBackgroundCommands`.
    pub fn total(&self) -> usize {
        self.commands().values().map(Vec::len).sum()
    }

    /// Keep the commands of `chat` that `keep` says; whether that changed any.
    fn keep(&self, chat: &str, keep: impl Fn(&Arc<Command>) -> bool) -> bool {
        let mut all = self.commands();
        let Some(commands) = all.get_mut(chat) else { return false };
        let before = commands.len();
        commands.retain(keep);
        let changed = commands.len() != before;
        if commands.is_empty() {
            all.remove(chat);
        }
        changed
    }

    /// Take over the `shells` that keep running once the turn of `chat` ends,
    /// as its provider names them; one without a PID can't be followed.
    pub fn left(&self, chat: &str, shells: &Value) {
        let shells = shells.as_array().into_iter().flatten();
        self.set(chat, shells.filter_map(|shell| Named::deserialize(shell).ok()).collect());
    }

    fn set(&self, chat: &str, commands: Vec<Named>) {
        let command = |named: Named| {
            Arc::new(Command { named, tree: OnceCell::new(), unstoppable: AtomicBool::new(false) })
        };
        let running = commands.into_iter().filter(|named| named.pid > 0).map(command);
        let running: Vec<_> = running.filter(|command| command.runs()).collect();
        let before = match running.is_empty() {
            true => self.commands().remove(chat),
            false => self.commands().insert(chat.to_owned(), running.clone()),
        };
        if before.is_none() && running.is_empty() {
            return;
        }
        let (work, chat) = (self.clone(), chat.to_owned());
        tokio::spawn(async move {
            // Now, while the PIDs are surely still the commands'.
            for command in &running {
                let known = command.tree().await.is_ok_and(|tree| tree.known);
                command.unstoppable.store(!known && command.runs(), Ordering::Relaxed);
            }
            work.show(&chat).await;
        });
    }

    /// End the commands of `chat`; false when it has none.
    pub(crate) async fn stop(&self, chat: &str) -> Result<bool, String> {
        let commands = self.of(chat);
        if commands.is_empty() {
            return Ok(false);
        }
        let mut stopped = Ok(true);
        for command in &commands {
            let tree = command.tree().await;
            let end = |tree: Arc<Tree>| background_commands::stop(&tree, &SystemHost);
            let ended = match tree {
                Ok(tree) => tokio::task::spawn_blocking(move || end(tree)).await,
                Err(error) => {
                    stopped = Err(error);
                    break;
                }
            };
            if let Err(error) = ended.unwrap_or(Err("Stopping the command broke off.")) {
                stopped = Err(error.to_owned());
                break;
            }
            self.keep(chat, |other| !Arc::ptr_eq(other, command));
        }
        self.keep(chat, |command| command.runs());
        self.show(chat).await;
        stopped
    }

    /// Forget the commands whose process has exited.
    async fn sweep(&self) {
        let chats: Vec<String> = self.commands().keys().cloned().collect();
        for chat in chats {
            if self.keep(&chat, |command| command.runs()) {
                self.show(&chat).await;
            }
        }
    }

    /// Bring an idle chat's status line and Node up to its commands.
    async fn show(&self, chat: &str) {
        self.show_with(chat, false).await;
    }

    /// The turn of `chat` has ended: its line names what the turn left
    /// running, in place of the turn's own line (coc's chat executor at the end
    /// of a turn). Node does this while it runs.
    pub(crate) async fn turn_ended(&self, chat: &str) {
        self.show_with(chat, true).await;
    }

    async fn show_with(&self, chat: &str, ended: bool) {
        let _showing = self.0.showing.lock().await;
        let commands: Vec<Named> = self.of(chat).iter().map(|command| command.shown()).collect();
        let list = serde_json::to_value(&commands).unwrap_or_default();
        if let Some(node) = self.0.node.get() {
            let body = json!({ "chatId": chat, "commands": list.to_string() });
            send_event(node, "background-commands", &body).await;
        }
        let id = chat.to_owned();
        let write = move |database: &Database| write_status_line(database, &id, &list, ended);
        match self.0.chats.transaction(write).await {
            Ok(true) => self.changed(chat).await,
            Ok(false) => {}
            Err(error) => {
                eprintln!("[coc-server] the status line of chat {chat} was not saved: {error}");
            }
        }
    }

    async fn changed(&self, chat: &str) {
        if let Some(node) = self.0.node.get() {
            let body = json!({ "chatId": chat, "change": "updated" });
            send_event(node, "chat-changed", &body).await;
        }
    }

    /// End the turn of `chat`, which shows `reason`, and the commands it left
    /// running. What waits in the chat stays. An error when that can't be done
    /// now.
    pub(crate) async fn halt(&self, chat: &str, reason: &str) -> Result<(), String> {
        let node = self.0.node.get().ok_or("the Node server is not connected yet")?;
        for (queue, task) in self.tasks_of(chat, true) {
            if self.0.queues.work_of(&task).is_some_and(|work| !work.stoppable) {
                return Err("This running operation cannot be stopped".into());
            }
            let args = vec![Js::str(&*task), Js::str(reason)];
            let failed = task_queues::change(node, queue, "forceFailTask", args).await;
            failed.map_err(|error| error.to_string())?;
            self.failed(&task, reason).await;
        }
        self.stop(chat).await.map(drop)
    }

    /// Whether a turn of `chat` still runs, also one that was marked failed.
    pub(crate) fn works_for(&self, chat: &str) -> bool {
        self.0.queues.works_for(chat)
    }

    /// Take the tasks of `chat` that wait out of the queue.
    pub(crate) async fn drop_waiting(&self, chat: &str) -> Result<(), String> {
        let node = self.0.node.get().ok_or("the Node server is not connected yet")?;
        for (queue, task) in self.tasks_of(chat, false) {
            let dropped = task_queues::change(node, queue, "cancelTask", vec![Js::str(task)]).await;
            dropped.map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    /// The tasks of `chat` that run or that wait, each with its queue.
    fn tasks_of(&self, chat: &str, running: bool) -> Vec<(u64, String)> {
        let tasks = self.0.queues.read(None, |queue| {
            let of = |task: &Js| {
                let id = task.prop("id").js_string();
                let of = chat_of(task).unwrap_or_else(|| format!("{QUEUE_PREFIX}{id}"));
                (of == chat).then_some((queue.id, id))
            };
            match running {
                true => queue.tasks.running().filter_map(of).collect::<Vec<_>>(),
                false => queue
                    .tasks
                    .items()
                    .filter(|item| item.get("kind").is_none())
                    .filter_map(of)
                    .collect(),
            }
        });
        tasks.into_iter().flatten().collect()
    }

    async fn fail_hanging(&self, now: f64) {
        let Some(node) = self.0.node.get() else { return };
        let hanging = self.0.queues.read(None, |queue| {
            let judge = |task: &Js| {
                let number = |of: &Js, name| {
                    Some(of.prop(name)).filter(|n| !n.is_nullish()).map(|n| n.to_number())
                };
                let running = RunningTask {
                    started_at: number(task, "startedAt"),
                    timeout_ms: number(&task.prop("config"), "timeoutMs"),
                };
                match stale_verdict(running, now, DEFAULT_TASK_TIMEOUT_MS, GRACE_MS) {
                    StaleVerdict::Stale { error, .. } => {
                        Some((queue.id, task.prop("id").js_string(), error))
                    }
                    _ => None,
                }
            };
            queue.tasks.running().filter_map(judge).collect::<Vec<_>>()
        });
        for (queue, task, error) in hanging.into_iter().flatten() {
            let args = vec![Js::str(&*task), Js::str(&*error)];
            if let Err(why) = task_queues::change(node, queue, "forceFailTask", args).await {
                eprintln!("[coc-server] the hanging task {task} was not marked failed: {why}");
                continue;
            }
            eprintln!("[coc-server] task {task} hangs and was marked failed: {error}");
            let work = self.clone();
            tokio::spawn(async move { work.failed(&task, &error).await });
        }
    }

    /// End the work of `task`, which is marked failed with `reason`, and show
    /// that in its chat. Done once the work has ended, or its chat says that it
    /// goes on.
    pub(crate) async fn failed(&self, task: &str, reason: &str) {
        self.end_failed(task, reason, STOP_WAIT).await;
    }

    async fn end_failed(&self, task: &str, reason: &str, wait: Duration) {
        let Some(work) = self.0.queues.work_of(task) else { return };
        let chat = work.chat_id;
        // Before the stop, which would otherwise settle the chat as cancelled.
        self.settle(&chat, reason, Settle::Status).await;
        let Some((cancel, over)) = work.runs else {
            return self.settle(&chat, reason, Settle::Reply).await;
        };
        let commands = work.stoppable.then(|| {
            let (work, chat) = (self.clone(), chat.clone());
            tokio::spawn(async move { work.stop(&chat).await })
        });
        if work.stoppable {
            // What is around the turn is Node's, and ends the turn with it.
            if let Some(node) = self.0.node.get() {
                let body = json!({ "task": task });
                if let Err(error) = rpc::query_and_wait(node, "queue-stop-work", &body).await {
                    eprintln!("[coc-server] Node did not stop the work of task {task}: {error}");
                }
            }
            cancel.cancel();
        }
        let ended = {
            let (work, chat, reason) = (self.clone(), chat.clone(), reason.to_owned());
            tokio::spawn(async move {
                over.cancelled().await;
                let left = match commands {
                    Some(commands) => commands.await.ok().and_then(Result::err),
                    None => None,
                };
                let reason = left.map_or(reason.clone(), |left| format!("{reason} {left}"));
                work.settle(&chat, &reason, Settle::Unless).await;
            })
        };
        let wait = if work.stoppable { wait } else { Duration::ZERO };
        if tokio::time::timeout(wait, ended).await.is_err() {
            eprintln!("[coc-server] the work of the failed task {task} still runs");
            let reason = reason.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
            let reason = format!("{reason}. {STILL_RUNNING}");
            self.settle(&chat, &reason, Settle::Unless).await;
        }
    }

    async fn settle(&self, chat: &str, reason: &str, how: Settle) {
        let (id, reason) = (chat.to_owned(), reason.to_owned());
        let write = move |database: &Database| fail_chat(database, &id, &reason, how);
        match self.0.chats.transaction(write).await {
            Ok(true) => self.changed(chat).await,
            Ok(false) => {}
            Err(error) => {
                eprintln!("[coc-server] the failure of chat {chat} was not saved: {error}");
            }
        }
    }
}

/// How much of a chat a failure ends.
#[derive(Clone, Copy, PartialEq)]
enum Settle {
    /// Its status alone: its turn may still be writing.
    Status,
    /// Also the reply that was being written.
    Reply,
    /// As `Reply`, unless the chat was given a new message and has moved on.
    Unless,
}

pub(crate) fn head(database: &Database, chat: &str) -> Result<Option<Js>, SqliteError> {
    let head = get_process_head_json(database, chat, false)?;
    Ok(head.and_then(|head| Js::parse(&head)))
}

pub(crate) fn update(
    database: &Database,
    chat: &str,
    fields: Vec<(&'static str, Js)>,
) -> Result<(), SqliteError> {
    let (json, keys) = ordered(fields);
    update_process_json(database, chat, &json, &keys).map(|_| ())
}

/// Mark `chat` failed; false when there is nothing to mark.
fn fail_chat(
    database: &Database,
    chat: &str,
    reason: &str,
    how: Settle,
) -> Result<bool, SqliteError> {
    let Some(head) = head(database, chat)? else { return Ok(false) };
    let status = head.prop("status").js_string();
    let settled = ["completed", "failed", "cancelled", "cancelling"].contains(&status.as_str());
    if how == Settle::Unless && !settled {
        return Ok(false);
    }
    let now = iso_from_millis(now_millis());
    if how != Settle::Status {
        end_reply(database, chat, &format!("Error: {reason}"), reason, &now)?;
    }
    update(
        database,
        chat,
        vec![
            ("status", Js::str("failed")),
            ("endTime", Js::str(&*now)),
            ("error", Js::str(reason)),
        ],
    )?;
    Ok(true)
}

/// Put what there is of a reply that was still being written in its place, as
/// cut off by `reason`; with `empty` when nothing was written yet.
pub(crate) fn end_reply(
    database: &Database,
    chat: &str,
    empty: &str,
    reason: &str,
    now: &str,
) -> Result<(), SqliteError> {
    let Some(Js::Arr(turns)) = Js::parse(&get_turns_json(database, chat)?) else { return Ok(()) };
    let writing = |turn: &&Js| {
        turn.prop("role").js_string() == "assistant" && turn.prop("streaming").truthy()
    };
    let Some(turn) = turns.iter().find(writing) else { return Ok(()) };
    let (content, timeline) = (turn.prop("content"), turn.prop("timeline"));
    let index = claim_turn_index(database, chat, true)?;
    let turn = Js::obj(vec![
        ("role", Js::str("assistant")),
        ("content", if content.truthy() { content } else { Js::str(empty) }),
        ("timestamp", Js::str(now)),
        ("turnIndex", Js::Num(index as f64)),
        ("timeline", if timeline.is_nullish() { Js::Arr(vec![]) } else { timeline }),
        ("interrupted", Js::Bool(true)),
        ("interruptionReason", Js::str(reason)),
    ]);
    insert_turn_json(database, chat, &turn.stringify().unwrap_or_default())?;
    touch_process(database, chat, now, None).map(|_| ())
}

/// Rewrite, or without `commands` take off, the line of an idle chat that names
/// what still runs; whether it changed. A running chat's line is its turn's,
/// and any other line is left alone, unless its turn has just `ended` and left
/// `commands`.
pub(crate) fn write_status_line(
    database: &Database,
    chat: &str,
    commands: &Value,
    ended: bool,
) -> Result<bool, SqliteError> {
    let Some(head) = head(database, chat)? else { return Ok(false) };
    if matches!(head.prop("status").js_string().as_str(), "running" | "cancelling") {
        return Ok(false);
    }
    let mut metadata = head.prop("metadata");
    let line = metadata.prop("liveStatus").prop("text").js_string();
    let ask = |operation, value: &Value| shared_runtime::call(operation, &json!([value]));
    let some = commands.as_array().is_some_and(|commands| !commands.is_empty());
    let residual = ask("isResidualTasksStatus", &json!(line)) == Ok(Value::Bool(true));
    if !residual && !(ended && some) {
        return Ok(false);
    }
    let next = ask("formatResidualTasksStatus", commands).ok().filter(|_| some);
    // Its UTF-16 units, as the text can be cut inside a character.
    let next = next.and_then(|units| serde_json::from_value::<Vec<u16>>(units).ok());
    let next = next.map(|units| String::from_utf16_lossy(&units));
    if next.as_ref() == Some(&line) {
        return Ok(false);
    }
    metadata.remove("liveStatus");
    if let Some(next) = next {
        let now = iso_from_millis(now_millis());
        let status = Js::obj(vec![("text", Js::str(next)), ("at", Js::str(now))]);
        metadata.set("liveStatus", status);
    }
    update(database, chat, vec![("metadata", metadata)])?;
    Ok(true)
}

#[cfg(test)]
mod tests;
