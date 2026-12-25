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
        let mut there = HashSet::new();
        for schedule in &entries {
            let id = schedule.prop("id").js_string();
            let key = Key { workspace: workspace.to_owned(), schedule: id };
            self.arm(&key, schedule);
            there.insert(key);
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

    /// Delete what is stored of the repo events of schedules that are gone.
    async fn forget_events(&self, gone: Vec<Key>) {
        let Some(database) = self.0.chats.get().filter(|_| !gone.is_empty()) else { return };
        let forget = move || {
            let events = RepoEventStore::new(database).map_err(|error| error.to_string())?;
            gone.iter()
                .try_for_each(|key| events.remove_schedule(&key.workspace, &key.schedule))
                .map_err(|error| error.to_string())
        };
        if let Err(error) = blocking(forget).await {
            eprintln!("[coc-server] events of deleted schedules not deleted: {error}");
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
    /// follows that time already; clear it for any other.
    fn arm(&self, key: &Key, schedule: &Js) {
        let mut state = self.state();
        let cron = match schedule.prop("cron") {
            Js::Str(cron) if is_active(schedule) => cron,
            _ => String::new(),
        };
        if state.armed.get(key) == Some(&cron) {
            return;
        }
        state.armed.remove(key);
        self.0.clocks.clear(key);
        // Left over from the first version of the memories.
        if cron.is_empty() || schedule.prop("targetType") == Js::str("memory-promote") {
            return;
        }
        let zone = resolve_time_zone(&state.time_zone);
        if let Ok(Some(next)) = next_cron_time(&cron, (self.0.now)() as i64, &zone) {
            state.armed.insert(key.clone(), cron);
            self.0.clocks.set(key.clone(), next as f64, self.clone().due(key.clone()));
        }
    }

    async fn due(self, key: Key) {
        let cron = self.state().armed.remove(&key);
        let schedule = match self.schedule(&key).await {
            Ok(Some(schedule)) if is_active(&schedule) => schedule,
            Ok(_) => return,
            Err(error) => {
                eprintln!("[coc-server] schedule {} is due and not read: {error}", key.schedule);
                return self.read(&key.workspace).await;
            }
        };
        if !matches!((schedule.prop("cron"), cron), (Js::Str(now), Some(then)) if now == then) {
            return self.arm(&key, &schedule);
        }
        let fire = Fire { what: Js::obj(vec![("trigger", Js::str("cron"))]), over: None };
        if self.enter(&key, true) {
            self.begin(key, schedule, fire).await;
        } else {
            eprintln!("[Schedule] {} missed: its previous run is still going", key.schedule);
            self.missed(key, schedule).await;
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
        let row = self.row(&key, fire.trigger(), summarize(&fire.what), "running");
        let mut run = Run { key, schedule, row, session: None, over: fire.over };
        self.save(&run).await;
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
                None => prompt_task(&context),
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
                self.arm(key, schedule);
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

    async fn missed(&self, key: Key, schedule: Js) {
        let mut row = self.row(&key, "cron".to_owned(), None, "missed");
        row.completed_at = Some(row.started_at.clone());
        row.duration_ms = Some(0.0);
        row.error = Some("Previous schedule run still active".to_owned());
        let run = Run { key, schedule, row, session: None, over: None };
        self.save(&run).await;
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
        let row = run.row.clone();
        let saved = self.0.chats.transaction(move |database| upsert_run(database, &row));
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
