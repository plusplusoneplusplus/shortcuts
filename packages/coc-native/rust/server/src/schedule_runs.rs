//! What starts the user's and the repos' schedules, and their runs.
//!
//! This process keeps the clocks, builds each run's task (`schedules::tasks`),
//! hears from the task queue how it ended ([`TaskQueues::listen`]) and writes
//! the run rows. A schedule is read from its file each time it matters; the
//! clocks follow the files of the repos in the chat database (Node says when
//! those changed, `schedule_runs/repos`, and passes the fires of other
//! computers on, `schedule_runs/fire`), whose folders are watched too
//! (`schedule_folders.rs`). A schedule runs once at a time, except by hand: a
//! clock that comes due meanwhile is recorded as missed, and a few fires wait
//! their turn.
//!
//! What each clock waits for is written down (`schedules::clock_marks`). A
//! time that passed while no server ran is found when the clocks start, and
//! one that a sleeping computer slept through when its clock fires late:
//! within the hour it runs once, late; after that one missed entry says why.
//!
//! Node puts the task into its queue (`schedule-task`), starts a Ralph run
//! (`schedule-ralph`) and says when its session ended
//! (`schedule_runs/ralph_ended`; without Node, `own_ralph.rs` does both). It
//! tells the open pages of each run (`schedule-run`) and of changed schedules
//! (`schedule-changed`). What happens in the repos comes from
//! [`crate::repo_events`].
//!
//! The clocks start once Node is healthy ([`ScheduleRuns::start`]) and stop
//! when it closes (`schedule_runs/stop`). A run that an earlier process left
//! going is followed on when its task is still in the queue; any other failed
//! with that process, which does not stop its schedule.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};

use coc_api::v1::Repo;
use coc_base::store_owner::StoreId;
use coc_native_core::cron::{next_cron_time, resolve_time_zone};
use coc_native_core::preferences::{read_repo_preferences, resolve_default_model, ToolPolicy};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::clock_marks::{
    catch_up, latest_due, CatchUp, ClockMark, ClockMarks, ASLEEP, LATE_WINDOW_MS, NOT_RUNNING,
    ON_TIME_MS,
};
use coc_native_core::schedules::fire::{
    chat_can_continue, ralph_reason_failed, summarize, verify_api_token, FireRateLimiter,
};
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::schedules::repo_event_store::RepoEventStore;
use coc_native_core::schedules::store_service::RepoSchedules;
use coc_native_core::schedules::tasks::{
    execution_kind, follow_up_task, prompt, prompt_task, script_task,
};
use coc_native_core::sqlite::{Database, Value as SqlValue};
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::process_ops::get_process_head_json;
use coc_native_core::store::queue::get_queue_task_row;
use coc_native_core::store::queue_persistence::INTERRUPTED_BY_RESTART;
use coc_native_core::store::schedule_run::{
    load_running_before, trim_runs, upsert_run, ScheduleRunRow, MAX_RUNS_DEFAULT,
};
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::chat_database::ChatDatabase;
use crate::clocks::Clocks;
use crate::file_store::FileStore;
use crate::internal::{argument, ChannelError, ErrorCode, Registry};
use crate::own_answers::time_zone;
use crate::repo_events::{RepoEvents, POLL_EVERY};
use crate::rpc::{self, Upstream};
use crate::schedule_folders::ScheduleFolders;
use crate::services::project_service::registered_repos;
use crate::services::pull_request_cache::now_ms;
use crate::services::schedule_fires::{answer as answer_fire, named};
use crate::services::Answer;
use crate::task_queues::{Ended, TaskQueues};

const HOUR_MS: f64 = 3_600_000.0;
/// Hourly limits per schedule, and the fires that may wait for its run: the
/// numbers of coc-native's `schedule-rules.ts`.
const API_FIRES_PER_HOUR: u32 = 30;
const EVENT_FIRES_PER_HOUR: u32 = 20;
const MAX_WAITING: usize = 3;
const QUEUE_PREFIX: &str = "queue_";
const CUT_OFF: &str = "The server restarted during this run";
const BUSY: &str = "Previous schedule run still active";

#[derive(Clone)]
pub struct ScheduleRuns(Arc<Shared>);

struct Shared {
    chats: ChatDatabase,
    files: FileStore,
    queues: TaskQueues,
    /// What time it is, in milliseconds.
    now: fn() -> f64,
    /// When this process started: older runs are an earlier one's.
    since: String,
    /// Set once Node is healthy; nothing starts before.
    node: OnceLock<Upstream>,
    clocks: Clocks<Key>,
    /// Held while a workspace's schedules are read and their clocks set, so
    /// that the last read is the newest.
    reading: tokio::sync::Mutex<()>,
    /// Held during a pass over the repos.
    events: tokio::sync::Mutex<RepoEvents>,
    /// The watched schedule files; empty until the first [`ScheduleRuns::follow`].
    folders: tokio::sync::Mutex<Option<ScheduleFolders>>,
    state: Mutex<State>,
}

/// A schedule: ids are unique only in their workspace.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Key {
    workspace: String,
    schedule: String,
}

struct State {
    /// The followed workspaces, with their folders.
    workspaces: HashMap<String, Option<String>>,
    /// The schedules of the last read, by workspace.
    known: HashMap<String, HashSet<String>>,
    /// The schedules that wait for repo events, by workspace.
    watched: HashMap<String, Vec<Js>>,
    /// How watching each workspace's repo goes, as the pages show it.
    event_sources: HashMap<String, Js>,
    /// The zone cron expressions are read in.
    time_zone: String,
    /// The cron expression each set clock follows.
    armed: HashMap<Key, String>,
    /// Whether the clocks may be set: the runs of an earlier process are
    /// taken over first.
    started: bool,
    /// The workspaces read since the clocks started; a time that passed
    /// before is looked for at the first read only.
    read_once: HashSet<String>,
    /// How many runs of a schedule are going.
    running: HashMap<Key, usize>,
    /// Fires that wait for the current run, oldest first; never empty.
    waiting: HashMap<Key, VecDeque<Fire>>,
    api_limit: FireRateLimiter,
    event_limit: FireRateLimiter,
    /// Who waits for a task's end, by its id.
    tasks: HashMap<String, oneshot::Sender<Outcome>>,
    /// Who waits for a Ralph session's end, by its id.
    sessions: HashMap<String, oneshot::Sender<Outcome>>,
}

/// How a run's work ended.
enum Outcome {
    Completed,
    Failed(String),
    Cancelled,
}

/// What starts a run: `{trigger, text?, summary?, event?}`.
struct Fire {
    what: Js,
    over: Option<Over>,
}

/// Who hears that a fire's run has ended or will never start: dropping it says
/// so.
type Over = oneshot::Sender<()>;

impl Fire {
    fn trigger(&self) -> String {
        self.what.prop("trigger").js_string()
    }

    /// Whether the schedule still has the trigger this came from.
    fn fits(&self, schedule: &Js) -> bool {
        match self.trigger().as_str() {
            "api" => schedule.prop("api").truthy(),
            "event" => matches!(schedule.prop("events"), Js::Arr(events) if !events.is_empty()),
            _ => true,
        }
    }
}

struct Run {
    key: Key,
    schedule: Js,
    row: ScheduleRunRow,
    /// Its Ralph session, when it is one.
    session: Option<String>,
    over: Option<Over>,
}

impl Run {
    /// As coc's `ScheduleRunRecord`.
    fn json(&self) -> Value {
        let row = &self.row;
        let mut run = json!({
            "id": row.id, "scheduleId": row.schedule_id, "repoId": row.repo_id,
            "startedAt": row.started_at, "completedAt": row.completed_at, "status": row.status,
            "trigger": row.trigger, "summary": row.summary, "error": row.error,
            "durationMs": row.duration_ms, "processId": row.process_id, "taskId": row.task_id,
            "ralphSessionId": self.session,
        });
        if let Some(fields) = run.as_object_mut() {
            fields.retain(|_, value| !value.is_null());
        }
        run
    }
}

/// A clock that was set, to be written down.
struct Armed {
    key: Key,
    cron: String,
    zone: String,
    due: f64,
}

/// The due time a run or a missed entry is written for, and the time its
/// clock waits for next, when known.
#[derive(Clone, Copy)]
struct Handled {
    due: f64,
    next: Option<f64>,
}

/// The task of a run, and what is left to do with it.
enum Task {
    /// A target type CoC does not know: there is nothing to do.
    None,
    Queue {
        task: Js,
        chat: Option<String>,
        item: Option<String>,
    },
    Ralph {
        goal: String,
        model: Option<String>,
    },
}

impl ScheduleRuns {
    pub fn new(chats: ChatDatabase, files: FileStore, queues: TaskQueues) -> Self {
        Self::with_clock(chats, files, queues, now_ms)
    }

    pub fn with_clock(
        chats: ChatDatabase,
        files: FileStore,
        queues: TaskQueues,
        now: fn() -> f64,
    ) -> Self {
        let events = RepoEvents::new(chats.clone(), now);
        Self(Arc::new(Shared {
            chats,
            files,
            queues,
            now,
            since: iso_from_ms(now()).unwrap_or_default(),
            node: OnceLock::new(),
            clocks: Clocks::new(now),
            reading: tokio::sync::Mutex::default(),
            events: tokio::sync::Mutex::new(events),
            folders: tokio::sync::Mutex::default(),
            state: Mutex::new(State {
                workspaces: HashMap::new(),
                known: HashMap::new(),
                watched: HashMap::new(),
                event_sources: HashMap::new(),
                time_zone: "UTC".to_owned(),
                armed: HashMap::new(),
                started: false,
                read_once: HashSet::new(),
                running: HashMap::new(),
                waiting: HashMap::new(),
                api_limit: FireRateLimiter::new(API_FIRES_PER_HOUR, HOUR_MS),
                event_limit: FireRateLimiter::new(EVENT_FIRES_PER_HOUR, HOUR_MS),
                tasks: HashMap::new(),
                sessions: HashMap::new(),
            }),
        }))
    }

    /// The calls Node makes.
    pub fn register(&self, registry: &mut Registry) {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Fired {
            path: String,
            authorization: Option<String>,
            body: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct RalphEnded {
            session_id: String,
            reason: String,
        }
        let store = StoreId::ScheduleRuns.as_str();
        let runs = self.clone();
        registry.register(store, "repos", move |_| {
            let runs = runs.clone();
            async move {
                let followed = runs.follow_registered().await;
                let failed = |error| ChannelError::new(ErrorCode::Internal, error);
                followed.map(|()| Value::Null).map_err(failed)
            }
        });
        let runs = self.clone();
        registry.register(store, "fire", move |body| {
            let runs = runs.clone();
            async move {
                let Fired { path, authorization, body } = argument(body)?;
                let (status, body) = answer_fire(
                    &runs,
                    &runs.0.chats,
                    named(&path),
                    authorization.as_deref(),
                    &body,
                )
                .await;
                Ok(json!({ "status": status.as_u16(), "body": body }))
            }
        });
        let runs = self.clone();
        registry.register(store, "ralph_ended", move |body| {
            let ended = argument(body).map(|RalphEnded { session_id, reason }| {
                runs.ralph_ended(&session_id, reason);
                Value::Null
            });
            std::future::ready(ended)
        });
        let runs = self.clone();
        registry.register(store, "stop", move |_| {
            runs.0.clocks.stop();
            async { Ok(Value::Null) }
        });
    }

    /// The Ralph session `session` ended for `reason`, and with it the run that
    /// started it.
    pub(crate) fn ralph_ended(&self, session: &str, reason: String) {
        let waits = self.state().sessions.remove(session);
        let outcome = match ralph_reason_failed(&reason) {
            true => Outcome::Failed(reason),
            false => Outcome::Completed,
        };
        let _ = waits.map(|waits| waits.send(outcome));
    }

    /// Set the clocks of every followed workspace, and follow the queue.
    pub async fn start(self, node: Upstream) {
        let mut ended = self.0.queues.listen();
        // Before the files are read: a change from now on reads them again.
        let _ = self.0.node.set(node);
        let runs = self.clone();
        tokio::spawn(async move {
            while let Some(task) = ended.recv().await {
                runs.ended(&task);
            }
        });
        // Before any clock is set: a schedule runs once at a time.
        if let Err(error) = self.take_over().await {
            crate::startup_retry::say(format_args!(
                "[coc-server] schedule runs from before the start not read: {error}"
            ));
        }
        self.state().started = true;
        self.read_all().await;
        crate::startup_retry::say(format_args!(
            "[coc-server] schedules: {} with a time set",
            self.state().armed.len()
        ));
        loop {
            tokio::time::sleep(POLL_EVERY).await;
            if self.0.clocks.stopped() {
                return;
            }
            self.poll_repo_events().await;
        }
    }

    /// Keep the clocks and watch the schedule files of the repos and projects in
    /// the chat database, and of no others.
    pub(crate) async fn follow_registered(&self) -> Result<(), String> {
        // Held over the read and the clocks: an older list must not follow a
        // newer one.
        let mut folders = self.0.folders.lock().await;
        let repos = registered_repos(&self.0.chats, Vec::new()).await;
        let repos = repos.map_err(|answer| match answer {
            Answer::Error(error) => error.message,
            _ => "the chat database is not open".to_owned(),
        })?;
        let watched = folders.get_or_insert_with(|| ScheduleFolders::new(self.weak()));
        watched.follow(&repos).await;
        self.follow(repos).await;
        Ok(())
    }

    fn weak(&self) -> impl Fn() -> Option<Self> + Send + Sync + 'static {
        let shared: Weak<Shared> = Arc::downgrade(&self.0);
        move || shared.upgrade().map(Self)
    }

    async fn follow(&self, repos: Vec<Repo>) {
        let (gone, new) = {
            let mut state = self.state();
            state.time_zone = time_zone();
            let new = repos
                .into_iter()
                .map(|repo| (repo.id, Some(repo.root_path).filter(|root| !root.is_empty())));
            let new: HashMap<String, Option<String>> = new.collect();
            let old = std::mem::replace(&mut state.workspaces, new.clone());
            let gone: Vec<String> =
                old.keys().filter(|id| !new.contains_key(*id)).cloned().collect();
            for id in &gone {
                state.known.remove(id);
                state.watched.remove(id);
                state.event_sources.remove(id);
            }
            let changed = new.into_iter().filter(|(id, root)| old.get(id) != Some(root));
            (gone, changed.map(|(id, _)| id).collect::<Vec<_>>())
        };
        for id in gone {
            self.forget_all_but(&id, &HashSet::new());
            self.write_marks(Vec::new(), Some((id, HashSet::new()))).await;
        }
        // Until then `start` reads every workspace.
        if self.0.node.get().is_some() {
            for id in new {
                self.read(&id).await;
            }
        }
    }

    /// Read the schedules of every followed workspace again.
    pub(crate) async fn read_all(&self) {
        let workspaces: Vec<String> = self.state().workspaces.keys().cloned().collect();
        for workspace in &workspaces {
            self.read(workspace).await;
        }
    }

    /// A schedule of `workspace` was added, changed or deleted, or one of its
    /// files (`schedule` is empty then): set the clocks by it and tell the
    /// pages.
    pub async fn changed(&self, workspace: &str, schedule: &str) {
        let Some(node) = self.0.node.get() else { return };
        self.read(workspace).await;
        let mut body = json!({ "workspaceId": workspace });
        if !schedule.is_empty() {
            body["scheduleId"] = json!(schedule);
        }
        rpc::send_event(node, "schedule-changed", &body).await;
    }

    /// The schedules of `workspace` with a run in progress.
    pub(crate) fn running(&self, workspace: &str) -> Vec<String> {
        let state = self.state();
        let running = state.running.keys().filter(|key| key.workspace == workspace);
        running.map(|key| key.schedule.clone()).collect()
    }

    /// Look once for new events in the repos of the schedules that wait for them.
    pub async fn poll_repo_events(&self) {
        let Some(node) = self.0.node.get() else { return };
        let mut events = self.0.events.lock().await;
        let polled = match events.open() {
            Ok(()) => events.poll(self, node).await,
            Err(error) => Err(error),
        };
        if let Err(error) = polled {
            eprintln!("[coc-server] repo events not read: {error}");
        }
    }

    fn ended(&self, task: &Ended) {
        let outcome = match task.status.as_str() {
            "completed" => Outcome::Completed,
            "failed" => Outcome::Failed(task.error.clone().unwrap_or_default()),
            _ => Outcome::Cancelled,
        };
        let mut state = self.state();
        let session = task.payload.prop("context").prop("ralph").prop("sessionId");
        let waits = match (state.tasks.remove(&task.task_id), session, &outcome) {
            (Some(waits), ..) => Some(waits),
            // An iteration that ended well does not end its session.
            (None, Js::Str(session), Outcome::Failed(_) | Outcome::Cancelled) => {
                state.sessions.remove(&session)
            }
            _ => None,
        };
        let _ = waits.map(|waits| waits.send(outcome));
    }

    // ------------------------------------------------------------------
    // Schedules and their clocks
    // ------------------------------------------------------------------

    fn schedules(&self, workspace: &str) -> Result<RepoSchedules, String> {
        let data_dir = self.0.files.data_dir().ok_or("the schedules store is not open")?;
        let root = self.root(workspace);
        Ok(RepoSchedules::new(Path::new(data_dir), workspace, root.as_deref()))
    }

    /// The folder of a followed workspace.
    pub(crate) fn root(&self, workspace: &str) -> Option<String> {
        self.state().workspaces.get(workspace).cloned().flatten()
    }

    /// The schedules that wait for repo events, with their workspaces.
    pub(crate) fn watched(&self) -> Vec<(String, Js)> {
        let state = self.state();
        let mut watched: Vec<_> = state.watched.iter().collect();
        watched.sort_by_key(|(workspace, _)| *workspace);
        let each = watched.into_iter().flat_map(|(workspace, schedules)| {
            schedules.iter().map(|schedule| (workspace.clone(), schedule.clone()))
        });
        each.collect()
    }

    /// A schedule as its file has it now.
    async fn schedule(&self, key: &Key) -> Result<Option<Js>, String> {
        let (schedules, id, now) =
            (self.schedules(&key.workspace)?, key.schedule.clone(), (self.0.now)());
        let entry = blocking(move || schedules.get(&id, now)).await?;
        Ok(entry.map(|entry| js(&entry)))
    }

    /// Set a workspace's clocks by its schedules' files. A file that can't be
    /// read leaves the clocks as they are.
    async fn read(&self, workspace: &str) {
        let _reading = self.0.reading.lock().await;
        if !self.state().started {
            return;
        }
        let now = (self.0.now)();
        let entries = match self.schedules(workspace) {
            Ok(schedules) => {
                let read = move || {
                    let mut entries = schedules.user_entries()?;
                    entries.extend(schedules.repo_entries(now)?);
                    Ok(entries.iter().map(js).collect::<Vec<_>>())
                };
                blocking(read).await
            }
            Err(error) => Err(error),
        };
        let entries = match entries {
            Ok(entries) => entries,
            Err(error) => {
                return eprintln!("[coc-server] schedules of {workspace} not read: {error}")
            }
        };
        // A time that passed while no server ran is looked for once, when the
        // clocks start.
        let first = !self.state().read_once.contains(workspace);
        let marks = if first { self.marks(workspace).await } else { HashMap::new() };
        let mut there = HashSet::new();
        let (mut armed, mut late) = (Vec::new(), Vec::new());
        for schedule in &entries {
            let id = schedule.prop("id").js_string();
            let key = Key { workspace: workspace.to_owned(), schedule: id };
            if let Some(set) = self.arm(&key, schedule) {
                let mark = marks.get(&key.schedule);
                match mark.and_then(|mark| catch_up(mark, &set.cron, &set.zone, now)) {
                    // Written down with its run or missed entry.
                    Some(missed) => late.push((key.clone(), schedule.clone(), missed, set.due)),
                    None => armed.push(set),
                }
            }
            there.insert(key);
        }
        if first {
            // Only the schedules whose clocks are set keep theirs.
            let keep: HashSet<String> = {
                let state = self.state();
                let set = state.armed.keys().filter(|key| key.workspace == workspace);
                set.map(|key| key.schedule.clone()).collect()
            };
            self.write_marks(armed, Some((workspace.to_owned(), keep))).await;
            self.state().read_once.insert(workspace.to_owned());
        } else {
            self.write_marks(armed, None).await;
        }
        for (key, schedule, missed, next) in late {
            tokio::spawn(self.clone().make_up(key, schedule, missed, next));
        }
        let waits = |schedule: &Js| matches!(schedule.prop("events"), Js::Arr(events) if !events.is_empty());
        let watched = entries.into_iter().filter(waits).collect();
        let known = there.iter().map(|key| key.schedule.clone()).collect();
        let old = {
            let mut state = self.state();
            state.watched.insert(workspace.to_owned(), watched);
            state.known.insert(workspace.to_owned(), known)
        };
        self.forget_all_but(workspace, &there);
        let gone = old
            .into_iter()
            .flatten()
            .map(|schedule| Key { workspace: workspace.to_owned(), schedule });
        self.forget_events(gone.filter(|key| !there.contains(key)).collect()).await;
    }

    /// Delete what is stored of the repo events and clocks of schedules that
    /// are gone.
    async fn forget_events(&self, gone: Vec<Key>) {
        let Some(database) = self.0.chats.get().filter(|_| !gone.is_empty()) else { return };
        let forget = move || {
            let events =
                RepoEventStore::new(database.clone()).map_err(|error| error.to_string())?;
            let marks = ClockMarks::new(database).map_err(|error| error.to_string())?;
            gone.iter().try_for_each(|key| {
                let (workspace, schedule) = (&key.workspace, &key.schedule);
                events.remove_schedule(workspace, schedule).map_err(|error| error.to_string())?;
                marks.remove(workspace, schedule).map_err(|error| error.to_string())
            })
        };
        if let Err(error) = blocking(forget).await {
            eprintln!("[coc-server] events of deleted schedules not deleted: {error}");
        }
    }

    /// What the clocks of a workspace's schedules waited for, by schedule.
    async fn marks(&self, workspace: &str) -> HashMap<String, ClockMark> {
        let workspace = workspace.to_owned();
        let read = move |database: &Database| ClockMarks::new(database.clone())?.list(&workspace);
        match self.0.chats.transaction(read).await {
            Ok(marks) => marks.into_iter().collect(),
            Err(error) => {
                eprintln!("[coc-server] what the schedules' clocks waited for not read: {error}");
                HashMap::new()
            }
        }
    }

    /// Write down the clocks that were set, and with `retain` delete what a
    /// workspace's other schedules waited for.
    async fn write_marks(&self, armed: Vec<Armed>, retain: Option<(String, HashSet<String>)>) {
        if armed.is_empty() && retain.is_none() {
            return;
        }
        let now = (self.0.now)() as i64;
        let write = move |database: &Database| {
            let marks = ClockMarks::new(database.clone())?;
            if let Some((workspace, keep)) = &retain {
                marks.retain(workspace, keep)?;
            }
            armed.iter().try_for_each(|set| {
                let Armed { key, cron, zone, due } = set;
                marks.armed(&key.workspace, &key.schedule, cron, zone, *due, now)
            })
        };
        if let Err(error) = self.0.chats.transaction(write).await {
            eprintln!("[coc-server] what the schedules' clocks wait for not written: {error}");
        }
    }

    /// Drop what is kept of a workspace's schedules that are gone, and
    /// the fires that waited for one.
    fn forget_all_but(&self, workspace: &str, there: &HashSet<Key>) {
        let mut state = self.state();
        let known = state.armed.keys().chain(state.waiting.keys());
        let gone: HashSet<Key> = known
            .filter(|key| key.workspace == workspace && !there.contains(key))
            .cloned()
            .collect();
        for key in &gone {
            state.armed.remove(key);
            self.0.clocks.clear(key);
            state.waiting.remove(key);
            state.api_limit.forget(&key.name());
            state.event_limit.forget(&key.name());
        }
    }

    /// Set the clock of a schedule that has a time and is active, unless it
    /// follows that time already; clear it for any other. Answers the clock
    /// it set, which is still to be written down. No clock is set before the
    /// runs of an earlier process are taken over.
    fn arm(&self, key: &Key, schedule: &Js) -> Option<Armed> {
        let mut state = self.state();
        if !state.started {
            return None;
        }
        let cron = match schedule.prop("cron") {
            Js::Str(cron) if is_active(schedule) => cron,
            _ => String::new(),
        };
        if state.armed.get(key) == Some(&cron) {
            return None;
        }
        state.armed.remove(key);
        self.0.clocks.clear(key);
        // Left over from the first version of the memories.
        if cron.is_empty() || schedule.prop("targetType") == Js::str("memory-promote") {
            return None;
        }
        let zone = resolve_time_zone(&state.time_zone);
        let next = next_cron_time(&cron, (self.0.now)() as i64, &zone).ok().flatten()? as f64;
        state.armed.insert(key.clone(), cron.clone());
        self.0.clocks.set(key.clone(), next, self.clone().due(key.clone(), next));
        Some(Armed { key: key.clone(), cron, zone: state.time_zone.clone(), due: next })
    }

    /// [`Self::arm`], and write the clock down.
    async fn arm_marked(&self, key: &Key, schedule: &Js) {
        if let Some(set) = self.arm(key, schedule) {
            self.write_marks(vec![set], None).await;
        }
    }

    /// The clock set for `at` fired. Late, the computer slept through `at`
    /// and maybe later times: the last of them runs, late, within the hour;
    /// an older one is written down as missed.
    async fn due(self, key: Key, at: f64) {
        let cron = self.state().armed.remove(&key);
        let schedule = match self.schedule(&key).await {
            Ok(Some(schedule)) if is_active(&schedule) => schedule,
            Ok(_) => return,
            Err(error) => {
                eprintln!("[coc-server] schedule {} is due and not read: {error}", key.schedule);
                return self.read(&key.workspace).await;
            }
        };
        let cron = match (schedule.prop("cron"), cron) {
            (Js::Str(now), Some(then)) if now == then => now,
            _ => return self.arm_marked(&key, &schedule).await,
        };
        let (now, zone) = ((self.0.now)(), self.state().time_zone.clone());
        let latest = latest_due(&cron, &zone, at, now);
        let next = next_cron_time(&cron, now as i64, &resolve_time_zone(&zone));
        let handled = Handled { due: latest, next: next.ok().flatten().map(|next| next as f64) };
        if now - latest > LATE_WINDOW_MS {
            eprintln!("[Schedule] {} missed: {ASLEEP}", key.schedule);
            return self.missed(key, schedule, handled, ASLEEP).await;
        }
        let late = (now - latest > ON_TIME_MS).then_some(ASLEEP);
        self.start_cron(key, schedule, handled, late).await;
    }

    /// A time that passed while no server ran: run it now, late, or write it
    /// down as missed. The clock waits for `next` already.
    async fn make_up(self, key: Key, schedule: Js, missed: CatchUp, next: f64) {
        match missed {
            CatchUp::RunLate(due) => {
                let handled = Handled { due, next: Some(next) };
                self.start_cron(key, schedule, handled, Some(NOT_RUNNING)).await;
            }
            CatchUp::Missed(due) => {
                eprintln!("[Schedule] {} missed: {NOT_RUNNING}", key.schedule);
                self.missed(key, schedule, Handled { due, next: Some(next) }, NOT_RUNNING).await;
            }
        }
    }

    /// Start the run of a clock's time, which says why it is late when it is;
    /// while another run goes, write the time down as missed.
    async fn start_cron(&self, key: Key, schedule: Js, handled: Handled, late: Option<&str>) {
        let mut what = Js::obj(vec![("trigger", Js::str("cron"))]);
        if let Some(why) = late {
            let due = iso_from_ms(handled.due).unwrap_or_default();
            what.set("summary", Js::Str(format!("Late: due at {due}. {why}")));
        }
        let fire = Fire { what, over: None };
        if self.enter(&key, true) {
            self.begin_marked(key, schedule, fire, Some(handled)).await;
        } else {
            eprintln!("[Schedule] {} missed: its previous run is still going", key.schedule);
            self.missed(key, schedule, handled, BUSY).await;
        }
    }

    // ------------------------------------------------------------------
    // Fires
    // ------------------------------------------------------------------

    /// Count a run in; false, with `alone`, while another one is going.
    fn enter(&self, key: &Key, alone: bool) -> bool {
        let mut state = self.state();
        if alone && state.running.contains_key(key) {
            return false;
        }
        *state.running.entry(key.clone()).or_default() += 1;
        true
    }

    /// Where a workspace's repo events come from.
    pub fn event_source(&self, workspace: &str) -> Js {
        let source = self.state().event_sources.get(workspace).cloned();
        source.unwrap_or_else(|| Js::obj(vec![("state", Js::str("idle"))]))
    }

    pub(crate) fn set_event_source(&self, workspace: &str, source: Js) {
        self.state().event_sources.insert(workspace.to_owned(), source);
    }

    /// Run a schedule now because a person asked, and wait for the run's end;
    /// answers the run's id. `None`: there is no such schedule.
    pub async fn run_by_hand(
        &self,
        workspace: &str,
        root: Option<String>,
        schedule: &str,
        text: &str,
    ) -> Result<Option<String>, String> {
        self.know(workspace, root);
        let key = Key { workspace: workspace.to_owned(), schedule: schedule.to_owned() };
        let mut what = Js::obj(vec![("trigger", Js::str("manual"))]);
        if !text.is_empty() {
            what.set("text", Js::str(text));
        }
        let (over, ended) = oneshot::channel();
        let fired = self.fire(key, Fire { what, over: Some(over) }).await?;
        let Some(run) = fired["run"]["id"].as_str() else { return Ok(None) };
        let _ = ended.await;
        Ok(Some(run.to_owned()))
    }

    /// Whether `token` is that of the schedule's API trigger.
    pub async fn token_fits(
        &self,
        workspace: &str,
        root: Option<String>,
        schedule: &str,
        token: &str,
    ) -> Result<bool, String> {
        self.know(workspace, root);
        let key = Key { workspace: workspace.to_owned(), schedule: schedule.to_owned() };
        let schedule = self.schedule(&key).await?;
        Ok(schedule.is_some_and(|own| verify_api_token(&own.prop("api"), &Js::str(token))))
    }

    /// Fire a schedule for a caller that has its token, with `text` from there.
    pub async fn fire_from_outside(
        &self,
        workspace: &str,
        schedule: &str,
        text: Js,
    ) -> Result<Value, String> {
        let key = Key { workspace: workspace.to_owned(), schedule: schedule.to_owned() };
        let mut what = Js::obj(vec![("trigger", Js::str("api"))]);
        if !matches!(text, Js::Undef) {
            what.set("text", text);
        }
        self.fire(key, Fire { what, over: None }).await
    }

    /// Note a workspace's folder, which may be too new to be followed.
    fn know(&self, workspace: &str, root: Option<String>) {
        self.state().workspaces.entry(workspace.to_owned()).or_insert(root);
    }

    /// Fire a schedule for a repo event: `what` is `{text, summary, event}`.
    pub async fn fire_event(
        &self,
        workspace: &str,
        schedule: &str,
        what: &Js,
        over: oneshot::Sender<()>,
    ) -> Result<Value, String> {
        let key = Key { workspace: workspace.to_owned(), schedule: schedule.to_owned() };
        let what = what.spread(vec![("trigger", Js::str("event"))]);
        self.fire(key, Fire { what, over: Some(over) }).await
    }

    /// Start a run for something other than a clock, or have it wait.
    async fn fire(&self, key: Key, fire: Fire) -> Result<Value, String> {
        let refused = |code: &str, message: &str| {
            Ok(json!({ "refused": { "code": code, "message": message } }))
        };
        let schedule = self.schedule(&key).await?.filter(|schedule| fire.fits(schedule));
        let Some(schedule) = schedule else { return refused("not-found", "Schedule not found") };
        let trigger = fire.trigger();
        if trigger == "manual" {
            self.enter(&key, false);
            return Ok(json!({ "run": self.begin(key, schedule, fire).await }));
        }
        if !is_active(&schedule) {
            let status = schedule.prop("status").js_string();
            return refused("inactive", &format!("Schedule is {status}"));
        }
        {
            let mut state = self.state();
            let state = &mut *state;
            let busy = state.running.contains_key(&key);
            let waiting = state.waiting.get(&key).map_or(0, VecDeque::len);
            if busy && waiting >= MAX_WAITING {
                let why = "Too many fires are already waiting for this schedule";
                return refused("queue-full", why);
            }
            let limit = match trigger.as_str() {
                "event" => &mut state.event_limit,
                _ => &mut state.api_limit,
            };
            if !limit.try_acquire(&key.name(), (self.0.now)()) {
                let why = "Fire rate limit reached for this schedule; try again later";
                return refused("rate-limited", why);
            }
            if busy {
                state.waiting.entry(key).or_default().push_back(fire);
                return Ok(json!({ "position": waiting + 1 }));
            }
            state.running.insert(key.clone(), 1);
        }
        Ok(json!({ "run": self.begin(key, schedule, fire).await }))
    }

    // ------------------------------------------------------------------
    // Runs
    // ------------------------------------------------------------------

    /// Start a run that was counted in; answers it as it is once its task is
    /// queued.
    async fn begin(&self, key: Key, schedule: Js, fire: Fire) -> Value {
        self.begin_marked(key, schedule, fire, None).await
    }

    /// [`Self::begin`] for a clock's time, written down with the run's row.
    async fn begin_marked(
        &self,
        key: Key,
        schedule: Js,
        fire: Fire,
        handled: Option<Handled>,
    ) -> Value {
        let row = self.row(&key, fire.trigger(), summarize(&fire.what), "running");
        let mut run = Run { key, schedule, row, session: None, over: fire.over };
        self.save_marked(&run, handled).await;
        self.tell("schedule-triggered", &run).await;
        let work = self.queue(&mut run, &fire.what).await;
        if run.row.task_id.is_some() {
            self.save(&run).await;
            self.tell("schedule-run-queued", &run).await;
        }
        let shown = run.json();
        let runs = self.clone();
        tokio::spawn(async move {
            let outcome = match work {
                Ok(None) => Outcome::Completed,
                // The sender is dropped only with this process.
                Ok(Some(ended)) => ended.await.unwrap_or(Outcome::Cancelled),
                Err(error) => Outcome::Failed(error),
            };
            runs.finish(run, outcome).await;
        });
        shown
    }

    /// Go on with the runs an earlier process left going.
    async fn take_over(&self) -> Result<(), String> {
        let since = self.0.since.clone();
        let rows = self.0.chats.transaction(move |database| load_running_before(database, &since));
        for row in rows.await? {
            let key = Key { workspace: row.repo_id.clone(), schedule: row.schedule_id.clone() };
            self.enter(&key, false);
            // Listens before it looks, so that no end is missed in between.
            let (ends, ended) = oneshot::channel();
            let task = row.task_id.clone().unwrap_or_default();
            self.state().tasks.insert(task.clone(), ends);
            let known =
                self.known_end(&task).await.unwrap_or_else(|error| Some(Outcome::Failed(error)));
            // A restart must not stop the schedule, so a run it cut off has none.
            let schedule = match &known {
                Some(Outcome::Failed(why)) if why == CUT_OFF => Js::Undef,
                _ => self.schedule(&key).await?.unwrap_or(Js::Undef),
            };
            let run = Run { key, schedule, row, session: None, over: None };
            let runs = self.clone();
            if let Some(outcome) = known {
                self.state().tasks.remove(&task);
                runs.finish(run, outcome).await;
                continue;
            }
            tokio::spawn(async move {
                let outcome = ended.await.unwrap_or(Outcome::Cancelled);
                runs.finish(run, outcome).await;
            });
        }
        Ok(())
    }

    /// How the task of an earlier process's run ended; `None` while it still
    /// waits or runs.
    async fn known_end(&self, task: &str) -> Result<Option<Outcome>, String> {
        let task = task.to_owned();
        let row = self.0.chats.transaction(move |database| get_queue_task_row(database, &task));
        let row = row.await?;
        let text = |name: &str| match row.as_ref().and_then(|row| row.get(name)) {
            Some(SqlValue::Text(text)) => Some(text.as_str()),
            _ => None,
        };
        let error = text("error").filter(|error| *error != INTERRUPTED_BY_RESTART);
        Ok(match (text("status"), error) {
            (Some("queued" | "running"), _) => None,
            (Some("completed"), _) => Some(Outcome::Completed),
            (Some("cancelled"), _) => Some(Outcome::Cancelled),
            (Some("failed"), Some(error)) => Some(Outcome::Failed(error.to_owned())),
            _ => Some(Outcome::Failed(CUT_OFF.to_owned())),
        })
    }

    /// Queue a run's task and name it on the run; answers who hears its end.
    async fn queue(
        &self,
        run: &mut Run,
        fire: &Js,
    ) -> Result<Option<oneshot::Receiver<Outcome>>, String> {
        let node = self.0.node.get().ok_or("the Node server is not ready")?;
        let (ends, ended) = oneshot::channel();
        match self.task(run, fire).await? {
            Task::None => return Ok(None),
            Task::Queue { mut task, chat, item } => {
                // Named here, so that its end is heard however soon it comes.
                let id = format!("{}-{}", (self.0.now)() as i64, random(7));
                task.set("id", Js::str(id.as_str()));
                self.state().tasks.insert(id.clone(), ends);
                let body = json!({ "task": task.stringify() });
                let queued = rpc::query_and_wait(node, "schedule-task", &body).await;
                if let Err(error) = queued.map_err(|error| error.to_string()).and_then(taken) {
                    self.state().tasks.remove(&id);
                    return Err(error);
                }
                let chat = chat.unwrap_or_else(|| format!("{QUEUE_PREFIX}{id}"));
                if let Some(item) = item {
                    self.remember(&run.key, item, chat.clone()).await;
                }
                (run.row.task_id, run.row.process_id) = (Some(id), Some(chat));
            }
            Task::Ralph { goal, model } => {
                let session = format!("ralph-{}-{}", (self.0.now)() as i64, random(6));
                self.state().sessions.insert(session.clone(), ends);
                let body = json!({
                    "workspaceId": run.key.workspace, "schedule": run.schedule.stringify(),
                    "runId": run.row.id, "sessionId": session, "goal": goal, "model": model,
                });
                let queued = rpc::query_and_wait(node, "schedule-ralph", &body).await;
                match queued.map_err(|error| error.to_string()).and_then(taken) {
                    Ok(id) => {
                        run.row.process_id = Some(format!("{QUEUE_PREFIX}{id}"));
                        run.row.task_id = Some(id);
                        run.session = Some(session);
                    }
                    Err(error) => {
                        self.state().sessions.remove(&session);
                        return Err(error);
                    }
                }
            }
        }
        Ok(Some(ended))
    }

    async fn task(&self, run: &Run, fire: &Js) -> Result<Task, String> {
        let Some(kind) = execution_kind(&run.schedule) else { return Ok(Task::None) };
        let database = self.0.chats.get().ok_or("the chat database is not open")?;
        let data_dir = self.0.files.data_dir().ok_or("the schedules store is not open")?;
        let data_dir = data_dir.to_owned();
        let queues = self.0.queues.clone();
        let (key, schedule, fire) = (run.key.clone(), run.schedule.clone(), fire.clone());
        blocking(move || {
            let context = |model: Option<&str>| {
                Js::obj(vec![
                    ("repoId", Js::str(key.workspace.as_str())),
                    ("schedule", schedule.clone()),
                    ("fire", fire.clone()),
                    ("defaultModel", Js::opt_str(model)),
                ])
            };
            if kind == "script" {
                let task = script_task(&context(None), &Js::str("run-script"));
                return Ok(Task::Queue { task, chat: None, item: None });
            }
            let own_model =
                matches!(schedule.prop("model"), Js::Str(ref model) if !model.is_empty());
            let model = match schedule.prop("model") {
                Js::Str(model) if !model.is_empty() => Some(model),
                _ => {
                    let file = repo_data_path(&data_dir, &key.workspace, "preferences.json");
                    let preferences = read_repo_preferences(&file, &ToolPolicy::current());
                    resolve_default_model(&preferences, Some("schedule"))
                }
            };
            if kind == "ralph" {
                return Ok(Task::Ralph { goal: prompt(&key.workspace, &schedule, &fire), model });
            }
            let item = item_of(&fire.prop("event"))
                .filter(|_| schedule.prop("chatPolicy") == Js::str("one-per-item"));
            let chat = match &item {
                Some(item) => {
                    let chats = RepoEventStore::new(database.clone());
                    let known = chats
                        .and_then(|chats| chats.get_item_chat(&key.workspace, &key.schedule, item))
                        .map_err(|error| error.to_string())?;
                    let known = known.as_deref().and_then(Js::parse);
                    let known = known.filter(Js::truthy).map(|chat| chat.js_string());
                    known.filter(|chat| continues(&database, &queues, chat))
                }
                None => None,
            };
            let context = context(model.as_deref());
            let task = match &chat {
                Some(chat) => follow_up_task(&context, &Js::str(chat.as_str())),
                None => {
                    let mut task = prompt_task(&context);
                    // The repo's default is no choice of the schedule's agent.
                    if model.is_some() && !own_model {
                        let mut config = task.prop("config");
                        config.set("modelIsDefault", Js::Bool(true));
                        task.set("config", config);
                    }
                    task
                }
            };
            Ok(Task::Queue { task, chat, item })
        })
        .await
    }

    /// Later runs on the same pull request or issue go on in `chat`.
    async fn remember(&self, key: &Key, item: String, chat: String) {
        let Some(database) = self.0.chats.get() else { return };
        let (key, now) = (key.clone(), (self.0.now)() as i64);
        let put = move || {
            RepoEventStore::new(database)
                .and_then(|chats| {
                    chats.put_item_chat(&key.workspace, &key.schedule, &item, &chat, now)
                })
                .map_err(|error| error.to_string())
        };
        if let Err(error) = blocking(put).await {
            eprintln!("[coc-server] a schedule's chat could not be remembered: {error}");
        }
    }

    /// Boxed: the end of a run can begin the next one.
    fn finish(self, run: Run, outcome: Outcome) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(async move { self.record_end(run, outcome).await })
    }

    async fn record_end(&self, mut run: Run, outcome: Outcome) {
        let status = match &outcome {
            Outcome::Completed => "completed",
            Outcome::Failed(_) => "failed",
            Outcome::Cancelled => "cancelled",
        };
        self.complete(&mut run.row, status);
        run.row.error = match outcome {
            Outcome::Failed(error) => Some(error),
            _ => None,
        };
        let key = run.key.clone();
        let stops = run.schedule.prop("onFailure") == Js::str("stop");
        if run.row.error.is_some() && stops {
            self.stop_schedule(&key).await;
        }
        self.save(&run).await;
        let idle = {
            let mut state = self.state();
            let left = state.running.get(&key).map_or(0, |count| count - 1);
            if left > 0 {
                state.running.insert(key.clone(), left)
            } else {
                state.running.remove(&key)
            };
            left == 0
        };
        self.tell("schedule-run-complete", &run).await;
        drop(run.over);
        if idle {
            self.next(&key).await;
        }
    }

    async fn stop_schedule(&self, key: &Key) {
        let update = |schedules: RepoSchedules| {
            let (id, now) = (key.schedule.clone(), (self.0.now)());
            let stopped = ("status".to_owned(), Some(Json::Str("stopped".to_owned())));
            blocking(move || schedules.update(&id, &[stopped], now))
        };
        let stopped = match self.schedules(&key.workspace) {
            Ok(schedules) => update(schedules).await,
            Err(error) => Err(error),
        };
        match stopped {
            Ok(_) => self.changed(&key.workspace, &key.schedule).await,
            Err(error) => {
                eprintln!("[coc-server] schedule {} failed and goes on: {error}", key.schedule);
            }
        }
    }

    /// The schedule has no run any more: set its clock again, and start the
    /// oldest fire that waits.
    async fn next(&self, key: &Key) {
        loop {
            let schedule = self.schedule(key).await.unwrap_or_else(|error| {
                eprintln!("[coc-server] schedule {} not read: {error}", key.schedule);
                None
            });
            let schedule = schedule.filter(is_active);
            if let Some(schedule) = &schedule {
                self.arm_marked(key, schedule).await;
            }
            let fires: Vec<Fire> = {
                let mut state = self.state();
                if state.running.contains_key(key) || self.0.clocks.stopped() {
                    return;
                }
                let Some(mut fires) = state.waiting.remove(key) else { return };
                if schedule.is_some() {
                    let first = fires.pop_front();
                    if !fires.is_empty() {
                        state.waiting.insert(key.clone(), fires);
                    }
                    state.running.insert(key.clone(), 1);
                    first.into_iter().collect()
                } else {
                    fires.into()
                }
            };
            for fire in fires {
                match &schedule {
                    Some(schedule) if fire.fits(schedule) => {
                        self.begin(key.clone(), schedule.clone(), fire).await;
                        return;
                    }
                    Some(_) => {
                        self.state().running.remove(key);
                        drop(fire);
                    }
                    None => drop(fire),
                }
            }
        }
    }

    /// Write a clock's time down as missed, for `why`.
    async fn missed(&self, key: Key, schedule: Js, handled: Handled, why: &str) {
        let mut row = self.row(&key, "cron".to_owned(), None, "missed");
        if let Ok(due) = iso_from_ms(handled.due) {
            row.started_at = due;
        }
        row.completed_at = Some(row.started_at.clone());
        row.duration_ms = Some(0.0);
        row.error = Some(why.to_owned());
        let run = Run { key, schedule, row, session: None, over: None };
        self.save_marked(&run, Some(handled)).await;
        self.tell("schedule-run-complete", &run).await;
        // The run may have ended meanwhile, before this clock was gone.
        if !self.state().running.contains_key(&run.key) {
            self.next(&run.key).await;
        }
    }

    fn row(
        &self,
        key: &Key,
        trigger: String,
        summary: Option<String>,
        status: &str,
    ) -> ScheduleRunRow {
        ScheduleRunRow {
            id: format!("run_{}", random(12)),
            schedule_id: key.schedule.clone(),
            repo_id: key.workspace.clone(),
            started_at: self.iso(),
            completed_at: None,
            status: status.to_owned(),
            trigger,
            summary,
            error: None,
            duration_ms: None,
            process_id: None,
            task_id: None,
        }
    }

    fn complete(&self, row: &mut ScheduleRunRow, status: &str) {
        let started = coc_native_core::sandbox_manager::date_parse(&row.started_at);
        row.status = status.to_owned();
        row.duration_ms = Some((self.0.now)() - started);
        row.completed_at = Some(self.iso());
    }

    fn iso(&self) -> String {
        iso_from_ms((self.0.now)()).unwrap_or_default()
    }

    /// Write a run. What it does goes on when that fails.
    async fn save(&self, run: &Run) {
        self.save_marked(run, None).await;
    }

    /// [`Self::save`], with the clock's time the run is for in the same step,
    /// so that a restart neither repeats nor loses it.
    async fn save_marked(&self, run: &Run, handled: Option<Handled>) {
        let (row, key, now) = (run.row.clone(), run.key.clone(), (self.0.now)() as i64);
        let saved = self.0.chats.transaction(move |database| {
            upsert_run(database, &row)?;
            let Some(Handled { due, next }) = handled else { return Ok(()) };
            ClockMarks::new(database.clone())?.fired(&key.workspace, &key.schedule, due, next, now)
        });
        let saved = match (saved.await, self.0.chats.get()) {
            (Ok(()), Some(database)) => {
                let workspace = run.key.workspace.clone();
                blocking(move || {
                    trim_runs(&database, &workspace, MAX_RUNS_DEFAULT).map_err(|e| e.to_string())
                })
                .await
            }
            (saved, _) => saved,
        };
        if let Err(error) = saved {
            eprintln!("[coc-server] run {} could not be saved: {error}", run.row.id);
        }
    }

    async fn tell(&self, event: &str, run: &Run) {
        if let Some(node) = self.0.node.get() {
            let body = json!({ "type": event, "run": run.json().to_string() });
            rpc::send_event(node, "schedule-run", &body).await;
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Key {
    /// For the limits, which are kept by text.
    fn name(&self) -> String {
        format!("{}\0{}", self.workspace, self.schedule)
    }
}

fn is_active(schedule: &Js) -> bool {
    schedule.prop("status") == Js::str("active")
}

/// The pull request or issue an event is about, as `repoEventItemKey` of
/// coc-shared's `repo-events.ts` names it.
fn item_of(event: &Js) -> Option<String> {
    let kind = event.prop("event");
    let item = kind == Js::str("pull_request") || kind == Js::str("issues");
    item.then(|| format!("{}#{}", event.prop("repo").js_string(), event.prop("number").js_string()))
}

/// Whether a chat can take another turn now.
fn continues(database: &Database, queues: &TaskQueues, chat: &str) -> bool {
    let head = get_process_head_json(database, chat, false).ok().flatten();
    let Some(mut head) = head.as_deref().and_then(Js::parse) else { return false };
    let waiting = match head.prop("pendingMessages") {
        Js::Arr(messages) => messages.len(),
        _ => 0,
    };
    head.set("pendingMessages", Js::Num(waiting as f64));
    let status = chat.strip_prefix(QUEUE_PREFIX).and_then(|task| {
        let status = |task: &Js| task.prop("status").js_string();
        queues.read(None, |queue| queue.tasks.task(task).map(status)).into_iter().flatten().next()
    });
    chat_can_continue(&head, status.as_deref())
}

/// The id of the task Node queued, or why it did not.
fn taken(answer: Value) -> Result<String, String> {
    match (answer["id"].as_str(), answer["error"].as_str()) {
        (Some(id), _) => Ok(id.to_owned()),
        (None, Some(error)) => Err(error.to_owned()),
        _ => Err("the Node server did not say whether it queued the task".to_owned()),
    }
}

fn js(entry: &Json) -> Js {
    Js::parse(&entry.stringify()).unwrap_or(Js::Undef)
}

/// `length` random digits, at most 12.
fn random(length: usize) -> String {
    // The first 12 digits of a v4 UUID are all random.
    uuid::Uuid::new_v4().simple().to_string()[..length].to_owned()
}

pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?
}
