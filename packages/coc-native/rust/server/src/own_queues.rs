//! The task queues when no Node server runs (`without_node`): which queue a
//! repo has, the settings of all queues together, what a new chat's model
//! depends on, and every change of a queue, which [`TaskQueues`] makes and
//! stores right away. Node's words for them are in coc's
//! `server/queue/front-queue.ts`, `server/queue/multi-repo-queue-router.ts` and
//! `server/routes/queue-shared.ts`.
//!
//! A new chat is stored before its task is queued (coc's
//! `server/routes/queue-enqueue.ts`), so that its first turn finds it.
//!
//! These answers never wait for a chat's lock: who asks may hold it.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::notes_files::paths::{normalize_relative_note_path, note_section_path};
use coc_native_core::queue_ops::create::{chat_mode, provider, Settings};
use coc_native_core::queue_ops::input::OpError;
use coc_native_core::queue_ops::repo_paths::{resolve, RepoIdPaths};
use coc_native_core::queue_ops::restart::{move_waiting, NOT_WAITING};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::shared_reference::is_style;
use coc_native_core::shared_runtime;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::note_chat;
use coc_native_core::store::process::delete_process;
use coc_native_core::store::process_ops::{
    get_process_head_json, get_workspaces_json, insert_process_json, message_preview,
};
use coc_native_core::store::queue_persistence::RestartPolicy;
use serde_json::{json, Map, Value};

use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::{is_true, object, slice, string, text};
use crate::chats::GLOBAL_WORKSPACE;
use crate::live_config::LiveConfig;
use crate::running_work::{head, update, RunningWork};
use crate::services::extension_service::disabled_tools;
use crate::services::project_changes::claim_orchestrator;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::stores::Stores;
use crate::task_queues::{RepoQueue, TaskQueues};

/// How many tasks of a repo run at once: those that may share it, and the others.
const SHARED: f64 = 5.0;
const EXCLUSIVE: f64 = 1.0;
const PROMPT_PREVIEW: usize = 200;
const WIN32: bool = cfg!(windows);

/// How the queues are kept, over a restart too.
#[derive(Clone)]
pub struct QueueOptions {
    /// The finished tasks a queue keeps.
    pub history: f64,
    /// What becomes of the tasks that a restart cut off.
    pub restart_policy: RestartPolicy,
    /// How long the queues that were brought back wait (ms).
    pub restart_delay: f64,
}

fn allows_browser(config: &Js, data_dir: &str, repo: &str) -> bool {
    config.prop("browserControl").prop("enabled") == Js::Bool(true)
        && !disabled_tools(data_dir, repo).iter().any(|tool| tool == "browser")
}

impl Default for QueueOptions {
    fn default() -> Self {
        let restart_policy = RestartPolicy::RequeueIfRetriable;
        Self { history: 100.0, restart_policy, restart_delay: 0.0 }
    }
}

/// Why a query fails, or `Ok(None)` for a body that is no such query.
type Answer = Result<Option<Value>, String>;

#[derive(Clone)]
pub struct OwnQueues(Arc<Inner>);

struct Inner {
    queues: TaskQueues,
    chats: ChatDatabase,
    settings: LiveConfig,
    running_work: Option<RunningWork>,
    data_dir: String,
    options: QueueOptions,
    /// Held while a queue is found or made and changed, so a repo has one.
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    paths: RepoIdPaths,
    /// Whether the paths stored earlier are in `paths`.
    loaded: bool,
    /// The folder of each queue, whose id is its place here, from 1.
    folders: Vec<String>,
    /// The queues that were brought back and start nothing yet.
    restored: Vec<u64>,
    /// The settings of all queues together (coc's `QueueGlobalState`).
    global: Map<String, Value>,
}

/// The queue of a task.
enum Place {
    /// The Global workspace's, when it names no folder and no workspace.
    Global,
    /// That of its repo first, and at last that of this process's folder.
    Here,
    /// This one, whatever the task names.
    Queue(u64),
}

/// A repo as it is registered.
struct Workspace {
    id: String,
    root: String,
}

impl OwnQueues {
    /// `None` unless this process owns the queues.
    pub fn new(stores: &Stores, data_dir: &str, options: QueueOptions) -> Option<Self> {
        Some(Self(Arc::new(Inner {
            queues: stores.queue.clone()?,
            chats: stores.chats.clone()?,
            settings: stores.settings.clone()?,
            running_work: stores.running_work.clone(),
            data_dir: data_dir.to_owned(),
            options,
            state: Mutex::default(),
        })))
    }

    /// Whether the task `id` is known here: waiting, running or over.
    pub fn has_task(&self, id: &str) -> bool {
        self.0.queue_of(id).is_some()
    }

    /// The answer to the query `name`; `None` for one that isn't about queues.
    pub async fn answer(&self, name: &str, body: &Value) -> Option<Answer> {
        let work = match name {
            "queue-context" => Inner::context,
            "queue-change" => Inner::change,
            "queue-add" => return Some(self.add_query(body).await),
            "schedule-task" => return Some(self.schedule_task(body).await),
            "queue-cancel" => Inner::cancel,
            "queue-start" => Inner::start,
            "queue-new-chat" => Inner::new_chat,
            _ => return None,
        };
        let body = body.clone();
        Some(self.blocking(move |inner| work(inner, &body)).await)
    }

    /// `queue-add` `{task}`: `task` is JSON text, which keeps the order of its keys.
    async fn add_query(&self, body: &Value) -> Answer {
        let task = body["task"].as_str().and_then(Js::parse);
        let Some(task @ Js::Obj(_)) = task else { return Ok(None) };
        Ok(Some(match self.add(task).await? {
            Ok(id) => json!({ "id": id }),
            Err(refused) => json!({ "refused": refused }),
        }))
    }

    /// Queue a task that is checked and prepared; its id, or why its queue
    /// refused it.
    pub async fn add(&self, task: Js) -> Result<Result<String, String>, String> {
        self.blocking(move |inner| inner.add(task, Place::Global)).await
    }

    /// Queue the task of a Ralph session, in the queue `queue` or that of its
    /// repo, as [`Self::add`] does.
    pub(crate) async fn add_ralph(
        &self,
        task: Js,
        queue: Option<u64>,
    ) -> Result<Result<String, String>, String> {
        let place = queue.map_or(Place::Here, Place::Queue);
        self.blocking(move |inner| inner.add(task, place)).await
    }

    /// `schedule-task` `{task}`: queue the task of a schedule's run as
    /// coc's `schedule-task` query does, answering `{id}` or `{error}`,
    /// which the run records. It goes to the queue of its repo; without one, to
    /// that of its folder or of this process's, as Node's router puts it.
    async fn schedule_task(&self, body: &Value) -> Answer {
        let task = body["task"].as_str().and_then(Js::parse);
        let Some(task @ Js::Obj(_)) = task else { return Ok(None) };
        let queued = self.blocking(move |inner| inner.add(task, Place::Here)).await;
        Ok(Some(match queued.and_then(|queued| queued) {
            Ok(id) => json!({ "id": id }),
            Err(error) => json!({ "error": error }),
        }))
    }

    pub(crate) fn tasks(&self) -> &TaskQueues {
        &self.0.queues
    }

    /// The settings of all queues together.
    pub fn global(&self) -> Map<String, Value> {
        let mut state = self.0.lock();
        end_pauses(&mut state.global, now_millis() as f64);
        state.global.clone()
    }

    /// The chats that a waiting task goes on with; with `answers`, only those
    /// that it hands a person's answer.
    pub fn continued(&self, answers: bool) -> HashSet<String> {
        let chat = |task: &Js| {
            let payload = task.prop("payload");
            let goes_on = match text(&payload, "kind") {
                "chat" => !answers || payload.prop("context").prop("askUserResume").truthy(),
                "compact" => !answers,
                _ => false,
            };
            goes_on.then(|| text(&payload, "processId").to_owned()).filter(|id| !id.is_empty())
        };
        let of = |queue: RepoQueue| queue.tasks.items().filter_map(chat).collect::<Vec<_>>();
        self.0.queues.read(None, of).into_iter().flatten().collect()
    }

    /// Whether `/browser` in a message gives a chat of `repo` a browser.
    pub fn allows_browser(&self, repo: &str) -> Result<bool, String> {
        let config = self.0.settings.snapshot().ok_or("the settings are not open")?.config;
        Ok(allows_browser(&config, &self.0.data_dir, repo))
    }

    /// Show the new title of `chat` on its task.
    pub async fn renamed(&self, chat: &str) -> Result<(), String> {
        let chat = chat.to_owned();
        self.blocking(move |inner| inner.renamed(&chat)).await
    }

    /// Give the waiting chat of `task` the provider `to`, or let it be picked
    /// when the chat starts (`auto`). Whether `to` is there is for the caller
    /// to find out.
    pub async fn set_provider(
        &self,
        task: String,
        to: String,
    ) -> Result<Result<(), OpError>, String> {
        self.blocking(move |inner| inner.set_provider(&task, &to)).await
    }

    /// The ids of the repos and projects there are.
    pub async fn workspace_ids(&self) -> Result<Vec<String>, String> {
        let all = self.blocking(|inner| inner.workspaces(&mut inner.lock())).await?;
        Ok(all.into_iter().map(|workspace| workspace.id).collect())
    }

    /// Hold the queue of `workspace`, or let it go on.
    pub async fn hold(&self, workspace: &str, paused: bool) -> Result<(), String> {
        let id = workspace.to_owned();
        self.blocking(move |inner| {
            // As a person's pause: the queue is made when there is none.
            let context = inner.context(&json!({ "repoId": id, "create": true }))?;
            let queue = context.and_then(|context| context["queue"].as_u64());
            let queue = queue.ok_or_else(|| format!("no queue for {id}"))?;
            let (op, args) = if paused { ("pause", &[Js::Undef][..]) } else { ("resume", &[][..]) };
            inner.queues.make(queue, op, args).map(drop)
        })
        .await
    }

    async fn blocking<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Inner) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let inner = Arc::clone(&self.0);
        let done = tokio::task::spawn_blocking(move || work(&inner)).await;
        done.map_err(|error| error.to_string())?
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn database(&self) -> Result<Database, String> {
        self.chats.get().ok_or_else(|| "the chat database is not open".to_owned())
    }

    /// The repos there are, whose folders `state` then knows.
    fn workspaces(&self, state: &mut State) -> Result<Vec<Workspace>, String> {
        let stored = get_workspaces_json(&self.database()?).map_err(|error| error.to_string())?;
        let Some(Js::Arr(all)) = Js::parse(&stored) else {
            return Err("the stored repos are not a list".into());
        };
        let all = all.iter().map(|workspace| Workspace {
            id: text(workspace, "id").to_owned(),
            root: text(workspace, "rootPath").to_owned(),
        });
        let all: Vec<Workspace> = all.filter(|workspace| !workspace.root.is_empty()).collect();
        if !state.loaded {
            for (id, path) in self.queues.repo_paths()? {
                state.paths.register(WIN32, &cwd(), &id, &path);
            }
            state.loaded = true;
        }
        for Workspace { id, root } in &all {
            let Some(moved) = state.paths.register(WIN32, &cwd(), id, root) else { continue };
            // Its queue moves along.
            let queue = state.folders.iter().position(|folder| *folder == moved.previous);
            if let Some(at) = queue.filter(|_| !state.folders.contains(&moved.next)) {
                state.folders[at] = moved.next;
                self.place(state, at)?;
            }
        }
        Ok(all)
    }

    /// Tell the queue at `at` whose it is and where.
    fn place(&self, state: &State, at: usize) -> Result<u64, String> {
        let (queue, folder) = (at as u64 + 1, &state.folders[at]);
        self.queues.place(queue, &state.paths.id_for(WIN32, &cwd(), folder), folder)?;
        Ok(queue)
    }

    /// The queue of the folder `root`, made when there is none.
    fn queue_at(&self, state: &mut State, root: &str) -> Result<u64, String> {
        let before = state.folders.len();
        let queue = self.queue_in(state, root)?;
        if state.folders.len() > before {
            self.start_processing(queue, 0.0)?;
        }
        Ok(queue)
    }

    /// Let `queue` start tasks in `delay` ms.
    fn start_processing(&self, queue: u64, delay: f64) -> Result<(), String> {
        let limits = [delay, SHARED, EXCLUSIVE].map(Js::Num);
        self.queues.make(queue, "startProcessing", &limits).map(drop)
    }

    /// [`Self::queue_at`], but one that is made doesn't start tasks yet.
    fn queue_in(&self, state: &mut State, root: &str) -> Result<u64, String> {
        let folder = resolve(WIN32, &cwd(), root);
        if let Some(at) = state.folders.iter().position(|known| *known == folder) {
            return self.place(state, at);
        }
        state.folders.push(folder);
        let made = self.place(state, state.folders.len() - 1).and_then(|queue| {
            self.queues.make(queue, "open", &[Js::Num(self.options.history)])?;
            Ok(queue)
        });
        if made.is_err() {
            // Made again the next time.
            state.folders.pop();
        }
        made
    }

    /// Give `queue` the pauses and delays that hold for all queues.
    fn apply_global(&self, state: &mut State, queue: u64) -> Result<(), String> {
        end_pauses(&mut state.global, now_millis() as f64);
        let paused = self.queues.read(Some(queue), |queue| {
            let state = queue.tasks.state();
            (state.is_paused(), state.is_autopilot_paused())
        });
        let (paused, autopilot_paused) = paused.first().copied().unwrap_or_default();
        let until = |key: &str| state.global.get(key).and_then(Value::as_f64);
        for (on, already, op, end) in [
            ("globalPaused", paused, "pause", "globalPausedUntil"),
            (
                "globalAutopilotPaused",
                autopilot_paused,
                "pauseAutopilot",
                "globalAutopilotPausedUntil",
            ),
        ] {
            if state.global.get(on) == Some(&Value::Bool(true)) && !already {
                self.queues.make(queue, op, &[Js::opt_num(until(end))])?;
            }
        }
        for (key, scope) in
            [("globalTaskDelayMinutes", "all"), ("globalAutopilotTaskDelayMinutes", "autopilot")]
        {
            if let Some(minutes) = until(key) {
                let args = [Js::str(scope), Js::Num(minutes)];
                self.queues.make(queue, "setTaskDelayMinutes", &args)?;
            }
        }
        Ok(())
    }

    /// `queue-context` `{repoId, create}`
    fn context(&self, body: &Value) -> Answer {
        let Some(repo) = body["repoId"].as_str() else { return Ok(None) };
        let mut state = self.lock();
        let mut queue = None;
        if !repo.is_empty() {
            let all = self.workspaces(&mut state)?;
            let known = state.folders.iter().position(|folder| {
                state.paths.path_for(repo).as_ref() == Some(folder)
                    || state.paths.id_for(WIN32, &cwd(), folder) == repo
            });
            let registered = all.iter().find(|workspace| workspace.id == repo);
            queue = match (known, registered) {
                (Some(at), _) => Some(self.place(&state, at)?),
                (None, Some(workspace)) if body["create"] == true => {
                    let queue = self.queue_at(&mut state, &workspace.root)?;
                    self.apply_global(&mut state, queue)?;
                    Some(queue)
                }
                _ => None,
            };
        }
        end_pauses(&mut state.global, now_millis() as f64);
        let mut global = state.global.clone();
        for paused in ["globalPaused", "globalAutopilotPaused"] {
            global.entry(paused).or_insert(false.into());
        }
        Ok(Some(json!({
            "queue": queue,
            "global": global,
            "commands": self.running_work.as_ref().map(RunningWork::chats).unwrap_or_default(),
            "botControl": self.settings.feature("botManagedConversations"),
        })))
    }

    /// `queue-change` `{queue, op, args, global?}`: a change of `queue`, or of
    /// every queue when that is null, with `global` as the settings for all.
    fn change(&self, body: &Value) -> Answer {
        let args = match &body["args"] {
            Value::String(args) => Js::parse(args),
            args => Some(Js::from_value(args)),
        };
        let (Some(op), Some(Js::Arr(mut args))) = (body["op"].as_str(), args) else {
            return Ok(None);
        };
        // JSON has no undefined; only a task delay means something by null.
        if op != "setTaskDelayMinutes" {
            for arg in args.iter_mut().filter(|arg| **arg == Js::Null) {
                *arg = Js::Undef;
            }
        }
        let mut state = self.lock();
        let queues = match &body["queue"] {
            Value::Null => 1..=state.folders.len() as u64,
            one => match one.as_u64() {
                Some(one) if (1..=state.folders.len() as u64).contains(&one) => one..=one,
                _ => return Ok(None),
            },
        };
        for (key, value) in body["global"].as_object().into_iter().flatten() {
            match value {
                Value::Null => _ = state.global.remove(key),
                value => _ = state.global.insert(key.clone(), value.clone()),
            }
        }
        let mut results = Vec::new();
        for queue in queues {
            results.push(match self.queues.make(queue, op, &args)? {
                Js::Undef | Js::Null => Value::Null,
                // A task is only named: who asks reads it from the queue.
                Js::Obj(_) | Js::Arr(_) => true.into(),
                plain => js_value(&plain),
            });
        }
        Ok(Some(json!({ "results": results })))
    }

    /// `queue-start` `{queue, seen, item}`
    fn start(&self, body: &Value) -> Answer {
        let (Some(queue), Some(seen)) = (body["queue"].as_u64(), body["seen"].as_u64()) else {
            return Ok(None);
        };
        // Without an item only a timed pause ended, which is stored already.
        let started = match body["item"].as_str() {
            Some(item) => self.queues.start_next(queue, seen, item)?,
            None => false,
        };
        Ok(Some(json!({ "started": started })))
    }

    fn queue_of(&self, task: &str) -> Option<u64> {
        let of = self.queues.read(None, |queue| queue.tasks.task(task).map(|_| queue.id));
        of.into_iter().flatten().next()
    }

    fn renamed(&self, chat: &str) -> Result<(), String> {
        let Some(task) = chat.strip_prefix(QUEUE_PREFIX) else { return Ok(()) };
        let Some(queue) = self.queue_of(task) else { return Ok(()) };
        let stored = get_process_head_json(&self.database()?, chat, false);
        let stored = stored.map_err(|error| error.to_string())?.as_deref().and_then(Js::parse);
        let Some(stored) = stored else { return Ok(()) };
        let names = ["customTitle", "title", "promptPreview"].map(|key| text(&stored, key));
        let shown = names.into_iter().find(|name| !name.is_empty()).unwrap_or(chat);
        let changed =
            Js::obj(vec![("displayName", Js::str(shown)), ("customTitle", Js::str(names[0]))]);
        self.queues.make(queue, "updateTask", &[Js::str(task), changed]).map(drop)
    }

    fn set_provider(&self, id: &str, to: &str) -> Result<Result<(), OpError>, String> {
        let error =
            |status, message: &str| Ok(Err(OpError { status, message: message.to_owned() }));
        let Some(queue) = self.queue_of(id) else { return error(404, "Task not found") };
        let auto_routing = self.settings.feature("autoAgentProviderRouting");
        if to == "auto" && !auto_routing {
            return error(400, "Auto provider routing is disabled");
        }
        let config = self.settings.snapshot().ok_or("the settings are not open")?.config;
        let default = config.prop("defaultProvider");
        let default = provider(&default).unwrap_or("copilot");
        let settings = Settings {
            auto_routing,
            default_provider: default.to_owned(),
            browser: false,
            tiers: config.prop("models").prop("providers").prop(to).prop("effortTiers"),
            models: None,
        };
        let mut moved = Js::Undef;
        let done = self.queues.edit_waiting(queue, id, |task| {
            moved = move_waiting(task, to, &settings)?;
            Ok(moved.clone())
        })?;
        match done {
            None => return error(409, NOT_WAITING),
            Some(Err(refused)) => return Ok(Err(refused)),
            Some(Ok(())) => {}
        }
        // The chat's record names them until its first turn starts.
        let (chat, database) = (format!("{QUEUE_PREFIX}{id}"), self.database()?);
        let shown = || {
            let head = head(&database, &chat)?;
            let mut metadata = head.map_or(Js::Undef, |head| head.prop("metadata"));
            if is_true(&metadata, "initialTurnPending") {
                let named = moved.prop("payload").prop("provider");
                metadata.set("provider", provider(&named).map_or(Js::str(default), Js::str));
                metadata.set("model", moved.prop("config").prop("model"));
                update(&database, &chat, vec![("metadata", metadata)])?;
            }
            Ok(())
        };
        database.transaction(shown).map_err(|error: Error| error.to_string())?;
        Ok(Ok(()))
    }

    /// `queue-cancel` `{task}`
    fn cancel(&self, body: &Value) -> Answer {
        let Some(task) = body["task"].as_str() else { return Ok(None) };
        let cancelled = match self.queue_of(task) {
            Some(queue) => {
                self.queues.make(queue, "cancelTask", &[Js::str(task)])? == Js::Bool(true)
            }
            None => false,
        };
        if cancelled {
            eprintln!("[Queue] cancel task={task}");
        }
        Ok(Some(json!({ "cancelled": cancelled })))
    }

    /// `queue-new-chat` `{workspaceId, provider}`: what a new chat's provider,
    /// model and effort depend on. [`crate::own_answers`] adds the provider's models.
    fn new_chat(&self, body: &Value) -> Answer {
        let config = self.settings.snapshot().ok_or("the settings are not open")?.config;
        let named = body["provider"].as_str().map_or(Js::Undef, Js::str);
        let default = config.prop("defaultProvider");
        let named = provider(&named).or_else(|| provider(&default)).unwrap_or("copilot");
        let tiers = config.prop("models").prop("providers").prop(named).prop("effortTiers");
        let browser = match body["workspaceId"].as_str() {
            Some(repo) => allows_browser(&config, &self.data_dir, repo),
            None => false,
        };
        Ok(Some(json!({
            "autoRouting": self.settings.feature("autoAgentProviderRouting"),
            "defaultProvider": named,
            "browser": browser,
            "tiers": js_value(&tiers),
            "models": null,
        })))
    }

    /// The queue is that of the task's folder, else of its workspace, else as
    /// `place` says.
    fn add(&self, mut task: Js, place: Place) -> Result<Result<String, String>, String> {
        let database = self.database()?;
        let mut payload = task.prop("payload");
        let mut state = self.lock();
        let all = self.workspaces(&mut state)?;
        let root_of = |id: &str| all.iter().find(|w| w.id == id).map(|w| w.root.clone());
        let folder = js_trim(text(&payload, "workingDirectory")).to_owned();
        let here = matches!(place, Place::Here);
        let repo = here.then(|| root_of(text(&task, "repoId"))).flatten();
        let root = if let Place::Queue(queue) = place {
            let at = usize::try_from(queue).ok().and_then(|queue| queue.checked_sub(1));
            let folder = at.and_then(|at| state.folders.get(at));
            folder.ok_or_else(|| format!("there is no queue {queue}"))?.clone()
        } else if !folder.is_empty() {
            repo.unwrap_or(folder)
        } else if let Some(root) = root_of(js_trim(text(&payload, "workspaceId"))) {
            payload.set("workingDirectory", Js::str(&*root));
            task.set("payload", payload.clone());
            root
        } else if here {
            repo.unwrap_or_else(cwd)
        } else {
            root_of(GLOBAL_WORKSPACE).ok_or("the Global workspace is missing")?
        };
        if text(&task, "repoId").is_empty() {
            task.set("repoId", Js::Str(state.paths.id_for(WIN32, &cwd(), &root)));
        }
        if text(&task, "id").is_empty() {
            task.set("id", Js::Str(new_id()));
        }
        let queue = self.queue_at(&mut state, &root)?;
        self.apply_global(&mut state, queue)?;
        let id = text(&task, "id").to_owned();
        let chat = format!("{QUEUE_PREFIX}{id}");
        // Its first turn may start as soon as it is queued.
        let stored = is_new_chat(&task) && self.store_chat(&database, &chat, &task)?;
        if let Err(refused) = self.queues.make(queue, "enqueue", &[task.clone()]) {
            if stored {
                delete_process(&database, &chat).map_err(|error| error.to_string())?;
            }
            return Ok(Err(refused));
        }
        drop(state);
        let (kind, priority) = (text(&task, "type"), text(&task, "priority"));
        let repo = text(&task, "repoId");
        eprintln!("[Queue] enqueue task={id} type={kind} priority={priority} repoId={repo}");
        // The chat runs without these.
        if let Some((workspace, note)) = note_of(&task) {
            let now = iso_from_millis(now_millis());
            if let Err(error) = note_chat::bind(&database, &workspace, &note, &id, &now) {
                eprintln!("[Queue] note-chat bind failed taskId={id} notePath={note}: {error}");
            }
        }
        if let Some(project) = project_of(&task) {
            let queued = |chat: &str| {
                let task = chat.strip_prefix(QUEUE_PREFIX);
                task.is_some_and(|id| {
                    self.queues.read(None, |q| q.tasks.task(id).is_some()).contains(&true)
                })
            };
            let data_dir = Path::new(&self.data_dir).to_owned();
            if let Err(error) = claim_orchestrator(&database, data_dir, project, &chat, queued) {
                eprintln!("[Queue] Could not record the project orchestrator: {error}");
            }
        }
        Ok(Ok(id))
    }

    /// Store the record of the new chat of `task`; false when it has one.
    fn store_chat(&self, database: &Database, chat: &str, task: &Js) -> Result<bool, String> {
        let known =
            get_process_head_json(database, chat, false).map_err(|error| error.to_string())?;
        if known.is_some() {
            return Ok(false);
        }
        let config = self.settings.snapshot().map_or(Js::Undef, |live| live.config);
        let default = config.prop("defaultProvider");
        let record = new_record(chat, task, provider(&default).unwrap_or("copilot"), now_millis());
        insert_process_json(database, &record.stringify().unwrap_or_default(), "[]")
            .map_err(|error| error.to_string())?;
        Ok(true)
    }
}

/// Null for undefined.
fn js_value(value: &Js) -> Value {
    value.stringify().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

/// `process.cwd()`.
fn cwd() -> String {
    std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned()
}

/// A task's id: when it was made, then 7 random letters and digits.
fn new_id() -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut random = uuid::Uuid::new_v4().as_u128();
    let mut id = format!("{}-", now_millis());
    for _ in 0..7 {
        id.push(char::from(DIGITS[(random % 36) as usize]));
        random /= 36;
    }
    id
}

/// End the pauses of all queues whose time has passed.
fn end_pauses(global: &mut Map<String, Value>, now: f64) {
    for (on, until, source) in [
        ("globalPaused", "globalPausedUntil", "globalPauseSource"),
        ("globalAutopilotPaused", "globalAutopilotPausedUntil", "globalAutopilotPauseSource"),
    ] {
        let over = global.get(until).and_then(Value::as_f64).is_some_and(|until| until <= now);
        if over && global.get(on) == Some(&Value::Bool(true)) {
            for key in [on, until, source] {
                global.remove(key);
            }
        }
    }
}

fn is_new_chat(task: &Js) -> bool {
    let payload = task.prop("payload");
    text(task, "type") == "chat"
        && text(&payload, "kind") == "chat"
        && !payload.prop("processId").truthy()
}

/// The record of a chat whose first turn waits in its queue (coc's
/// `queuedTaskToProcess` and `queue-enqueue.ts`).
fn new_record(chat: &str, task: &Js, default_provider: &str, now: i64) -> Js {
    let (payload, config) = (task.prop("payload"), task.prop("config"));
    let context = payload.prop("context");
    let prompt = text(&payload, "prompt");
    // The first of the two that is set.
    let either = |first: Js, second: Js| if first.is_nullish() { second } else { first };
    let mut metadata = Js::obj(vec![
        ("type", Js::str("chat")),
        ("queueTaskId", task.prop("id")),
        ("mode", Js::opt_str(chat_mode(&payload.prop("mode")))),
    ]);
    if is_true(&context, "browserMode") {
        metadata.set("browserMode", Js::Bool(true));
    }
    let (repo, workspace) = (text(task, "repoId"), text(&payload, "workspaceId"));
    let control = task.prop("botControl");
    if control.truthy() && !repo.is_empty() && workspace == repo {
        metadata.set("botControl", control);
    }
    let commit = context.prop("commitChat");
    if !commit.is_nullish() {
        let read = shared_runtime::call("readCommitChatContext", &json!([js_value(&commit)]));
        if let Some(commit) = read.ok().filter(|commit| !commit.is_null()) {
            metadata.set("commitChat", Js::from_value(&commit));
        }
    }
    let style = payload.prop("chatStyle");
    if let Js::Str(name) = &style {
        if is_style(&name.encode_utf16().collect::<Vec<_>>(), false) {
            metadata.set("chatStyle", style);
        }
    }
    let zone = payload.prop("timeZone");
    if zone.truthy() {
        metadata.set("timeZone", zone);
    }
    let named = either(payload.prop("provider"), Js::str(default_provider));
    let workspace = if workspace.is_empty() { repo } else { workspace };
    for (key, value) in [
        ("initialTurnPending", Js::Bool(true)),
        ("priority", task.prop("priority")),
        ("workspaceId", Js::str(workspace)),
        ("provider", named),
        ("model", either(config.prop("model"), payload.prop("model"))),
    ] {
        metadata.set(key, value);
    }
    if let Some(note) = object(&context, "noteChat") {
        for (key, from) in
            [("notePath", "notePath"), ("noteTitle", "noteTitle"), ("noteChatScope", "scope")]
        {
            metadata.set(key, note.prop(from));
        }
    }
    Js::obj(vec![
        ("id", Js::str(chat)),
        ("type", Js::str("chat")),
        ("status", Js::str("queued")),
        ("startTime", Js::Str(iso_from_millis(now))),
        ("workingDirectory", either(task.prop("folderPath"), payload.prop("workingDirectory"))),
        ("customTitle", payload.prop("customTitle")),
        ("promptPreview", Js::str(slice(prompt, PROMPT_PREVIEW))),
        ("lastMessagePreview", Js::opt_str(message_preview(prompt).as_deref())),
        ("fullPrompt", Js::str(prompt)),
        ("parentProcessId", context.prop("spawnedFromProcessId")),
        ("metadata", metadata),
    ])
}

/// The workspace and the note, or folder of notes, that `task`'s chat is for.
fn note_of(task: &Js) -> Option<(String, String)> {
    let payload = task.prop("payload");
    let context = payload.prop("context");
    let note = object(&context, "noteChat").filter(|_| text(task, "type") == "chat")?;
    let workspace = string(&payload, "workspaceId").filter(|id| !id.is_empty())?;
    let scope = text(note, "scope");
    if scope == "per-workspace" {
        return None;
    }
    let path = normalize_relative_note_path(text(note, "notePath"))?;
    let section = note_section_path(&path).filter(|_| scope == "per-section");
    let path = section.map(str::to_owned).unwrap_or(path);
    Some((workspace.to_owned(), path))
}

/// The project whose orchestrator the new chat of `task` is.
fn project_of(task: &Js) -> Option<String> {
    let payload = task.prop("payload");
    let asked = text(&payload, "kind") == "chat"
        && !payload.prop("processId").truthy()
        && is_true(&payload.prop("context"), "orchestrator");
    string(&payload, "workspaceId").filter(|id| asked && is_group_id(id)).map(str::to_owned)
}

mod restore;
#[cfg(test)]
mod tests;
