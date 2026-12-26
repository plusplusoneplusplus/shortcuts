//! `coc-server`: the Rust front of the CoC server (strangler step 1).
//!
//! It owns the public HTTP port, starts the Node server (`coc serve`) on a
//! free loopback port and reverse-proxies every request and WebSocket upgrade
//! to it. Connect methods move here one service at a time: a service whose
//! `COC_SERVICE_OWNER_<SERVICE>` is `server` has the methods with a Rust
//! handler answered here (`services`); every service is Node's by default.
//! The Node child calls back into it over the internal channel (`internal`),
//! a separate loopback port for store calls, and for the turns this process
//! runs for it when a provider's `COC_TURN_OWNER_<PROVIDER>` is `server`
//! (`acp_turns`, `claude_turns`, `codex_turns`, `copilot_turns`), and the
//! turns it writes to the chat database it owns (`turn_writes`).

// First: its `eprintln!` is that of every module after it.
#[macro_use]
pub mod log_lines;

pub mod account_chats;
pub mod accounts;
pub mod acp_turns;
pub mod agent_catalog;
pub mod agent_git;
pub mod agent_tools;
mod agents_at_work;
pub mod azure_cli;
pub mod batch;
pub mod calls;
pub mod canvas_extensions;
pub mod chat_database;
pub mod chat_delivery;
mod chat_messages;
mod chat_plans;
pub mod chat_runner;
mod chat_scripts;
pub mod chat_skills;
pub mod chat_timers;
pub mod chat_turns;
mod chats;
pub mod child;
pub mod claude_run;
pub mod claude_turns;
pub mod cli;
pub mod clocks;
pub mod codex_provider;
pub mod codex_turns;
pub mod command_line;
mod compaction;
mod copilot_cli;
pub mod copilot_clis;
pub mod copilot_provider;
pub mod copilot_request;
mod copilot_run;
pub mod copilot_turns;
pub mod credentials;
mod data_transfer;
mod decisions;
pub mod dreams;
pub mod file_store;
pub mod incoming_images;
pub mod internal;
pub mod job_notices;
pub mod json;
mod kusto;
pub mod language_servers;
pub mod live;
pub mod live_config;
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub mod malloc_limits;
pub(crate) mod markdown_page;
pub mod mcp_client;
pub mod mcp_sign_ins;
pub mod messaging;
pub mod messaging_admission;
pub mod messaging_channel;
pub mod messaging_commands;
mod node_connections;
pub mod notes_sync;
mod npm_registry;
pub mod one_shot;
pub mod own_answers;
mod own_browser;
mod own_canvases;
mod own_cards;
mod own_changes;
mod own_chat_activity;
pub mod own_chat_apps;
mod own_chat_edits;
mod own_chat_ends;
mod own_chat_histories;
mod own_comments;
mod own_dreams;
mod own_mcp;
mod own_mcp_servers;
mod own_messages;
mod own_pages;
mod own_peers;
mod own_phones;
mod own_project_care;
mod own_project_pauses;
mod own_projects;
mod own_providers;
mod own_pull_requests;
mod own_questions;
mod own_queues;
mod own_ralph;
mod own_sandboxes;
mod own_skills;
pub mod own_start;
mod own_stop;
pub mod own_turn_tools;
pub mod owner_defaults;
mod page;
pub mod page_sockets;
pub mod pairings;
pub mod peer_links;
pub mod peer_rpc;
pub mod peer_rpc_client;
pub mod phone_ports;
pub mod plan_pr_watches;
pub mod pr_watches;
mod project_clones;
pub mod project_replies;
pub mod prompt_completion;
pub mod proxy;
mod proxy_check;
mod pull_request_lookup;
mod pull_request_opener;
pub mod question_relay;
pub mod queue_place;
mod relayed_calls;
pub mod remote_relay;
pub mod remote_servers;
pub mod repo_events;
mod restart_recovery;
mod review_tests;
pub mod rpc;
pub mod running_work;
mod sandbox_checks;
mod sandbox_plugins;
mod sandbox_pull_requests;
mod sandbox_setup;
pub mod sandbox_wsl;
pub mod sandboxes;
mod schedule_folders;
pub mod schedule_runs;
pub mod script_engine;
mod serve_loop;
pub mod server_browser;
pub mod server_logs;
pub mod services;
mod shell_scripts;
pub mod snippets;
pub mod start_chores;
mod startup_retry;
pub mod storage_accounts;
pub mod stores;
pub mod streams;
pub mod task_queues;
pub mod teams_answers;
pub mod teams_chats;
pub mod teams_connection;
pub mod teams_launches;
pub mod teams_mcp_tokens;
pub mod teams_own_commands;
pub mod teams_reactions;
pub mod teams_replies;
pub mod teams_sign_in;
pub mod terminals;
pub mod thread_results;
pub mod thread_runs;
pub mod timer_lane;
pub mod tool_scripts;
pub mod transforms;
pub mod turn_after;
mod turn_context;
pub mod turn_end;
mod turn_folder;
pub mod turn_goal;
pub mod turn_guard;
pub mod turn_prompt;
pub mod turn_settings;
mod turn_start;
pub mod turn_tools;
pub mod turn_writes;
pub mod turns;
mod usage_limits;
pub mod voice;
pub mod warmth;
pub mod watch_checks;
pub mod web_pages;
pub mod websocket;
pub mod whatsapp_answers;
pub mod whatsapp_connection;
pub mod without_node;
pub mod workspace_directory;
pub mod wsl_agent;

use std::io;
use std::path::Path;
use std::process::ExitStatus;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use coc_base::service_owner::{env_var, ServiceOwners};
use coc_base::store_owner::{process_store_owners, StoreId, StoreOwner, StoreOwners};
use coc_base::turn_owner::{process_turn_owners, TurnOwners, TurnProvider};
use coc_native_core::agent_work;
use tokio::net::TcpListener;
use tokio::process::Child;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::chat_database::ChatDatabase;
use crate::chat_runner::{ChatTurns, Providers};
use crate::child::{FrontEnv, NodeCommand};
use crate::codex_provider::{CodexLaunch, CodexProvider};
use crate::copilot_clis::{CliSettings, CopilotClis};
use crate::copilot_provider::CopilotProvider;
use crate::dreams::Dreams;
use crate::own_answers::OwnAnswers;
use crate::phone_ports::PhonePorts;
use crate::plan_pr_watches::PlanPrWatches;
use crate::proxy::{Front, Readiness};
use crate::remote_relay::RemoteRelay;
use crate::rpc::Upstream;
use crate::stores::Stores;
use crate::wsl_agent::WslAgents;

/// How often the log says how many calls were answered here and left to Node.
const TALLY_EVERY: Duration = Duration::from_secs(600);

/// The stores this front owns.
fn stores_for(services: &ServiceOwners) -> Result<Stores, String> {
    let owners = process_store_owners().map_err(|error| error.to_string())?;
    let turns = process_turn_owners().map_err(|error| error.to_string())?;
    check_needs(owners, services, turns)?;
    Ok(Stores::for_owners(owners))
}

/// A switch at `server` that needs another one there, which is not.
struct Unmet {
    switch: String,
    needs: String,
    why: String,
}

/// Refuses a store, service or agent's turns without the stores that they need.
fn check_needs(
    stores: &StoreOwners,
    services: &ServiceOwners,
    turns: &TurnOwners,
) -> Result<(), String> {
    match unmet_needs(stores, services, turns).next() {
        Some(Unmet { switch, needs, why }) => {
            Err(format!("{switch}=server needs {needs}=server: {why}"))
        }
        None => Ok(()),
    }
}

/// Every `server` store, service and agent's turns whose own needs are still Node's. Each
/// service names the stores it needs in its own file (`STORES`).
fn unmet_needs<'a>(
    owners: &'a StoreOwners,
    services: &'a ServiceOwners,
    turns: &'a TurnOwners,
) -> impl Iterator<Item = Unmet> + 'a {
    let needed = [
        (StoreId::RemoteServers, StoreId::Sqlite, "its records are there"),
        (StoreId::ScheduleRuns, StoreId::Schedules, "it reads them"),
        (StoreId::ScheduleRuns, StoreId::Sqlite, "its records are there"),
        (StoreId::ScheduleRuns, StoreId::Queue, "it hears from there how a run ended"),
        (StoreId::ChatDelivery, StoreId::Sqlite, "the chats are there"),
        (StoreId::ChatDelivery, StoreId::Queue, "a message gets its turn there"),
        (StoreId::ChatTimers, StoreId::ChatDelivery, "it sends their messages"),
        (StoreId::PrWatches, StoreId::ChatDelivery, "it sends the fixes"),
        (StoreId::CanvasExtensions, StoreId::ChatDelivery, "it sends what they say"),
        (StoreId::Dreams, StoreId::Sqlite, "the chats are there"),
        (StoreId::Dreams, StoreId::Queue, "it runs them"),
        (StoreId::RunningWork, StoreId::Sqlite, "it says in the chats what still runs"),
        (StoreId::RunningWork, StoreId::Queue, "it ends the work of tasks there"),
        (StoreId::TurnAfter, StoreId::Sqlite, "the chats are there"),
        (StoreId::TurnAfter, StoreId::Queue, "it queues what follows a turn there"),
        (StoreId::TurnAfter, StoreId::ChatDelivery, "it takes the chats' locks there"),
        (StoreId::TurnAfter, StoreId::PrWatches, "it tells the pull request watches there"),
        (StoreId::ProjectReplies, StoreId::Sqlite, "its records are there"),
        (StoreId::ProjectReplies, StoreId::Queue, "it hears from there when a turn ended"),
        (
            StoreId::ProjectReplies,
            StoreId::ChatDelivery,
            "it puts the replies into the chats there",
        ),
        (StoreId::NotesSync, StoreId::Settings, "it changes a repo's notes settings there"),
        (StoreId::NotesSync, StoreId::AgentCatalog, "a model combines notes that conflict"),
        (StoreId::WebPages, StoreId::Settings, "the dashboard's page holds some of them"),
        (StoreId::Messaging, StoreId::Whatsapp, "its messages come from there"),
        (StoreId::Messaging, StoreId::TeamsConnection, "its messages come from there"),
        (StoreId::Messaging, StoreId::Sqlite, "the chats are there"),
        (StoreId::Messaging, StoreId::Queue, "it hears from there when a turn ended"),
        (StoreId::Messaging, StoreId::Settings, "it follows the settings there"),
        (StoreId::Messaging, StoreId::AgentCatalog, "a command asks it for the quotas"),
    ];
    let in_database = [
        (StoreId::Queue, "queue is"),
        (StoreId::TeamsConnection, "attempts to connect are"),
        (StoreId::Sandboxes, "sandbox records are"),
        (StoreId::AgentTools, "chats agents read are"),
        (StoreId::CanvasExtensions, "chats that own canvases are"),
        (StoreId::ChatTimers, "crons and wake-ups are"),
        (StoreId::GitStatus, "repos are"),
        (StoreId::McpSignIns, "repos that define MCP servers are"),
        (StoreId::PrWatches, "pull request watches are"),
        (StoreId::Projects, "projects' chats are"),
    ];
    let is_node = |store| owners.owner(store) == StoreOwner::Node;
    let of_services = services::SERVICE_STORES
        .iter()
        .filter(|(service, _)| services.owner(service) == StoreOwner::Server)
        .flat_map(|&(service, needs)| needs.iter().map(move |&store| (service, store)))
        .map(|(service, store)| {
            (env_var(service), store, "a service moves after the stores it uses".to_owned())
        });
    let of_turns = turns
        .iter()
        .filter(|&(provider, owner)| provider != TurnProvider::Acp && owner == StoreOwner::Server)
        .map(|(provider, _)| {
            (provider.env_var(), StoreId::AgentTools, "its turns get CoC's tools there".to_owned())
        });
    let of_stores = needed.map(|(store, needs, why)| (store, needs, why.to_owned())).into_iter();
    let in_database = in_database
        .map(|(store, what)| (store, StoreId::Sqlite, format!("the {what} in the chat database")))
        .into_iter();
    of_stores
        .chain(in_database)
        .filter(move |&(store, ..)| !is_node(store))
        .map(|(store, needs, why)| (store.env_var(), needs, why))
        .chain(of_services)
        .chain(of_turns)
        .filter(move |&(_, needs, _)| is_node(needs))
        .map(|(switch, needs, why)| Unmet { switch, needs: needs.env_var(), why })
}

/// The chat turns this process takes from its own queue: those of the
/// providers whose turns run here and have a [`chat_turns::Provider`].
fn chat_turns_here(stores: &Stores, entry: &Path) -> Result<Option<TurnsHere>, String> {
    let owners = process_turn_owners().map_err(|error| error.to_string())?;
    let here = |provider| owners.owner(provider) == StoreOwner::Server;
    let (Some(chats), Some(prompt), Some(_)) = (&stores.chats, &stores.turn_prompt, &stores.queue)
    else {
        return Ok(None);
    };
    let (copilot, claude) = (here(TurnProvider::Copilot), here(TurnProvider::Claude));
    let codex = here(TurnProvider::Codex);
    if !copilot && !claude && !codex {
        return Ok(None);
    }
    let agent_tools = stores.agent_tools.as_ref().ok_or("the agents' tools are not here")?;
    let wsl = WslAgents::for_process()?;
    let copilot = if copilot {
        let settings = CliSettings::for_process(entry).ok_or("the home folder is not known")?;
        let home = settings.home.clone();
        Some(Arc::new(CopilotProvider::new(
            CopilotClis::new(settings, chats.warmth().clone()),
            chats.clone(),
            home,
            wsl.clone(),
        )))
    } else {
        None
    };
    let codex = if codex {
        let launch = CodexLaunch::for_process(entry).ok_or_else(|| {
            format!("{}=server: the home folder is not known", TurnProvider::Codex.env_var())
        })?;
        Some(Arc::new(CodexProvider::new(launch, chats.clone(), wsl.clone())))
    } else {
        None
    };
    let turns = ChatTurns::new(
        chats.clone(),
        agent_tools.clone(),
        prompt.clone(),
        stores.shell_scripts.clone(),
    );
    if let Some(after) = &stores.turn_after {
        turns.after_turns(after.clone());
    }
    Ok(Some(TurnsHere {
        turns,
        copilot,
        codex,
        claude: claude.then(|| claude_turns::ClaudeTurns::writing_to(Some(chats.clone()))),
        wsl,
    }))
}

/// The chat turns this process takes from its queue, and the providers for them.
struct TurnsHere {
    turns: ChatTurns,
    copilot: Option<Arc<CopilotProvider>>,
    codex: Option<Arc<CodexProvider>>,
    claude: Option<claude_turns::ClaudeTurns>,
    /// Their agents in WSL distributions.
    wsl: WslAgents,
}

impl TurnsHere {
    fn runners(&self, node: &Upstream, dreams: Option<&Dreams>) -> Vec<Arc<dyn turns::Runner>> {
        self.wsl.connect(node);
        let mut providers = Providers::new();
        if let Some(copilot) = &self.copilot {
            providers.push(("copilot", copilot.clone()));
        }
        if let Some(codex) = &self.codex {
            providers.push(("codex", codex.clone()));
        }
        if let Some(claude) = &self.claude {
            providers.push(("claude", Arc::new(claude.provider(node.clone(), self.wsl.clone()))));
        }
        let dreams = dreams.map(|dreams| dreams.runner(node.clone(), providers.clone()));
        let chats = self.turns.runner(node.clone(), providers);
        dreams.into_iter().chain([chats]).collect()
    }
}

/// The internal channel's operations: the stores this front owns, and the
/// turns it runs for Node (`COC_TURN_OWNER_<PROVIDER>=server`).
fn internal_registry(
    stores: &Stores,
    turns_here: Option<&TurnsHere>,
) -> Result<internal::Registry, String> {
    let turns = process_turn_owners().map_err(|error| error.to_string())?;
    let mut registry = stores.channel();
    if let Some(chats) = &stores.chats {
        turn_writes::TurnWrites::new(chats.clone()).register(&mut registry);
    }
    if turns.owner(TurnProvider::Acp) == StoreOwner::Server {
        acp_turns::AcpTurns::default().register(&mut registry);
        eprintln!("[coc-server] running ACP turns here ({}=server)", TurnProvider::Acp.env_var());
    }
    if turns.owner(TurnProvider::Claude) == StoreOwner::Server {
        // The queue's turns share its live sessions.
        turns_here
            .and_then(|here| here.claude.clone())
            .unwrap_or_else(|| claude_turns::ClaudeTurns::writing_to(stores.chats.clone()))
            .register(&mut registry);
        eprintln!(
            "[coc-server] running Claude turns here ({}=server)",
            TurnProvider::Claude.env_var()
        );
    }
    if turns.owner(TurnProvider::Codex) == StoreOwner::Server {
        codex_turns::CodexTurns::writing_to(stores.chats.clone()).register(&mut registry);
        eprintln!(
            "[coc-server] running Codex turns here ({}=server)",
            TurnProvider::Codex.env_var()
        );
    }
    if turns.owner(TurnProvider::Copilot) == StoreOwner::Server {
        copilot_turns::CopilotTurns::writing_to(stores.chats.clone()).register(&mut registry);
        eprintln!(
            "[coc-server] running Copilot CLI turns here ({}=server)",
            TurnProvider::Copilot.env_var()
        );
    }
    if let Some(TurnsHere { turns, .. }) = turns_here {
        turns.register(&mut registry);
    }
    if stores.agent_tools.is_some() {
        eprintln!(
            "[coc-server] serving agents their tools here ({}=server)",
            StoreId::AgentTools.env_var()
        );
    }
    Ok(registry)
}

/// Before the reason on the last line of a start that only the user can put right.
const CANNOT_START: &str = "[coc-server] CoC can't start: ";
/// Its exit code, sysexits' EX_CONFIG: starting again won't help.
const CANNOT_START_EXIT: i32 = 78;

/// How the server ended.
pub struct Ended {
    /// This process's exit code.
    pub code: i32,
    /// It answered before that.
    pub ready: bool,
    /// It was asked to stop.
    pub stopped: bool,
}

impl Ended {
    fn before_ready(code: i32) -> Self {
        Self { code, ready: false, stopped: false }
    }
}

/// Without this every program started here has this process's own streams open
/// too, as Windows gives them out, and what an agent leaves running then keeps
/// whoever reads this server's log waiting for its end.
#[cfg(windows)]
fn keep_streams() {
    use std::os::windows::io::{AsRawHandle, RawHandle};

    const HANDLE_FLAG_INHERIT: u32 = 1;
    #[link(name = "kernel32")]
    extern "system" {
        fn SetHandleInformation(handle: RawHandle, mask: u32, flags: u32) -> i32;
    }
    let streams = [
        std::io::stdin().as_raw_handle(),
        std::io::stdout().as_raw_handle(),
        std::io::stderr().as_raw_handle(),
    ];
    for stream in streams {
        // SAFETY: one that is missing or closed only makes the call fail.
        unsafe { SetHandleInformation(stream, HANDLE_FLAG_INHERIT, 0) };
    }
}

#[cfg(not(windows))]
fn keep_streams() {}

/// Run the front until it ends. The error is for a start that nobody could try.
pub fn run_to_end(options: cli::Options) -> Result<Ended, String> {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    malloc_limits::apply();
    keep_streams();
    serve_loop::take();
    if let Err(error) = owner_defaults::take(options.without_node) {
        eprintln!("{CANNOT_START}{error}");
        return Ok(Ended::before_ready(CANNOT_START_EXIT));
    }
    let entry = cli::entry(options.entry.clone()).ok_or(
        "cannot find packages/coc/dist/index.js; build packages/coc or pass --entry (or COC_SERVER_ENTRY)",
    )?;
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build();
    let runtime = runtime.map_err(|error| format!("cannot start the async runtime: {error}"))?;
    // `run` spawns the Node child from this (main) thread, which Linux's
    // parent-death signal is tied to.
    let ended = runtime.block_on(run(options, entry));
    // Do not wait for connection tasks (an open WebSocket) to wind down.
    runtime.shutdown_background();
    Ok(ended)
}

/// Run the front until the Node child exits.
async fn run(options: cli::Options, entry: std::path::PathBuf) -> Ended {
    // Read once, before anything listens: a bad switch stops the start.
    let owners = match ServiceOwners::from_env(services::SERVED) {
        Ok(owners) => owners,
        Err(error) => {
            eprintln!("[coc-server] {error}");
            return Ended::before_ready(2);
        }
    };
    let stores = match stores_for(&owners) {
        Ok(stores) => stores,
        Err(error) => {
            eprintln!("[coc-server] {error}");
            return Ended::before_ready(2);
        }
    };
    if let (Some(logs), false) = (&stores.logs, options.without_node) {
        if let Err(error) = log_lines::show(logs.clone()) {
            eprintln!("[coc-server] {error}");
            return Ended::before_ready(2);
        }
    }
    let turns_here = match chat_turns_here(&stores, &entry) {
        Ok(turns) => turns,
        Err(error) => {
            eprintln!("[coc-server] {error}");
            return Ended::before_ready(2);
        }
    };
    if process_turn_owners().is_ok_and(|owners| *owners != TurnOwners::default()) {
        let watched = std::env::current_exe().and_then(agent_work::enable);
        if let Err(error) = watched {
            eprintln!("[coc-server] cannot watch the agents: {error}");
            return Ended::before_ready(2);
        }
    }
    let missing = || match (process_store_owners(), process_turn_owners()) {
        (Ok(stores), Ok(turns)) => without_node::missing(stores, &owners, turns),
        // A bad switch has stopped the start above.
        _ => Vec::new(),
    };
    // Built once the child has named its address, which handlers may call.
    let local = Arc::new(OnceLock::new());
    let channel = match internal_registry(&stores, turns_here.as_ref()) {
        Ok(mut channel) => {
            relayed_calls::register(&mut channel, Arc::clone(&local));
            channel
        }
        Err(error) => {
            eprintln!("[coc-server] {error}");
            return Ended::before_ready(2);
        }
    };
    let listener = match TcpListener::bind((options.host.as_str(), options.port)).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("[coc-server] cannot listen on {}:{}: {error}", options.host, options.port);
            return Ended::before_ready(1);
        }
    };
    let public = match listener.local_addr() {
        Ok(public) => public,
        Err(error) => {
            eprintln!("[coc-server] cannot read the listening address: {error}");
            return Ended::before_ready(1);
        }
    };
    // Tests and wrappers read this line to learn a `--port 0` address.
    eprintln!("[coc-server] listening on http://{public}");
    let secret = match proxy::new_secret() {
        Ok(secret) => secret,
        Err(error) => {
            eprintln!("[coc-server] no randomness for the front secret: {error}");
            return Ended::before_ready(1);
        }
    };
    // The internal channel, where the child also says which port it got.
    let bound = internal::bind_loopback().await;
    let (internal, internal_port) = match bound
        .and_then(|listener| listener.local_addr().map(|addr| (listener, addr.port())))
    {
        Ok(bound) => bound,
        Err(error) => {
            eprintln!("[coc-server] cannot listen for the internal channel: {error}");
            return Ended::before_ready(1);
        }
    };
    let (listening_tx, listening) = watch::channel(None);
    let internal = tokio::spawn(internal::serve(
        internal,
        internal::Secret::new(&secret),
        channel,
        listening_tx,
    ));
    let command = NodeCommand {
        node: options.node,
        entry,
        extra: options.extra,
        piped_stdin: options.forward_stdin,
    };
    let front = FrontEnv {
        secret: secret.clone(),
        host: options.host.clone(),
        port: public.port(),
        internal_port,
    };
    let mut node = if options.without_node {
        None
    } else {
        match child::spawn(&command, &front) {
            Ok(node) => Some(node),
            Err(error) => {
                eprintln!(
                    "[coc-server] cannot start {} {}: {error}",
                    command.node.to_string_lossy(),
                    command.entry.display()
                );
                return Ended::before_ready(1);
            }
        }
    };
    let home = if options.without_node {
        let home = match own_start::Home::find(&command.extra, options.forward_stdin) {
            Ok(home) => home,
            Err(error) => {
                eprintln!("{CANNOT_START}{error}");
                return Ended::before_ready(CANNOT_START_EXIT);
            }
        };
        if let Err(error) = log_lines::open(home.log(), stores.logs.clone()) {
            eprintln!("{CANNOT_START}{error}");
            return Ended::before_ready(CANNOT_START_EXIT);
        }
        Some(home)
    } else {
        None
    };
    let mcp = home.as_ref().is_some_and(own_start::Home::mcp);
    let drain = home.as_ref().and_then(own_start::Home::drain);

    if let Some(mut child_stdin) = node.as_mut().and_then(|node| node.stdin.take()) {
        // A parent's control channel (the desktop app's shutdown requests):
        // copied as is; when this process's stdin ends, or this process dies,
        // the child's ends too, so it never outlives its parent.
        tokio::spawn(async move {
            let _ = tokio::io::copy(&mut tokio::io::stdin(), &mut child_stdin).await;
        });
    }

    let (ready_tx, ready_rx) = watch::channel(Readiness::Starting);
    let secret =
        hyper::header::HeaderValue::from_str(&secret).expect("hex is a valid header value");
    let gate = stores.phone_ports.as_ref().map(PhonePorts::gate);
    let front = Front::new_with_settings(
        secret.clone(),
        ready_rx,
        Arc::clone(&local),
        gate,
        stores.settings.clone(),
    );
    if let Some(ports) = &stores.phone_ports {
        ports.connect(&front);
    }
    let public_port = front.serve(listener, None, CancellationToken::new(), Duration::ZERO);
    let proxy = tokio::spawn(public_port);
    // Moving a large chat database takes minutes.
    let chats = stores.chats.clone();
    let moving = move || chats.as_ref().is_some_and(ChatDatabase::is_opening);
    let timeout = options.ready_timeout;
    let (opened, entry) = (stores.clone(), command.entry.clone());
    let address = (options.host.clone(), public.port());
    let served = Arc::clone(&local);
    let health = tokio::spawn(async move {
        match home {
            Some(home) => {
                let opened = own_start::open(opened, home, entry, address, served).await;
                let answers = opened.map_err(|error| format!("open the data folder: {error}"));
                let taken = match answers {
                    Ok(answers) => {
                        let answers = Arc::new(answers);
                        let taken = without_node::stand_in(Arc::clone(&answers)).await;
                        taken
                            .map(|addr| (addr, Some(answers)))
                            .map_err(|error| format!("take the Node server's place: {error}"))
                    }
                    Err(error) => Err(error),
                };
                taken.map_err(|error| eprintln!("[coc-server] cannot {error}")).ok()
            }
            None => {
                let healthy = child::wait_healthy(listening, timeout, moving).await;
                healthy.map(|addr| (addr, None))
            }
        }
    });
    tokio::pin!(health);
    let mut health_done = false;
    let mut signals = Signals::new();
    let startup_stop = CancellationToken::new();
    let (mut ready, mut stopped) = (false, false);
    let (without_node, controlled) = (options.without_node, options.forward_stdin);
    // Else the Node child reads it.
    let (asked, mut control) = tokio::sync::mpsc::unbounded_channel();
    if without_node && controlled {
        tokio::spawn(own_stop::listen(tokio::io::BufReader::new(tokio::io::stdin()), asked));
    }
    // Without Node, what gets ready to stop, and the wait for it.
    let mut own: Option<Arc<OwnAnswers>> = None;
    let mut stopping: Option<JoinHandle<()>> = None;

    let code = loop {
        tokio::select! {
            Some(may_finish) = control.recv() => {
                stopped = true;
                startup_stop.cancel();
                if stops_at_once(&own, &mut stopping, may_finish.then_some(Duration::MAX)) {
                    break 0;
                }
            }
            () = async { drop(stopping.as_mut().expect("it is stopping").await) }, if stopping.is_some() => {
                break 0;
            }
            () = async { own.as_ref().expect("it is ready").restart_asked().await }, if own.is_some() => {
                eprintln!("[coc-server] restarting");
                break own_stop::RESTART_EXIT;
            }
            status = exit_of(&mut node) => {
                break match status {
                    Ok(status) => child::exit_code(status),
                    Err(error) => {
                        eprintln!("[coc-server] lost the Node server: {error}");
                        1
                    }
                };
            }
            healthy = &mut health, if !health_done => {
                health_done = true;
                if let Ok(Some((upstream, own_answers))) = healthy {
                    let node = Upstream { addr: upstream, secret: secret.clone() };
                    if let Some(own) = &own_answers {
                        let _ = own.here.set(node.clone());
                    }
                    if let (Some(own), Some(here)) = (&own_answers, &turns_here) {
                        own.runs_turns(&here.turns);
                    }
                    if let (Some(delivery), Some(here)) = (&stores.chat_delivery, &turns_here) {
                        delivery.runs_turns(&node, here.turns.clone(), own_answers.is_some());
                    }
                    let services = local.get_or_init(|| {
                        if let Some(chats) = &stores.teams_chats {
                            tokio::spawn(chats.clone().relay(node.clone()));
                        }
                        if let Some(chats) = &stores.account_chats {
                            tokio::spawn(chats.clone().relay(node.clone()));
                        }
                        if let Some(connection) = &stores.teams_connection {
                            tokio::spawn(connection.clone().relay(node.clone()));
                        }
                        if let Some(whatsapp) = &stores.whatsapp {
                            tokio::spawn(whatsapp.clone().relay(node.clone()));
                        }
                        if let Some(sandboxes) = &stores.sandboxes {
                            sandboxes.connect(node.clone());
                        }
                        if let Some(terminals) = &stores.terminals {
                            terminals.connect(&node);
                        }
                        if let Some(servers) = &stores.language_servers {
                            servers.connect(&node);
                        }
                        if let Some(pages) = &stores.page_sockets {
                            pages.connect(&node);
                        }
                        if let Some(browser) = &stores.server_browser {
                            browser.connect(&node);
                        }
                        if let Some(pairings) = &stores.pairings {
                            pairings.connect(&node);
                        }
                        if let Some(tools) = &stores.agent_tools {
                            tools.connect(&node);
                        }
                        if let Some(extensions) = &stores.canvas_extensions {
                            extensions.connect(&node);
                        }
                        if let Some(status) = &stores.git_status {
                            status.connect(&node);
                        }
                        if let Some(skills) = &stores.chat_skills {
                            skills.connect(&node);
                        }
                        if let Some(turns) = &stores.turn_prompt {
                            turns.connect(&node);
                        }
                        if let Some(queue) = &stores.queue {
                            let dreams = stores.dreams.as_ref();
                            let turns = turns_here.iter().flat_map(|here| here.runners(&node, dreams));
                            let mut runners: Vec<Arc<dyn turns::Runner>> = turns.collect();
                            runners.push(Arc::new(turns::NodeRunner { node: node.clone() }));
                            if let Some(chats) = stores.chats.clone() {
                                let follow = services::ralph_follow::RalphFollow {
                                    node: node.clone(),
                                    chats,
                                    queues: queue.clone(),
                                    others: runners.clone(),
                                };
                                runners.insert(0, Arc::new(follow));
                            }
                            queue.start(node.clone(), runners);
                            if let Some(chats) = stores.chats.clone() {
                                let watches = PlanPrWatches::new(queue.clone(), chats);
                                tokio::spawn(watches.run(node.clone()));
                            }
                        }
                        if let Some(servers) = &stores.remote_servers {
                            servers.connect(&node);
                            servers.serve_locally_at(public);
                        }
                        if let Some(links) = &stores.peer_channel {
                            links.connect(&node);
                            if let Some(starts) = &stores.thread_starts {
                                links.start_threads(starts);
                            }
                            if let Some(moves) = &stores.thread_moves {
                                links.move_threads(moves);
                            }
                        }
                        if let Some(projects) = &stores.projects {
                            projects.start(&node);
                        }
                        let mut services = services::Registry::for_owners(&owners, &node, &stores);
                        if let Some(answers) = &own_answers {
                            answers.serve_health(&mut services);
                            answers.serve_mcp(&mut services, mcp);
                            if let Some(servers) = &stores.remote_servers {
                                services.relay_with(RemoteRelay::to(servers));
                            }
                        }
                        services
                    });
                    if let Some(links) = &stores.peer_channel {
                        links.answer_calls(services);
                    }
                    if !services.is_empty() {
                        eprintln!("[coc-server] answering here: {}", services.methods().join(", "));
                        let tally = services.tally();
                        tokio::spawn(async move {
                            let mut every = tokio::time::interval(TALLY_EVERY);
                            every.tick().await;
                            loop {
                                every.tick().await;
                                if let Some(line) = services::Tally::summary(&tally.take()) {
                                    eprintln!("[coc-server] last {} min: {line}", TALLY_EVERY.as_secs() / 60);
                                }
                            }
                        });
                    }
                    let completion = stores.prompt_completion.clone();
                    let completes = services.methods().contains(&services::chat_service::COMPLETE_PROMPT);
                    if let Some(completion) = completion.filter(|_| completes) {
                        tokio::spawn(completion.warm_up(node.clone()));
                    }
                    if let Some(delivery) = stores.chat_delivery.clone() {
                        tokio::spawn(delivery.start(node.clone()));
                    }
                    if let Some(timers) = stores.chat_timers.clone() {
                        tokio::spawn(timers.start(node.clone(), startup_stop.clone()));
                    }
                    if let Some(watches) = stores.pr_watches.clone() {
                        tokio::spawn(watches.start(node.clone()));
                    }
                    if let Some(dreams) = stores.dreams.clone() {
                        tokio::spawn(dreams.watch(node.clone()));
                    }
                    if let Some(runs) = stores.schedule_runs.clone() {
                        tokio::spawn(runs.start(node.clone()));
                    }
                    if let Some(sandboxes) = stores.sandboxes.clone() {
                        tokio::spawn(sandboxes.check_regularly(startup_stop.clone()));
                    }
                    if let Some(starts) = &stores.thread_starts {
                        starts.start(&node);
                        tokio::spawn(thread_runs::start(stores.clone(), startup_stop.clone()));
                    }
                    if let Some(plans) = stores.linked_plans.clone() {
                        tokio::spawn(plans.start(node.clone()));
                    }
                    if let Some(moves) = stores.thread_moves.clone() {
                        tokio::spawn(moves.start(node.clone()));
                    }
                    if let Some(results) = &stores.thread_results {
                        results.start(node.clone());
                    }
                    if let Some(replies) = stores.project_replies.clone() {
                        tokio::spawn(replies.start(node.clone()));
                    }
                    if let Some(messaging) = stores.messaging.clone() {
                        tokio::spawn(messaging.start(node.clone()));
                    }
                    if let Some(work) = stores.running_work.clone() {
                        tokio::spawn(work.watch(node.clone()));
                    }
                    if let Some(notes) = stores.notes_sync.clone() {
                        tokio::spawn(notes.start(node.clone(), startup_stop.clone()));
                    }
                    if let Some(auto_pull) = stores.auto_pull.clone() {
                        let (node, stop) = (node.clone(), startup_stop.clone());
                        tokio::spawn(async move { auto_pull.start(node, stop).await });
                    }
                    let _ = ready_tx.send(Readiness::Ready(upstream));
                    ready = true;
                    if let Some(file) = &options.ready_file {
                        if let Err(error) = std::fs::write(file, format!("{public}\n")) {
                            eprintln!("[coc-server] cannot write {}: {error}", file.display());
                        }
                    }
                    if options.open_page {
                        page::open(public);
                    }
                    if let Some(answers) = own_answers {
                        let archive = cli::is_without_script(&command.entry);
                        answers.start_extensions(&command.node, archive).await;
                        answers.begin().await;
                        own = Some(answers);
                        eprintln!("[coc-server] ready, without Node");
                        let missing = missing();
                        if !missing.is_empty() {
                            eprintln!(
                                "[coc-server] missing is what these leave to Node: {}",
                                missing.join(", ")
                            );
                        }
                        continue;
                    }
                    eprintln!("[coc-server] ready: proxying to the Node server on {upstream}");
                    // The first RPC the front makes itself, typed by coc-api.
                    match rpc::get_server(upstream).await {
                        Ok(server) => eprintln!(
                            "[coc-server] Node server {} {} (identity {}, API {})",
                            server.name, server.version, server.identity, server.api_version
                        ),
                        Err(error) => eprintln!("[coc-server] ServerService/GetServer failed: {error}"),
                    }
                } else if options.without_node {
                    break 1;
                } else {
                    let _ = ready_tx.send(Readiness::Failed);
                    eprintln!(
                        "[coc-server] the Node server did not answer /api/health within {}s; stopping it",
                        options.ready_timeout.as_secs()
                    );
                    if let Some(node) = &mut node {
                        child::forward_signal(node, child::SIGTERM);
                    }
                }
            }
            signal = signals.recv() => {
                stopped = true;
                startup_stop.cancel();
                match &mut node {
                    Some(node) => child::forward_signal(node, signal),
                    None if stops_at_once(&own, &mut stopping, drain) => break 0,
                    None => {}
                }
            }
        }
    };
    startup_stop.cancel();
    // Last, so that whoever started this process shows the reason.
    let code = match stores.chats.as_ref().and_then(ChatDatabase::failure) {
        Some(reason) => {
            startup_retry::end();
            eprintln!("{CANNOT_START}{reason}");
            CANNOT_START_EXIT
        }
        None => code,
    };
    proxy.abort();
    internal.abort();
    stores.close_chat_apps().await;
    if let Some(pairings) = &stores.pairings {
        pairings.close_all();
    }
    if let Some(voice) = &stores.voice {
        voice.stop();
    }
    if let Some(terminals) = &stores.terminals {
        terminals.stop();
    }
    if let Some(servers) = &stores.remote_servers {
        servers.stop();
    }
    if let Some(links) = &stores.peer_channel {
        links.stop();
    }
    if let Some(servers) = &stores.language_servers {
        servers.stop().await;
    }
    if let Some(browser) = &stores.server_browser {
        browser.stop().await;
    }
    if let Some(extensions) = &stores.canvas_extensions {
        extensions.stop().await;
    }
    if let Some(scripts) = &stores.tool_scripts {
        scripts.stop().await;
    }
    if let Some(clients) = &stores.mcp_client {
        clients.stop().await;
    }
    stores.shell_scripts.close().await;
    // Known before their agents stop: a child of one that has is nobody's.
    let cut_off = tokio::task::spawn_blocking(agent_work::capture).await;
    if let Some(TurnsHere { turns, .. }) = &turns_here {
        turns.stop().await;
    }
    let ended = match cut_off {
        Ok(agents) => tokio::task::spawn_blocking(move || agent_work::end(&agents)).await,
        Err(error) => Err(error),
    };
    if let Err(error) = ended {
        eprintln!("[coc-server] running agents were not ended with the server: {error}");
    }
    Ended { code, ready, stopped }
}

/// Have what stands in for Node get ready to stop, which `stopping` then waits
/// for up to `limit`. True when nothing does, or when this was asked before.
fn stops_at_once(
    own: &Option<Arc<OwnAnswers>>,
    stopping: &mut Option<JoinHandle<()>>,
    limit: Option<Duration>,
) -> bool {
    let (Some(own), None) = (own, &stopping) else { return true };
    if let Some(limit) = limit.filter(|limit| *limit < Duration::MAX) {
        let seconds = limit.as_secs_f64();
        eprintln!("[coc-server] waiting up to {seconds} s for the queues; ask again to stop now");
    }
    *stopping = Some(tokio::spawn(Arc::clone(own).stop(limit)));
    false
}

/// How the Node child ends; without one, never.
async fn exit_of(node: &mut Option<Child>) -> io::Result<ExitStatus> {
    match node {
        Some(node) => node.wait().await,
        None => std::future::pending().await,
    }
}

/// Termination requests to forward to the child: SIGINT, SIGTERM and SIGHUP
/// on Unix, Ctrl+C on Windows.
struct Signals {
    #[cfg(unix)]
    streams: Vec<(i32, tokio::signal::unix::Signal)>,
}

impl Signals {
    fn new() -> Self {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            let streams = [libc::SIGINT, libc::SIGTERM, libc::SIGHUP]
                .into_iter()
                .filter_map(|n| signal(SignalKind::from_raw(n)).ok().map(|s| (n, s)))
                .collect();
            Self { streams }
        }
        #[cfg(not(unix))]
        Self {}
    }

    async fn recv(&mut self) -> i32 {
        #[cfg(unix)]
        {
            let futures = self.streams.iter_mut().map(|(n, s)| {
                let n = *n;
                Box::pin(async move {
                    s.recv().await;
                    n
                })
            });
            futures_select_all(futures).await
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
            child::SIGTERM
        }
    }
}

/// First of several futures to finish (pending forever when there are none).
#[cfg(unix)]
async fn futures_select_all<F: std::future::Future<Output = i32> + Unpin>(
    futures: impl Iterator<Item = F>,
) -> i32 {
    let mut futures: Vec<F> = futures.collect();
    std::future::poll_fn(move |cx| {
        for future in futures.iter_mut() {
            if let std::task::Poll::Ready(n) = std::pin::Pin::new(future).poll(cx) {
                return std::task::Poll::Ready(n);
            }
        }
        std::task::Poll::Pending
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store_owners(vars: &[(&str, &str)]) -> StoreOwners {
        let vars: Vec<(String, String)> =
            vars.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
        StoreOwners::from_env(|name| vars.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()))
            .unwrap()
    }

    fn service_owners(service: &str) -> ServiceOwners {
        let vars = [(env_var(service), "server".to_owned())];
        ServiceOwners::from_vars(services::SERVED, vars).unwrap()
    }

    #[test]
    fn the_remote_servers_need_the_database() {
        let alone = [("COC_STORE_OWNER_REMOTE_SERVERS", "server")];
        let error =
            check_needs(&store_owners(&alone), &ServiceOwners::default(), &TurnOwners::default())
                .unwrap_err();
        assert!(error.contains("needs COC_STORE_OWNER_SQLITE=server"), "{error}");
        let both = [alone[0], ("COC_STORE_OWNER_SQLITE", "server")];
        assert_eq!(
            check_needs(&store_owners(&both), &ServiceOwners::default(), &TurnOwners::default()),
            Ok(())
        );
    }

    #[test]
    fn a_service_starts_only_with_the_stores_it_names() {
        for &(service, needs) in services::SERVICE_STORES {
            assert!(services::SERVED.contains(&service), "{service}");
            assert!(!needs.is_empty(), "{service}");
            let error =
                check_needs(&store_owners(&[]), &service_owners(service), &TurnOwners::default());
            let expected = format!(
                "{}=server needs {}=server: a service moves after the stores it uses",
                env_var(service),
                needs[0].env_var()
            );
            assert_eq!(error, Err(expected));
            let owned: Vec<(String, &str)> =
                needs.iter().map(|store| (store.env_var(), "server")).collect();
            let owned: Vec<(&str, &str)> = owned.iter().map(|(k, v)| (k.as_str(), *v)).collect();
            assert_eq!(
                check_needs(
                    &store_owners(&owned),
                    &service_owners(service),
                    &TurnOwners::default()
                ),
                Ok(())
            );
        }
    }

    #[test]
    fn the_stores_in_the_chat_database_need_it() {
        let check = |vars: &[(&str, &str)]| {
            check_needs(&store_owners(vars), &ServiceOwners::default(), &TurnOwners::default())
        };
        for store in ["COC_STORE_OWNER_QUEUE", "COC_STORE_OWNER_SANDBOXES"] {
            let error = check(&[(store, "server")]).unwrap_err();
            assert!(
                error.starts_with(&format!("{store}=server needs COC_STORE_OWNER_SQLITE=server"))
            );
            assert_eq!(check(&[(store, "server"), ("COC_STORE_OWNER_SQLITE", "server")]), Ok(()));
        }
    }

    #[test]
    fn the_services_that_moved_with_their_stores_name_them() {
        let needs = |service: &str| {
            services::SERVICE_STORES.iter().find(|(s, _)| *s == service).map(|(_, n)| n.to_vec())
        };
        assert_eq!(needs(services::comment_service::SERVICE), Some(vec![StoreId::Comments]));
        assert_eq!(
            needs(services::automation_service::SERVICE),
            Some(services::automation_service::STORES.to_vec())
        );
        assert_eq!(
            needs(services::chat_service::SERVICE),
            Some(vec![StoreId::Sqlite, StoreId::Queue])
        );
        assert_eq!(
            needs(services::project_service::SERVICE),
            Some(vec![StoreId::Sqlite, StoreId::GitStatus, StoreId::Sandboxes])
        );
        assert_eq!(
            needs(services::server_service::SERVICE),
            Some(vec![StoreId::Sqlite, StoreId::Settings, StoreId::RemoteServers])
        );
        assert_eq!(
            needs(services::setting_service::SERVICE),
            Some(vec![StoreId::Settings, StoreId::Accounts])
        );
    }
}
