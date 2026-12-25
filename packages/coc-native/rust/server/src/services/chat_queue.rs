//! The queue calls of `chat_service`: `GetQueue`, `UpdateQueue` and the
//! `queue.*` fields of `UpdateChat`, while this process owns the task queues
//! (`crate::task_queues`). The rules are those of coc's
//! `server/queue/queue-ops.ts` and `server/rpc/queue-rpc.ts`.
//!
//! Reads use the queues here. A change is checked here and then made by Node,
//! whose copy goes first until this process runs the tasks too: `queue-change`
//! answers once the change is stored here. `queue-context` answers what only
//! Node knows (coc's `server/queue/front-queue.ts`), and waits for the same.
//!
//! Left to Node: failing the running tasks, which ends their turns, and a
//! queued chat's provider. `chat_delete` has the call that takes a chat out,
//! `chat_create` the one that puts a new one in, `chat_send` the one that sends
//! a message to one.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use coc_api::v1::{
    Chat, ChatKind, ChatState, GetChatRequest, GetQueueRequest, GetQueueResponse, PauseMarker,
    Queue, QueueScope, QueueStats as Stats, QueueTask, RepoGate, RepoQueue, UpdateChatRequest,
    UpdateChatResponse, UpdateQueueRequest, UpdateQueueResponse,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::queue_ops::history::{merge_history, HistoryQuery, HistoryRowKey};
use coc_native_core::queue_ops::input::{self, JsInput, OpError};
use coc_native_core::queue_state::QueueStats;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::job_modes::chat_job_modes;
use coc_native_core::store::process::{clear_processes_with_ids, get_pending_ask_user_counts};
use coc_native_core::store::process_ops::{get_all_processes_json, get_process_head_json};
use prost_types::Timestamp;
use serde::Deserialize;
use serde_json::{json, Value};

use super::chat_reads::{blocking, ChatReads};
use super::chat_send::Sends;
use super::queue_rows::{
    bot_control, finished, queue_item, queue_task, BotClaim, Row, QUEUE_PREFIX,
};
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::json::json_struct;
use crate::chat_delivery::ChatDelivery;
use crate::chat_messages::values::{number, object, string, text, timestamp, Read};
use crate::chats::Entry;
use crate::rpc::{query_as, send_event};
use crate::task_queues::{RepoQueue as Tasks, TaskQueues};

const CONTROLS: [&str; 4] =
    ["paused", "autopilot_paused", "task_delay_minutes", "autopilot_task_delay_minutes"];
const FINISHED: [&str; 3] = ["completed", "failed", "cancelled"];
const RUNNING: [&str; 2] = ["running", "cancelling"];
const HISTORY_ROWS: i64 = 200;
/// Between the writes that clear many chats, for the other process's writes.
const CLEAR_PAUSE: Duration = Duration::from_millis(5);
const NOT_QUEUED: &str = "Task not found in queue";

/// What only Node knows of the queues.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Context {
    /// The asked repo's queue.
    queue: Option<u64>,
    global: Global,
    /// Chats with a command still running after their turn.
    commands: Vec<String>,
    pub(super) bot_control: bool,
}

/// The settings of all queues together, which new queues start with.
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Global {
    global_paused: bool,
    global_paused_until: Option<f64>,
    global_pause_source: Option<String>,
    global_autopilot_paused: bool,
    global_autopilot_paused_until: Option<f64>,
    global_autopilot_pause_source: Option<String>,
    global_task_delay_minutes: Option<f64>,
    global_autopilot_task_delay_minutes: Option<f64>,
}

#[derive(Deserialize)]
struct Changed {
    /// What the operation returned for each queue.
    results: Vec<Value>,
}

pub struct ChatQueue {
    pub reads: Arc<ChatReads>,
    pub queues: TaskQueues,
    pub sends: Sends,
    /// Gives chats what people send; `None` when Node does, and where nothing is sent.
    pub delivery: Option<ChatDelivery>,
}

pub(super) fn refuse(code: Code, message: impl Into<String>) -> Answer {
    ConnectError::new(code, message).into()
}

/// A failed check: its status is the one the old REST route sent.
pub(super) fn refused(error: OpError) -> Answer {
    let code = match error.status {
        400 => Code::InvalidArgument,
        404 => Code::NotFound,
        409 => Code::FailedPrecondition,
        _ => Code::Internal,
    };
    refuse(code, error.message)
}

fn no_queue(repo: &str) -> Answer {
    refuse(Code::NotFound, format!("No queue found for repoId: {repo}"))
}

fn a_number(value: Option<f64>) -> JsInput {
    value.map_or_else(JsInput::undefined, |number| JsInput {
        kind: "number".into(),
        number: Some(number),
        text: Js::Num(number).js_string(),
    })
}

fn a_text(value: Option<&str>) -> JsInput {
    value.map_or_else(JsInput::undefined, |text| JsInput {
        kind: "string".into(),
        number: None,
        text: text.into(),
    })
}

fn millis(at: &Timestamp) -> f64 {
    at.seconds as f64 * 1000.0 + (f64::from(at.nanos) / 1e6).round()
}

fn scope_name(scope: QueueScope) -> Option<&'static str> {
    match scope {
        QueueScope::Autopilot => Some("autopilot"),
        QueueScope::All => Some("all"),
        QueueScope::Unspecified => None,
    }
}

/// The number only if JavaScript finds it truthy.
fn unless_zero(number: f64) -> Option<f64> {
    Some(number).filter(|number| *number != 0.0 && !number.is_nan())
}

fn count(number: usize) -> i32 {
    i32::try_from(number).unwrap_or(i32::MAX)
}

/// The minutes between starts, and until when that holds a task back.
type Delay = (f64, Option<f64>);

/// The stats of every queue together: paused only when all are, and a delay
/// only when they agree on it.
fn together(queues: &[QueueStats], global: &Global) -> Stats {
    let sum = |of: fn(&QueueStats) -> usize| count(queues.iter().map(of).sum());
    let latest = |of: fn(&QueueStats) -> Option<f64>| {
        queues.iter().filter_map(of).fold(None, |a: Option<f64>, b| Some(a.map_or(b, |a| a.max(b))))
    };
    let none = queues.is_empty();
    let all = |of: fn(&QueueStats) -> bool| !none && queues.iter().all(of);
    let delay = |of: fn(&QueueStats) -> Option<Delay>| {
        let minutes = queues.first().and_then(of)?.0;
        let same = queues.iter().all(|queue| of(queue).is_some_and(|(own, _)| own == minutes));
        let until = queues.iter().filter_map(|queue| of(queue)?.1).reduce(f64::max);
        same.then_some((minutes, until))
    };
    let mut stats = QueueStats {
        paused: all(|queue| queue.paused),
        autopilot_paused: all(|queue| queue.autopilot_paused),
        draining: queues.iter().any(|queue| queue.draining),
        task_delay: delay(|queue| queue.task_delay),
        autopilot_task_delay: delay(|queue| queue.autopilot_task_delay),
        ..Default::default()
    };
    stats.paused_until = latest(|queue| queue.paused_until).filter(|_| stats.paused);
    stats.autopilot_paused_until =
        latest(|queue| queue.autopilot_paused_until).filter(|_| stats.autopilot_paused);
    if none {
        stats.paused = global.global_paused;
        stats.paused_until = global.global_paused_until.filter(|_| stats.paused);
        stats.autopilot_paused = global.global_autopilot_paused;
        stats.autopilot_paused_until =
            global.global_autopilot_paused_until.filter(|_| stats.autopilot_paused);
        stats.task_delay = global.global_task_delay_minutes.map(|minutes| (minutes, None));
        stats.autopilot_task_delay =
            global.global_autopilot_task_delay_minutes.map(|minutes| (minutes, None));
    }
    let source = |paused: bool, source: &Option<String>| {
        source.clone().filter(|_| paused).unwrap_or_default()
    };
    Stats {
        queued: sum(|queue| queue.queued),
        running: sum(|queue| queue.running),
        completed: sum(|queue| queue.completed),
        failed: sum(|queue| queue.failed),
        cancelled: sum(|queue| queue.cancelled),
        total: sum(|queue| queue.total),
        pause_source: source(stats.paused, &global.global_pause_source),
        autopilot_pause_source: source(
            stats.autopilot_paused,
            &global.global_autopilot_pause_source,
        ),
        ..shown(&stats, None)
    }
}

/// One queue's stats, with the gate that holds the repo.
fn shown(stats: &QueueStats, gate: Option<Js>) -> Stats {
    let at = |ms: Option<f64>| ms.map(timestamp);
    let (delay, until) = stats.task_delay.unwrap_or_default();
    let (autopilot_delay, autopilot_until) = stats.autopilot_task_delay.unwrap_or_default();
    let reason = stats.pause_reason.as_deref().and_then(Js::parse);
    Stats {
        queued: count(stats.queued),
        running: count(stats.running),
        completed: count(stats.completed),
        failed: count(stats.failed),
        cancelled: count(stats.cancelled),
        total: count(stats.total),
        paused: stats.paused,
        paused_until: at(stats.paused_until),
        draining: stats.draining,
        paused_repos: stats.paused_repos.clone(),
        autopilot_paused: stats.autopilot_paused,
        autopilot_paused_until: at(stats.autopilot_paused_until),
        pause_reason: reason.filter(|r| matches!(r, Js::Obj(_))).map(|r| json_struct(&r)),
        pause_source: String::new(),
        autopilot_pause_source: String::new(),
        task_delay_minutes: delay as i32,
        task_delay_until: at(until),
        autopilot_task_delay_minutes: autopilot_delay as i32,
        autopilot_task_delay_until: at(autopilot_until),
        repo_gate: gate.map(|gate| RepoGate {
            chain_id: text(&gate, "chainId").to_owned(),
            implement_task_id: text(&gate, "implementTaskId").to_owned(),
            submission_status: text(&gate, "submissionStatus").to_owned(),
            pr_url: text(&gate, "prUrl").to_owned(),
            pr_number: number(&gate, "prNumber").unwrap_or(0.0) as i32,
            reason: text(&gate, "reason").to_owned(),
        }),
    }
}

/// A queue as an answer needs it, read under the lock.
struct Snapshot {
    stats: QueueStats,
    gate: Option<Js>,
    queued: Vec<Row>,
    running: Vec<Row>,
    repo: RepoQueue,
}

impl Snapshot {
    fn of(queue: &Tasks, gate_of: &str, now: f64) -> Self {
        let state = queue.tasks.state();
        let stats = state.stats(now);
        Self {
            gate: state.gates().get(gate_of).map(|gate| gate.to_record()),
            queued: queue.tasks.items().map(Row::of).collect(),
            running: queue.tasks.running().map(Row::of).collect(),
            repo: RepoQueue {
                repo_id: queue.repo_id.to_owned(),
                root_path: queue.root_path.to_owned(),
                paused: stats.paused,
                queued_count: count(stats.queued),
                running_count: count(stats.running),
            },
            stats,
        }
    }
}

fn chats(database: &Database, statuses: &[&str], repo: &str, more: ProcessFilter) -> Read<Vec<Js>> {
    let filter = ProcessFilter {
        statuses: Some(statuses.iter().map(|status| (*status).to_owned()).collect()),
        workspace_id: Some(repo.to_owned()).filter(|repo| !repo.is_empty()),
        exclude_conversation: true,
        ..more
    };
    let rows = get_all_processes_json(database, &filter, true)
        .map_err(|error| failed("reading the chats", error))?;
    match Js::parse(&rows) {
        Some(Js::Arr(rows)) => Ok(rows),
        _ => Err(failed("reading the chats", "not a JSON array")),
    }
}

pub(super) fn head(database: &Database, chat: &str) -> Read<Option<Js>> {
    let head = get_process_head_json(database, chat, true);
    Ok(head.map_err(|error| failed("reading a chat", error))?.as_deref().and_then(Js::parse))
}

pub(super) fn workspace_of(chat: &Js) -> String {
    object(chat, "metadata").map_or("", |metadata| text(metadata, "workspaceId")).to_owned()
}

/// `running` counts running work: chats that run without a task (sandbox
/// chats between tasks, dreams, git operations) join the running tasks, each
/// chat once.
fn add_running_work(
    database: &Database,
    stats: &mut Stats,
    running: &[Row],
    repo: &str,
    commands: &[String],
) -> Read<()> {
    let mut work: HashSet<String> = running.iter().map(|row| row.chat.clone()).collect();
    let stored = chats(database, &RUNNING, repo, ProcessFilter::default())?;
    work.extend(stored.iter().map(|chat| text(chat, "id").to_owned()));
    for chat in commands {
        let counts = work.contains(chat)
            || repo.is_empty()
            || head(database, chat)?.is_some_and(|chat| workspace_of(&chat) == repo);
        if counts {
            work.insert(chat.clone());
        }
    }
    let work = count(work.len());
    if work > stats.running {
        stats.total += work - stats.running;
        stats.running = work;
    }
    Ok(())
}

/// Who a reader sees controlling a task's chat. The chat's own record wins; a
/// task's claim counts only until its chat is made.
fn claimed(database: &Database, claim: &BotClaim) -> Read<Option<Js>> {
    match head(database, &claim.chat)? {
        Some(chat) if workspace_of(&chat) != claim.repo => Ok(None),
        Some(chat) => Ok(bot_control(&Entry::whole(&chat)?)),
        None => {
            let Some(waiting) = &claim.waiting else { return Ok(None) };
            let record =
                Js::obj(vec![("id", Js::str(&*claim.chat)), ("botControl", waiting.clone())]);
            Ok(bot_control(&Entry::listed(&record)?))
        }
    }
}

pub(super) fn add_bots(database: &Database, rows: &mut [Row]) -> Read<()> {
    for row in rows {
        let Some(claim) = &row.bot else { continue };
        if let Some(bot) = claimed(database, claim)? {
            row.row.set("botControl", bot);
        }
    }
    Ok(())
}

/// The mode each chat task runs in: a repo's queue shows it.
fn add_modes(database: &Database, rows: &mut [Row]) -> Read<()> {
    let jobs: Vec<_> = rows.iter().filter_map(|row| row.job.clone()).collect();
    let modes = chat_job_modes(Some(database), &jobs)
        .map_err(|error| failed("reading the chats' modes", error))?;
    for (row, mode) in rows.iter_mut().filter(|row| row.job.is_some()).zip(modes) {
        row.row.set("executionMode", mode.map_or(Js::Null, Js::str));
    }
    Ok(())
}

fn add_questions(database: &Database, running: &mut [Row]) -> Read<()> {
    let id = |row: &Row| string(&row.row, "processId").map(str::to_owned);
    let ids: Vec<String> = running.iter().filter_map(id).collect();
    let counts = get_pending_ask_user_counts(database, &ids)
        .map_err(|error| failed("reading the open questions", error))?;
    for row in running {
        let open = counts.iter().find(|(chat, _)| Some(chat) == id(row).as_ref());
        if let Some((_, open)) = open.filter(|(_, open)| *open > 0) {
            row.row.set("pendingAskUserCount", Js::Num(*open as f64));
        }
    }
    Ok(())
}

/// What the rows of a queue say besides their tasks.
fn complete(
    database: &Database,
    context: &Context,
    one_repo: bool,
    queued: &mut [Row],
    running: &mut [Row],
) -> Read<()> {
    if context.bot_control {
        add_bots(database, queued)?;
        add_bots(database, running)?;
    }
    if one_repo {
        add_modes(database, queued)?;
        add_modes(database, running)?;
    }
    add_questions(database, running)
}

/// The running and the waiting tasks of `context`'s queue as rows, without
/// its pause markers.
pub(super) fn repo_rows(
    database: &Database,
    queues: &TaskQueues,
    context: &Context,
) -> Read<(Vec<Js>, Vec<Js>)> {
    let Some(queue) = context.queue else { return Ok(Default::default()) };
    let rows = queues.read(Some(queue), |queue| {
        let tasks = &queue.tasks;
        let queued = tasks.items().map(Row::of).filter(|row| !row.marker);
        (tasks.running().map(Row::of).collect::<Vec<_>>(), queued.collect::<Vec<_>>())
    });
    let Some((mut running, mut queued)) = rows.into_iter().next() else {
        return Ok(Default::default());
    };
    complete(database, context, true, &mut queued, &mut running)?;
    let shown = |rows: Vec<Row>| rows.into_iter().map(|row| row.row).collect();
    Ok((shown(running), shown(queued)))
}

/// Finished tasks, newest first: the queue's own, which hold the ones that
/// never ran, then the stored chats.
fn history(
    database: &Database,
    mut own: Vec<Row>,
    req: &GetQueueRequest,
    kind: Option<String>,
    shows_bot: bool,
) -> Read<Vec<QueueTask>> {
    if shows_bot {
        add_bots(database, &mut own)?;
    }
    let filter = ProcessFilter {
        process_type: kind.clone(),
        limit: Some(HISTORY_ROWS),
        ..Default::default()
    };
    let stored = chats(database, &FINISHED, &req.repo_id, filter)?;
    let stored = stored.iter().map(|chat| finished(chat, shows_bot)).collect::<Read<Vec<_>>>()?;
    let key = |row: &Js| {
        let time = |key: &str| row.get(key).filter(|at| !at.is_nullish()).map(Js::to_number);
        HistoryRowKey {
            id: string(row, "id").map(str::to_owned),
            r#type: string(row, "type").map(str::to_owned),
            status: row.prop("status").js_string(),
            completed_at: time("completedAt"),
            created_at: time("createdAt"),
        }
    };
    let own: Vec<Js> = own.into_iter().map(|row| row.row).collect();
    let query = HistoryQuery {
        r#type: kind,
        status: Some(req.history_statuses.clone()).filter(|statuses| !statuses.is_empty()),
        limit: unless_zero(f64::from(req.history_limit)),
    };
    let keys = |rows: &[Js]| rows.iter().map(key).collect::<Vec<_>>();
    let order = merge_history(&keys(&own), &keys(&stored), &query);
    let rows: Vec<&Js> = own.iter().chain(&stored).collect();
    Ok(order.into_iter().map(|at| queue_task(rows[at], -1)).collect())
}

fn read_queue(
    database: &Database,
    queues: &TaskQueues,
    context: &Context,
    req: &GetQueueRequest,
) -> Read<Queue> {
    let repo = req.repo_id.as_str();
    let mut answer = Queue { repo_id: repo.to_owned(), ..Default::default() };
    let kind = match req.stats_only {
        true => None,
        false => input::type_filter(&a_text(Some(&req.r#type))).map_err(refused)?,
    };
    let now = now_millis() as f64;
    // A repo without a queue has nothing in it.
    let only = if repo.is_empty() { None } else { Some(context.queue.unwrap_or(0)) };
    if req.stats_only && only == Some(0) {
        return Err(no_queue(repo));
    }
    let snapshots = queues.read(only, |queue| Snapshot::of(&queue, repo, now));
    let mut stats = match snapshots.first() {
        _ if repo.is_empty() => {
            let all: Vec<_> = snapshots.iter().map(|queue| queue.stats.clone()).collect();
            together(&all, &context.global)
        }
        Some(queue) => shown(&queue.stats, queue.gate.clone()),
        None => Stats::default(),
    };
    let (mut queued, mut running) = (Vec::new(), Vec::new());
    for queue in snapshots {
        queued.extend(queue.queued);
        running.extend(queue.running);
    }
    add_running_work(database, &mut stats, &running, repo, &context.commands)?;
    answer.stats = Some(stats);
    if !req.stats_only {
        complete(database, context, !repo.is_empty(), &mut queued, &mut running)?;
        if let Some(kind) = &kind {
            queued.retain(|row| row.marker || row.is_type(kind));
            running.retain(|row| row.is_type(kind));
        }
        answer.queued = queued.iter().zip(0..).map(|(row, at)| queue_item(row, at)).collect();
        answer.running = running.iter().map(|row| queue_task(&row.row, -1)).collect();
        if req.include_history {
            let own = queues.read(only, |q| q.tasks.history(None).map(Row::of).collect::<Vec<_>>());
            let own = own.into_iter().flatten().collect();
            answer.history = history(database, own, req, kind, context.bot_control)?;
        }
    }
    if req.include_repos {
        answer.repos = queues.read(None, |queue| Snapshot::of(&queue, "", now).repo);
    }
    Ok(answer)
}

/// Delete every finished chat of a repo, or of all; answers how many.
async fn clear_chats(database: Database, node: &crate::rpc::Upstream, repo: &str) -> Read<u64> {
    let filter = ProcessFilter {
        statuses: Some(FINISHED.map(str::to_owned).to_vec()),
        workspace_id: Some(repo.to_owned()).filter(|repo| !repo.is_empty()),
        ..Default::default()
    };
    let mut cleared = 0;
    loop {
        let (database, filter) = (database.clone(), filter.clone());
        let some = blocking(move || {
            clear_processes_with_ids(&database, &filter)
                .map_err(|error| failed("clearing the chats", error))
        });
        let ids = some.await?;
        if ids.is_empty() {
            return Ok(cleared);
        }
        cleared += ids.len() as u64;
        send_event(node, "chats-deleted", &json!({ "ids": json!(ids).to_string() })).await;
        tokio::time::sleep(CLEAR_PAUSE).await;
    }
}

/// A chat that has no record yet: it waits in the queue, or ended there.
fn queued_chat(id: &str, queue: QueueTask) -> Chat {
    let state = match queue.status.as_str() {
        "failed" => ChatState::Failed,
        "cancelled" => ChatState::Idle,
        _ => ChatState::Working,
    };
    let title = if queue.display_name.is_empty() { "Queued chat" } else { &queue.display_name };
    Chat {
        id: id.to_owned(),
        kind: ChatKind::Chat as i32,
        state: state as i32,
        title: title.to_owned(),
        repo_id: queue.repo_id.clone(),
        created_at: queue.created_at,
        updated_at: queue.created_at,
        queue: Some(queue),
        ..Default::default()
    }
}

pub(super) const QUEUE_FIELDS: [&str; 5] =
    ["queue.position", "queue.priority", "queue.frozen", "queue.admitted", "queue.provider"];

/// Whether `UpdateChat` changes only a chat's place in its queue.
pub fn is_queue_change(req: &UpdateChatRequest) -> bool {
    let paths = req.update_mask.as_ref().map_or(&[][..], |mask| &mask.paths);
    !paths.is_empty() && paths.iter().all(|path| QUEUE_FIELDS.contains(&path.as_str()))
}

impl ChatQueue {
    pub(super) async fn context(&self, repo: &str, create: bool) -> Read<Context> {
        let body = json!({ "repoId": repo, "create": create });
        query_as(&self.reads.node, "queue-context", &body)
            .await
            .map_err(|error| node_query_failed("asking Node for the queue's context", error))
    }

    /// Make a change in one queue, or in all; answers what each returned.
    pub(super) async fn change(&self, queue: Option<u64>, op: &str, args: Value) -> Read<Vec<Value>> {
        self.change_with(queue, op, args, Value::Null).await
    }

    /// [`Self::change`], with new settings of all queues together.
    async fn change_with(
        &self,
        queue: Option<u64>,
        op: &str,
        args: Value,
        global: Value,
    ) -> Read<Vec<Value>> {
        let body = json!({ "queue": queue, "op": op, "args": args, "global": global });
        let changed: Changed = query_as(&self.reads.node, "queue-change", &body)
            .await
            .map_err(|error| node_query_failed("changing the task queue", error))?;
        let of = queue.map_or("all queues".into(), |queue| format!("queue {queue}"));
        eprintln!("[Queue] {op} in {of}");
        Ok(changed.results)
    }

    async fn read(&self, req: GetQueueRequest) -> Read<Queue> {
        let context = self.context(&req.repo_id, false).await?;
        let (store, queues) = (self.reads.store()?, self.queues.clone());
        blocking(move || read_queue(&store.database, &queues, &context, &req)).await
    }

    pub async fn get(self: Arc<Self>, req: GetQueueRequest) -> Result<GetQueueResponse, Answer> {
        Ok(GetQueueResponse { queue: Some(self.read(req).await?) })
    }

    pub async fn update(
        self: Arc<Self>,
        req: UpdateQueueRequest,
    ) -> Result<UpdateQueueResponse, Answer> {
        let paths = req.update_mask.unwrap_or_default().paths;
        let known = |path: &String| CONTROLS.contains(&path.as_str());
        let unknown: Vec<String> = paths.iter().filter(|path| !known(path)).cloned().collect();
        if !unknown.is_empty() {
            let message = format!("can't update {}", unknown.join(", "));
            return Err(refuse(Code::InvalidArgument, message));
        }
        let repo = req.repo_id.as_str();
        let every = repo.is_empty();
        let skip = scope_name(
            QueueScope::try_from(req.skip_task_delay).unwrap_or(QueueScope::Unspecified),
        );
        // A setting is kept also for a repo whose queue is not made yet.
        let sets = !paths.is_empty() || skip.is_some();
        let own = self.context(repo, sets && !every).await?.queue;
        if !every && own.is_none() && (sets || req.release_repo_gate) {
            return Err(no_queue(repo));
        }
        self.set_controls(own, every, &paths, req.controls.unwrap_or_default()).await?;
        if let Some(scope) = skip {
            self.change(own, "skipTaskDelay", json!([scope])).await?;
        }
        if req.release_repo_gate {
            self.release_gate(own, repo).await?;
        }
        let mut answer = UpdateQueueResponse::default();
        if let Some(marker) = req.add_pause_marker {
            answer.pause_marker_id = self.add_marker(own, repo, &marker).await?;
        }
        if !req.remove_pause_marker_id.is_empty() {
            let marker = json!([req.remove_pause_marker_id]);
            if !self.change(None, "removePauseMarker", marker).await?.contains(&json!(true)) {
                return Err(refuse(Code::NotFound, "Pause marker not found"));
            }
        }
        let has_queue = every || own.is_some();
        if req.clear_queued && has_queue {
            let waiting = self.queues.read(own, |queue| queue.tasks.state().stats(0.0).queued);
            answer.cleared += count(waiting.into_iter().sum());
            self.change(own, "clear", json!([])).await?;
        }
        if req.clear_history {
            if has_queue {
                self.change(own, "clearHistory", json!([])).await?;
            }
            let cleared = clear_chats(self.reads.store()?.database, &self.reads.node, repo).await?;
            send_event(&self.reads.node, "chats-cleared", &json!({})).await;
            answer.cleared += count(cleared as usize);
        }
        if req.fail_running {
            // Of every queue: the turns to end are Node's.
            let reason = Some(&req.fail_reason).filter(|reason| !reason.is_empty());
            let failed = self.act("", "force-fail-running", json!({ "reason": reason })).await?;
            answer.failed = count(failed.as_u64().unwrap_or(0) as usize);
        }
        // What was asked is done, so a repo without a queue is an empty one here, not an error.
        let stats =
            GetQueueRequest { repo_id: repo.to_owned(), stats_only: has_queue, ..Default::default() };
        answer.queue = Some(self.read(stats).await?);
        Ok(answer)
    }

    async fn set_controls(
        &self,
        own: Option<u64>,
        every: bool,
        paths: &[String],
        controls: coc_api::v1::QueueControls,
    ) -> Read<()> {
        let has = |path: &str| paths.iter().any(|p| p == path);
        // Every queue together also sets what new queues start with.
        let global = |value: Value| if every { value } else { Value::Null };
        let until = |at: &Option<Timestamp>| {
            let at = a_number(at.as_ref().map(millis));
            input::pause_until(&JsInput::undefined(), &at, f64::NAN, now_millis() as f64)
                .map_err(refused)
        };
        if has("paused") {
            if controls.paused {
                let until = until(&controls.paused_until)?;
                let global = global(json!({
                    "globalPaused": true, "globalPausedUntil": until, "globalPauseSource": "manual",
                }));
                self.change_with(own, "pause", json!([until]), global).await?;
            } else {
                let global = global(json!({
                    "globalPaused": false, "globalPausedUntil": null, "globalPauseSource": null,
                }));
                self.change_with(own, "resume", json!([]), global).await?;
            }
        }
        if has("autopilot_paused") {
            if controls.autopilot_paused {
                let until = until(&controls.autopilot_paused_until)?;
                let global = global(json!({
                    "globalAutopilotPaused": true, "globalAutopilotPausedUntil": until,
                    "globalAutopilotPauseSource": "manual",
                }));
                self.change_with(own, "pauseAutopilot", json!([until]), global).await?;
            } else {
                let global = global(json!({
                    "globalAutopilotPaused": false, "globalAutopilotPausedUntil": null,
                    "globalAutopilotPauseSource": null,
                }));
                self.change_with(own, "resumeAutopilot", json!([]), global).await?;
            }
        }
        let delays = [
            ("task_delay_minutes", "all", controls.task_delay_minutes, "globalTaskDelayMinutes"),
            (
                "autopilot_task_delay_minutes",
                "autopilot",
                controls.autopilot_task_delay_minutes,
                "globalAutopilotTaskDelayMinutes",
            ),
        ];
        for (path, scope, minutes, setting) in delays {
            if has(path) {
                let minutes = match minutes {
                    0 => JsInput { kind: "null".into(), number: None, text: "null".into() },
                    minutes => a_number(Some(minutes.into())),
                };
                let checked = input::task_delay(&a_text(Some(scope)), &minutes);
                let (scope, minutes) = checked.map_err(refused)?;
                let global = global(json!({ setting: minutes }));
                self.change_with(own, "setTaskDelayMinutes", json!([scope, minutes]), global)
                    .await?;
            }
        }
        Ok(())
    }

    async fn release_gate(&self, own: Option<u64>, repo: &str) -> Read<()> {
        let Some(queue) = own else {
            return Err(refuse(Code::InvalidArgument, "repoId or workspace is required"));
        };
        let gate = self.queues.read(own, |queue| {
            queue.tasks.state().gates().get(repo).map(|gate| gate.chain_id.clone())
        });
        let released = match gate.into_iter().flatten().next() {
            Some(chain) => {
                let released = self.change(Some(queue), "releaseRepoGate", json!([repo, chain]));
                released.await?.contains(&json!(true))
            }
            None => false,
        };
        if !released {
            let message = format!("No active repo gate for repoId: {repo}");
            return Err(refuse(Code::FailedPrecondition, message));
        }
        self.change(Some(queue), "resumeRepo", json!([repo])).await?;
        Ok(())
    }

    async fn add_marker(&self, own: Option<u64>, repo: &str, marker: &PauseMarker) -> Read<String> {
        let checked = input::pause_marker(
            &a_number(Some(marker.after_index.into())),
            &a_number(unless_zero(marker.duration_hours)),
            &a_text(scope_name(marker.scope())),
        );
        let checked = checked.map_err(refused)?;
        let queue = match own {
            None if !repo.is_empty() => return Err(no_queue(repo)),
            None => self.queues.read(None, |queue| queue.id).first().copied(),
            own => own,
        };
        let none = "No queue available — provide repoId";
        let queue = queue.ok_or_else(|| refuse(Code::InvalidArgument, none))?;
        let args = json!([checked.after_index, checked.duration_hours, checked.scope]);
        let made = self.change(Some(queue), "insertPauseMarker", args).await?;
        let id = made.first().and_then(Value::as_str);
        Ok(id.ok_or_else(|| failed("adding the pause marker", "it has no id"))?.to_owned())
    }

    /// `UpdateChat` on a waiting chat's place ([`is_queue_change`]).
    pub async fn update_chat(
        self: Arc<Self>,
        req: UpdateChatRequest,
    ) -> Result<UpdateChatResponse, Answer> {
        let chat = req.chat.filter(|chat| !chat.id.is_empty());
        let chat =
            chat.ok_or_else(|| refuse(Code::InvalidArgument, "chat.id is required"))?;
        let paths = req.update_mask.unwrap_or_default().paths;
        let has = |path: &str| paths.iter().any(|p| p == path);
        let task = chat.id.strip_prefix(QUEUE_PREFIX).ok_or_else(|| {
            refuse(Code::FailedPrecondition, format!("chat {} is not in a queue", chat.id))
        })?;
        let wanted = chat.queue.as_ref();
        if has("queue.priority") {
            let top = wanted.is_some_and(|q| q.priority == "high" && q.position == 0);
            if !top || !has("queue.position") {
                let message =
                    "queue.priority only takes \"high\" with queue.position 0 (move to top)";
                return Err(refuse(Code::InvalidArgument, message));
            }
            self.change_task(task, "moveToTop", None, NOT_QUEUED).await?;
        } else if has("queue.position") {
            let position = f64::from(wanted.map_or(-1, |queue| queue.position));
            let position = input::position(&a_number(Some(position))).map_err(refused)?;
            self.change_task(task, "moveToPosition", Some(position), NOT_QUEUED).await?;
        }
        if has("queue.frozen") {
            if let Some(frozen) = wanted.filter(|queue| queue.frozen) {
                let until = frozen.frozen_until.as_ref();
                let hours = until.map(|at| (millis(at) - now_millis() as f64) / 3_600_000.0);
                let hours = input::duration_hours(&a_number(hours)).map_err(refused)?;
                self.change_task(task, "freezeTask", hours, NOT_QUEUED).await?;
            } else {
                let missing = "Task not found in queue or not frozen";
                self.change_task(task, "unfreezeTask", None, missing).await?;
            }
        }
        if has("queue.admitted") {
            if wanted.is_some_and(|queue| queue.admitted) {
                self.change_task(task, "admitTask", None, NOT_QUEUED).await?;
            } else {
                let missing = "Task not found in queue or not admitted";
                self.change_task(task, "unadmitTask", None, missing).await?;
            }
        }
        if has("queue.provider") {
            let provider = wanted.map_or("", |queue| &queue.provider);
            if provider.is_empty() {
                return Err(refuse(Code::InvalidArgument, "queue.provider is required"));
            }
            let args = json!({ "task": task, "provider": provider });
            self.act(&chat.id, "queue-provider", args).await?;
        }
        let request = GetChatRequest { id: chat.id.clone(), ..Default::default() };
        let chat = match Arc::clone(&self.reads).find(request).await? {
            None => {
                let waiting = self.waiting_chat(&chat.id, task).await?;
                let left = || failed("reading the changed chat", "it left the queue");
                Some(waiting.ok_or_else(left)?)
            }
            Some(answer) => answer.chat,
        };
        Ok(UpdateChatResponse { chat })
    }

    async fn change_task(
        &self,
        task: &str,
        op: &str,
        value: Option<f64>,
        missing: &str,
    ) -> Read<()> {
        let holds = self.queues.read(None, |queue| (queue.id, queue.tasks.task(task).is_some()));
        let holder = holds.into_iter().find_map(|(id, holds)| holds.then_some(id));
        let done = match holder {
            Some(queue) => {
                // Without a value there is nothing to name: a freeze without an end takes no `null`.
                let args = value.map_or_else(|| json!([task]), |value| json!([task, value]));
                self.change(Some(queue), op, args).await?
            }
            None => Vec::new(),
        };
        match done.contains(&json!(true)) {
            true => Ok(()),
            false => Err(refuse(Code::NotFound, missing)),
        }
    }

    /// The chat of a task that has no record yet; `None` when no queue has the task.
    pub(super) async fn waiting_chat(&self, id: &str, task: &str) -> Read<Option<Chat>> {
        let shows_bot = self.context("", false).await?.bot_control;
        let found = self.queues.read(None, |queue| {
            let row = Row::of(queue.tasks.task(task)?);
            let place = queue.tasks.items().position(|item| text(item, "id") == task);
            Some((row, place.map_or(-1, count)))
        });
        let Some((mut row, place)) = found.into_iter().flatten().next() else { return Ok(None) };
        let database = self.reads.store()?.database;
        let id = id.to_owned();
        blocking(move || {
            if shows_bot {
                add_bots(&database, std::slice::from_mut(&mut row))?;
            }
            Ok(Some(queued_chat(&id, queue_task(&row.row, place))))
        })
        .await
    }
}
