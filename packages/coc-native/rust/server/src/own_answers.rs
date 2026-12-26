//! The questions of this process that it answers itself when no Node server
//! runs (`without_node`): where the data and the repos are, what the settings
//! page needs to know, which connected account a repo uses, and what this server
//! is. Node's words for them are in
//! coc's `server/preferences/front-registration.ts`, `server/accounts/front-registration.ts`,
//! `server/rpc/work-item-front.ts`, `server/rpc/server-info-front.ts` and
//! `server/git/front-registration.ts`. The tools of a chat turn are in
//! [`crate::own_turn_tools`], what ends a chat's work in
//! [`crate::own_chat_ends`], what shortens its history in
//! [`crate::own_chat_histories`], the user's answers to posted questions in
//! [`crate::own_questions`], the other changes to a chat in
//! [`crate::own_chat_edits`], and the chat apps in [`crate::chat_apps`]. The
//! MCP servers and signing in to them are in [`crate::own_mcp_servers`].
//!
//! Some are API calls (`rpc::registered_repos`). Only the
//! form this process asks them in is answered: for the rest a client asks,
//! their service has handlers of its own.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::response::IntoResponse;
use bytes::Bytes;
use chrono::{SecondsFormat, Utc};
use coc_api::v1::{
    GetChatRequest, ListMessagesRequest, ListReposRequest, ListReposResponse, Repo,
    UpdateChatRequest,
};
use coc_base::logging::hostname;
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process::{count_processes, get_process_ids};
use coc_native_core::store::process_ops::get_process_head_json;
use futures_util::future::{BoxFuture, FutureExt};
use hyper::{Method, StatusCode};
use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};

use crate::agent_git::{account_context, github_repos, GitRoots};
use crate::agent_tools::Machines;
use crate::canvas_extensions::WipeHold;
use crate::chat_apps::ChatApps;
use crate::chat_database::ChatDatabase;
use crate::chat_runner::ChatTurns;
use crate::credentials::AccountScope;
use crate::own_browser::OwnBrowser;
use crate::own_canvases::OwnCanvases;
use crate::own_changes::OwnChanges;
use crate::own_chat_edits::ChatEdits;
use crate::own_chat_ends::{ChatEnds, Stopped};
use crate::own_chat_histories::ChatHistories;
use crate::own_comments;
use crate::own_dreams::OwnDreams;
use crate::own_mcp::{self, ChatTools};
use crate::own_mcp_servers::OwnMcpServers;
use crate::own_pages::{token_store, OwnPages};
use crate::own_peers::OwnPeers;
use crate::own_project_care::ProjectCare;
use crate::own_providers::OwnProviders;
use crate::own_questions::ChatQuestions;
use crate::own_queues::{OwnQueues, QueueOptions};
use crate::own_sandboxes::OwnSandboxes;
use crate::own_skills::OwnSkills;
use crate::own_turn_tools::OwnTurnTools;
use crate::phones::{Phones, Place};
use crate::restart_recovery::RestartRecovery;
use crate::rpc::Upstream;
use crate::running_work::{head, RunningWork};
use crate::services::chat_context::ChatContext;
use crate::services::chat_reads::blocking;
use crate::services::chat_service::{
    resolve_with, stored_ids, GET_CHAT, LIST_MESSAGES, UPDATE_CHAT,
};
use crate::services::project_service::{registered_repos, LIST_REPOS};
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::services::watch_chat::not_found;
use crate::services::{decode, Answer, Codec, Handler, Registry};
use crate::stores::Stores;
use crate::turn_after::known_provider;
use crate::turn_context::TurnPlaces;
use crate::turn_end::to_value;
use crate::turn_start::TurnStarts;
use crate::usage_limits::UsageLimits;
use crate::without_node::json_answer;

/// `API_VERSION` of coc-api's `src/api-version.ts`.
const API_VERSION: i32 = 55;

/// Notices for what only Node keeps in memory. Here it is read each time, or
/// kept by the part that sends the notice.
const IN_NODES_MEMORY: [&str; 6] = [
    "open-repos-changed",
    "remote-servers-listed",
    "mcp-config-changed",
    "agent-quota-read",
    "skills-changed",
    "repo-preferences-changed",
];

/// The time an answer gets to reach its caller before a restart.
const FLUSH: Duration = Duration::from_millis(200);

/// What this server is, fixed at its start.
pub struct OwnAnswers {
    pub(crate) stores: Stores,
    /// The API calls answered here.
    calls: Registry,
    /// The calls this process serves, known once it does.
    pub(crate) served: Arc<OnceLock<Registry>>,
    /// Where this process answers for the Node server, known once it does.
    pub(crate) here: OnceLock<Upstream>,
    pub(crate) data_dir: String,
    config_file: String,
    identity: String,
    host: String,
    started_at: String,
    started: Instant,
    /// This program's file.
    program: String,
    build: Build,
    git_roots: Option<GitRoots>,
    pub(crate) queues: Option<OwnQueues>,
    pub(crate) turn_tools: Arc<OwnTurnTools>,
    /// Usage, upkeep and notifications of the projects.
    pub(crate) care: ProjectCare,
    /// What Node knows of chats besides their records.
    chat_context: Option<ChatContext>,
    providers: Arc<OwnProviders>,
    /// What the pages' services ask.
    pages: Option<OwnPages>,
    mcp_servers: Option<OwnMcpServers>,
    skills: Option<OwnSkills>,
    sandboxes: Option<OwnSandboxes>,
    turns: Option<TurnStarts>,
    pub(crate) places: TurnPlaces,
    /// Held while [`Self::hear_of_clones`] works.
    clones_heard: tokio::sync::Mutex<()>,
    /// Keeps the canvases closed while an import deletes all data.
    importing: tokio::sync::Mutex<Option<WipeHold>>,
    recovery: Option<RestartRecovery>,
    limits: Option<UsageLimits>,
    pub(crate) ends: Option<ChatEnds>,
    edits: Option<ChatEdits>,
    /// Links to other CoC servers.
    peers: Option<OwnPeers>,
    chat_apps: ChatApps,
    histories: Option<ChatHistories>,
    questions: Option<ChatQuestions>,
    restart: Notify,
    /// For the pages' browsers and the server's own.
    pub(crate) browser: OwnBrowser,
    phones: Option<Phones>,
    pub(crate) canvases: Option<OwnCanvases>,
    dreams: Option<OwnDreams>,
    /// What the live pages hear.
    pub(crate) changes: Arc<OwnChanges>,
}

/// The `chat-act` that hands in the answers of a `messaging-answers`.
fn answer_act(body: &Value) -> Option<Value> {
    let given = to_value(&Js::parse(body["input"].as_str()?)?);
    Some(json!({
        "chatId": given["processId"], "act": "answer",
        "args": { "batch": given["batchId"], "answers": given["answers"] },
    }))
}

impl OwnAnswers {
    /// `dist` is the coc package's `dist`, which says which build it is;
    /// `queues` how the queues are kept.
    pub fn new(
        stores: Stores,
        served: Arc<OnceLock<Registry>>,
        (data_dir, config_file): (String, String),
        host: String,
        dist: &Path,
        queues: QueueOptions,
    ) -> Result<Self, String> {
        let changes = Arc::new(OwnChanges::new(data_dir.clone()));
        let identity = identity::get_or_create(&data_dir)?;
        let providers = Arc::new(OwnProviders::new(&stores, data_dir.clone(), dist));
        let sandboxes = OwnSandboxes::new(
            &stores,
            served.clone(),
            changes.clone(),
            (data_dir.clone(), identity.clone()),
        );
        let turn_tools = Arc::new(OwnTurnTools::new(
            stores.clone(),
            (data_dir.clone(), identity.clone()),
            changes.clone(),
            providers.clone(),
            served.clone(),
            sandboxes.clone(),
        ));
        let places = TurnPlaces::new(&stores, &data_dir, changes.clone());
        let queues = OwnQueues::new(&stores, &data_dir, queues);
        Ok(Self {
            started: Instant::now(),
            program: std::env::current_exe().unwrap_or_default().to_string_lossy().into_owned(),
            started_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            build: Build::read(dist)?,
            calls: calls(&stores),
            git_roots: (stores.chats.clone())
                .map(|chats| GitRoots::new(chats, data_dir.clone().into())),
            histories: ChatHistories::new(&stores, queues.clone(), providers.clone()),
            dreams: OwnDreams::new(
                &stores,
                queues.clone(),
                providers.clone(),
                changes.clone(),
                &data_dir,
            ),
            edits: ChatEdits::new(&stores, queues.clone(), providers.clone(), &data_dir),
            questions: ChatQuestions::new(&stores, queues.clone(), served.clone()),
            queues,
            care: ProjectCare::new(turn_tools.projects.clone()),
            chat_context: ChatContext::new(&stores),
            skills: (stores.chats.clone())
                .map(|chats| OwnSkills::new(chats, &data_dir, &config_file, dist, &places.plugins)),
            sandboxes,
            turns: TurnStarts::new(&stores, &data_dir, places.clone(), providers.clone()),
            places,
            clones_heard: Default::default(),
            importing: Default::default(),
            here: OnceLock::new(),
            recovery: RestartRecovery::new(&stores, &data_dir),
            limits: UsageLimits::new(&stores, providers.clone(), &data_dir),
            ends: ChatEnds::new(&stores),
            peers: OwnPeers::new(&stores, &data_dir, &identity, changes.clone()),
            browser: OwnBrowser::new(&stores, changes.clone(), data_dir.clone()),
            phones: Phones::of(&stores),
            canvases: OwnCanvases::new(
                &stores,
                providers.clone(),
                turn_tools.clone(),
                data_dir.clone(),
                dist,
            ),
            mcp_servers: OwnMcpServers::new(&stores, providers.clone(), served.clone(), &data_dir),
            pages: OwnPages::new(&stores, (data_dir.clone(), config_file.clone()), dist),
            chat_apps: ChatApps::new(&stores),
            turn_tools,
            providers,
            identity,
            restart: Notify::new(),
            stores,
            served,
            changes,
            data_dir,
            config_file,
            host,
        })
    }

    /// Bring back what the last run left. The queues start nothing before
    /// [`Self::begin`].
    pub fn restore(&self) -> Result<(), String> {
        let mut continued = Default::default();
        if let Some(queues) = &self.queues {
            queues.restore()?;
            continued = queues.continued(false);
        }
        self.recovery.as_ref().map_or(Ok(()), |recovery| recovery.settle(&continued))
    }

    /// Open the links to other CoC servers; they dial once [`Self::begin`].
    pub async fn open_links(&self) -> Result<(), String> {
        match &self.peers {
            Some(peers) => peers.open().await,
            None => Ok(()),
        }
    }

    /// Open the ways in for phones to this server, which listens on `port`.
    pub async fn open_phones(&self, port: u16) -> Result<(), String> {
        let Some(phones) = &self.phones else { return Ok(()) };
        phones
            .open(Place {
                data_dir: self.data_dir.clone().into(),
                host: self.host.clone(),
                port,
                identity: self.identity.clone(),
            })
            .await
    }

    /// Get what is JavaScript going, which `node` runs: the chats' canvas
    /// extensions, the agents' tool scripts, and some language servers once a page needs them.
    /// In a server `archive` the scripts have `script_engine` instead.
    pub async fn start_extensions(&self, node: &OsStr, archive: bool) {
        self.turn_tools.runs_with((!archive).then_some(node));
        if let Some(pages) = &self.pages {
            pages.runs_with(node);
        }
        if let Some(canvases) = &self.canvases {
            canvases.start(node).await;
        }
    }

    /// Go on with what was brought back, now that this server is ready.
    pub async fn begin(self: &Arc<Self>) {
        let (clones, this) = (self.places.clones.clone(), Arc::downgrade(self));
        tokio::spawn(async move {
            loop {
                clones.registered().await;
                let Some(this) = this.upgrade() else { return };
                this.hear_of_clones().await;
            }
        });
        if let Some(peers) = &self.peers {
            peers.start();
        }
        if let Some(sandboxes) = &self.sandboxes {
            sandboxes.follow_changes();
        }
        if let Some(messaging) = &self.stores.messaging {
            if let Err(error) = messaging.restore().await {
                eprintln!("[coc-server] the chat apps do not go on: {error}");
            }
        }
        self.chat_apps.connect();
        if let Some(histories) = self.histories.clone() {
            let changes = self.changes.clone();
            tokio::spawn(histories.watch(move |chat| {
                changes.tell("chat-changed", &json!({ "chatId": chat, "change": "updated" }));
            }));
        }
        if let Some(queues) = &self.queues {
            let (mut repos, changes) = (queues.tasks().changed_repos(), self.changes.clone());
            tokio::spawn(async move {
                while let Some(repo) = repos.recv().await {
                    changes.tell("queue-changed", &json!({ "repoId": repo }));
                }
            });
            if let Err(error) = self.hold_paused(queues).await {
                eprintln!("[Queue] cannot hold the queues of paused projects: {error}");
            }
            if let Err(error) = queues.begin().await {
                eprintln!("[Queue] the queues of the last run do not start: {error}");
            }
            if let Some(recovery) = &self.recovery {
                if let Err(error) = recovery.hand_over_answers(queues).await {
                    eprintln!("[coc-server] cannot hand chats the answers they got: {error}");
                }
            }
        }
        if let Some(recovery) = &self.recovery {
            recovery.resume().await;
        }
        if let (Some(limits), Some(queues)) = (self.limits.clone(), self.queues.clone()) {
            tokio::spawn(limits.watch(queues));
        }
    }

    /// Tell the chat apps where the data is. The handlers must not run yet.
    pub fn open_chat_apps(&self) {
        self.chat_apps.open();
    }

    /// Write down the runs that ending now cuts off (`own_stop`).
    fn note_cut_off(&self, reason: &str) {
        let Some(queues) = &self.queues else { return };
        match queues.note_cut_off(&self.data_dir, reason) {
            Ok(0) => {}
            Ok(runs) => eprintln!("[coc-server] {runs} task(s) are running"),
            Err(error) => eprintln!("[coc-server] {error}"),
        }
    }

    /// Get ready to stop, which takes up to `limit`.
    pub async fn stop(self: Arc<Self>, limit: Option<Duration>) {
        // First, so that no secret card waits through the drain.
        self.turn_tools.stopping().await;
        self.note_cut_off("shutdown");
        let (Some(queues), Some(limit)) = (&self.queues, limit) else { return };
        if !queues.drain(limit).await {
            eprintln!("[coc-server] stopping with tasks still running");
            // Some may have started since.
            self.note_cut_off("shutdown");
        }
    }

    /// Done once a restart was asked for, whose answer is on its way.
    pub async fn restart_asked(&self) {
        self.restart.notified().await;
        tokio::time::sleep(FLUSH).await;
    }

    /// The answer to the query `name`; `None` for one that only Node knows.
    pub async fn answer(&self, name: &str, body: &Value) -> Option<Result<Value, String>> {
        Some(match name {
            "data-dir" => Ok(json!({ "dataDir": self.data_dir })),
            "peer-event" => Ok(self.peers.as_ref()?.event(body).await),
            "project-reply-send" => self.peers.as_ref()?.reply(body).await,
            "restart" => {
                self.note_cut_off("restart");
                self.restart.notify_one();
                Ok(json!({}))
            }
            "settings-context" => self.settings(body["repoId"].as_str().unwrap_or_default()).await,
            "server-info" => self.server(body).await,
            "project-rules" => {
                let features = self.stores.settings.as_ref()?.snapshot()?.config.prop("features");
                let servers = self.stores.remote_servers.as_ref().map(|servers| servers.list());
                let ids = servers.unwrap_or_default().into_iter();
                Ok(json!({
                    "exclusiveWriter": features.prop("repoGroupExclusiveWriter") == Js::Bool(true),
                    "serverIds": ids.map(|server| server.prop("id").js_string()).collect::<Vec<_>>(),
                }))
            }
            "project-clones" => {
                Ok(json!({ "hostname": hostname(), "clones": self.places.clones.states() }))
            }
            "project-clone" => {
                let (project, item) = (body["projectId"].as_str()?, body["itemId"].as_str()?);
                self.places.clones.start(project, item).await.map(|()| json!({}))
            }
            "chat-context" => self.chat_context.as_ref()?.answer(body).await,
            "chat-pull-request-states" => {
                let ids = body["chatIds"].as_array()?.iter().filter_map(Value::as_str);
                Ok(self.chat_context.as_ref()?.pull_request_states(ids).await)
            }
            "project-usage-threads" | "thread-archive-settings" | "active-chats" => {
                return self.care.answer(name, body).await;
            }
            "pr-watch-settled" => {
                let trigger = Js::parse(body["trigger"].as_str()?)?;
                let settled = Js::parse(body["settled"].as_str()?)?;
                let chat = trigger.prop("action").prop("processId").js_string();
                let (status, number) = (settled.prop("status"), settled.prop("prNumber"));
                let timers = self.stores.chat_timers.as_ref()?;
                let (status, number) = (status.js_string(), number.js_string());
                timers.pull_request_settled(chat, status, number).await.map(|()| json!({}))
            }
            "schedule-ralph" => return self.schedule_ralph(body).await,
            "auto-pull-repos" => self.repos(Vec::new()).await.map(|repos| {
                let repo = |repo: &Repo| json!({ "id": repo.id, "rootPath": repo.root_path });
                let repos: Vec<Value> = repos.iter().map(repo).collect();
                json!({ "dataDir": self.data_dir, "repos": repos })
            }),
            "account-context" => self.account(body["root"].as_str().unwrap_or_default()).await,
            "github-token-store" => token_store(&self.data_dir).map(|scope| json!(scope)),
            "github-repos" => {
                let host = body["host"].as_str().unwrap_or_default().to_owned();
                self.read(move |database| github_repos(database, &host)).await.map(|all| json!(all))
            }
            "browser-chat" => {
                let repo = body["workspaceId"].as_str().unwrap_or_default().to_owned();
                let root = match self.repos(vec![repo]).await {
                    Ok(mut repos) => repos.pop().map(|repo| repo.root_path),
                    Err(error) => return Some(Err(error)),
                };
                self.browser.chat(body, root).await
            }
            "canvas-extension-folders" => self.canvases.as_ref()?.folders(body).await,
            "turn-tools" => self.turn_tools.open(body).await,
            "turn-approval" => Ok(self.turn_tools.approve_command(body).await),
            "agent-tool-approval" => Ok(self.turn_tools.approve_tool(body).await),
            "agent-tool-op" => {
                let cancel = |id, workspace| self.cancel_chat(id, workspace).boxed();
                Ok(self.turn_tools.operation(body, &cancel).await)
            }
            "chat-act" => return self.act(body).await,
            // The queue's own signal has ended the work around the turn too.
            "queue-stop-work" => Ok(json!({})),
            "dreams-enabled" | "dreams-idle" | "dreams-enqueue" | "queue-new-dream"
            | "dream-run-changed" => {
                return self.dreams.as_ref()?.answer(name, body).await;
            }
            "repo-directory" => Ok(self.turn_tools.directory().await),
            "kusto-settings" => self.turn_tools.kusto_settings(),
            "kusto-run" => self.turn_tools.kusto_run(body).await,
            "terminal-launch" => self.default_agent().await,
            "prompt-completion" => self.providers.completes_prompts(body["launch"] == true),
            "comments-ask-ai" => {
                let (transforms, here) = (self.stores.transforms.as_ref()?, self.here.get()?);
                Ok(own_comments::ask_ai(transforms, here, body["prompt"].as_str()?).await)
            }
            "comments-resolve-chat" => {
                let added = self.queue("queue-add", &own_comments::resolve_task(body)?).await?;
                Ok(own_comments::resolve_started(added))
            }
            "page-comments-send" => own_comments::send_page(self.served.get(), body).await,
            "turn-model" => Ok(self.providers.turn_model(body).await),
            "copilot-transform" => self.providers.copilot_transform(body),
            "agent-launch" => Ok(self.providers.agent_launch(body)),
            "claude-cli" => Ok(self.providers.claude_cli()),
            "wsl-agent" => Ok(self.providers.wsl_agent(body).await),
            "message-prepare" => {
                let repo = body["workspaceId"].as_str().unwrap_or_default();
                Ok(self.places.folders.before_message(repo).await)
            }
            "queue-workspace" => {
                let repo = body["workspaceId"].as_str().unwrap_or_default();
                Ok(self.places.folders.before_queueing(repo).await)
            }
            // What a message to a chat of the repo gets when it doesn't say.
            "message-settings" => {
                let repo = body["workspaceId"].as_str()?;
                let features = self.stores.settings.as_ref()?.snapshot()?.config.prop("features");
                let style = features.prop("defaultChatStyle");
                self.queues.as_ref()?.allows_browser(repo).map(|browser| {
                    let style =
                        if style.truthy() { style.js_string() } else { "default".to_owned() };
                    json!({ "chatStyle": style, "browser": browser })
                })
            }
            "agent-providers" => self.providers.all(&self.config_file, body["checkSdk"] == true),
            "provider-install" => {
                Ok(self.providers.install_plan(body["provider"].as_str().unwrap_or_default()))
            }
            "queue-provider" => {
                self.providers.unavailable(body["provider"].as_str().unwrap_or_default())
            }
            "skill-context" => {
                let config = self.stores.settings.as_ref()?.snapshot()?.config;
                let plugins = config.prop("plugins").prop("enabled") == Js::Bool(true);
                return self.skills.as_ref()?.answer(body, plugins).await.transpose();
            }
            "chat-timers-on" => {
                let config = self.stores.settings.as_ref()?.snapshot()?.config;
                Ok(json!(config.prop("cron").prop("enabled") == Js::Bool(true)))
            }
            "import-begin" => self.import_begins().await,
            "import-wiped" => {
                self.importing.lock().await.take();
                self.hear(name, body).await;
                Ok(json!({}))
            }
            "import-end" => self.import_ends(body).await,
            "wipe-end" => {
                // A task that ends after its chat is gone is not stored again.
                let emptied = match &self.queues {
                    Some(queues) if body["wiped"] == true => queues.empty().await,
                    _ => Ok(()),
                };
                self.hear(name, body).await;
                emptied.map(|()| json!({}))
            }
            "turn-context" => {
                let answer = self.turns.as_ref()?.answer(name, body).await?.transpose();
                self.turn_prepared(body).await;
                return answer;
            }
            "turn-event" | "turn-ended" => {
                return self.turns.as_ref()?.answer(name, body).await?.transpose();
            }
            // `true` when the chat took them.
            "messaging-answers" => {
                let act = answer_act(body)?;
                self.act(&act).await?.map(|answer| json!(answer.get("done").is_some()))
            }
            "messaging-compact" => {
                let compacted = self.histories.as_ref()?.compact_for_app(body).await?;
                self.work_changed(body["chatId"].as_str()?).await;
                compacted
            }
            _ if name.starts_with("ralph-") => return self.ralph(name, body).await,
            _ if name.starts_with("project-") => return self.project(name, body).await,
            "sandbox-thread-extras" => {
                let config = self.stores.settings.as_ref()?.snapshot()?.config;
                let project = body["projectId"].as_str()?;
                Ok(self.skills.as_ref()?.thread_extras(project, &config).await)
            }
            _ if name.starts_with("sandbox-") => {
                let stop = |chat| self.stop_chat(chat);
                if name == "sandbox-threads-listed" {
                    self.care.listed(body);
                }
                return self.sandboxes.as_ref()?.answer(name, body, &stop).await;
            }
            _ if name.starts_with("mcp-s") => {
                return self.mcp_servers.as_ref()?.answer(name, body).await;
            }
            _ => {
                if let Some(pages) = &self.pages {
                    if let Some(answer) = pages.answer(name, body).await {
                        return Some(answer);
                    }
                }
                return self.queue(name, body).await;
            }
        })
    }

    /// What follows when repos of a project were cloned and registered.
    async fn hear_of_clones(&self) {
        // A turn waits until this is done, whoever does it.
        let _held = self.clones_heard.lock().await;
        if self.places.clones.took_new() {
            self.hear("repo-changed", &json!({})).await;
        }
    }

    /// Before an import deletes all data: close the canvases and empty the
    /// queues, whose changes are stored by then.
    async fn import_begins(&self) -> Result<Value, String> {
        let closed = match &self.stores.canvas_extensions {
            Some(canvases) => Some(canvases.hold_for_wipe().await?),
            None => None,
        };
        if let Some(queues) = &self.queues {
            queues.reset().await?;
        }
        *self.importing.lock().await = closed;
        Ok(json!({}))
    }

    /// The data is back, or the import failed; `queueError` says why the queues
    /// could not be read again.
    async fn import_ends(&self, body: &Value) -> Result<Value, String> {
        self.importing.lock().await.take();
        let read = match &self.queues {
            Some(queues) if body["mode"] == "replace" => queues.read_again().await,
            _ => Ok(()),
        };
        let ids = |key: &str| {
            let ids = body[key].as_array().into_iter().flatten();
            ids.filter_map(|id| id.as_str().map(str::to_owned)).collect::<Vec<_>>()
        };
        for repo in ids("repoIds") {
            let saved = json!({ "workspaceId": repo, "sync": "changed" });
            self.hear("repo-settings-saved", &saved).await;
        }
        self.hear("import-end", body).await;
        // A repo that was there before may have other schedules now.
        if let Some(runs) = &self.stores.schedule_runs {
            runs.read_all().await;
        }
        Ok(json!({ "queueError": read.err() }))
    }

    /// What follows from the answer to `turn-context`.
    async fn turn_prepared(&self, body: &Value) {
        self.hear_of_clones().await;
        let turns = self.ends.as_ref().and_then(|ends| ends.turns.get()).cloned();
        let (left, chat) = (body["left"].as_str(), body["chatId"].as_str());
        if let (Some(turns), Some(left), Some(chat)) = (turns, left, chat) {
            // The agent it ran on until now would stay up for good.
            let (left, chat) = (left.to_owned(), chat.to_owned());
            tokio::spawn(async move { turns.leave(&left, &chat).await });
        }
    }

    /// `chat-act`: what the person does to a chat.
    async fn act(&self, body: &Value) -> Option<Result<Value, String>> {
        let settled = self.turn_tools.answer_card(body).await;
        if settled.is_some() {
            return settled;
        }
        let chat = body["chatId"].as_str().unwrap_or_default();
        if let Some((answer, open)) = self.questions.as_ref()?.act(body).await {
            if let Some(open) = open {
                self.turn_tools.cards.show_open(chat, &open);
                self.work_changed(chat).await;
            }
            return Some(answer);
        }
        if let Some(answer) = self.recovery.as_ref()?.act(body).await {
            return Some(answer);
        }
        if let Some(answer) = self.limits.as_ref()?.act(body).await {
            return Some(answer);
        }
        let answer = match self.edits.as_ref()?.act(body).await {
            Some(answer) => {
                // The copy that was made.
                let copies = matches!(body["act"].as_str(), Some("fork" | "move"));
                let copy = answer.as_ref().ok().and_then(|answer| answer["done"].as_str());
                if let Some(copy) = copy.filter(|_| copies) {
                    self.changes.tell("chat-changed", &json!({ "chatId": copy }));
                }
                answer
            }
            None => match self.histories.as_ref()?.act(body).await {
                Some(answer) => answer,
                None => self.ends.as_ref()?.act(body).await?,
            },
        };
        self.work_changed(chat).await;
        Some(answer)
    }

    /// Stop `chat` as its Stop button does.
    pub(crate) fn stop_chat(&self, chat: String) -> BoxFuture<'_, Result<(), String>> {
        async move {
            let ends = self.ends.as_ref().ok_or("the queues are not this server's")?;
            let stopped = ends.stop(&chat).await;
            self.work_changed(&chat).await;
            match stopped? {
                Stopped::Refused { message, .. } => Err(message),
                Stopped::Done(_) | Stopped::Idle(_) => Ok(()),
            }
        }
        .boxed()
    }

    /// `chats.cancel` of an agent's tool (coc's `cancelConversation`): how the
    /// chat is now, or the `code` and message of what was in the way.
    async fn cancel_chat(&self, id: String, workspace: Option<String>) -> Result<Js, String> {
        let ends = self.ends.as_ref().ok_or("the queues are not this server's")?;
        let failed = |code: &str, message: &str| {
            Js::from_value(&json!({ "failed": { "message": message, "code": code } }))
        };
        let asked = id.clone();
        let mut found = self
            .read(move |database| head(database, &asked).map_err(|error| error.to_string()))
            .await?;
        // A chat has the id of its first task, and may go by that.
        let mut chat = id;
        if found.is_none() {
            chat = match chat.strip_prefix(QUEUE_PREFIX) {
                Some(task) => task.to_owned(),
                None => format!("{QUEUE_PREFIX}{chat}"),
            };
            let asked = chat.clone();
            found = self
                .read(move |database| head(database, &asked).map_err(|error| error.to_string()))
                .await?;
        }
        let Some(found) = found else { return Ok(failed("NOT_FOUND", "Conversation not found")) };
        let owner = found.prop("metadata").prop("workspaceId");
        if workspace.is_some_and(|asked| owner != Js::Str(asked)) {
            return Ok(failed("NOT_FOUND", "Conversation not found"));
        }
        let stopped = ends.stop(&chat).await;
        self.work_changed(&chat).await;
        let (cancelled, more) = match stopped? {
            Stopped::Done(more) => (true, more),
            Stopped::Idle(_) => (false, json!({})),
            Stopped::Refused { code, message, .. } => return Ok(failed(code, &message)),
        };
        let asked = chat.clone();
        let now = self
            .read(move |database| head(database, &asked).map_err(|error| error.to_string()))
            .await?;
        let mut done = vec![
            ("processId", Js::Str(chat)),
            ("workspaceId", owner),
            ("cancelled", Js::Bool(cancelled)),
            ("status", now.map_or(Js::Undef, |chat| chat.prop("status"))),
        ];
        for key in ["backgroundTasksStopped", "restoredMessages"] {
            if let Some(value) = more.get(key) {
                done.push((key, Js::from_value(value)));
            }
        }
        Ok(Js::obj(done))
    }

    /// The pages see that `chat` changed; empty for none.
    async fn work_changed(&self, chat: &str) {
        if !chat.is_empty() {
            self.hear("chat-changed", &json!({ "chatId": chat, "change": "updated" })).await;
        }
    }

    /// `turns` are the ones that run in this process.
    pub fn runs_turns(&self, turns: &ChatTurns) {
        if let Some(ends) = &self.ends {
            let _ = ends.turns.set(turns.clone());
        }
        if let Some(histories) = &self.histories {
            histories.runs_turns(turns);
        }
    }

    /// The lines of the stream `run-task`: a task that its queue started runs
    /// to its end.
    pub fn run_task(self: &Arc<Self>, body: Value) -> Option<mpsc::UnboundedReceiver<Value>> {
        let turns = self.turns.clone()?;
        let (to, lines) = mpsc::unbounded_channel();
        let answers = Arc::clone(self);
        tokio::spawn(async move {
            let changed = |chat: &str| {
                answers.changes.tell("chat-changed", &json!({ "chatId": chat }));
            };
            let mut compaction = None;
            let mut _session = None;
            if let Some(histories) = &answers.histories {
                _session = histories.hold_session(&body).await;
                compaction = histories.run(&body).await;
            }
            match compaction {
                Some((chat, end)) => {
                    changed(&chat);
                    let _ = to.send(end);
                }
                None => turns.run(&body, to, changed).await,
            }
        });
        Some(lines)
    }

    /// The answer to a query about the task queues, which the pages hear of
    /// when it changed one.
    async fn queue(&self, name: &str, body: &Value) -> Option<Result<Value, String>> {
        let mut answer = self.queues.as_ref()?.answer(name, body).await?.transpose()?;
        if let Ok(answer) = &mut answer {
            if name == "queue-new-chat" && body["models"] == true {
                answer["models"] = self.new_chat_models(answer, body).await;
            }
            if name == "queue-add" || name == "schedule-task" {
                if let Some(id) = answer["id"].as_str() {
                    let chat = json!({ "chatId": format!("{QUEUE_PREFIX}{id}") });
                    self.changes.tell("chat-changed", &chat);
                }
            }
        }
        Some(answer)
    }

    /// `terminal-launch`: the agent of a new terminal, and this process's folder.
    async fn default_agent(&self) -> Result<Value, String> {
        let config = self.stores.settings.as_ref().and_then(|live| live.snapshot());
        let mut config = config.ok_or("the settings are not open here")?.config;
        if config.prop("features").prop("autoAgentProviderRouting") == Js::Bool(true) {
            match self.providers.pick().await {
                Ok(picked) => config.set("defaultProvider", Js::from_value(&picked["provider"])),
                Err(error) => return Ok(json!({ "error": error })),
            }
        }
        let provider = known_provider(&config.prop("defaultProvider")).unwrap_or("copilot");
        let folder = std::env::current_dir().map_err(|error| error.to_string())?;
        Ok(json!({ "known": { "provider": provider, "folder": folder } }))
    }

    /// The models of a new chat's provider, or null when they aren't known or
    /// the provider is picked later: then the turn finds out what it has.
    async fn new_chat_models(&self, settings: &Value, body: &Value) -> Value {
        let named = body["provider"].as_str().is_some_and(|provider| !provider.is_empty());
        if body["starts"] == true && !named && settings["autoRouting"] == true {
            return Value::Null;
        }
        let provider = settings["defaultProvider"].as_str().unwrap_or_default();
        match self.providers.models(provider).await {
            Ok(models) if !models.is_empty() => models.iter().map(to_value).collect(),
            _ => Value::Null,
        }
    }

    /// Hear the event `name`; false when only Node can do all it asks for.
    pub async fn hear(&self, name: &str, body: &Value) -> bool {
        if let ("peer-given-up", Some(peers)) = (name, &self.peers) {
            peers.given_up(body).await;
            return true;
        }
        if IN_NODES_MEMORY.contains(&name) || self.care.hear(name, body) {
            return true;
        }
        if name == "provider-install" {
            self.providers.installs(body);
            return true;
        }
        // The status line of the chat is written and the commands counted here.
        if name == "background-commands" {
            return true;
        }
        if name == "turn-tools-ended" {
            self.turn_tools.ended(body).await;
            return true;
        }
        if let ("message-delivered", Some(chat)) = (name, body["chatId"].as_str()) {
            self.message_delivered(chat, body["events"].as_str().unwrap_or_default());
            return true;
        }
        if let ("chat-deleted", Some(chat)) = (name, body["chat"].as_str()) {
            self.browser.deleted(chat).await;
        }
        self.end_warm(name, body).await;
        if let Some(canvases) = &self.canvases {
            canvases.hear(name, body);
        }
        if let ("repo-settings-saved", Some(repo)) = (name, body["workspaceId"].as_str()) {
            if let Some(notes) = &self.stores.notes_sync {
                notes.changed(repo, body["sync"] == "changed").await;
            }
            if let Some(auto_pull) = &self.stores.auto_pull {
                if let Err(error) = auto_pull.changed(repo).await {
                    eprintln!("[coc-server] automatic pulls of {repo}: {}", error.message);
                }
            }
            return true;
        }
        let accounts = name == "accounts-changed";
        let folders = ["repo-changed", "project-changed", "import-end", "wipe-end"].contains(&name);
        if accounts || folders {
            self.refresh_git_roots().await;
        }
        if folders {
            self.watch_folders().await;
        }
        if let Some(repo) = body["repoId"].as_str() {
            self.repo_changed(name, repo, &body["action"]).await;
        }
        if name == "project-changed" {
            self.move_chats(body).await;
        }
        if let ("chat-changed", "renamed", Some(chat), Some(queues)) = (
            name,
            body["change"].as_str().unwrap_or_default(),
            body["chatId"].as_str(),
            &self.queues,
        ) {
            if let Err(error) = queues.renamed(chat).await {
                eprintln!("[Queue] could not rename the task of a chat: {error}");
            }
        }
        if let ("chat-changed", Some(chat)) = (name, body["chatId"].as_str()) {
            if let Some(recovery) = &self.recovery {
                recovery.changed(chat).await;
            }
            if let Some(limits) = &self.limits {
                limits.changed(chat).await;
            }
        }
        let told = self.changes.tell(name, body);
        let canvas = name == "canvas-extension-saved" && self.canvases.is_some();
        accounts || canvas || told
    }

    /// End what the providers keep ready for chats that are deleted, or for a
    /// project's chat that is archived. Ending
    /// them can take a while, so nobody waits for it.
    async fn end_warm(&self, name: &str, body: &Value) {
        let Some(turns) = self.ends.as_ref().and_then(|ends| ends.turns.get().cloned()) else {
            return;
        };
        let json = |key: &str| {
            serde_json::from_str::<Value>(body[key].as_str().unwrap_or_default())
                .unwrap_or_default()
        };
        let chats: Vec<String> = match name {
            "chat-deleted" => json("chat")["id"].as_str().map(str::to_owned).into_iter().collect(),
            "chats-deleted" => serde_json::from_value(json("ids")).unwrap_or_default(),
            "chat-changed" => {
                let chat = body["chatId"].as_str().unwrap_or_default().to_owned();
                let id = chat.clone();
                let archived = self.read(move |database| {
                    let head = get_process_head_json(database, &id, true);
                    let head = head.map_err(|error| error.to_string())?;
                    Ok(head.and_then(|head| Js::parse(&head)).is_some_and(|head| {
                        head.prop("archived").truthy()
                            && head.prop("metadata").prop("orchestrator") == Js::Bool(true)
                    }))
                });
                match archived.await {
                    Ok(true) => vec![chat],
                    Ok(false) => return,
                    Err(error) => {
                        eprintln!("[chats] cannot read a changed chat: {error}");
                        return;
                    }
                }
            }
            _ => return,
        };
        tokio::spawn(async move {
            for chat in chats {
                turns.close(&chat).await;
            }
        });
    }

    /// A repo's Git, its fields (`action`) or its place in the list changed.
    async fn repo_changed(&self, name: &str, repo: &str, action: &Value) {
        let updated = name == "repo-changed" && action == "updated";
        if let (true, Some(status)) = (updated || name == "git-changed", &self.stores.git_status) {
            status.invalidate(repo);
        }
        let removed = name == "repo-changed" && action == "removed";
        if let (true, Some(servers)) = (removed, &self.stores.language_servers) {
            if let Err(error) = servers.dispose_workspace(repo).await {
                eprintln!("[coc-server] could not end a removed repo's language servers: {error}");
            }
        }
    }

    /// Whoever has `chat` open hears of a message: coc's
    /// `emitDeliveryEvents`.
    fn message_delivered(&self, chat: &str, events: &str) {
        let turns = self.stores.chats.as_ref().map(|chats| chats.live_turns());
        let running = turns.is_some_and(|turns| turns.get(chat).is_some());
        let Some(Js::Arr(events)) = Js::parse(events) else { return };
        for event in events {
            let kind = ("type", event.prop("kind"));
            let event = Js::obj(vec![kind]).spread(
                event.spread_entries().iter().map(|(key, value)| (&**key, value.clone())).collect(),
            );
            if let Some(canvases) = self.canvases.as_ref().filter(|_| !running) {
                canvases.said(chat, event.clone());
            }
            if let Some(turns) = turns {
                turns.tell(chat, event);
            }
        }
    }

    /// Watch the notes and tasks of the repos there are now.
    pub async fn watch_folders(&self) {
        if let Some(runs) = &self.stores.schedule_runs {
            if let Err(error) = runs.follow_registered().await {
                eprintln!("[Schedule] cannot list the repos: {error}");
            }
        }
        if self.stores.chats.is_some() {
            let ids = async {
                let repos = self.repos(Vec::new()).await?;
                Ok::<_, String>(repos.into_iter().map(|repo| repo.id).collect())
            };
            self.changes.watch(ids).await;
        }
    }

    /// A project came, changed or went: the chats of its repos move into it or
    /// back, and no agent waits for those of a project that is gone.
    async fn move_chats(&self, body: &Value) {
        let project = body["projectId"].as_str().unwrap_or_default().to_owned();
        let turns = self.ends.as_ref().and_then(|ends| ends.turns.get().cloned());
        if let (Some(turns), true) = (turns, body["action"] == "removed") {
            let filter = ProcessFilter { workspace_id: Some(project), ..Default::default() };
            let chats = self.read(move |database| {
                get_process_ids(database, &filter).map_err(|error| error.to_string())
            });
            match chats.await {
                Ok(chats) => {
                    for chat in chats {
                        turns.close(&chat).await;
                    }
                }
                Err(error) => {
                    eprintln!("[Projects] cannot end what a project's chats kept: {error}")
                }
            }
        }
        let Some(projects) = self.stores.projects.clone() else { return };
        let changes = self.changes.clone();
        // It can take long, and whoever changed the project waits.
        tokio::spawn(async move {
            match projects.reconcile_chats().await {
                Ok((0, 0)) => {}
                Ok(_) => _ = changes.tell("chat-list-changed", &Value::Null),
                Err(_) => eprintln!("[Projects] chats could not be moved into their projects"),
            }
        });
    }

    /// Tell Git's credential helper which repo each folder is.
    pub async fn refresh_git_roots(&self) {
        if let Some(roots) = &self.git_roots {
            roots.refresh().await;
        }
    }

    /// Which connected account the folder `root` uses.
    async fn account(&self, root: &str) -> Result<Value, String> {
        let (data_dir, root) = (PathBuf::from(&self.data_dir), root.to_owned());
        let of = data_dir.clone();
        let context = self.read(move |database| account_context(database, &of, &root)).await?;
        Ok(json!(AccountScope { data_dir, token_store: token_store(&self.data_dir)?, context }))
    }

    /// `work` on the chat database, away from the runtime's threads.
    async fn read<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let database = self.stores.chats.as_ref().and_then(ChatDatabase::get);
        let database = database.ok_or("the repos are in the chat database")?;
        tokio::task::spawn_blocking(move || work(&database))
            .await
            .map_err(|error| error.to_string())?
    }

    /// Serve `/mcp`; `forced` as in [`own_mcp::serve`].
    pub fn serve_mcp(&self, registry: &mut Registry, forced: bool) {
        let machines = Machines {
            servers: self.stores.remote_servers.clone(),
            peers: self.stores.peer_channel.clone(),
            ..Default::default()
        };
        let tools = ChatTools {
            served: self.served.clone(),
            agent_tools: self.stores.agent_tools.clone(),
            remotes: machines.remotes(),
            projects: Some(self.turn_tools.projects.clone()),
        };
        own_mcp::serve(registry, tools, self.stores.settings.clone(), forced);
    }

    /// Serve `/api/health` (coc's `builtinRoutes` in `server/router.ts`).
    pub fn serve_health(self: &Arc<Self>, registry: &mut Registry) {
        async fn health(State(answers): State<Arc<OwnAnswers>>) -> impl IntoResponse {
            let (status, body) = match answers.health().await {
                Ok(health) => (StatusCode::OK, health),
                Err(error) => {
                    eprintln!("[coc-server] answering /api/health failed: {error}");
                    (StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": error }))
                }
            };
            json_answer(status, body.to_string())
        }
        registry.serve(Method::GET, "/api/health", health, Arc::clone(self));
    }

    async fn health(&self) -> Result<Value, String> {
        let count = |database: &_| count_processes(database, &ProcessFilter::default());
        let chats = match &self.stores.chats {
            Some(chats) => Some(chats.transaction(count).await?),
            None => None,
        };
        // What was a file to load for Node is part of this program.
        let here = json!({ "loaded": true, "binaryPath": self.program });
        Ok(json!({
            "status": "ok",
            "serverIdentity": self.identity,
            "followUpModeBoundary": true,
            "uptime": self.started.elapsed().as_secs_f64(),
            "processCount": chats,
            "nativeFileIndex": here,
            "nativeNotesIndex": here,
            "nativeContentSearch": here,
            "nativeGit": here,
            "dashboardBuild": self.dashboard_build().await?,
        }))
    }

    async fn dashboard_build(&self) -> Result<String, String> {
        match &self.stores.web_pages {
            Some(pages) => pages.build_id().await,
            None => Ok(String::new()),
        }
    }

    /// The handler of the API call `method`, when it is answered here.
    pub fn call(&self, method: &str) -> Option<Handler> {
        self.calls.handler(method)
    }

    /// The answer to a call that its service left to Node because the chat it
    /// is about is not stored: Node would look in its queue. `None` for another
    /// call, or a chat that is there.
    pub async fn no_such_chat(&self, method: &str, codec: Codec, body: Bytes) -> Option<Answer> {
        let (id, workspace) = match method {
            GET_CHAT => {
                let asked: GetChatRequest = decode(codec, body).ok()?;
                (asked.id, asked.workspace_id)
            }
            LIST_MESSAGES => {
                let asked: ListMessagesRequest = decode(codec, body).ok()?;
                (asked.chat_id, asked.workspace_id)
            }
            UPDATE_CHAT => {
                let asked: UpdateChatRequest = decode(codec, body).ok()?;
                (asked.chat?.id, String::new())
            }
            _ => return None,
        };
        let queued = |id| self.queues.as_ref().is_some_and(|queues| queues.has_task(id));
        if stored_ids(&id).any(queued) {
            return None;
        }
        let (database, asked) = (self.stores.chats.as_ref()?.get()?, id.clone());
        let found = blocking(move || {
            let read = |id: &str| get_process_head_json(&database, id, true);
            resolve_with(&asked, &workspace, read).map(|found| found.is_some())
        });
        match found.await {
            Ok(false) => Some(not_found(&id)),
            _ => None,
        }
    }

    /// Whether coc-server answers the API call `method` for its clients.
    pub fn serves(&self, method: &str) -> bool {
        let served = self.served.get();
        served
            .is_some_and(|calls| calls.handler(method).is_some() || calls.stream(method).is_some())
    }

    /// Whether `method` and `uri` name an address of the plain HTTP API.
    pub fn has_route(&self, method: &Method, uri: &hyper::Uri) -> bool {
        self.served.get().is_some_and(|calls| calls.has_route(method, uri))
    }

    async fn settings(&self, repo_id: &str) -> Result<Value, String> {
        let live = self.stores.settings.as_ref().and_then(|live| live.snapshot());
        let repo_root = match repo_id {
            "" => None,
            id => self.repos(vec![id.to_owned()]).await?.pop().map(|repo| repo.root_path),
        };
        let home = coc_base::paths::home_dir().unwrap_or_default();
        Ok(json!({
            "dataDir": self.data_dir,
            "configPath": self.config_file,
            "revision": live.map_or(0, |live| live.revision),
            "address": null,
            "repoRoot": repo_root,
            // `TRUSTED_READ_ONLY_DIRS` of coc's `server/tasks/tasks-handler-utils.ts`.
            "trustedDirs": [home.join(".copilot").to_string_lossy(), temp_dir()],
        }))
    }

    async fn repos(&self, ids: Vec<String>) -> Result<Vec<Repo>, String> {
        let chats = self.stores.chats.as_ref().ok_or("the repos are in the chat database")?;
        registered_repos(chats, ids).await.map_err(|answer| match answer {
            Answer::Error(error) => error.message,
            _ => "the chat database is not open".into(),
        })
    }

    /// The parts of `Server` that the caller has no store for.
    async fn server(&self, wants: &Value) -> Result<Value, String> {
        for (part, what) in [
            ("dataStats", "what a wipe would delete"),
            ("voice", "voice dictation"),
            ("chatCount", "the number of chats"),
        ] {
            if wants[part] == true {
                return Err(format!("this CoC server runs without Node, which {what} still needs"));
            }
        }
        let served = self.served.get();
        let methods = served.map(|served| served.methods()).unwrap_or_default();
        // The pages batch their reads only when it is on the list.
        let methods = methods.into_iter().chain([crate::batch::METHOD]);
        let mut methods: Vec<&str> =
            methods.filter(|method| method.starts_with("coc.v1.")).collect();
        methods.sort_unstable();
        Ok(json!({
            "version": self.build.version,
            "commit": self.build.commit,
            "identity": self.identity,
            "startedAt": self.started_at,
            "apiVersion": API_VERSION,
            "dataDir": self.data_dir,
            "methods": methods,
            "dashboardBuild": self.dashboard_build().await?,
            "bindAddress": self.host,
            "timeZone": time_zone(),
            "runningBackgroundCommands": self.stores.running_work.as_ref().map_or(0, RunningWork::total),
        }))
    }
}

fn calls(stores: &Stores) -> Registry {
    let mut calls = Registry::default();
    let Some(chats) = stores.chats.clone() else { return calls };
    calls.register_unary(LIST_REPOS, move |request: ListReposRequest| {
        let chats = chats.clone();
        async move { list_repos(&chats, request).await }
    });
    calls
}

/// Which repos there are, with none of the parts a page asks for.
async fn list_repos(
    chats: &ChatDatabase,
    request: ListReposRequest,
) -> Result<ListReposResponse, Answer> {
    let ListReposRequest { ids, all, .. } = request.clone();
    if (ids.is_empty() && !all) || request != (ListReposRequest { ids, all, ..Default::default() })
    {
        return Err(Answer::Decline);
    }
    let repos = registered_repos(chats, request.ids).await?;
    Ok(ListReposResponse { repos, exclusive_writer: false })
}

/// Which build of coc this is: its `server/core/build-info.js`, written by the
/// build, else `dev` as in coc's `server/core/build-metadata.ts`.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Build {
    pub(crate) version: String,
    commit: String,
}

impl Build {
    pub(crate) fn read(dist: &Path) -> Result<Self, String> {
        let file = dist.join("server").join("core").join("build-info.js");
        let text = match std::fs::read_to_string(&file) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self { version: "dev".into(), commit: "dev".into() });
            }
            Err(error) => return Err(format!("cannot read {}: {error}", file.display())),
        };
        let value = |name: &str| {
            let start = format!("exports.{name} = \"");
            let line = text.lines().find_map(|line| line.strip_prefix(&start));
            line.and_then(|rest| rest.split('"').next())
                .map(str::to_owned)
                .ok_or_else(|| format!("{} has no {name}", file.display()))
        };
        Ok(Self { version: value("BUILD_VERSION")?, commit: value("BUILD_COMMIT")? })
    }
}

/// `os.tmpdir()`.
pub(crate) fn temp_dir() -> String {
    let dir = if cfg!(windows) {
        std::env::temp_dir().to_string_lossy().into_owned()
    } else {
        let named =
            ["TMPDIR", "TMP", "TEMP"].into_iter().filter_map(|name| std::env::var(name).ok());
        named.into_iter().find(|dir| !dir.is_empty()).unwrap_or_else(|| "/tmp".into())
    };
    let trimmed = dir.trim_end_matches(std::path::is_separator);
    // A root keeps its separator.
    if trimmed.is_empty() || trimmed.ends_with(':') {
        dir
    } else {
        trimmed.to_owned()
    }
}

/// The zone this computer is in, `TZ` first, named as Node's
/// `serverTimeZone()` names it.
pub(crate) fn time_zone() -> String {
    let named = std::env::var("TZ")
        .ok()
        .filter(|zone| zone == "UTC" || (zone.contains('/') && !zone.starts_with([':', '/'])));
    let zone =
        named.or_else(|| iana_time_zone::get_timezone().ok()).unwrap_or_else(|| "UTC".into());
    node_zone_name(&zone).to_owned()
}

/// The name `Intl` gives the IANA zone `zone`: ICU keeps some older names
/// (`Asia/Calcutta`) and calls every zone of UTC `UTC`.
fn node_zone_name(zone: &str) -> &str {
    ICU_NAMES.iter().find(|(iana, _)| *iana == zone).map_or(zone, |(_, icu)| icu)
}

/// The zones of tzdata 2025 that Node 24's `Intl` names otherwise.
const ICU_NAMES: &[(&str, &str)] = &[
    ("Africa/Asmara", "Africa/Asmera"),
    ("Africa/Timbuktu", "Africa/Bamako"),
    ("America/Argentina/Buenos_Aires", "America/Buenos_Aires"),
    ("America/Argentina/Catamarca", "America/Catamarca"),
    ("America/Argentina/Cordoba", "America/Cordoba"),
    ("America/Argentina/Jujuy", "America/Jujuy"),
    ("America/Argentina/Mendoza", "America/Mendoza"),
    ("America/Atikokan", "America/Coral_Harbour"),
    ("America/Atka", "America/Adak"),
    ("America/Ensenada", "America/Tijuana"),
    ("America/Indiana/Indianapolis", "America/Indianapolis"),
    ("America/Kentucky/Louisville", "America/Louisville"),
    ("America/Montreal", "America/Toronto"),
    ("America/Nipigon", "America/Toronto"),
    ("America/Nuuk", "America/Godthab"),
    ("America/Pangnirtung", "America/Iqaluit"),
    ("America/Porto_Acre", "America/Rio_Branco"),
    ("America/Rainy_River", "America/Winnipeg"),
    ("America/Santa_Isabel", "America/Tijuana"),
    ("America/Shiprock", "America/Denver"),
    ("America/Thunder_Bay", "America/Toronto"),
    ("America/Virgin", "America/St_Thomas"),
    ("America/Yellowknife", "America/Edmonton"),
    ("Asia/Choibalsan", "Asia/Ulaanbaatar"),
    ("Asia/Chongqing", "Asia/Shanghai"),
    ("Asia/Harbin", "Asia/Shanghai"),
    ("Asia/Ho_Chi_Minh", "Asia/Saigon"),
    ("Asia/Istanbul", "Europe/Istanbul"),
    ("Asia/Kashgar", "Asia/Urumqi"),
    ("Asia/Kathmandu", "Asia/Katmandu"),
    ("Asia/Kolkata", "Asia/Calcutta"),
    ("Asia/Tel_Aviv", "Asia/Jerusalem"),
    ("Asia/Yangon", "Asia/Rangoon"),
    ("Atlantic/Faroe", "Atlantic/Faeroe"),
    ("Atlantic/Jan_Mayen", "Arctic/Longyearbyen"),
    ("Australia/Canberra", "Australia/Sydney"),
    ("Australia/Currie", "Australia/Hobart"),
    ("Australia/Yancowinna", "Australia/Broken_Hill"),
    ("CET", "Europe/Brussels"),
    ("EET", "Europe/Athens"),
    ("EST", "America/Panama"),
    ("Etc/GMT", "UTC"),
    ("Etc/GMT+0", "UTC"),
    ("Etc/GMT-0", "UTC"),
    ("Etc/GMT0", "UTC"),
    ("Etc/Greenwich", "UTC"),
    ("Etc/UCT", "UTC"),
    ("Etc/UTC", "UTC"),
    ("Etc/Universal", "UTC"),
    ("Etc/Zulu", "UTC"),
    ("Europe/Belfast", "Europe/London"),
    ("Europe/Kyiv", "Europe/Kiev"),
    ("Europe/Nicosia", "Asia/Nicosia"),
    ("Europe/Tiraspol", "Europe/Chisinau"),
    ("GMT", "UTC"),
    ("HST", "Pacific/Honolulu"),
    ("MET", "Europe/Brussels"),
    ("MST", "America/Phoenix"),
    ("Pacific/Chuuk", "Pacific/Truk"),
    ("Pacific/Johnston", "Pacific/Honolulu"),
    ("Pacific/Kanton", "Pacific/Enderbury"),
    ("Pacific/Pohnpei", "Pacific/Ponape"),
    ("Pacific/Samoa", "Pacific/Pago_Pago"),
    ("Pacific/Yap", "Pacific/Truk"),
    ("WET", "Europe/Lisbon"),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_zone_has_the_name_node_gives_it() {
        for (zone, node) in [
            ("Etc/UTC", "UTC"),
            ("Asia/Kolkata", "Asia/Calcutta"),
            ("Europe/Kyiv", "Europe/Kiev"),
            ("Europe/Paris", "Europe/Paris"),
        ] {
            assert_eq!(node_zone_name(zone), node);
        }
    }

    #[test]
    fn the_api_version_is_the_one_of_coc_api() {
        let file =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../coc-api/src/api-version.ts");
        let text = std::fs::read_to_string(file).unwrap();
        assert!(text.contains(&format!("API_VERSION = {API_VERSION};")), "{text}");
    }

    #[test]
    fn reads_which_build_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let build =
            |version: &str, commit: &str| Build { version: version.into(), commit: commit.into() };
        assert_eq!(Build::read(dir.path()), Ok(build("dev", "dev")));
        let core = dir.path().join("server").join("core");
        std::fs::create_dir_all(&core).unwrap();
        let file = core.join("build-info.js");
        let text = "exports.BUILD_VERSION = exports.BUILD_COMMIT = void 0;\nexports.BUILD_COMMIT = \"abc\";\nexports.BUILD_VERSION = \"3.5.91+22\";\n";
        std::fs::write(&file, text).unwrap();
        assert_eq!(Build::read(dir.path()), Ok(build("3.5.91+22", "abc")));
        std::fs::write(&file, "").unwrap();
        assert!(Build::read(dir.path()).unwrap_err().ends_with("has no BUILD_VERSION"));
    }
}
