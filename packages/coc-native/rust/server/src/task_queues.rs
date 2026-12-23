//! The task queues when this front owns them (`COC_STORE_OWNER_QUEUE=server`,
//! which needs the chat database here too).
//!
//! Each repository's queue is a [`TaskQueue`]. Node still takes the requests
//! and runs the tasks: it changes its own copy first and sends every change,
//! in order, as `queue/apply` (coc's `server/queue/queue-link.ts`). This side
//! repeats the change, stores it, and decides what starts next.
//!
//! To start a task it asks Node with the query `queue-start`, naming the last
//! change it knows. Node starts the task only if it made no change since, so a
//! decision never acts on an old queue, and a task starts at most once. One
//! question per queue is open at a time. A queue with changes that are not
//! stored starts nothing: after a crash the database must say what ran.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use coc_base::store_owner::StoreId;
use coc_native_core::ralph::json::Js;
use coc_native_core::store::queue_persistence::QueuePersistence;
use coc_native_core::task_queue::{default_is_exclusive, Options, TaskQueue};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::{self, Upstream};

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
    /// Node's runs that hold a slot, and whether it is the exclusive kind.
    held: HashMap<u64, bool>,
    asking: bool,
    refusals: u32,
}

impl Queue {
    fn apply(&mut self, op: &Op) -> Result<(), String> {
        let Some(Js::Arr(args)) = Js::parse(&op.args) else {
            return Err("the arguments are not a list".into());
        };
        let number = |at: usize| args.get(at).map(Js::to_number).filter(|n| n.is_finite());
        let run = || number(0).map(|run| run as u64).ok_or("a run number is needed");
        match op.op.as_str() {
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
                self.opens_at = Some(op.now + number(0).unwrap_or(0.0));
            }
            // A repo's folder moved: the operation's path says where to.
            "moved" => {}
            "stopProcessing" => self.opens_at = None,
            "takeSlot" => {
                let id = args.get(1).map(Js::js_string).unwrap_or_default();
                let exclusive = self.tasks.task(&id).is_none_or(default_is_exclusive);
                self.held.insert(run()?, exclusive);
            }
            "freeSlot" => {
                self.held.remove(&run()?);
            }
            name => {
                self.tasks.apply(name, &args, op.made.as_deref(), op.now)?;
            }
        }
        Ok(())
    }

    fn save(&mut self, store: &mut QueuePersistence) -> Result<(), String> {
        let saved = self.tasks.save(store, &self.repo_id, &self.root_path);
        saved.map(drop).map_err(|error| error.to_string())
    }

    /// What to ask Node now, if anything.
    fn next(&mut self, id: u64, store: &mut QueuePersistence, now: f64) -> Option<Ask> {
        if self.asking || self.opens_at.is_none_or(|at| at > now) {
            return None;
        }
        // What an earlier save could not store.
        self.save(store).ok()?;
        self.tasks.sweep(now);
        let ended = !self.tasks.is_saved();
        self.save(store).ok()?;
        let item = if ended {
            None
        } else {
            if self.tasks.state().is_paused() {
                return None;
            }
            let item = self.tasks.peek(now)?;
            if item.get("kind").is_none() {
                let exclusive = default_is_exclusive(item);
                let running = self.held.values().filter(|held| **held == exclusive).count();
                if running >= if exclusive { self.exclusive_limit } else { self.shared_limit } {
                    return None;
                }
            }
            Some(item.prop("id").js_string())
        };
        self.asking = true;
        Some(Ask { queue: id, seen: self.applied, item })
    }
}

#[derive(Default)]
struct State {
    store: Option<QueuePersistence>,
    queues: BTreeMap<u64, Queue>,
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

    /// Decide what starts from now on, as `node` runs it.
    pub fn start(&self, node: Upstream) {
        let queues = self.clone();
        tokio::spawn(async move {
            loop {
                let _ = tokio::time::timeout(TICK, queues.changed.notified()).await;
                let scan = queues.clone();
                let asks = tokio::task::spawn_blocking(move || scan.asks(epoch_ms())).await;
                for ask in asks.unwrap_or_default() {
                    let (queues, node) = (queues.clone(), node.clone());
                    tokio::spawn(async move {
                        let body =
                            json!({ "queue": ask.queue, "seen": ask.seen, "item": ask.item });
                        let answer = rpc::query(&node, "queue-start", &body).await;
                        let failed = answer.as_ref().err().map(ToString::to_string);
                        let started = answer.is_ok_and(|answer| answer["started"] == true);
                        if queues.answered(&ask, started, failed) {
                            queues.changed.notify_one();
                        }
                    });
                }
            }
        });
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

    fn apply(&self, ops: &[Op]) -> Result<(), String> {
        let mut state = self.lock();
        let State { store, queues } = &mut *state;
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
        let State { store, queues } = &mut *state;
        // Before Node opened the database there is no queue either.
        let Ok(store) = self.store(store) else { return Vec::new() };
        queues.iter_mut().filter_map(|(id, queue)| queue.next(*id, store, now)).collect()
    }

    /// Take Node's answer; whether to look at the queue again at once.
    fn answered(&self, ask: &Ask, started: bool, failed: Option<String>) -> bool {
        let mut state = self.lock();
        let Some(queue) = state.queues.get_mut(&ask.queue) else { return false };
        queue.asking = false;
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

fn epoch_ms() -> f64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    now.as_millis() as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: f64 = 1_750_000_000_000.0;

    struct Node {
        queues: TaskQueues,
        seq: u64,
        _directory: tempfile::TempDir,
    }

    impl Node {
        fn new() -> Self {
            let directory = tempfile::tempdir().unwrap();
            let chats = ChatDatabase::default();
            chats.open(directory.path().to_str().unwrap()).unwrap();
            let mut node = Self { queues: TaskQueues::new(chats), seq: 0, _directory: directory };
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

        fn send(&mut self, op: &str, args: Value) {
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

        fn asked(&self, now: f64) -> Option<Ask> {
            let mut asks = self.queues.asks(now);
            assert!(asks.len() < 2);
            asks.pop()
        }

        /// What Node does with a question.
        fn start(&mut self, run: u64) -> String {
            let ask = self.asked(NOW).unwrap();
            assert_eq!(ask.seen, self.seq);
            let id = ask.item.clone().unwrap();
            self.send("takeSlot", json!([run, id]));
            self.send("markStarted", json!([id]));
            assert!(self.queues.answered(&ask, true, None));
            id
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
        assert_eq!(node.asked(NOW), None);
        for (id, mode) in [("a", "ask"), ("b", "ask"), ("c", "ask"), ("x", "autopilot")] {
            node.enqueue(id, mode);
        }
        assert_eq!(node.start(1), "a");
        assert_eq!(node.start(2), "b");
        // Both shared slots are taken, and the queue keeps its order.
        assert_eq!(node.asked(NOW), None);
        assert_eq!(
            node.stored(),
            pairs(&[("a", "running"), ("b", "running"), ("c", "queued"), ("x", "queued")])
        );
        node.send("markCompleted", json!(["a", null]));
        assert_eq!(node.asked(NOW), None, "the slot is free only when the run has ended");
        node.send("freeSlot", json!([1]));
        assert_eq!(node.start(3), "c");
        assert_eq!(node.start(4), "x");
    }

    #[test]
    fn asks_once_and_decides_again_after_a_newer_change() {
        let mut node = Node::new();
        node.enqueue("a", "ask");
        node.enqueue("b", "ask");
        let ask = node.asked(NOW).unwrap();
        assert_eq!(ask.item.as_deref(), Some("a"));
        assert_eq!(node.asked(NOW), None);
        node.send("cancelTask", json!(["a"]));
        // Node refused, for that change.
        assert!(node.queues.answered(&ask, false, None));
        assert_eq!(node.start(1), "b");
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
        assert_eq!(node.asked(NOW), None);
        database.exec("DROP TRIGGER refuse").unwrap();
        // Sent again, it is stored though it was applied before.
        node.queues.apply(&[op]).unwrap();
        assert_eq!(node.stored(), pairs(&[("a", "queued")]));
        assert_eq!(node.start(1), "a");
    }

    #[test]
    fn waits_for_the_start_delay_and_tells_node_when_a_pause_ends() {
        let mut node = Node::new();
        node.send("startProcessing", json!([500, 2, 1]));
        node.enqueue("a", "ask");
        node.send("pause", json!([NOW + 1000.0]));
        assert_eq!(node.asked(NOW + 499.0), None);
        assert_eq!(node.asked(NOW + 999.0), None);
        let ended = node.asked(NOW + 1000.0).unwrap();
        assert_eq!(ended.item, None);
        // Node ends the pause in its copy too, which changes nothing here.
        node.send("resume", json!([]));
        assert!(node.queues.answered(&ended, false, None));
        assert_eq!(node.asked(NOW + 1000.0).unwrap().item.as_deref(), Some("a"));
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
        let ask = node.asked(NOW).unwrap();
        assert_eq!(ask.item.as_deref(), Some("made"));
        node.send("removePauseMarker", json!(["made"]));
        node.send("pause", json!([]));
        node.queues.answered(&ask, true, None);
        assert_eq!(node.asked(NOW), None);
        node.send("resume", json!([]));
        assert_eq!(node.start(1), "a");
    }
}
