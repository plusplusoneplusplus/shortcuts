//! Which process owns each store: the Node server (`node`, the default for
//! every store) or the Rust front `coc-server` (`server`).
//!
//! A store has exactly one owner. The owner opens it; the other process must
//! not, and reaches it through the internal channel instead (see
//! `rust/server/src/internal.rs` and `src/internal-channel.ts`). Moving a store
//! to `server` is a per-store switch, read once per process from the
//! environment: `COC_STORE_OWNER_<ID>=server|node`, `<ID>` being the store id
//! upper-cased (`COC_STORE_OWNER_COMMENTS`). The front's Node child
//! inherits its environment, so both processes read the same owners.
//!
//! Unset or empty means `node`, but `coc-server` first sets the switches that
//! are on by default (`rust/server/src/owner_defaults.rs`). Any other value than
//! `node` or `server` is a configuration error, so a typo never silently picks
//! an owner. So is `node` for one of [`ONLY_IN_SERVER`].

use std::fmt;
use std::sync::OnceLock;

/// The process that opens a store.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoreOwner {
    /// The Node server (`coc serve`) opens it in-process. The default.
    Node,
    /// The Rust front (`coc-server`) opens it; Node reaches it over the
    /// internal channel.
    Server,
}

impl StoreOwner {
    /// An owner as the environment spells it: `node` or `server`, trimmed and
    /// in any case; empty is `node`. `None` for anything else. Store owners
    /// and service owners (`service_owner`) read their variables through this.
    pub fn parse(raw: &str) -> Option<StoreOwner> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "node" => Some(StoreOwner::Node),
            "server" => Some(StoreOwner::Server),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            StoreOwner::Node => "node",
            StoreOwner::Server => "server",
        }
    }
}

impl fmt::Display for StoreOwner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The stores that have an owner switch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum StoreId {
    /// Web page comments under the data dir (`PageCommentStore`). Task, diff
    /// and note comments are elsewhere (task and diff ones in `Sqlite`).
    Comments,
    /// Schedule files: user schedules and repo schedule overrides under the
    /// data dir, and `.github/schedules/` in the repos.
    Schedules,
    /// `accounts.json`: the connected accounts, their rules and bindings.
    /// Only its changes have an owner; any process reads the file.
    Accounts,
    /// The Messages view's Teams chats: the live connection, the local message
    /// store and `messaging/teams-chats.json`.
    TeamsChats,
    /// The Messages view's Slack and Telegram accounts: their sign-ins and live
    /// connections, and `messaging/<network>.json` and `<network>-store`.
    AccountChats,
    /// The Teams channel bridge: `teams-messaging.json`, its connection and the
    /// attempts to connect. Any process reads the file.
    TeamsConnection,
    /// The WhatsApp connection: the linked device, its settings and its sign-in,
    /// `messaging/whatsapp/native`.
    Whatsapp,
    /// Phone pairing: the open windows, `devices.json` and CoC's lines in
    /// `authorized_keys`. Any process reads `devices.json`.
    Pairings,
    /// The ports phones come in through and the gate that checks them
    /// (`rust/server/src/phone_ports.rs`), with `tailnet.json` and `tunnel-phone.json`.
    PhonePorts,
    /// The dashboard's page, scripts and other files, and the icon
    /// (`rust/server/src/web_pages.rs`). Any process reads the files.
    WebPages,
    /// Voice dictation: whisper.cpp's downloads and warm server, and the
    /// learned fixes, `voice/dictation-fixes.json`.
    Voice,
    /// The sandboxes: their folders, shared clones and locks (`core::sandboxes::engine`).
    Sandboxes,
    /// The web terminal: its shells and `repos/<repo>/terminals`.
    Terminals,
    /// The running language servers and the editors attached to them.
    LanguageServers,
    /// The dashboard's live connections (`/ws`) and the requests sent to one open
    /// window over them (`core::live_relays`).
    PageSockets,
    /// The server's own Chromium, its pages and who watches them (`/ws/browser`).
    ServerBrowser,
    /// The running canvas extensions.
    CanvasExtensions,
    /// `run_tool_script`'s connections to a turn's MCP servers.
    McpClient,
    /// The sign-ins to MCP servers that wait for somebody, in memory
    /// (`rust/server/src/mcp_sign_ins.rs`). Needs `Sqlite` moved too.
    McpSignIns,
    /// The running scripts of `run_tool_script`.
    ToolScripts,
    /// The models and plan usage the agents' command line tools report.
    AgentCatalog,
    /// The skills a chat's agent gets, and `skills-effective/`, where they are
    /// put together for it.
    ChatSkills,
    /// The remote servers: their records (in `Sqlite`, which this one needs), and
    /// the `ssh` and `devtunnel` connections to them.
    RemoteServers,
    /// CoC's own agent tools: the endpoint agents call them on, and the tools that
    /// run there (`rust/server/src/agent_tools.rs`). Needs `Sqlite` moved too.
    AgentTools,
    /// The server's recent log lines, which `WatchLogs` shows (not the log files).
    Logs,
    /// The main SQLite database.
    Sqlite,
    /// Git operation jobs, `git-ops.json` per repo (`GitOpsStore`).
    GitOps,
    /// The repos' git status that the repo lists show, in memory
    /// (`rust/server/src/services/repo_status.rs`). Needs `Sqlite` moved too.
    GitStatus,
    /// The settings files, `config.yaml` and `preferences.json` (`core::settings_files`):
    /// their writes.
    Settings,
    /// The task queues, `queue_*` tables in `Sqlite`, and which task starts
    /// next (`rust/server/src/task_queues.rs`). Needs `Sqlite` moved too.
    Queue,
    /// The clocks of chats' repeating messages (crons) and wake-ups, and what each
    /// does when it is due (`rust/server/src/chat_timers.rs`). Needs `Sqlite` moved too.
    ChatTimers,
    /// The server's own messages to chats, and the lock on each chat that every
    /// change of it takes, in both processes (`rust/server/src/chat_delivery.rs`).
    /// Needs `Sqlite` and `Queue` moved too.
    ChatDelivery,
    /// The clocks of the pull request watches (CI auto-fix), and what each does
    /// when it is due (`rust/server/src/pr_watches.rs`). Needs `Sqlite` moved too.
    PrWatches,
    /// What starts the schedules, and their runs (`rust/server/src/schedule_runs.rs`).
    /// Needs `Schedules`, `Sqlite` and `Queue` moved too.
    ScheduleRuns,
    /// What keeps projects tidy on its own: moving repo chats into their project,
    /// archiving resolved threads, thread reminders
    /// (`rust/server/src/services/project_upkeep.rs`). Needs `Sqlite` moved too.
    Projects,
    /// The server-to-server event channel: `peer-channel.db` with its shared
    /// data, the links to the peers this server dials, and `PeerService`.
    PeerChannel,
    /// What brings the replies to messages between projects back to the chat that
    /// asked (`rust/server/src/project_replies.rs`). Needs `Sqlite` and `Queue`
    /// moved too.
    ProjectReplies,
    /// What the chat apps do with messages: commands, requests, answers,
    /// questions and job notices, for WhatsApp and Teams at once, since they
    /// share a file (`rust/server/src/messaging.rs`). Needs `Whatsapp`,
    /// `TeamsConnection`, `Sqlite`, `Queue`, `Settings` and `AgentCatalog` moved too.
    Messaging,
    /// When a repo dreams, and running the dreams (`rust/server/src/dreams.rs`).
    /// Needs `Sqlite` and `Queue` moved too.
    Dreams,
    /// The automatic commits of the notes folders and My Work's copy on a Git
    /// remote (`rust/server/src/notes_sync.rs`). Needs `Settings` and
    /// `AgentCatalog` moved too.
    NotesSync,
    /// Commands that chats left running, and tasks that hang or were marked
    /// failed (`rust/server/src/running_work.rs`). Needs `Sqlite` and `Queue`
    /// moved too.
    RunningWork,
    /// What follows a chat turn that ran here: compacting the chat, the
    /// messages that waited, the plan file and the crons and pull request
    /// watches that started it (`rust/server/src/turn_after.rs`). Needs
    /// `Sqlite`, `Queue`, `ChatDelivery`, `ChatTimers` and `PrWatches` moved too.
    TurnAfter,
}

impl StoreId {
    pub const ALL: [StoreId; 42] = [
        StoreId::Comments,
        StoreId::Schedules,
        StoreId::Accounts,
        StoreId::TeamsChats,
        StoreId::AccountChats,
        StoreId::TeamsConnection,
        StoreId::Whatsapp,
        StoreId::Pairings,
        StoreId::PhonePorts,
        StoreId::WebPages,
        StoreId::Voice,
        StoreId::Sandboxes,
        StoreId::Terminals,
        StoreId::LanguageServers,
        StoreId::PageSockets,
        StoreId::ServerBrowser,
        StoreId::CanvasExtensions,
        StoreId::McpClient,
        StoreId::McpSignIns,
        StoreId::ToolScripts,
        StoreId::AgentCatalog,
        StoreId::ChatSkills,
        StoreId::RemoteServers,
        StoreId::AgentTools,
        StoreId::Logs,
        StoreId::Sqlite,
        StoreId::GitOps,
        StoreId::GitStatus,
        StoreId::Settings,
        StoreId::Queue,
        StoreId::ChatTimers,
        StoreId::ChatDelivery,
        StoreId::PrWatches,
        StoreId::ScheduleRuns,
        StoreId::Projects,
        StoreId::PeerChannel,
        StoreId::ProjectReplies,
        StoreId::Messaging,
        StoreId::Dreams,
        StoreId::NotesSync,
        StoreId::RunningWork,
        StoreId::TurnAfter,
    ];

    /// The id used in the environment, the TS API and channel paths.
    pub fn as_str(self) -> &'static str {
        match self {
            StoreId::Comments => "comments",
            StoreId::Schedules => "schedules",
            StoreId::Accounts => "accounts",
            StoreId::TeamsChats => "teams_chats",
            StoreId::AccountChats => "account_chats",
            StoreId::TeamsConnection => "teams_connection",
            StoreId::Whatsapp => "whatsapp",
            StoreId::Pairings => "pairings",
            StoreId::PhonePorts => "phone_ports",
            StoreId::WebPages => "web_pages",
            StoreId::Voice => "voice",
            StoreId::Sandboxes => "sandboxes",
            StoreId::Terminals => "terminals",
            StoreId::LanguageServers => "language_servers",
            StoreId::PageSockets => "page_sockets",
            StoreId::ServerBrowser => "server_browser",
            StoreId::CanvasExtensions => "canvas_extensions",
            StoreId::McpClient => "mcp_client",
            StoreId::McpSignIns => "mcp_sign_ins",
            StoreId::ToolScripts => "tool_scripts",
            StoreId::AgentCatalog => "agent_catalog",
            StoreId::ChatSkills => "chat_skills",
            StoreId::RemoteServers => "remote_servers",
            StoreId::AgentTools => "agent_tools",
            StoreId::Logs => "logs",
            StoreId::Sqlite => "sqlite",
            StoreId::GitOps => "git_ops",
            StoreId::GitStatus => "git_status",
            StoreId::Settings => "settings",
            StoreId::Queue => "queue",
            StoreId::ChatTimers => "chat_timers",
            StoreId::ChatDelivery => "chat_delivery",
            StoreId::PrWatches => "pr_watches",
            StoreId::ScheduleRuns => "schedule_runs",
            StoreId::Projects => "projects",
            StoreId::PeerChannel => "peer_channel",
            StoreId::ProjectReplies => "project_replies",
            StoreId::Messaging => "messaging",
            StoreId::Dreams => "dreams",
            StoreId::NotesSync => "notes_sync",
            StoreId::RunningWork => "running_work",
            StoreId::TurnAfter => "turn_after",
        }
    }

    /// The environment variable that sets this store's owner.
    pub fn env_var(self) -> String {
        format!("COC_STORE_OWNER_{}", self.as_str().to_ascii_uppercase())
    }

    pub fn parse(id: &str) -> Option<StoreId> {
        StoreId::ALL.into_iter().find(|store| store.as_str() == id)
    }
}

/// Whether an environment variable is one of the Rust switches
/// (`COC_STORE_OWNER_*`, `COC_SERVICE_OWNER_*`, `COC_TURN_OWNER_*`, the two
/// front ones and `COC_SERVER_WITHOUT_NODE`). They belong to the CoC server alone: what it starts must not
/// inherit them, or a CoC started there would run with them too (coc's
/// `server/owner-switches.ts`).
pub fn is_rust_switch(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    ["COC_STORE_OWNER_", "COC_SERVICE_OWNER_", "COC_TURN_OWNER_"]
        .iter()
        .any(|prefix| name.starts_with(prefix))
        || ["COC_SERVE_RUST_FRONT", "COC_DESKTOP_RUST_FRONT", "COC_SERVER_WITHOUT_NODE"]
            .contains(&name.as_str())
}

impl fmt::Display for StoreId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The stores that only `coc-server` can open: the Node server has no code for
/// them, so `=node` is refused, and one that runs alone says that it needs
/// `coc-server` (coc's `needs-rust-server.ts`).
pub const ONLY_IN_SERVER: &[StoreId] = &[
    StoreId::PageSockets,
    StoreId::WebPages,
    StoreId::Voice,
    StoreId::Terminals,
    StoreId::Logs,
    StoreId::McpSignIns,
    StoreId::PrWatches,
    StoreId::GitStatus,
    StoreId::Comments,
    StoreId::Schedules,
    StoreId::ScheduleRuns,
    StoreId::RemoteServers,
    StoreId::GitOps,
    StoreId::NotesSync,
    StoreId::ChatTimers,
    StoreId::ServerBrowser,
    StoreId::LanguageServers,
    StoreId::Dreams,
    StoreId::CanvasExtensions,
    StoreId::Projects,
    StoreId::RunningWork,
    StoreId::ProjectReplies,
    StoreId::ChatDelivery,
    StoreId::ToolScripts,
    StoreId::McpClient,
    StoreId::PeerChannel,
    StoreId::Pairings,
    StoreId::PhonePorts,
    StoreId::TeamsConnection,
    StoreId::TeamsChats,
    StoreId::Whatsapp,
    StoreId::AccountChats,
    StoreId::Messaging,
];

/// A bad `COC_STORE_OWNER_*` value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoreOwnerConfigError {
    pub variable: String,
    pub value: String,
}

impl fmt::Display for StoreOwnerConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if StoreOwner::parse(&self.value) == Some(StoreOwner::Node) {
            return write!(
                f,
                "{}=node can't be used: only coc-server has this part. Remove the setting",
                self.variable
            );
        }
        write!(
            f,
            "{}={:?} is not a store owner (expected `node` or `server`)",
            self.variable, self.value
        )
    }
}

impl std::error::Error for StoreOwnerConfigError {}

/// Every store's owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoreOwners {
    owners: [(StoreId, StoreOwner); StoreId::ALL.len()],
}

impl Default for StoreOwners {
    /// Everything in Node.
    fn default() -> Self {
        Self { owners: StoreId::ALL.map(|id| (id, StoreOwner::Node)) }
    }
}

impl StoreOwners {
    /// Read `COC_STORE_OWNER_<ID>` for every store through `env`.
    pub fn from_env(env: impl Fn(&str) -> Option<String>) -> Result<Self, StoreOwnerConfigError> {
        let mut owners = Self::default();
        for (id, owner) in owners.owners.iter_mut() {
            let variable = id.env_var();
            let Some(raw) = env(&variable) else { continue };
            let gone = |to: &StoreOwner| {
                *to == StoreOwner::Node && !raw.trim().is_empty() && ONLY_IN_SERVER.contains(id)
            };
            match StoreOwner::parse(&raw).filter(|to| !gone(to)) {
                Some(to) => *owner = to,
                None => return Err(StoreOwnerConfigError { variable, value: raw }),
            }
        }
        Ok(owners)
    }

    pub fn owner(&self, id: StoreId) -> StoreOwner {
        self.owners.iter().find(|(store, _)| *store == id).map_or(StoreOwner::Node, |(_, o)| *o)
    }

    /// `(id, owner)` for every store, in [`StoreId::ALL`] order.
    pub fn iter(&self) -> impl Iterator<Item = (StoreId, StoreOwner)> + '_ {
        self.owners.iter().copied()
    }

    /// Ok when the Node server may open `id` in-process; else the error to
    /// show (the store belongs to `coc-server`).
    pub fn check_node_may_open(&self, id: StoreId) -> Result<(), String> {
        match self.owner(id) {
            StoreOwner::Node => Ok(()),
            StoreOwner::Server => Err(format!(
                "store `{id}` is owned by coc-server ({}=server): the Node server must not open it \
                 and has to reach it through the internal channel",
                id.env_var()
            )),
        }
    }
}

/// This process's owners, read from the environment on first use and fixed
/// from then on.
pub fn process_store_owners() -> Result<&'static StoreOwners, StoreOwnerConfigError> {
    static OWNERS: OnceLock<Result<StoreOwners, StoreOwnerConfigError>> = OnceLock::new();
    OWNERS
        .get_or_init(|| StoreOwners::from_env(|key| std::env::var(key).ok()))
        .as_ref()
        .map_err(Clone::clone)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owners(vars: &[(&str, &str)]) -> Result<StoreOwners, StoreOwnerConfigError> {
        StoreOwners::from_env(|key| {
            vars.iter().find(|(k, _)| *k == key).map(|(_, v)| (*v).to_owned())
        })
    }

    #[test]
    fn everything_is_node_by_default() {
        let o = owners(&[]).unwrap();
        assert_eq!(o, StoreOwners::default());
        for id in StoreId::ALL {
            assert_eq!(o.owner(id), StoreOwner::Node);
            assert!(o.check_node_may_open(id).is_ok());
        }
    }

    #[test]
    fn reads_each_store_from_its_own_variable() {
        let o = owners(&[
            ("COC_STORE_OWNER_COMMENTS", " Server "),
            ("COC_STORE_OWNER_SCHEDULES", "server"),
            ("COC_STORE_OWNER_SQLITE", "node"),
        ])
        .unwrap();
        assert_eq!(o.owner(StoreId::Schedules), StoreOwner::Server);
        assert_eq!(o.owner(StoreId::Comments), StoreOwner::Server);
        assert_eq!(o.owner(StoreId::Sqlite), StoreOwner::Node);
        let error = o.check_node_may_open(StoreId::Comments).unwrap_err();
        assert!(error.contains("store `comments` is owned by coc-server"), "{error}");
        assert!(error.contains("COC_STORE_OWNER_COMMENTS=server"), "{error}");
        assert!(o.check_node_may_open(StoreId::Sqlite).is_ok());
    }

    #[test]
    fn empty_is_node_and_unknown_values_are_errors() {
        assert_eq!(
            owners(&[("COC_STORE_OWNER_COMMENTS", "")]).unwrap().owner(StoreId::Comments),
            StoreOwner::Node
        );
        let error = owners(&[("COC_STORE_OWNER_SQLITE", "sever")]).unwrap_err();
        assert_eq!(error.variable, "COC_STORE_OWNER_SQLITE");
        assert_eq!(error.value, "sever");
        assert!(error.to_string().contains("expected `node` or `server`"));
    }

    #[test]
    fn a_part_without_node_code_cannot_go_back_to_node() {
        for id in ONLY_IN_SERVER {
            let variable = id.env_var();
            let error = owners(&[(&variable, " Node ")]).unwrap_err().to_string();
            assert!(error.starts_with(&format!("{variable}=node can't be used")), "{error}");
            assert_eq!(owners(&[(&variable, " ")]).unwrap().owner(*id), StoreOwner::Node);
            assert_eq!(owners(&[(&variable, "server")]).unwrap().owner(*id), StoreOwner::Server);
        }
    }

    #[test]
    fn ids_round_trip() {
        for id in StoreId::ALL {
            assert_eq!(StoreId::parse(id.as_str()), Some(id));
        }
        assert_eq!(StoreId::parse("COMMENTS"), None);
        assert_eq!(StoreId::Comments.env_var(), "COC_STORE_OWNER_COMMENTS");
        // The notes index has no switch: coc-server never read it.
        assert_eq!(StoreId::parse("notes_index"), None);
        let listed: Vec<_> = StoreOwners::default().iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(
            listed,
            [
                "comments",
                "schedules",
                "accounts",
                "teams_chats",
                "account_chats",
                "teams_connection",
                "whatsapp",
                "pairings",
                "phone_ports",
                "web_pages",
                "voice",
                "sandboxes",
                "terminals",
                "language_servers",
                "page_sockets",
                "server_browser",
                "canvas_extensions",
                "mcp_client",
                "mcp_sign_ins",
                "tool_scripts",
                "agent_catalog",
                "chat_skills",
                "remote_servers",
                "agent_tools",
                "logs",
                "sqlite",
                "git_ops",
                "git_status",
                "settings",
                "queue",
                "chat_timers",
                "chat_delivery",
                "pr_watches",
                "schedule_runs",
                "projects",
                "peer_channel",
                "project_replies",
                "messaging",
                "dreams",
                "notes_sync",
                "running_work",
                "turn_after"
            ]
        );
    }

    #[test]
    fn knows_every_rust_switch() {
        for name in [
            "COC_STORE_OWNER_QUEUE",
            "COC_TURN_OWNER_X",
            "coc_service_owner_y",
            "COC_SERVE_RUST_FRONT",
            "COC_SERVER_WITHOUT_NODE",
        ] {
            assert!(is_rust_switch(name), "{name}");
        }
        for name in ["COC_DATA_DIR", "PATH", "COC_SERVE_RUST_FRONT_X"] {
            assert!(!is_rust_switch(name), "{name}");
        }
    }
}
