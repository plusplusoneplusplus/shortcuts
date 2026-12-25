//! The task queues when this front owns them (`COC_STORE_OWNER_QUEUE=server`,
//! which needs the chat database here too).
//!
//! Each repository's queue is a [`TaskQueue`]. Node still takes the requests:
//! it changes its own copy first and sends every change, in order, as
//! `queue/apply` (coc's `server/queue/queue-link.ts`). This side repeats the
//! change, stores it, decides what starts next, and follows each task to its
//! end.
//!
//! To start a task it asks Node with the query `queue-start`, naming the last
//! change it knows. Node starts the task only if it made no change since, so a
//! decision never acts on an old queue, and a task starts at most once. One
//! question per queue is open at a time. A queue with changes that are not
//! stored starts nothing: after a crash the database must say what ran.
//!
//! A started task holds a slot until its [`Runner`] says how it ended. Then
//! the task is finished here: its result or error, the wait before another
//! attempt, the pause after a failure. Those are changes too, so Node makes
//! them first (`queue-change`, coc's `server/queue/front-queue.ts`).
//!
//! Without a Node server, [`crate::own_queues`] answers those questions and
//! makes the changes right here ([`TaskQueues::make`]).
//!
//! Who waits for tasks to end [listens](TaskQueues::listen).

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use coc_base::store_owner::StoreId;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_queue::executor::{
    failure_plan, marker_pause_until, task_timeout_ms, FailurePlan,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::store::queue_persistence::QueuePersistence;
use coc_native_core::task_queue::{default_is_exclusive, Change, Options, TaskQueue};
use coc_native_core::thread_moves::sides;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};
use tokio_util::sync::CancellationToken;

use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::{string, text};
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::{self, Upstream};
use crate::services::chat_delete::chat_of;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::turns::{Outcome, Runner, Turn};

/// How often timed pauses, freezes and delays are looked at.
const TICK: Duration = Duration::from_millis(100);
/// Refusals in a row, a tick apart each, that mean the two copies differ.
const REFUSALS: u32 = 50;

/// One change Node made. `op` is a method of its queue manager
/// ([`TaskQueue::apply`]) or one of [`Queue::apply`]'s own.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Op {
    queue: u64,
    /// Counts the queue's changes from 1. A repeated one was applied already.
    seq: u64,
    repo_id: String,
    root_path: String,
    op: String,
    /// The arguments as JSON text, which keeps the key order of what is stored.
    args: String,
    made: Option<String>,
    now: f64,
}

/// What the scheduler asks Node.
#[derive(Clone, Debug, PartialEq)]
pub struct Ask {
    queue: u64,
    seen: u64,
    /// The task to start or the pause marker to act on; `None` when only a
    /// timed pause or freeze ended, for Node to see it too.
    item: Option<String>,
    /// The attempt that begins when `item` is a task.
    run: Option<u64>,
}

/// Node's answer to `queue-start`.
#[derive(Default, Deserialize)]
struct Started {
    started: bool,
    /// Why the start could not be stored: the task has then failed.
    error: Option<String>,
}

/// One attempt at a task, from the question whether it may start to its end.
struct Run {
    task: String,
    exclusive: bool,
    cancel: CancellationToken,
    /// Fires when the attempt is over and its slot free.
    over: CancellationToken,
}

impl Drop for Run {
    fn drop(&mut self) {
        self.over.cancel();
    }
}

/// The work of a task, which can go on after the task's end is stored.
pub struct Work {
    pub chat_id: String,
    /// False for work that must not be stopped (`config.cancelRunning`).
    pub stoppable: bool,
    /// What stops it and what fires when it is over; `None` when nothing runs.
    pub runs: Option<(CancellationToken, CancellationToken)>,
}

/// A task that will not run any more, as it was when it ended.
#[derive(Clone, Debug, PartialEq)]
pub struct Ended {
    pub queue: u64,
    pub repo_id: String,
    pub task_id: String,
    /// The chat it ran in, or would have.
    pub chat_id: String,
    /// `completed`, `failed` or `cancelled`, or `removed` when it was taken
    /// out of the queue before it ran.
    pub status: String,
    pub error: Option<String>,
    /// False for one that ended while it waited.
    pub started: bool,
    pub payload: Js,
}

/// What happens to a task, each time as it is right after that.
#[derive(Clone, Debug, PartialEq)]
pub enum TaskEvent {
    Added(Js),
    /// Again for every attempt.
    Started(Js),
    Ended(Ended),
}

/// A repository's queue as [`TaskQueues::read`] shows it.
pub struct RepoQueue<'a> {
    pub id: u64,
    pub repo_id: &'a str,
    pub root_path: &'a str,
    pub tasks: &'a TaskQueue,
}

#[derive(Default)]
struct Queue {
    tasks: TaskQueue,
    repo_id: String,
    root_path: String,
    applied: u64,
    /// When it may start tasks (epoch ms); `None` while it is stopped.
    opens_at: Option<f64>,
    shared_limit: usize,
    exclusive_limit: usize,
    /// The attempts that hold a slot, in the order they started.
    runs: BTreeMap<u64, Run>,
    last_run: u64,
    asking: bool,
    refusals: u32,
    /// The stored tasks that wait or run.
    open: HashSet<String>,
    /// The stored tasks that run.
    running: HashSet<String>,
    /// What is stored but not told yet, for who listens.
    events: Vec<TaskEvent>,
}

impl Queue {
    fn apply(&mut self, op: &Op) -> Result<(), String> {
        let Some(Js::Arr(args)) = Js::parse(&op.args) else {
            return Err("the arguments are not a list".into());
        };
        self.run(&op.op, &args, op.made.as_deref(), op.now).map(drop)
    }

    /// Run an operation; answers what it does in Node's queue manager.
    fn run(&mut self, op: &str, args: &[Js], made: Option<&str>, now: f64) -> Result<Js, String> {
        let number = |at: usize| args.get(at).map(Js::to_number).filter(|n| n.is_finite());
        match op {
            // The queue's options, first of all.
            "open" => {
                let max_history_size = number(0).ok_or("a history size is needed")?;
                self.tasks = TaskQueue::new(Options {
                    max_history_size,
                    is_exclusive: Some(Box::new(default_is_exclusive)),
                    ..Default::default()
                });
            }
            "startProcessing" => {
                let limit = |at| number(at).map(|limit| limit as usize).ok_or("a limit is needed");
                (self.shared_limit, self.exclusive_limit) = (limit(1)?, limit(2)?);
                self.opens_at = Some(now + number(0).unwrap_or(0.0));
            }
            // A repo's folder moved: the operation's path says where to.
            "moved" => {}
            "stopProcessing" => self.opens_at = None,
            name => {
                let answer = self.tasks.apply(name, args, made, now)?;
                if name == "cancelTask" {
                    let id = args.first().map(Js::js_string).unwrap_or_default();
                    let stopped = self.runs.values().filter(|run| run.task == id);
                    stopped.for_each(|run| run.cancel.cancel());
                }
                return Ok(answer);
            }
        }
        Ok(Js::Undef)
    }

    /// [`Self::run`], as the next change of a queue nobody else changes.
    fn change(&mut self, op: &str, args: &[Js]) -> Result<Js, String> {
        let made = uuid::Uuid::new_v4().to_string();
        let answer = self.run(op, args, Some(&made), epoch_ms())?;
        self.applied += 1;
        Ok(answer)
    }

    /// Start the waiting task `item`, or pause as the marker of that id says.
    /// Whether a task started.
    fn start_item(&mut self, item: &str) -> Result<bool, String> {
        let found = self.tasks.items().find(|waiting| text(waiting, "id") == item);
        let Some(found) = found else { return Ok(false) };
        if found.get("kind").is_none() {
            return Ok(!self.change("markStarted", &[Js::str(item)])?.is_nullish());
        }
        let pause = match text(found, "scope") {
            "autopilot" => "pauseAutopilot",
            _ => "pause",
        };
        let until = marker_pause_until(given_number(found, "durationHours"), epoch_ms());
        self.change("removePauseMarker", &[Js::str(item)])?;
        self.change(pause, &[Js::opt_num(until)])?;
        Ok(true)
    }

    /// The task of this attempt, while it is still the attempt's: not stopped,
    /// ended or started again meanwhile.
    fn task_of(&self, run: u64) -> Option<&Js> {
        let Run { task, cancel, .. } = self.runs.get(&run)?;
        let newer = self.runs.range(run + 1..).any(|(_, other)| other.task == *task);
        let running = self.tasks.running().find(|running| text(running, "id") == task);
        running.filter(|_| !newer && !cancel.is_cancelled())
    }

    fn turn(&self, queue: u64, run: u64) -> Option<Turn> {
        let task = self.task_of(run)?;
        let (payload, config) = (task.prop("payload"), task.prop("config"));
        let json = |value: Js| value.stringify().unwrap_or_else(|| "{}".into());
        let id = text(task, "id").to_owned();
        Some(Turn {
            queue,
            attempt: task.get("retryCount").map_or(0.0, Js::to_number) as u32 + 1,
            process_id: chat_of(task).unwrap_or_else(|| format!("{QUEUE_PREFIX}{id}")),
            task_id: id,
            repo_id: self.repo_id.clone(),
            root_path: self.root_path.clone(),
            task_type: text(task, "type").to_owned(),
            kind: text(&payload, "kind").to_owned(),
            provider: text(&payload, "provider").to_owned(),
            timeout_ms: task_timeout_ms(given_number(&config, "timeoutMs")),
            payload: json(payload),
            config: json(config),
        })
    }

    fn save(&mut self, store: &mut QueuePersistence) -> Result<(), String> {
        let saved = self.tasks.save(store, &self.repo_id, &self.root_path);
        let changes = saved.map_err(|error| error.to_string())?;
        if !changes.is_empty() {
            self.note_events(&changes);
        }
        Ok(())
    }

    fn note_events(&mut self, changes: &[Change]) {
        let tasks = self.tasks.items().filter(|item| item.get("kind").is_none());
        let open = tasks.chain(self.tasks.running()).map(|task| text(task, "id").to_owned());
        let mut before = std::mem::replace(&mut self.open, open.collect());
        for Change { kind, item } in changes {
            let Some(task) = item else { continue };
            let id = text(task, "id");
            if *kind == "added" && before.insert(id.to_owned()) {
                self.events.push(TaskEvent::Added(task.clone()));
            }
            let status = text(task, "status");
            if *kind != "removed" && status == "running" {
                if self.running.insert(id.to_owned()) {
                    self.events.push(TaskEvent::Started(task.clone()));
                }
                continue;
            }
            self.running.remove(id);
            let status = match status {
                "queued" | "running" if *kind == "removed" => "removed",
                "queued" => continue,
                status => status,
            };
            // A finished task can still change, or leave the history.
            if self.open.contains(id) || !before.remove(id) {
                continue;
            }
            self.events.push(TaskEvent::Ended(Ended {
                queue: 0,
                repo_id: self.repo_id.clone(),
                task_id: id.to_owned(),
                chat_id: chat_of(task).unwrap_or_else(|| format!("{QUEUE_PREFIX}{id}")),
                status: status.to_owned(),
                error: string(task, "error").map(str::to_owned),
                started: task.get("startedAt").is_some_and(|at| !at.is_nullish()),
                payload: task.prop("payload"),
            }));
        }
    }

    /// What to ask Node now, if anything. A queue that `is_held` starts nothing.
    fn next(
        &mut self,
        id: u64,
        store: &mut QueuePersistence,
        now: f64,
        is_held: impl Fn(&str) -> bool,
    ) -> Option<Ask> {
        if self.asking || self.opens_at.is_none_or(|at| at > now) {
            return None;
        }
        // What an earlier save could not store.
        self.save(store).ok()?;
        self.tasks.sweep(now);
        let ended = !self.tasks.is_saved();
        self.save(store).ok()?;
        let mut run = None;
        let item = if ended {
            None
        } else {
            if self.tasks.state().is_paused() {
                return None;
            }
            let item = self.tasks.peek(now)?;
            if item.get("kind").is_none() {
                let exclusive = default_is_exclusive(item);
                let running = self.runs.values().filter(|run| run.exclusive == exclusive).count();
                if running >= if exclusive { self.exclusive_limit } else { self.shared_limit } {
                    return None;
                }
                if is_held(&self.repo_id) {
                    return None;
                }
                run = Some(Run {
                    task: text(item, "id").to_owned(),
                    exclusive,
                    cancel: CancellationToken::new(),
                    over: CancellationToken::new(),
                });
            }
            Some(text(item, "id").to_owned())
        };
        self.asking = true;
        // It holds its slot from here, so that a stop finds it at any time.
        let run = run.map(|run| {
            self.last_run += 1;
            self.runs.insert(self.last_run, run);
            self.last_run
        });
        Some(Ask { queue: id, seen: self.applied, item, run })
    }
}

#[derive(Default)]
struct State {
    store: Option<QueuePersistence>,
    queues: BTreeMap<u64, Queue>,
    listeners: Vec<mpsc::UnboundedSender<Ended>>,
    followers: Vec<mpsc::UnboundedSender<TaskEvent>>,
    /// Who hears which repo's queue changed.
    watchers: Vec<mpsc::UnboundedSender<String>>,
}

impl State {
    /// Tell who listens of what is stored.
    fn announce(&mut self) {
        for (id, queue) in &mut self.queues {
            for mut event in queue.events.drain(..) {
                if let TaskEvent::Ended(ended) = &mut event {
                    ended.queue = *id;
                    self.listeners.retain(|listener| listener.send(ended.clone()).is_ok());
                }
                self.followers.retain(|follower| follower.send(event.clone()).is_ok());
            }
        }
    }
}

/// Every repository's queue.
#[derive(Clone)]
pub struct TaskQueues {
    chats: ChatDatabase,
    state: Arc<Mutex<State>>,
    changed: Arc<Notify>,
}

impl TaskQueues {
    pub fn new(chats: ChatDatabase) -> Self {
        Self { chats, state: Arc::default(), changed: Arc::default() }
    }

    /// Serve `apply` on the internal channel. It answers once the changes are
    /// stored; a change that can't be applied or stored is an error, and Node
    /// sends what was not stored again.
    pub fn register(&self, registry: &mut Registry) {
        let queues = self.clone();
        registry.register(StoreId::Queue.as_str(), "apply", move |mut body| {
            let queues = queues.clone();
            async move {
                let ops: Vec<Op> = serde_json::from_value(body["ops"].take()).map_err(|error| {
                    ChannelError::new(ErrorCode::InvalidArgument, error.to_string())
                })?;
                let applied = tokio::task::spawn_blocking({
                    let queues = queues.clone();
                    move || queues.apply(&ops)
                });
                let applied = applied.await.unwrap_or_else(|error| Err(error.to_string()));
                queues.changed.notify_one();
                applied.map(|()| Value::Null).map_err(|error| {
                    eprintln!("[coc-server] task queue: {error}");
                    ChannelError::new(ErrorCode::Internal, error)
                })
            }
        });
    }

    /// Decide what starts from now on, and have the first of `runners` that
    /// takes a turn run it.
    pub fn start(&self, node: Upstream, runners: Vec<Arc<dyn Runner>>) {
        let (queues, runners) = (self.clone(), Arc::new(runners));
        tokio::spawn(async move {
            loop {
                let _ = tokio::time::timeout(TICK, queues.changed.notified()).await;
                let scan = queues.clone();
                let asks = tokio::task::spawn_blocking(move || scan.asks(epoch_ms())).await;
                for ask in asks.unwrap_or_default() {
                    let (queues, node) = (queues.clone(), node.clone());
                    let runners = Arc::clone(&runners);
                    tokio::spawn(async move { queues.begin(ask, node, runners).await });
                }
            }
        });
    }

    /// Ask Node to start what `ask` names, and follow it to its end.
    async fn begin(self, ask: Ask, node: Upstream, runners: Arc<Vec<Arc<dyn Runner>>>) {
        let body = json!({ "queue": ask.queue, "seen": ask.seen, "item": ask.item });
        let answer = rpc::query_and_wait(&node, "queue-start", &body).await;
        let answer = answer.and_then(|answer| {
            serde_json::from_value(answer).map_err(|error| rpc::RpcError::Decode(error.to_string()))
        });
        let failed = answer.as_ref().err().map(ToString::to_string);
        let Started { started, error } = answer.unwrap_or_default();
        if self.answered(&ask, started, failed) {
            self.changed.notify_one();
        }
        let Some(run) = ask.run.filter(|_| started) else { return };
        if let Some((turn, cancel)) = self.attempt(ask.queue, run) {
            let outcome = match (error, runners.iter().find(|runner| runner.takes(&turn))) {
                (Some(error), _) => Outcome::Failed(error),
                (None, None) => Outcome::Failed("No runner takes this task".into()),
                (None, Some(runner)) => {
                    let (runner, cancel) = (Arc::clone(runner), cancel.clone());
                    // On its own, so that a runner that breaks has failed too.
                    let work = tokio::spawn(async move { runner.run(turn, cancel).await });
                    work.await.unwrap_or_else(|error| Outcome::Failed(error.to_string()))
                }
            };
            if let Err(error) = self.end(&node, ask.queue, run, outcome, cancel).await {
                eprintln!("[coc-server] task queue: the end of a task was not saved: {error}");
            }
        }
        if let Some(queue) = self.lock().queues.get_mut(&ask.queue) {
            queue.runs.remove(&run);
        }
        self.changed.notify_one();
    }

    fn attempt(&self, queue: u64, run: u64) -> Option<(Turn, CancellationToken)> {
        let state = self.lock();
        let of = state.queues.get(&queue)?;
        Some((of.turn(queue, run)?, of.runs.get(&run)?.cancel.clone()))
    }

    /// Finish the task of an attempt, unless it is not the attempt's any more.
    async fn end(
        &self,
        node: &Upstream,
        queue: u64,
        run: u64,
        outcome: Outcome,
        cancel: CancellationToken,
    ) -> Result<(), rpc::RpcError> {
        let task = || self.lock().queues.get(&queue)?.task_of(run).cloned();
        let Some(at_end) = task() else { return Ok(()) };
        let id = Js::str(text(&at_end, "id"));
        let change = |op: &'static str, args| change(node, queue, op, args);
        let (error, again) = match outcome {
            Outcome::Done(result) => {
                let result = result.as_deref().and_then(Js::parse);
                let args = [id.clone()].into_iter().chain(result).collect();
                match change("markCompleted", args).await {
                    // Refused, such as a result that is too large. The work is done:
                    // it must neither run for ever nor a second time.
                    Err(error) if task().is_some() => (error.to_string(), false),
                    done => return done,
                }
            }
            Outcome::Cancelled => return change("cancelTask", vec![id]).await,
            Outcome::Failed(error) => (error, true),
        };
        let config = at_end.prop("config");
        let plan = failure_plan(
            again && config.prop("retryOnFailure").truthy(),
            given_number(&at_end, "retryCount"),
            given_number(&config, "retryAttempts"),
            given_number(&config, "retryDelayMs"),
        );
        if let FailurePlan::Retry { delay_ms, .. } = plan {
            tokio::select! {
                () = tokio::time::sleep(Duration::from_millis(delay_ms.max(0.0) as u64)) => {}
                () = cancel.cancelled() => return Ok(()),
            }
            return match task() {
                Some(_) => change("markRetry", vec![id, Js::Bool(true)]).await,
                None => Ok(()),
            };
        }
        let failed = change("markFailed", vec![id.clone(), Js::str(&*error)]).await;
        let repo = text(&at_end, "repoId");
        if config.prop("pauseOnFailure").truthy() && !repo.is_empty() {
            let name = Some(at_end.prop("displayName")).filter(|name| !name.is_nullish());
            let reason = Js::obj(vec![
                ("taskId", id.clone()),
                ("displayName", name.unwrap_or(id)),
                ("failedAt", Js::str(iso_from_millis(now_millis()))),
            ]);
            change("pauseRepo", vec![Js::str(repo), reason]).await?;
        }
        failed
    }

    /// Read the queue `only`, or every repository's in the order they were
    /// made. Nothing is changed: a timed pause that ended stays until the
    /// next tick, so Node hears of it.
    pub fn read<T>(&self, only: Option<u64>, mut read: impl FnMut(RepoQueue) -> T) -> Vec<T> {
        let state = self.lock();
        // Queue 0 only carries folder changes.
        let asked =
            state.queues.iter().filter(|(id, _)| **id > 0 && only.is_none_or(|o| o == **id));
        let queues = asked.map(|(id, queue)| RepoQueue {
            id: *id,
            repo_id: &queue.repo_id,
            root_path: &queue.root_path,
            tasks: &queue.tasks,
        });
        queues.map(&mut read).collect()
    }

    /// What still runs for a task the queues know. A chat that moved away and
    /// back has its first task in two queues: the one that runs it counts.
    pub fn work_of(&self, id: &str) -> Option<Work> {
        let state = self.lock();
        let of = |queue: &Queue| {
            let task = queue.tasks.task(id)?;
            let run = queue.runs.values().rfind(|run| run.task == id);
            Some(Work {
                chat_id: chat_of(task).unwrap_or_else(|| format!("{QUEUE_PREFIX}{id}")),
                stoppable: task.prop("config").prop("cancelRunning") != Js::Bool(false),
                runs: run.map(|run| (run.cancel.clone(), run.over.clone())),
            })
        };
        state.queues.values().filter_map(of).max_by_key(|work| work.runs.is_some())
    }

    /// Whether an attempt for `chat` still runs, also after its task's end is
    /// stored.
    pub(crate) fn works_for(&self, chat: &str) -> bool {
        let state = self.lock();
        let mut tasks = state
            .queues
            .values()
            .flat_map(|queue| queue.runs.values().filter_map(|run| queue.tasks.task(&run.task)));
        tasks.any(|task| {
            let first = || format!("{QUEUE_PREFIX}{}", task.prop("id").js_string());
            chat_of(task).unwrap_or_else(first) == chat
        })
    }

    /// Every task that ends from now on, once its end is stored. What ended
    /// while this process did not run is only in the database.
    pub fn listen(&self) -> mpsc::UnboundedReceiver<Ended> {
        let (listener, ended) = mpsc::unbounded_channel();
        self.lock().listeners.push(listener);
        ended
    }

    /// What happens to every task from now on, in order, once it is stored.
    pub fn follow(&self) -> mpsc::UnboundedReceiver<TaskEvent> {
        let (follower, events) = mpsc::unbounded_channel();
        self.lock().followers.push(follower);
        events
    }

    /// The repo of every queue that is changed here ([`Self::make`]) from now on.
    pub fn changed_repos(&self) -> mpsc::UnboundedReceiver<String> {
        let (watcher, repos) = mpsc::unbounded_channel();
        self.lock().watchers.push(watcher);
        repos
    }

    /// Say whose the queue `queue` is from now on, and in which folder it works.
    pub(crate) fn place(&self, queue: u64, repo_id: &str, root_path: &str) -> Result<(), String> {
        let mut state = self.lock();
        let State { store, queues, .. } = &mut *state;
        let queue = queues.entry(queue).or_default();
        if queue.repo_id != repo_id || queue.root_path != root_path {
            queue.repo_id = repo_id.to_owned();
            queue.root_path = root_path.to_owned();
            let path = self.store(store)?.repo_path_changed(repo_id, root_path);
            path.map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    /// Make one change of a queue here and store it, where no Node server makes
    /// it first. Answers what the operation does in Node's queue manager.
    pub(crate) fn make(&self, queue: u64, op: &str, args: &[Js]) -> Result<Js, String> {
        self.own(queue, |queue| match args.first().map(|task| text(task, "id")) {
            // Sent again: it is queued already.
            Some(id) if op == "enqueue" && queue.open.contains(id) => Ok(Js::str(id)),
            _ => queue.change(op, args),
        })
    }

    /// Start what [`Ask`] names, if the queue has not changed since it knew
    /// `seen` changes; whether that started a task or a pause.
    pub(crate) fn start_next(&self, queue: u64, seen: u64, item: &str) -> Result<bool, String> {
        self.own(queue, |queue| match queue.applied == seen && queue.opens_at.is_some() {
            true => queue.start_item(item),
            false => Ok(false),
        })
    }

    /// Change the task `id` of `queue` to what `edit` makes of it, unless it
    /// has left the queue: then `None`.
    pub(crate) fn edit_waiting<E>(
        &self,
        queue: u64,
        id: &str,
        edit: impl FnOnce(&Js) -> Result<Js, E>,
    ) -> Result<Option<Result<(), E>>, String> {
        self.own(queue, |queue| {
            let waits = queue
                .tasks
                .items()
                .find(|item| text(item, "id") == id && item.get("kind").is_none());
            let Some(task) = waits else { return Ok(None) };
            Ok(Some(match edit(task) {
                Ok(changed) => {
                    queue.change("updateTask", &[Js::str(id), changed]).map(|_| Ok(()))?
                }
                Err(refused) => Err(refused),
            }))
        })
    }

    /// The repos that had a queue earlier, with their folders.
    pub(crate) fn repo_paths(&self) -> Result<Vec<(String, String)>, String> {
        let mut state = self.lock();
        let store = self.store(&mut state.store)?;
        store.load_repo_paths().map_err(|error| error.to_string())
    }

    fn own<T>(
        &self,
        id: u64,
        change: impl FnOnce(&mut Queue) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut state = self.lock();
        let State { store, queues, watchers, .. } = &mut *state;
        let store = self.store(store)?;
        let queue = queues.get_mut(&id).ok_or_else(|| format!("there is no queue {id}"))?;
        let before = queue.applied;
        let changed = change(queue);
        // Also for a refusal: a pause marker can be gone by then.
        let saved = queue.save(store);
        if queue.applied != before {
            watchers.retain(|watcher| watcher.send(queue.repo_id.clone()).is_ok());
        }
        state.announce();
        drop(state);
        self.changed.notify_one();
        let changed = changed?;
        saved.map_err(|error| format!("The task queue could not be saved: {error}"))?;
        Ok(changed)
    }

    fn apply(&self, ops: &[Op]) -> Result<(), String> {
        let mut state = self.lock();
        let applied = self.apply_to(&mut state, ops);
        state.announce();
        applied
    }

    fn apply_to(&self, state: &mut State, ops: &[Op]) -> Result<(), String> {
        let State { store, queues, .. } = state;
        let store = self.store(store)?;
        let mut failed = Ok(());
        for op in ops {
            let queue = queues.entry(op.queue).or_default();
            if op.seq <= queue.applied {
                continue;
            }
            if op.seq != queue.applied + 1 {
                return Err(format!("change {} came after {}", op.seq, queue.applied));
            }
            if queue.repo_id != op.repo_id || queue.root_path != op.root_path {
                queue.repo_id.clone_from(&op.repo_id);
                queue.root_path.clone_from(&op.root_path);
                let path = store.repo_path_changed(&op.repo_id, &op.root_path);
                path.map_err(|error| error.to_string())?;
            }
            queue.applied = op.seq;
            // Node did it, so its queue is ahead of this one: say so, and go on.
            if let Err(error) = queue.apply(op) {
                failed = Err(format!("{} was refused: {error}", op.op));
            }
        }
        // All of them: a queue can also have an earlier change to store.
        for queue in queues.values_mut() {
            queue.save(store)?;
        }
        failed
    }

    fn asks(&self, now: f64) -> Vec<Ask> {
        let mut state = self.lock();
        let State { store, queues, .. } = &mut *state;
        // Before Node opened the database there is no queue either.
        let Ok(store) = self.store(store) else { return Vec::new() };
        // Its thread moves to another server. Not knowing is no leave to start.
        let is_held = |repo: &str| {
            let held = self.chats.get().map(|database| sides::holds(&database, repo));
            !matches!(held, Some(Ok(false)))
        };
        let asks = queues.iter_mut().filter_map(|(id, queue)| queue.next(*id, store, now, is_held));
        let asks = asks.collect();
        state.announce();
        asks
    }

    /// Take Node's answer; whether to look at the queue again at once.
    fn answered(&self, ask: &Ask, started: bool, failed: Option<String>) -> bool {
        let mut state = self.lock();
        let Some(queue) = state.queues.get_mut(&ask.queue) else { return false };
        queue.asking = false;
        if let Some(run) = ask.run.filter(|_| !started) {
            queue.runs.remove(&run);
        }
        if started || ask.item.is_none() && failed.is_none() {
            queue.refusals = 0;
            return true;
        }
        queue.refusals += 1;
        if queue.refusals == REFUSALS {
            let why = failed.unwrap_or_else(|| "it has newer changes".into());
            eprintln!(
                "[coc-server] task queue of {}: Node did not start the next task {REFUSALS} times: {why}",
                queue.repo_id
            );
        }
        queue.applied != ask.seen
    }

    fn store<'a>(
        &self,
        store: &'a mut Option<QueuePersistence>,
    ) -> Result<&'a mut QueuePersistence, String> {
        if store.is_none() {
            let database = self.chats.get().ok_or("the chat database is not open")?;
            let opened = QueuePersistence::new(database).and_then(|mut opened| {
                opened.load_repo_paths()?;
                Ok(opened)
            });
            *store = Some(opened.map_err(|error| error.to_string())?);
        }
        store.as_mut().ok_or_else(|| "the queue is not open".into())
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Has Node make one change of a queue, which it then sends here; done once
/// that is stored.
pub(crate) async fn change(
    node: &Upstream,
    queue: u64,
    op: &str,
    args: Vec<Js>,
) -> Result<(), rpc::RpcError> {
    let args = Js::Arr(args).stringify();
    let body = json!({ "queue": queue, "op": op, "args": args });
    rpc::query_and_wait(node, "queue-change", &body).await.map(drop)
}

fn given_number(value: &Js, key: &str) -> Option<f64> {
    value.get(key).filter(|number| !number.is_nullish()).map(Js::to_number)
}

fn epoch_ms() -> f64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    now.as_millis() as f64
}

#[cfg(test)]
pub(crate) mod tests {
    use coc_api_core::thread_move::SourceCommand;

    use super::*;

    const NOW: f64 = 1_750_000_000_000.0;

    pub(crate) struct Node {
        pub queues: TaskQueues,
        /// What was asked of it and told it, a change of a queue by its name.
        pub asked: Vec<(String, Value)>,
        seq: u64,
        _directory: tempfile::TempDir,
    }

    impl Node {
        pub fn new() -> Self {
            let directory = tempfile::tempdir().unwrap();
            let chats = ChatDatabase::default();
            chats.open(directory.path().to_str().unwrap()).unwrap();
            let mut node = Self {
                queues: TaskQueues::new(chats),
                asked: Vec::new(),
                seq: 0,
                _directory: directory,
            };
            node.send("open", json!([100]));
            node.send("startProcessing", json!([0, 2, 1]));
            node
        }

        fn op(&mut self, op: &str, args: Value) -> Op {
            self.seq += 1;
            let body = json!({
                "queue": 1, "seq": self.seq, "repoId": "repo", "rootPath": "/repo",
                "op": op, "args": args.to_string(), "made": "made", "now": NOW,
            });
            serde_json::from_value(body).unwrap()
        }

        pub fn chats(&self) -> &ChatDatabase {
            &self.queues.chats
        }

        pub fn send(&mut self, op: &str, args: Value) {
            let op = self.op(op, args);
            self.queues.apply(&[op]).unwrap();
        }

        fn enqueue(&mut self, id: &str, mode: &str) {
            let payload = json!({ "kind": "chat", "mode": mode, "prompt": "hi" });
            let task = json!({
                "id": id, "type": "chat", "priority": "normal", "repoId": "repo",
                "processId": format!("queue_{id}"), "payload": payload, "config": {},
            });
            self.send("enqueue", json!([task]));
        }

        fn next_ask(&self, now: f64) -> Option<Ask> {
            let mut asks = self.queues.asks(now);
            assert!(asks.len() < 2);
            asks.pop()
        }

        /// What Node does with a question.
        fn start(&mut self) -> String {
            let ask = self.next_ask(NOW).unwrap();
            assert_eq!(ask.seen, self.seq);
            let id = ask.item.clone().unwrap();
            self.send("markStarted", json!([id]));
            assert!(self.queues.answered(&ask, true, None));
            id
        }

        fn free(&self, run: u64) {
            self.queues.lock().queues.get_mut(&1).unwrap().runs.remove(&run).unwrap();
        }

        /// The attempt as a runner gets it, while the task is still its own.
        fn turn(&self, run: u64) -> Option<Turn> {
            self.queues.lock().queues[&1].turn(1, run)
        }

        fn is_stopped(&self, run: u64) -> bool {
            self.queues.lock().queues[&1].runs[&run].cancel.is_cancelled()
        }

        fn stored(&self) -> Vec<(String, String)> {
            let database = self.queues.chats.get().unwrap();
            let rows = database.prepare("SELECT id, status FROM queue_tasks ORDER BY id");
            let text = |value: Option<&coc_native_core::sqlite::Value>| match value {
                Some(coc_native_core::sqlite::Value::Text(text)) => text.clone(),
                _ => String::new(),
            };
            let rows = rows.all(&Default::default()).unwrap();
            rows.iter().map(|row| (text(row.get("id")), text(row.get("status")))).collect()
        }
    }

    fn pairs(rows: &[(&str, &str)]) -> Vec<(String, String)> {
        rows.iter().map(|(id, status)| ((*id).to_owned(), (*status).to_owned())).collect()
    }

    #[test]
    fn starts_tasks_in_order_while_slots_are_free_and_stores_them() {
        let mut node = Node::new();
        assert_eq!(node.next_ask(NOW), None);
        for (id, mode) in [("a", "ask"), ("b", "ask"), ("c", "ask"), ("x", "autopilot")] {
            node.enqueue(id, mode);
        }
        assert_eq!(node.start(), "a");
        assert_eq!(node.start(), "b");
        // Both shared slots are taken, and the queue keeps its order.
        assert_eq!(node.next_ask(NOW), None);
        assert_eq!(
            node.stored(),
            pairs(&[("a", "running"), ("b", "running"), ("c", "queued"), ("x", "queued")])
        );
        node.send("markCompleted", json!(["a", null]));
        assert_eq!(node.next_ask(NOW), None, "the slot is free only when the run has ended");
        node.free(1);
        assert_eq!(node.start(), "c");
        assert_eq!(node.start(), "x");
    }

    #[test]
    fn a_stop_ends_the_attempt_and_a_retry_is_a_new_one() {
        let mut node = Node::new();
        let payload = json!({ "kind": "chat", "mode": "ask", "provider": "codex" });
        let task = json!({ "id": "a", "type": "chat", "priority": "normal", "repoId": "repo",
            "payload": payload, "config": { "timeoutMs": 5000 } });
        node.send("enqueue", json!([task]));
        node.start();
        let turn = node.turn(1).unwrap();
        assert_eq!((turn.task_id.as_str(), turn.attempt), ("a", 1));
        assert_eq!((turn.process_id.as_str(), turn.root_path.as_str()), ("queue_a", "/repo"));
        assert_eq!((turn.kind.as_str(), turn.provider.as_str()), ("chat", "codex"));
        assert_eq!(turn.timeout_ms, Some(5000.0));
        assert_eq!(serde_json::from_str::<Value>(&turn.payload).unwrap(), payload);

        node.send("markRetry", json!(["a", true]));
        assert_eq!(node.turn(1), None);
        node.start();
        assert_eq!(node.turn(2).unwrap().attempt, 2);
        assert_eq!(node.turn(1), None, "the first attempt can't end the second one");

        node.send("cancelTask", json!(["a"]));
        assert!(node.is_stopped(2));
        assert_eq!(node.turn(2), None);
    }

    #[test]
    fn the_work_of_a_task_is_found_where_it_runs() {
        let mut node = Node::new();
        let task = json!({ "id": "a", "type": "chat", "priority": "normal", "repoId": "repo",
            "processId": "queue_a", "payload": { "kind": "chat", "mode": "ask" }, "config": {} });
        let ops =
            [("open", json!([100])), ("enqueue", json!([task])), ("cancelTask", json!(["a"]))];
        // The chat moved away and back: its first task is in both sandboxes' queues.
        for queue in [0, 2] {
            let op = |(at, (op, args)): (usize, &(&str, Value))| {
                let body = json!({
                    "queue": queue, "seq": at + 1, "repoId": "old", "rootPath": "/old",
                    "op": op, "args": args.to_string(), "made": "made", "now": NOW,
                });
                serde_json::from_value::<Op>(body).unwrap()
            };
            node.queues.apply(&ops.iter().enumerate().map(op).collect::<Vec<_>>()).unwrap();
        }
        node.enqueue("a", "ask");
        assert!(!node.queues.works_for("queue_a"));
        node.start();
        let (cancel, _) = node.queues.work_of("a").unwrap().runs.unwrap();
        cancel.cancel();
        assert!(node.is_stopped(1));

        node.send("forceFailTask", json!(["a", "Stopped"]));
        assert!(node.queues.works_for("queue_a"), "marked failed, but not over");
        node.free(1);
        assert!(!node.queues.works_for("queue_a"));
        assert!(node.queues.work_of("a").unwrap().runs.is_none());
    }

    #[test]
    fn who_listens_hears_once_how_each_task_ended() {
        let mut node = Node::new();
        let mut listener = node.queues.listen();
        let mut heard = || {
            let ended = std::iter::from_fn(|| listener.try_recv().ok());
            ended.map(|task| (task.task_id, task.status, task.started)).collect::<Vec<_>>()
        };
        let ended = |id: &str, status: &str, started| (id.to_owned(), status.to_owned(), started);
        node.enqueue("done", "ask");
        node.start();
        node.send("markRetry", json!(["done", true]));
        assert_eq!(heard(), [], "it waits for another attempt");
        node.free(1);
        node.start();
        for id in ["broken", "stopped", "removed", "cleared"] {
            node.enqueue(id, "ask");
        }
        node.start();
        node.send("markCompleted", json!(["done", null]));
        node.send("markFailed", json!(["broken", "no luck"]));
        assert_eq!(heard(), [ended("done", "completed", true), ended("broken", "failed", true)]);
        // They are over: this ends nothing.
        node.send("removeHistoryEntry", json!(["done"]));
        node.send("clearHistory", json!([]));
        node.send("cancelTask", json!(["stopped"]));
        node.send("removeTask", json!(["removed"]));
        assert_eq!(
            heard(),
            [ended("stopped", "cancelled", false), ended("removed", "removed", false)]
        );
        // One that comes and goes in the same call.
        let brief = node.op("enqueue", json!([{ "id": "brief", "type": "chat", "priority": "normal", "payload": {}, "config": {} }]));
        let clear = node.op("clear", json!([]));
        node.queues.apply(&[brief, clear]).unwrap();
        assert_eq!(
            heard(),
            [ended("cleared", "cancelled", false), ended("brief", "cancelled", false)]
        );
    }

    #[test]
    fn who_follows_hears_each_step_of_a_task_in_order() {
        let mut node = Node::new();
        let mut follower = node.queues.follow();
        let mut heard = || {
            let events = std::iter::from_fn(|| follower.try_recv().ok());
            let named = events.map(|event| match event {
                TaskEvent::Added(task) => format!("added {}", text(&task, "id")),
                TaskEvent::Started(task) => {
                    format!("started {} {}", text(&task, "id"), text(&task, "status"))
                }
                TaskEvent::Ended(task) => format!("{} {}", task.status, task.task_id),
            });
            named.collect::<Vec<_>>()
        };
        node.enqueue("a", "ask");
        node.start();
        assert_eq!(heard(), ["added a", "started a running"]);
        node.send("markRetry", json!(["a", true]));
        node.free(1);
        node.start();
        node.send("markCompleted", json!(["a", null]));
        node.enqueue("b", "ask");
        node.send("removeTask", json!(["b"]));
        node.send("clearHistory", json!([]));
        assert_eq!(heard(), ["started a running", "completed a", "added b", "removed b"]);
        // One that comes and goes in the same call.
        let brief = node.op("enqueue", json!([{ "id": "brief", "type": "chat", "priority": "normal", "payload": {}, "config": {} }]));
        let clear = node.op("clear", json!([]));
        node.queues.apply(&[brief, clear]).unwrap();
        assert_eq!(heard(), ["added brief", "cancelled brief"]);
    }

    #[test]
    fn an_end_is_told_when_it_is_stored() {
        let mut node = Node::new();
        let mut listener = node.queues.listen();
        node.enqueue("a", "ask");
        node.start();
        let database = node.queues.chats.get().unwrap();
        let refuse = "CREATE TRIGGER refuse BEFORE UPDATE ON queue_tasks
             BEGIN SELECT RAISE(ABORT, 'refused'); END;
             CREATE TRIGGER refuse_new BEFORE INSERT ON queue_tasks
             BEGIN SELECT RAISE(ABORT, 'refused'); END";
        database.exec(refuse).unwrap();
        let failed = node.op("markFailed", json!(["a", "no luck"]));
        assert!(node.queues.apply(&[failed]).is_err());
        assert!(listener.try_recv().is_err());
        database.exec("DROP TRIGGER refuse; DROP TRIGGER refuse_new").unwrap();
        node.next_ask(NOW);
        let ended = listener.try_recv().unwrap();
        assert_eq!((ended.queue, &*ended.repo_id, &*ended.chat_id), (1, "repo", "queue_a"));
        assert_eq!(ended.error.as_deref(), Some("no luck"));
        assert_eq!(ended.payload.prop("prompt"), Js::str("hi"));
    }

    #[test]
    fn asks_once_and_decides_again_after_a_newer_change() {
        let mut node = Node::new();
        node.enqueue("a", "ask");
        node.enqueue("b", "ask");
        let ask = node.next_ask(NOW).unwrap();
        assert_eq!(ask.item.as_deref(), Some("a"));
        assert_eq!(node.next_ask(NOW), None);
        node.send("cancelTask", json!(["a"]));
        // Node refused, for that change.
        assert!(node.queues.answered(&ask, false, None));
        assert_eq!(node.start(), "b");
    }

    #[test]
    fn starts_nothing_while_its_thread_moves() {
        let mut node = Node::new();
        node.enqueue("a", "ask");
        node.queues.place(1, "sandbox-sb1", "/repo").unwrap();
        let sides = sides::Sides::new(node.queues.chats.get().unwrap()).unwrap();
        sides.source("m", "sb1", &SourceCommand::Hold).unwrap();
        assert_eq!(node.next_ask(NOW), None);
        sides.source("m", "sb1", &SourceCommand::Release).unwrap();
        assert_eq!(node.next_ask(NOW).unwrap().item.as_deref(), Some("a"));
    }

    #[test]
    fn a_repeated_change_is_applied_once_and_a_gap_is_refused() {
        let mut node = Node::new();
        node.enqueue("a", "ask");
        let again = node.op("moveToTop", json!(["a"]));
        node.queues.apply(std::slice::from_ref(&again)).unwrap();
        node.queues.apply(&[again]).unwrap();
        node.op("lost", json!([]));
        let late = node.op("cancelTask", json!(["a"]));
        assert!(node.queues.apply(&[late]).unwrap_err().contains("came after"));
        assert_eq!(node.stored(), pairs(&[("a", "queued")]));
    }

    #[test]
    fn starts_nothing_until_its_changes_are_stored() {
        let mut node = Node::new();
        let database = node.queues.chats.get().unwrap();
        database
            .exec(
                "CREATE TRIGGER refuse BEFORE INSERT ON queue_tasks
                 BEGIN SELECT RAISE(ABORT, 'refused'); END",
            )
            .unwrap();
        let task = json!({ "id": "a", "type": "chat", "priority": "normal", "repoId": "repo",
            "payload": { "kind": "chat", "mode": "ask" }, "config": {} });
        let op = node.op("enqueue", json!([task]));
        assert!(node.queues.apply(std::slice::from_ref(&op)).unwrap_err().contains("refused"));
        assert_eq!(node.next_ask(NOW), None);
        database.exec("DROP TRIGGER refuse").unwrap();
        // Sent again, it is stored though it was applied before.
        node.queues.apply(&[op]).unwrap();
        assert_eq!(node.stored(), pairs(&[("a", "queued")]));
        assert_eq!(node.start(), "a");
    }

    #[test]
    fn waits_for_the_start_delay_and_tells_node_when_a_pause_ends() {
        let mut node = Node::new();
        node.send("startProcessing", json!([500, 2, 1]));
        node.enqueue("a", "ask");
        node.send("pause", json!([NOW + 1000.0]));
        assert_eq!(node.next_ask(NOW + 499.0), None);
        assert_eq!(node.next_ask(NOW + 999.0), None);
        let ended = node.next_ask(NOW + 1000.0).unwrap();
        assert_eq!(ended.item, None);
        // Node ends the pause in its copy too, which changes nothing here.
        node.send("resume", json!([]));
        assert!(node.queues.answered(&ended, false, None));
        assert_eq!(node.next_ask(NOW + 1000.0).unwrap().item.as_deref(), Some("a"));
        node.send("stopProcessing", json!([]));
    }

    #[test]
    fn stores_the_new_folder_of_a_repo_that_moved() {
        let mut node = Node::new();
        node.enqueue("a", "ask");
        let moved = json!({ "queue": 0, "seq": 1, "repoId": "repo", "rootPath": "/moved",
            "op": "moved", "args": "[]", "now": NOW });
        node.queues.apply(&[serde_json::from_value(moved).unwrap()]).unwrap();
        let mut state = node.queues.lock();
        let paths = state.store.as_mut().unwrap().load_repo_paths().unwrap();
        assert_eq!(paths, [("repo".to_owned(), "/moved".to_owned())]);
    }

    #[test]
    fn a_pause_marker_is_node_s_to_act_on() {
        let mut node = Node::new();
        node.send("insertPauseMarker", json!([-1]));
        node.enqueue("a", "ask");
        let ask = node.next_ask(NOW).unwrap();
        assert_eq!(ask.item.as_deref(), Some("made"));
        node.send("removePauseMarker", json!(["made"]));
        node.send("pause", json!([]));
        node.queues.answered(&ask, true, None);
        assert_eq!(node.next_ask(NOW), None);
        node.send("resume", json!([]));
        assert_eq!(node.start(), "a");
    }

    /// Ends the attempts at a task as its `payload.script` says, one after the
    /// other, or at the stop when that has no more.
    struct Scripted(Mutex<Vec<Turn>>);

    #[async_trait::async_trait]
    impl Runner for Scripted {
        fn takes(&self, turn: &Turn) -> bool {
            turn.provider == "scripted"
        }

        async fn run(&self, turn: Turn, cancel: CancellationToken) -> Outcome {
            let payload: Value = serde_json::from_str(&turn.payload).unwrap();
            let step = payload["script"][turn.attempt as usize - 1].as_str().map(str::to_owned);
            self.0.lock().unwrap().push(turn);
            match step.as_deref() {
                Some("done") => Outcome::Done(Some(r#"{"text":"hi"}"#.into())),
                Some("panic") => panic!("the runner broke"),
                Some(error) => Outcome::Failed(error.into()),
                None => {
                    cancel.cancelled().await;
                    Outcome::Cancelled
                }
            }
        }
    }

    /// Answers the queue's questions as Node does. Any runner of its own refuses.
    pub(crate) async fn serve(node: Arc<Mutex<Node>>) -> Upstream {
        use http_body_util::BodyExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let node = Arc::clone(&node);
                let service = hyper::service::service_fn(
                    move |request: hyper::Request<hyper::body::Incoming>| {
                        let node = Arc::clone(&node);
                        async move {
                            let path = request.uri().path().to_owned();
                            let body = request.into_body().collect().await.unwrap().to_bytes();
                            let body: Value = serde_json::from_slice(&body).unwrap();
                            let mut node = node.lock().unwrap();
                            let result = match path.rsplit('/').next().unwrap() {
                                "queue-start" if body["seen"] == node.seq => {
                                    node.send("markStarted", json!([body["item"]]));
                                    json!({ "started": true })
                                }
                                "queue-start" => json!({ "started": false }),
                                "queue-change" => {
                                    let args = body["args"].as_str().unwrap();
                                    let args: Value = serde_json::from_str(args).unwrap();
                                    let op = body["op"].as_str().unwrap();
                                    node.asked.push((op.to_owned(), args.clone()));
                                    node.send(op, args);
                                    json!({ "results": [null] })
                                }
                                name @ ("chat-changed"
                                | "background-commands"
                                | "queue-stop-work") => {
                                    node.asked.push((name.to_owned(), body));
                                    json!({})
                                }
                                _ => Value::Null,
                            };
                            let mut answer = json!({ "result": result });
                            if result.is_null() {
                                answer = json!({ "error": "refused" });
                            }
                            let status = if result.is_null() { 400 } else { 200 };
                            let answer =
                                http_body_util::Full::new(bytes::Bytes::from(answer.to_string()));
                            hyper::Response::builder().status(status).body(answer)
                        }
                    },
                );
                let stream = hyper_util::rt::TokioIo::new(stream);
                tokio::spawn(
                    hyper::server::conn::http1::Builder::new().serve_connection(stream, service),
                );
            }
        });
        Upstream { addr, secret: hyper::header::HeaderValue::from_static("secret") }
    }

    pub(crate) async fn until(check: impl Fn() -> bool) {
        for _ in 0..500 {
            if check() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("it did not happen within 5 s");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn follows_each_task_to_its_end() {
        let node = Arc::new(Mutex::new(Node::new()));
        let queues = node.lock().unwrap().queues.clone();
        let runner = Arc::new(Scripted(Mutex::default()));
        let upstream = serve(Arc::clone(&node)).await;
        let of_node = Arc::new(crate::turns::NodeRunner { node: upstream.clone() });
        queues.start(upstream, vec![runner.clone(), of_node]);
        let enqueue = |id: &str, provider: &str, script: Value, config: Value| {
            let payload =
                json!({ "kind": "chat", "mode": "ask", "provider": provider, "script": script });
            let task = json!({ "id": id, "type": "chat", "priority": "normal", "repoId": "repo",
                "payload": payload, "config": config });
            node.lock().unwrap().send("enqueue", json!([task]));
        };
        let field = |id: &str, field: &str| {
            let state = queues.lock();
            let task = state.queues[&1].tasks.task(id).unwrap();
            task.prop(field).stringify().unwrap_or_default()
        };
        let ends = |id: &'static str, status: &'static str| {
            let field = &field;
            until(move || field(id, "status") == format!("\"{status}\""))
        };

        let retry = json!({ "retryOnFailure": true, "retryDelayMs": 1 });
        enqueue("retried", "scripted", json!(["no answer", "done"]), retry);
        ends("retried", "completed").await;
        assert_eq!(field("retried", "result"), r#"{"text":"hi"}"#);
        let attempts: Vec<_> = runner.0.lock().unwrap().iter().map(|turn| turn.attempt).collect();
        assert_eq!(attempts, [1, 2]);

        // Both slots are free again after a runner that broke, and a stop.
        enqueue("broken", "scripted", json!(["panic"]), json!({}));
        ends("broken", "failed").await;
        for id in ["first", "second"] {
            enqueue(id, "scripted", json!([]), json!({}));
        }
        until(|| runner.0.lock().unwrap().len() == 5).await;
        for id in ["first", "second"] {
            node.lock().unwrap().send("cancelTask", json!([id]));
            ends(id, "cancelled").await;
        }

        // A stop also ends the wait before another attempt.
        let retry = json!({ "retryOnFailure": true, "retryDelayMs": 60_000 });
        enqueue("waiting", "scripted", json!(["no answer"]), retry);
        until(|| runner.0.lock().unwrap().len() == 6).await;
        node.lock().unwrap().send("cancelTask", json!(["waiting"]));
        until(|| queues.lock().queues[&1].runs.is_empty()).await;

        // Node takes what no runner does, and here it refuses.
        enqueue("node", "other", json!([]), json!({}));
        ends("node", "failed").await;
        assert!(field("node", "error").contains("The Node server did not run the task"));

        enqueue("last", "scripted", json!(["no folder"]), json!({ "pauseOnFailure": true }));
        ends("last", "failed").await;
        assert_eq!(field("last", "error"), "\"no folder\"");
        until(|| queues.lock().queues[&1].tasks.state().is_repo_paused("repo")).await;
    }
}
