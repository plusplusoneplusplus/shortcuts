//! The stores `coc-server` owns (`COC_STORE_OWNER_<ID>=server`).
//!
//! Node reaches them over the internal channel ([`Stores::channel`]); this
//! process's own handlers use them directly.
//!
//! `comments` and `schedules` are files ([`crate::file_store`]). `git_ops`:
//! Node's `GitOpsStore` (coc-native `src/forge-git-repo.ts`) runs each
//! operation as JSON text through the addon or the channel, and Node's first
//! call names the data folder, so this process never works one out itself.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use coc_base::store_owner::{StoreId, StoreOwner, StoreOwners};
use coc_native_core::forge_git::ops_store::{GitOpsStore, OPERATIONS};
use coc_native_core::settings_files;
use serde_json::Value;

use crate::account_chats::AccountChats;
use crate::agent_catalog::AgentCatalog;
use crate::agent_tools::{AgentTools, Browsers, Machines, Messages, Timers};
use crate::canvas_extensions::CanvasExtensions;
use crate::chat_database::ChatDatabase;
use crate::chat_delivery::ChatDelivery;
use crate::chat_skills::ChatSkills;
use crate::chat_timers::ChatTimers;
use crate::dreams::Dreams;
use crate::file_store::FileStore;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::kusto::Kusto;
use crate::language_servers::LanguageServers;
use crate::live_config::LiveConfig;
use crate::mcp_client::McpClients;
use crate::mcp_sign_ins::McpSignIns;
use crate::messaging::{Apps, Messaging};
use crate::notes_sync::NotesSync;
use crate::page_sockets::PageSockets;
use crate::pairings::PhonePairings;
use crate::peer_links::PeerLinks;
use crate::phone_ports::PhonePorts;
use crate::pr_watches::PrWatches;
use crate::project_replies::ProjectReplies;
use crate::prompt_completion::PromptCompletion;
use crate::remote_servers::RemoteServers;
use crate::running_work::RunningWork;
use crate::sandboxes::Sandboxes;
use crate::schedule_runs::ScheduleRuns;
use crate::server_browser::ServerBrowser;
use crate::server_logs::ServerLogs;
use crate::services::auto_pull::AutoPull;
use crate::services::linked_plans::{self, LinkedPlans};
use crate::services::project_upkeep::ProjectUpkeep;
use crate::services::pull_request_actions::Actions;
use crate::services::repo_status::RepoStatus;
use crate::services::sandbox_thread_asks::{Parts, ThreadStarts};
use crate::services::thread_moves::{self, ThreadMoves};
use crate::services::{Code, ConnectError};
use crate::shell_scripts::ShellScripts;
use crate::storage_accounts;
use crate::storage_accounts::provider::StorageApp;
use crate::task_queues::TaskQueues;
use crate::teams_chats::client::Network;
use crate::teams_chats::TeamsChats;
use crate::teams_connection::TeamsConnection;
use crate::terminals::Terminals;
use crate::thread_results::ThreadResults;
use crate::tool_scripts::ToolScripts;
use crate::transforms::Transforms;
use crate::turn_after::TurnAfter;
use crate::turn_prompt::TurnPrompt;
use crate::voice::Voice;
use crate::web_pages::WebPages;
use crate::whatsapp_connection::WhatsAppConnection;

/// The stores this process opens; `None` for one that stays in Node.
#[derive(Clone, Default)]
pub struct Stores {
    pub comments: Option<FileStore>,
    pub schedules: Option<FileStore>,
    pub accounts: Option<FileStore>,
    pub teams_chats: Option<TeamsChats>,
    pub account_chats: Option<AccountChats>,
    pub teams_connection: Option<TeamsConnection>,
    pub whatsapp: Option<WhatsAppConnection>,
    pub pairings: Option<PhonePairings>,
    /// The ways in for phones, and their gate.
    pub phone_ports: Option<PhonePorts>,
    pub web_pages: Option<WebPages>,
    pub voice: Option<Voice>,
    pub terminals: Option<Terminals>,
    pub language_servers: Option<LanguageServers>,
    pub page_sockets: Option<PageSockets>,
    pub server_browser: Option<ServerBrowser>,
    pub canvas_extensions: Option<CanvasExtensions>,
    pub mcp_client: Option<McpClients>,
    pub mcp_sign_ins: Option<McpSignIns>,
    pub tool_scripts: Option<ToolScripts>,
    pub agent_catalog: Option<AgentCatalog>,
    /// With `agent_catalog`.
    pub transforms: Option<Transforms>,
    /// With `agent_catalog` and the chat database.
    pub prompt_completion: Option<PromptCompletion>,
    pub chat_skills: Option<ChatSkills>,
    pub remote_servers: Option<RemoteServers>,
    /// The event channel to other CoC servers (`peer_links`).
    pub peer_channel: Option<PeerLinks>,
    pub agent_tools: Option<AgentTools>,
    pub logs: Option<ServerLogs>,
    pub git_ops: Option<Arc<GitOps>>,
    /// Goes with `git_ops`.
    pub auto_pull: Option<AutoPull>,
    /// The automatic commits of notes and My Work's copy on a remote.
    pub notes_sync: Option<NotesSync>,
    pub git_status: Option<RepoStatus>,
    /// The pull requests this front read, once it answers `PullRequestService`.
    pub pull_requests: Arc<OnceLock<Actions>>,
    /// Runs the queries of the agents' tools and of Kusto canvases.
    pub kusto: Kusto,
    pub chats: Option<ChatDatabase>,
    pub sandboxes: Option<Sandboxes>,
    /// The writes of `config.yaml` and the `preferences.json` files
    /// (`settings_files`), which need no opening: each call names its file.
    /// Any process reads them directly, since a write replaces a file in one
    /// step and nothing is cached. Node changes one with `changeSettingsFile`
    /// (coc-native `src/settings-files.ts`): the file is swapped only if it
    /// still holds the text the change was computed from. The settings
    /// themselves are changed through the [`LiveConfig`].
    pub settings: Option<LiveConfig>,
    pub queue: Option<TaskQueues>,
    /// Those of the queue's tasks.
    pub shell_scripts: ShellScripts,
    pub chat_timers: Option<ChatTimers>,
    pub chat_delivery: Option<ChatDelivery>,
    pub pr_watches: Option<PrWatches>,
    pub schedule_runs: Option<ScheduleRuns>,
    pub projects: Option<ProjectUpkeep>,
    pub project_replies: Option<ProjectReplies>,
    pub dreams: Option<Dreams>,
    /// Commands chats left running, and tasks that hang or were marked failed.
    pub running_work: Option<RunningWork>,
    /// What follows the chat turns that run here.
    pub turn_after: Option<TurnAfter>,
    /// What threads bring back to their chats; there with `chat_delivery`.
    pub thread_results: Option<ThreadResults>,
    /// Starts the threads in sandboxes, here and on other servers.
    pub thread_starts: Option<ThreadStarts>,
    /// Carries linked pull requests forward; there with all it uses.
    pub linked_plans: Option<LinkedPlans>,
    pub thread_moves: Option<ThreadMoves>,
    /// The chat apps people talk to CoC from.
    pub messaging: Option<Messaging>,
    /// What the turns run here tell the model; needs the chat database.
    pub turn_prompt: Option<TurnPrompt>,
    /// The cloud storage people can share artifacts with. Without any, nothing
    /// can be shared.
    pub storage_apps: Vec<Arc<dyn StorageApp>>,
}

impl Stores {
    pub fn for_owners(owners: &StoreOwners) -> Self {
        let owned = |id| owners.owner(id) == StoreOwner::Server;
        let git_ops: Option<Arc<GitOps>> = owned(StoreId::GitOps).then(Arc::default);
        let chats = owned(StoreId::Sqlite).then(ChatDatabase::default);
        // `lib.rs` refuses to start with either but not the chat database.
        let sandboxes = chats.clone().filter(|_| owned(StoreId::Sandboxes)).map(Sandboxes::new);
        let queued = chats.clone().filter(|_| owned(StoreId::Queue));
        let projects = chats.clone().filter(|_| owned(StoreId::Projects));
        let mcp_client = owned(StoreId::McpClient).then(McpClients::default);
        let settings = owned(StoreId::Settings).then(LiveConfig::default);
        let schedules = owned(StoreId::Schedules).then(FileStore::schedules);
        let queue = queued.map(TaskQueues::new);
        // `unmet_needs` refuses this one without the others.
        let schedule_runs = match (&chats, &schedules, &queue) {
            (Some(chats), Some(files), Some(queue)) if owned(StoreId::ScheduleRuns) => {
                Some(ScheduleRuns::new(chats.clone(), files.clone(), queue.clone()))
            }
            _ => None,
        };
        let chat_delivery = match (&chats, &queue) {
            (Some(chats), Some(queue)) if owned(StoreId::ChatDelivery) => {
                Some(ChatDelivery::new(chats.clone(), queue.clone()))
            }
            _ => None,
        };
        // `unmet_needs` refuses the parts that need these without them.
        let sending = chats.clone().zip(chat_delivery.clone());
        let chat_timers = (sending.clone().filter(|_| owned(StoreId::ChatTimers)))
            .map(|(chats, delivery)| ChatTimers::new(chats, delivery));
        let pr_watches = (sending.clone().filter(|_| owned(StoreId::PrWatches)))
            .map(|(chats, delivery)| PrWatches::new(chats, delivery));
        let kusto = Kusto::default();
        // `unmet_needs` refuses this one without the others.
        let project_replies = match (&chats, &queue, &chat_delivery) {
            (Some(chats), Some(queue), Some(delivery)) if owned(StoreId::ProjectReplies) => {
                Some(ProjectReplies::new(chats.clone(), queue.clone(), delivery.clone()))
            }
            _ => None,
        };
        let dreams = match (&chats, &queue) {
            (Some(chats), Some(queue)) if owned(StoreId::Dreams) => {
                Some(Dreams::new(chats.clone(), queue.clone()))
            }
            _ => None,
        };
        let running_work = (chats.clone().zip(queue.clone()))
            .filter(|_| owned(StoreId::RunningWork))
            .map(|(chats, queue)| RunningWork::new(chats, queue));
        let turn_after = match (&chats, &queue, &chat_delivery, &pr_watches) {
            (Some(chats), Some(queue), Some(delivery), Some(watches))
                if owned(StoreId::TurnAfter) =>
            {
                let (chats, queue) = (chats.clone(), queue.clone());
                Some(TurnAfter::new(chats, queue, delivery, watches.clone()))
            }
            _ => None,
        };
        let thread_results =
            sending.clone().map(|(chats, delivery)| ThreadResults::new(chats, delivery));
        let transforms = owned(StoreId::AgentCatalog).then(Transforms::default);
        // `unmet_needs` refuses this one without the agent catalog.
        let notes_sync =
            transforms.clone().filter(|_| owned(StoreId::NotesSync)).map(NotesSync::new);
        let agent_catalog = owned(StoreId::AgentCatalog).then(AgentCatalog::default);
        let whatsapp = owned(StoreId::Whatsapp).then(WhatsAppConnection::default);
        let teams_connection = (chats.clone().filter(|_| owned(StoreId::TeamsConnection)))
            .map(|chats| TeamsConnection::new(chats, Network::teams(), Default::default()));
        let bridges = whatsapp.clone().zip(teams_connection.clone());
        let apps = bridges.zip(settings.clone()).zip(transforms.clone());
        let messaging = match (apps, &chats, &queue, &agent_catalog) {
            (
                Some((((whatsapp, teams), settings), transforms)),
                Some(chats),
                Some(queue),
                Some(catalog),
            ) if owned(StoreId::Messaging) => {
                let locks = chat_delivery.as_ref().map(ChatDelivery::locks);
                let apps = Apps { whatsapp, teams, settings, transforms, locks };
                Some(Messaging::new(apps, chats.clone(), queue.clone(), catalog.clone()))
            }
            _ => None,
        };
        // `unmet_needs` refuses this one without the database.
        let remote_servers = (chats.clone().filter(|_| owned(StoreId::RemoteServers)))
            .map(|chats| RemoteServers::new(chats, Default::default()));
        let peer_channel = owned(StoreId::PeerChannel).then(PeerLinks::default);
        let canvas_extensions = (sending.filter(|_| owned(StoreId::CanvasExtensions)))
            .map(|(chats, delivery)| CanvasExtensions::new(chats, delivery));
        // All of them, or Node starts the threads.
        let thread_starts = match (&chats, &sandboxes, &queue, &remote_servers, &peer_channel) {
            (Some(chats), Some(sandboxes), Some(queues), Some(servers), Some(links)) => {
                Some(ThreadStarts::new(Parts {
                    chats: chats.clone(),
                    sandboxes: sandboxes.clone(),
                    queues: queues.clone(),
                    transforms: transforms.clone(),
                    servers: servers.clone(),
                    links: links.clone(),
                }))
            }
            _ => None,
        };
        let linked_plans = match (&chats, &sandboxes, &thread_starts, &chat_delivery, &settings) {
            (Some(chats), Some(sandboxes), Some(starts), Some(delivery), Some(settings)) => {
                Some(LinkedPlans {
                    chats: chats.clone(),
                    sandboxes: sandboxes.clone(),
                    starts: starts.clone(),
                    delivery: delivery.clone(),
                    settings: settings.clone(),
                    every: linked_plans::EVERY,
                })
            }
            _ => None,
        };
        // What `thread_starts` needs, and the messages, running work, timers and
        // settings of this process.
        let thread_moves = thread_starts.as_ref().and_then(|starts| {
            Some(ThreadMoves::new(thread_moves::Parts {
                chats: chats.clone()?,
                sandboxes: sandboxes.clone()?,
                starts: starts.clone(),
                timers: chat_timers.clone()?,
                delivery: chat_delivery.clone()?,
                running_work: running_work.clone()?,
                servers: remote_servers.clone()?,
                links: peer_channel.clone()?,
                settings: settings.clone()?,
                homes: thread_moves::homes(),
                every: thread_moves::EVERY,
            }))
        });
        let machines = Machines {
            sandboxes: sandboxes.clone(),
            servers: remote_servers.clone(),
            peers: peer_channel.clone(),
            ..Default::default()
        };
        if let (Some(messaging), Some(remotes)) = (&messaging, machines.remotes()) {
            messaging.use_remotes(remotes);
        }
        let page_sockets = owned(StoreId::PageSockets).then(PageSockets::default);
        let server_browser = owned(StoreId::ServerBrowser).then(ServerBrowser::default);
        // Both, or Node runs the agents' `browser` tool.
        let browsers = page_sockets.clone().zip(server_browser.clone());
        let browsers = browsers.map(|(desktop, server)| Browsers { desktop, server });
        Self {
            comments: owned(StoreId::Comments).then(FileStore::comments),
            schedules,
            schedule_runs,
            accounts: owned(StoreId::Accounts).then(FileStore::accounts),
            teams_chats: owned(StoreId::TeamsChats).then(TeamsChats::default),
            account_chats: owned(StoreId::AccountChats).then(AccountChats::default),
            teams_connection,
            whatsapp,
            pairings: owned(StoreId::Pairings).then(PhonePairings::default),
            phone_ports: owned(StoreId::PhonePorts).then(PhonePorts::default),
            // `unmet_needs` refuses this one without the settings.
            web_pages: settings.clone().filter(|_| owned(StoreId::WebPages)).map(WebPages::new),
            auto_pull: git_ops.clone().map(AutoPull::new),
            git_ops,
            notes_sync,
            // `lib.rs` refuses this one without the database, which lists the repos.
            git_status: (chats.clone().filter(|_| owned(StoreId::GitStatus))).map(RepoStatus::new),
            voice: owned(StoreId::Voice).then(Voice::default),
            terminals: owned(StoreId::Terminals).then(Terminals::default),
            language_servers: owned(StoreId::LanguageServers).then(LanguageServers::default),
            page_sockets,
            server_browser,
            canvas_extensions: canvas_extensions.clone(),
            tool_scripts: owned(StoreId::ToolScripts).then(ToolScripts::default),
            prompt_completion: chats
                .clone()
                .zip(agent_catalog.clone())
                .map(|(chats, catalog)| PromptCompletion::new(chats, catalog)),
            agent_catalog,
            chat_skills: owned(StoreId::ChatSkills).then(ChatSkills::default),
            remote_servers,
            mcp_sign_ins: owned(StoreId::McpSignIns).then(McpSignIns::default),
            peer_channel,
            agent_tools: (chats.clone().filter(|_| owned(StoreId::AgentTools))).map(|chats| {
                let mcp = mcp_client.clone().unwrap_or_default();
                let timers =
                    Timers { chats: chat_timers.clone(), pull_requests: pr_watches.clone() };
                let messages = Messages { delivery: chat_delivery.clone(), queues: queue.clone() };
                AgentTools::new(chats, mcp, transforms.clone(), kusto.clone(), timers)
                    .with_machines(machines)
                    .with_canvas_extensions(canvas_extensions)
                    .with_messages(messages)
                    .with_linked_plans(linked_plans.clone())
                    .with_thread_moves(thread_moves.clone())
                    .with_browsers(browsers)
            }),
            mcp_client,
            transforms,
            logs: owned(StoreId::Logs).then(ServerLogs::default),
            pull_requests: Arc::default(),
            kusto,
            chat_timers,
            chat_delivery,
            pr_watches,
            turn_prompt: chats.clone().map(|chats| TurnPrompt::new(chats, settings.clone())),
            shell_scripts: ShellScripts::new(chats.clone()),
            chats,
            sandboxes,
            settings,
            queue,
            projects: projects.map(ProjectUpkeep::new),
            project_replies,
            dreams,
            running_work,
            turn_after,
            thread_results,
            thread_starts,
            linked_plans,
            thread_moves,
            messaging,
            storage_apps: storage_accounts::apps(),
        }
    }

    /// Ends the connections of the chat apps, which stay signed in. WhatsApp
    /// first saves its session, without which it can't read what follows.
    pub async fn close_chat_apps(&self) {
        if let Some(chats) = &self.teams_chats {
            chats.close();
        }
        if let Some(chats) = &self.account_chats {
            chats.close();
        }
        if let Some(teams) = &self.teams_connection {
            teams.close();
        }
        if let Some(whatsapp) = &self.whatsapp {
            whatsapp.disconnect().await;
        }
    }

    /// The operations Node calls on these stores.
    pub fn channel(&self) -> Registry {
        let mut registry = Registry::default();
        for files in [&self.comments, &self.schedules, &self.accounts].into_iter().flatten() {
            files.register(&mut registry);
        }
        if let Some(chats) = &self.teams_chats {
            chats.register(&mut registry);
        }
        if let Some(chats) = &self.account_chats {
            chats.register(&mut registry);
        }
        if let Some(connection) = &self.teams_connection {
            connection.register(&mut registry);
        }
        if let Some(whatsapp) = &self.whatsapp {
            whatsapp.register(&mut registry);
        }
        if let Some(pairings) = &self.pairings {
            pairings.register(&mut registry);
        }
        if let Some(ports) = &self.phone_ports {
            ports.register(&mut registry);
        }
        if let Some(pages) = &self.web_pages {
            pages.register(&mut registry);
        }
        if let Some(terminals) = &self.terminals {
            terminals.register(&mut registry);
        }
        if let Some(servers) = &self.language_servers {
            servers.register(&mut registry);
        }
        if let Some(pages) = &self.page_sockets {
            pages.register(&mut registry);
        }
        if let Some(browser) = &self.server_browser {
            browser.register(&mut registry);
        }
        if let Some(extensions) = &self.canvas_extensions {
            extensions.register(&mut registry);
        }
        if let Some(clients) = &self.mcp_client {
            clients.register(&mut registry);
        }
        if let Some(sign_ins) = &self.mcp_sign_ins {
            sign_ins.register(&mut registry);
        }
        if let Some(scripts) = &self.tool_scripts {
            scripts.register(&mut registry);
        }
        if let Some(catalog) = &self.agent_catalog {
            catalog.register(&mut registry);
        }
        if let Some(skills) = &self.chat_skills {
            skills.register(&mut registry);
        }
        if let Some(turns) = &self.turn_prompt {
            turns.register(&mut registry);
        }
        if let Some(servers) = &self.remote_servers {
            servers.register(&mut registry);
        }
        if let Some(links) = &self.peer_channel {
            links.register(&mut registry);
        }
        if let Some(tools) = &self.agent_tools {
            tools.register_channel(&mut registry);
        }
        if let Some(logs) = &self.logs {
            logs.register(&mut registry);
        }
        if let Some(git_ops) = &self.git_ops {
            for op in OPERATIONS {
                let git_ops = Arc::clone(git_ops);
                registry.register(StoreId::GitOps.as_str(), op, move |body| {
                    let git_ops = Arc::clone(&git_ops);
                    async move { git_ops.call(op, &body).await }
                });
            }
        }
        if let Some(auto_pull) = &self.auto_pull {
            auto_pull.register(&mut registry);
        }
        if let Some(work) = &self.running_work {
            work.register(&mut registry);
        }
        if let Some(notes) = &self.notes_sync {
            notes.register(&mut registry);
        }
        if let Some(status) = &self.git_status {
            status.register(&mut registry);
        }
        let pull_requests = Arc::clone(&self.pull_requests);
        registry.register("pull_requests", "refresh-list", move |body| {
            let actions = pull_requests.get().cloned();
            async move {
                let repo = body["repoId"].as_str().unwrap_or_default();
                match actions {
                    Some(actions) => actions.refresh_list(repo).await.map(|()| Value::Bool(true)),
                    None => Ok(Value::Bool(false)),
                }
            }
        });
        let pull_requests = Arc::clone(&self.pull_requests);
        registry.register("pull_requests", "checks", move |body| {
            let actions = pull_requests.get().cloned();
            async move {
                match actions {
                    Some(actions) => actions.current_checks(body).await,
                    None => Ok(Value::Null),
                }
            }
        });
        if let Some(chats) = &self.chats {
            chats.register(&mut registry);
        }
        if let Some(sandboxes) = &self.sandboxes {
            sandboxes.register(&mut registry);
        }
        if let Some(starts) = &self.thread_starts {
            starts.register(&mut registry);
        }
        if let Some(queue) = &self.queue {
            queue.register(&mut registry);
            self.shell_scripts.register(&mut registry);
        }
        if let Some(timers) = &self.chat_timers {
            timers.register(&mut registry);
        }
        if let Some(delivery) = &self.chat_delivery {
            delivery.register(&mut registry);
        }
        if let Some(watches) = &self.pr_watches {
            watches.register(&mut registry);
        }
        if let Some(runs) = &self.schedule_runs {
            runs.register(&mut registry);
        }
        if let Some(projects) = &self.projects {
            projects.register(&mut registry);
        }
        if let Some(results) = &self.thread_results {
            results.register(&mut registry);
        }
        if let Some(replies) = &self.project_replies {
            replies.register(&mut registry);
        }
        if let Some(messaging) = &self.messaging {
            messaging.register(&mut registry);
        }
        if let Some(live) = &self.settings {
            live.register(&mut registry, StoreId::Settings.as_str());
            registry.register(StoreId::Settings.as_str(), "swap", |body| async move {
                let text = |key: &str| body[key].as_str().map(str::to_owned);
                let (Some(file), Some(content)) = (text("filePath"), text("content")) else {
                    let message = "filePath and content are required";
                    return Err(ChannelError::new(ErrorCode::InvalidArgument, message));
                };
                let expected = text("expected");
                blocking(move || settings_files::swap(&file, expected.as_deref(), &content)).await
            });
        }
        registry
    }
}

/// A store operation on a blocking thread.
pub(crate) async fn blocking<T: Into<Value> + Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<Value, ChannelError> {
    let failed = |message| ChannelError::new(ErrorCode::Internal, message);
    let done = tokio::task::spawn_blocking(work).await;
    done.map_err(|error| failed(error.to_string()))?.map(Into::into).map_err(failed)
}

/// The git operation jobs. Node knows the data folder, so its first call, made
/// while it starts (it marks the jobs a restart interrupted), opens the store.
#[derive(Default)]
pub struct GitOps {
    open: Mutex<Option<(PathBuf, Arc<GitOpsStore>)>>,
}

impl GitOps {
    /// The store, once Node has opened it.
    pub fn store(&self) -> Option<Arc<GitOpsStore>> {
        let open = self.open.lock().unwrap_or_else(|p| p.into_inner());
        open.as_ref().map(|(_, store)| Arc::clone(store))
    }

    /// [`Self::store`], or the refusal of a call that came before it.
    pub fn opened(&self) -> Result<Arc<GitOpsStore>, ConnectError> {
        let early = || ConnectError::new(Code::Unavailable, "the Git operations are not open yet");
        self.store().ok_or_else(early)
    }

    /// Open the store without Node, with as many jobs as Node keeps (coc-native's
    /// `GitOpsStore`).
    pub fn open_in(&self, data_dir: &str) -> Result<(), ChannelError> {
        self.open(&serde_json::json!({ "dataDir": data_dir, "maxJobs": 10 })).map(drop)
    }

    fn open(&self, body: &Value) -> Result<Arc<GitOpsStore>, ChannelError> {
        let invalid = |message| ChannelError::new(ErrorCode::InvalidArgument, message);
        let data_dir = body["dataDir"].as_str().ok_or_else(|| invalid("dataDir is missing"))?;
        let max_jobs = body["maxJobs"].as_u64().ok_or_else(|| invalid("maxJobs is missing"))?;
        let mut open = self.open.lock().unwrap_or_else(|p| p.into_inner());
        let (opened, store) = open.get_or_insert_with(|| {
            let store = GitOpsStore::new(data_dir, max_jobs as usize);
            (data_dir.into(), Arc::new(store))
        });
        // Two folders would mean two writers behind one owner.
        if opened.as_path() != Path::new(data_dir) {
            return Err(invalid("the store is open on another data folder"));
        }
        Ok(Arc::clone(store))
    }

    async fn call(&self, op: &'static str, body: &Value) -> Result<Value, ChannelError> {
        let store = self.open(body)?;
        let input = body["input"].as_str().unwrap_or_default().to_owned();
        blocking(move || store.call(op, &input)).await
    }
}
