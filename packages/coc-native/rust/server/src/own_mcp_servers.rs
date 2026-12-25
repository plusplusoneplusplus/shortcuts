//! How a repo's MCP servers are and what signing in to them takes, when no
//! Node server runs ([`crate::own_answers`]): the queries `mcp-server-state`,
//! `mcp-sign-in` and `mcp-sign-in-completed`. Node's words for them are in
//! coc's `server/routes/mcp-config-ops.ts`, `server/mcp/mcp-tools-discovery.ts`
//! and `server/mcp-oauth/front-mcp-sign-ins.ts`.
//!
//! A server's state is what its sign-in says ([`Mode`] tells whose), unless
//! it was connected to within the last [`SEEN_FOR`]. Connecting lists its
//! tools: over Copilot's CLI for the remote ones whose sign-ins Copilot keeps,
//! directly for the others. The Microsoft Teams server always gets the token of
//! CoC's own account. No answer or log line has a token or a server's config.
//!
//! On purpose unlike Node: the settings are read for each question, so a changed
//! provider needs no restart.

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use auth::{AuthError, ErrorCode};
use bytes::Bytes;
use coc_base::CancellationToken;
use coc_native_core::forge_skills::node_path;
use coc_native_core::mcp_client::{Endpoint, McpScope, ScopeOptions, Server};
use coc_native_core::mcp_oauth::{
    now_ms, read_mcp_server_auth, read_os_secret, AuthInfo, AuthStatus, ClaudeStore,
    ClaudeStoreOptions, CodexStore, CodexStoreOptions, PendingMcpOAuth,
};
use coc_native_core::project_activity;
use coc_native_core::ralph::json::Js;
use futures_util::future::FutureExt;
use futures_util::stream::{self, StreamExt};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::time::{sleep, timeout};

use crate::agent_catalog::Launch;
use crate::chat_database::ChatDatabase;
use crate::copilot_cli::CopilotCli;
use crate::copilot_clis::CliSettings;
use crate::live_config::LiveConfig;
use crate::mcp_sign_ins::session::McpSession;
use crate::mcp_sign_ins::teams::TEAMS;
use crate::mcp_sign_ins::McpSignIns;
use crate::own_providers::{platform, OwnProviders};
use crate::services::mcp_servers::resolved;
use crate::services::sandbox_service::blocking;
use crate::services::{Answer, Codec, Registry};
use crate::stores::Stores;
use crate::turn_end::to_value;
use crate::wsl_agent::{host_folder, WslAgent, WslAgents};

const SEND_MESSAGE: &str = "coc.v1.ChatService/SendMessage";
/// How long what a connection showed counts.
const SEEN_FOR: Duration = Duration::from_secs(30);
/// How long a server gets to connect and list its tools.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const PROBES_AT_ONCE: usize = 4;
const LOOK_EVERY: Duration = Duration::from_millis(100);

/// Who keeps the sign-ins to remote servers: the default provider.
#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Copilot,
    Claude,
    Codex,
    Nobody,
}

/// What connecting to a server showed.
struct Seen {
    /// Of the probe, so that a slow older one doesn't replace a newer.
    sequence: u64,
    status: &'static str,
    at: Instant,
}

/// Where the providers keep their sign-ins.
struct Tokens {
    copilot: PathBuf,
    claude: ClaudeStore,
    codex: CodexStore,
    /// Reads a secret of this computer's keychain.
    secret: fn(&str, &str) -> Option<String>,
}

pub struct OwnMcpServers {
    settings: LiveConfig,
    chats: ChatDatabase,
    providers: Arc<OwnProviders>,
    sign_ins: McpSignIns,
    served: Arc<OnceLock<Registry>>,
    data_dir: PathBuf,
    home: PathBuf,
    tokens: Arc<Tokens>,
    /// By [`key`].
    seen: Mutex<HashMap<String, Seen>>,
    probes: AtomicU64,
    wsl: Result<WslAgents, String>,
}

/// Where the Copilot CLI that lists tools runs.
enum Place {
    Here(Launch),
    /// In the distribution of a sandbox, whose own CLI has other files.
    Wsl(CliSettings, Arc<WslAgent>),
}

/// One of a repo's servers.
struct Defined {
    name: String,
    config: Js,
    /// The folder its command runs in.
    root: String,
    on: bool,
}

/// Why a server's tools can't be listed: the message, and its kind.
type Refused = (String, Option<&'static str>);

fn string(value: &Js, key: &str) -> Option<String> {
    match value.prop(key) {
        Js::Str(text) if !text.is_empty() => Some(text),
        _ => None,
    }
}

fn pairs(value: &Js) -> Vec<(String, String)> {
    let all = value.js_entries().into_iter();
    all.map(|(name, value)| (name.clone(), value.js_string())).collect()
}

impl Defined {
    fn transport(&self) -> String {
        string(&self.config, "type").unwrap_or_else(|| "stdio".to_owned())
    }

    fn is_remote(&self) -> bool {
        matches!(self.transport().as_str(), "http" | "sse")
    }

    fn url(&self) -> Option<String> {
        string(&self.config, "url")
    }

    /// The Teams server's address, when CoC signs in to it itself.
    fn teams(&self) -> Option<String> {
        self.url().filter(|_| self.name == TEAMS && self.is_remote())
    }

    /// How to connect; `None` when the config lacks what that takes.
    fn endpoint(&self) -> Option<Endpoint> {
        let config = &self.config;
        if self.is_remote() {
            let (url, headers) = (self.url()?, pairs(&config.prop("headers")));
            return Some(match self.transport().as_str() {
                "http" => Endpoint::Http { url, headers },
                _ => Endpoint::Sse { url, headers },
            });
        }
        let own = string(config, "cwd");
        let cwd = match self.root.as_str() {
            "" => own,
            root => Some(node_path::resolve(root, &[own.as_deref().unwrap_or(".")])),
        };
        let args = match config.prop("args") {
            Js::Arr(args) => args.iter().map(Js::js_string).collect(),
            _ => Vec::new(),
        };
        let env = pairs(&config.prop("env"));
        Some(Endpoint::Stdio { command: string(config, "command")?, args, env, cwd })
    }

    /// What names this definition of the server, without showing its config.
    fn key(&self, repo: &str) -> String {
        let op = ("op", Js::str("mcpFingerprint"));
        let fingerprint =
            project_activity::run(&Js::obj(vec![op, ("config", self.config.clone())]));
        let fingerprint = fingerprint.expect("mcpFingerprint is an operation").js_string();
        json!([repo, self.name, self.root, fingerprint]).to_string()
    }
}

impl Tokens {
    /// `var` gives a variable of the environment.
    fn new(home: &std::path::Path, var: impl Fn(&str) -> Option<String>) -> Self {
        let var = |name: &str| var(name).filter(|value| !value.is_empty());
        let file = |folder: &Option<String>, usual: &str| {
            let folder = folder.as_ref().map_or_else(|| home.join(usual), PathBuf::from);
            folder.join(".credentials.json")
        };
        let (claude, codex) = (var("CLAUDE_CONFIG_DIR"), var("CODEX_HOME"));
        Self {
            copilot: home.join(".copilot").join("mcp-oauth-config"),
            claude: ClaudeStore::new(ClaudeStoreOptions {
                file: file(&claude, ".claude"),
                custom_config_dir: claude,
                platform: platform().to_owned(),
                username: None,
                default_username: var("USER"),
            }),
            codex: CodexStore::new(CodexStoreOptions {
                file: file(&codex, ".codex"),
                platform: platform().to_owned(),
            }),
            secret: read_os_secret,
        }
    }

    /// How the sign-in to `server` is, by what `mode` keeps.
    fn of(&self, mode: Mode, server: &Defined) -> AuthInfo {
        let (url, transport) = (server.url(), server.transport());
        let (url, kind, name) = (url.as_deref(), Some(&*transport), Some(&*server.name));
        let read =
            |service: &str, account: &str| Ok::<_, Infallible>((self.secret)(service, account));
        let info = match mode {
            _ if !server.is_remote() => Ok(AuthInfo::of(AuthStatus::NotRequired)),
            Mode::Copilot => Ok(read_mcp_server_auth(url, kind, &self.copilot, now_ms()).info),
            Mode::Claude => {
                let headers = pairs(&server.config.prop("headers"));
                self.claude.get_auth_info(url, kind, name, &headers, now_ms(), read)
            }
            Mode::Codex => self.codex.get_auth_info(url, kind, name, now_ms(), read),
            Mode::Nobody => Ok(AuthInfo::of(AuthStatus::Unknown)),
        };
        info.unwrap_or_else(|never| match never {})
    }
}

/// `{status, authStatus, authExpiresAt?}` of a server whose sign-in is `auth`
/// and whose last connection showed `seen`.
fn state(server: &Defined, auth: (&'static str, Option<f64>), seen: Option<&str>) -> Value {
    let (own, expires_at) = auth;
    let auth = match seen {
        Some("auth") => "required",
        // Connecting doesn't show whether a sign-in or no sign-in did it.
        Some("ok") if own != "authenticated" => "unknown",
        _ => own,
    };
    let status = match (server.on, seen) {
        (false, _) => "off",
        (true, Some(seen)) => seen,
        _ => match auth {
            "required" | "expired" => "auth",
            "unknown" => "unknown",
            _ => "ok",
        },
    };
    let mut state = json!({ "status": status, "authStatus": auth });
    if let Some(at) = expires_at.filter(|_| auth == own) {
        state["authExpiresAt"] = json!(at);
    }
    state
}

/// `{name, description?, inputSchema?}`, the schema as text, which keeps the
/// order of its fields.
fn tool(name: &str, description: Option<String>, schema: Option<String>) -> Value {
    let mut tool = json!({ "name": name });
    if let Some(description) = description {
        tool["description"] = json!(description);
    }
    if let Some(schema) = schema {
        tool["inputSchema"] = json!(schema);
    }
    tool
}

/// `endpoint` with `token` in place of a sign-in that the config has.
fn signed_in(mut endpoint: Endpoint, token: &str) -> Endpoint {
    if let Endpoint::Http { headers, .. } | Endpoint::Sse { headers, .. } = &mut endpoint {
        headers.retain(|(name, _)| !name.eq_ignore_ascii_case("authorization"));
        headers.push(("Authorization".into(), format!("Bearer {token}")));
    }
    endpoint
}

/// Connect to `server` at `endpoint`, list its tools and disconnect.
async fn connect(server: &Defined, endpoint: Endpoint) -> Result<Value, Refused> {
    let name = &*server.name;
    let scope = McpScope::new(ScopeOptions {
        servers: vec![Server { name: name.to_owned(), endpoint, tools: None }],
        excluded: Vec::new(),
        connect_timeout: PROBE_TIMEOUT,
        // Only what the config has: this is not Copilot's connection.
        token_cache: PathBuf::new(),
        complete_results: false,
    });
    let never = CancellationToken::new();
    let listed = timeout(PROBE_TIMEOUT, scope.list_tools(name, &never)).await;
    let called = scope.server_name(name);
    scope.close().await;
    let tools = match listed {
        Ok(Ok(tools)) => tools,
        Ok(Err(error)) if error.starts_with("auth-required:") => {
            return Err(("The MCP server wants a sign-in (HTTP 401)".into(), Some("auth")));
        }
        Ok(Err(error)) => return Err((error, None)),
        Err(_) => {
            let limit = PROBE_TIMEOUT.as_secs();
            return Err((format!("The MCP server did not answer within {limit} s"), None));
        }
    };
    let tools = tools
        .into_iter()
        .map(|of| tool(&of.name, of.description, of.input_schema.map(|schema| schema.stringify())));
    let mut found = json!({ "status": "ok", "tools": tools.collect::<Vec<_>>() });
    if let Some(called) = called.filter(|called| !called.is_empty()) {
        found["serverName"] = json!(called);
    }
    Ok(found)
}

/// Where Copilot runs for a repo in `root`.
async fn place(
    providers: Arc<OwnProviders>,
    wsl: Result<WslAgents, String>,
    root: String,
) -> Result<Place, String> {
    let version = providers.version_in_wsl("copilot", &root);
    match wsl?.find_with("copilot", &root, version).await? {
        Some(wsl) => Ok(Place::Wsl(providers.copilot()?, wsl)),
        None => providers.launch("copilot")?.map(Place::Here),
    }
}

fn unreachable_in_copilot() -> Refused {
    let why = "Copilot could not connect to the MCP server or list its tools.";
    (why.to_owned(), Some("connection"))
}

fn late() -> Refused {
    ("Copilot MCP tool discovery timed out.".to_owned(), Some("connection"))
}

/// The config of `server` as the CLI in `wsl` can use it.
fn in_wsl(wsl: &WslAgent, server: &Defined) -> Result<Js, String> {
    let own = Js::Obj(vec![(server.name.clone(), server.config.clone())]);
    let servers = Js::from_value(&wsl.mcp_servers(&to_value(&own))?);
    let config = servers.get(&server.name).cloned();
    config.ok_or_else(|| {
        "Copilot in WSL cannot reach this computer's loopback addresses without mirrored networking."
            .to_owned()
    })
}

/// List the tools of `server` over a Copilot CLI of its own, which is signed in
/// where Copilot is. `others` are the names of the repo's other servers. The
/// CLI's own errors are not shown: they can have the server's whole config.
async fn connect_with_copilot(
    place: Result<Place, String>,
    server: &Defined,
    others: &[String],
) -> Result<Value, Refused> {
    let hidden = |_: String| unreachable_in_copilot();
    let shown = |error: String| (error, Some("connection"));
    let place = place.map_err(shown)?;
    let mut config = server.config.clone();
    let folder = match &place {
        Place::Here(_) => host_folder(&server.root).map_err(shown)?,
        Place::Wsl(_, wsl) => {
            config = in_wsl(wsl, server).map_err(shown)?;
            wsl.cwd().to_owned()
        }
    };
    let folder = Some(&*folder).filter(|folder| !folder.is_empty());
    let look = async {
        let cli = match &place {
            Place::Here(launch) => CopilotCli::start(launch).await,
            Place::Wsl(settings, wsl) => CopilotCli::start_in(settings, wsl.clone()).await,
        };
        let (cli, one) = (cli.map_err(hidden)?, (&*server.name, &config));
        let session = McpSession::open(cli, one, folder, Some(others)).await.map_err(hidden)?;
        let tools = copilot_tools(&session, &server.name).await;
        Ok((session, tools))
    };
    // One that takes too long is dropped, which kills the CLI.
    let looked = timeout(PROBE_TIMEOUT, look).await;
    if let (Err(_) | Ok(Err(_)), Place::Wsl(_, wsl)) = (&looked, &place) {
        // That ended `wsl.exe` only.
        wsl.stop().await;
    }
    let (session, tools) = looked.map_err(|_| late())??;
    session.end().await;
    Ok(json!({ "status": "ok", "tools": tools? }))
}

async fn copilot_tools(session: &McpSession, name: &str) -> Result<Vec<Value>, Refused> {
    let hidden = |_: String| unreachable_in_copilot();
    loop {
        match session.status().await.map_err(hidden)?.as_deref() {
            Some("connected") => break,
            None | Some("pending") => sleep(LOOK_EVERY).await,
            Some("needs-auth") => {
                let why = "Authentication required. Authenticate this MCP server and refresh.";
                return Err((why.to_owned(), Some("auth")));
            }
            Some("disabled") => {
                let why = "MCP server is disabled in Copilot.";
                return Err((why.to_owned(), Some("disabled")));
            }
            Some(_) => return Err(unreachable_in_copilot()),
        }
    }
    let asked = vec![("serverName", Js::str(name))];
    let listed = session.call("session.mcp.listTools", asked).await.map_err(hidden)?;
    let Js::Arr(listed) = listed.prop("tools") else { return Err(unreachable_in_copilot()) };
    let known = session.call("session.tools.getCurrentMetadata", Vec::new()).await;
    let known = match known.map_err(hidden)?.prop("tools") {
        Js::Arr(known) => known,
        _ => Vec::new(),
    };
    let schema = |tool: &Js| {
        let of = |known: &&Js| {
            known.prop("mcpServerName") == Js::str(name)
                && known.prop("mcpToolName") == tool.prop("name")
        };
        known.iter().find(of).and_then(|known| known.prop("input_schema").stringify())
    };
    let tools = listed.iter().map(|listed| {
        tool(&listed.prop("name").js_string(), string(listed, "description"), schema(listed))
    });
    Ok(tools.collect())
}

/// Tell the pages that follow the chat of `entry` that a server wants a sign-in
/// (`mcp-oauth-required`) or that it is done (`mcp-oauth-completed`).
pub(crate) fn tell(chats: &ChatDatabase, kind: &str, entry: &PendingMcpOAuth) {
    let Some(chat) = &entry.process_id else { return };
    let about = Js::obj(vec![
        ("requestId", Js::str(&*entry.id)),
        ("serverName", Js::str(&*entry.server_name)),
        ("serverUrl", Js::str(&*entry.server_url)),
        ("authorizationUrl", Js::opt_str(entry.authorization_url.as_deref())),
    ]);
    let event = Js::obj(vec![("type", Js::str(kind)), ("mcpOAuth", about)]);
    chats.live_turns().tell(chat, event);
}

/// Whether the settings let CoC sign in to MCP servers.
pub(crate) fn signs_in(config: &Js) -> bool {
    config.prop("mcpOauth").prop("enabled") == Js::Bool(true)
}

impl OwnMcpServers {
    /// `None` when the settings or the repos are left to Node.
    pub fn new(
        stores: &Stores,
        providers: Arc<OwnProviders>,
        served: Arc<OnceLock<Registry>>,
        data_dir: &str,
    ) -> Option<Self> {
        let home = coc_base::paths::home_dir().unwrap_or_default();
        Some(Self {
            settings: stores.settings.clone()?,
            chats: stores.chats.clone()?,
            providers,
            sign_ins: stores.mcp_sign_ins.clone().unwrap_or_default(),
            served,
            data_dir: data_dir.into(),
            tokens: Arc::new(Tokens::new(&home, |name| std::env::var(name).ok())),
            home,
            seen: Mutex::default(),
            probes: AtomicU64::new(0),
            wsl: WslAgents::for_process(),
        })
    }

    /// `None` for a question that is not about MCP servers.
    pub async fn answer(&self, name: &str, body: &Value) -> Option<Result<Value, String>> {
        Some(match name {
            "mcp-server-state" => {
                self.states(body["repoId"].as_str()?, body["discoverTools"] == true).await
            }
            "mcp-sign-in" => self.sign_in(body["launch"] == true),
            "mcp-sign-in-completed" => match PendingMcpOAuth::deserialize(body) {
                Ok(entry) => Ok(json!(self.completed(&entry).await)),
                Err(error) => Err(format!("this is no sign-in to an MCP server: {error}")),
            },
            _ => return None,
        })
    }

    fn mode(&self) -> Result<Mode, String> {
        let config = self.settings.snapshot().ok_or("the settings are not open here")?.config;
        Ok(match self.providers.default_provider()?.as_str() {
            "copilot" if signs_in(&config) => Mode::Copilot,
            "claude" => Mode::Claude,
            "codex" => Mode::Codex,
            _ => Mode::Nobody,
        })
    }

    fn sign_in(&self, launch: bool) -> Result<Value, String> {
        let copilot = self.mode()? == Mode::Copilot;
        let mut setup = json!({ "home": self.home, "copilot": copilot });
        if copilot && launch {
            let launch = self.providers.launch("copilot")?;
            let failed = |error| Launch { error: Some(error), ..<_>::default() };
            setup["launch"] = json!(launch.unwrap_or_else(failed));
        }
        Ok(setup)
    }

    // ── States ──────────────────────────────────────────────────────────────

    async fn states(&self, repo: &str, probe: bool) -> Result<Value, String> {
        let mode = self.mode()?;
        let home = self.home.to_string_lossy().into_owned();
        let (servers, enabled) = resolved(&self.chats, repo.to_owned(), home).await?;
        let defined = |(name, server): &(String, Js)| {
            let config = server.prop("config");
            let listed = enabled.as_ref().is_none_or(|names| names.contains(name));
            Defined {
                name: name.clone(),
                on: listed && config.prop("enabled") != Js::Bool(false),
                root: string(server, "executionRoot").unwrap_or_default(),
                config,
            }
        };
        let servers: Vec<Defined> = servers.js_entries().into_iter().map(defined).collect();
        let tools = if probe { self.probe(mode, repo, &servers).await } else { Map::new() };
        let seen: Vec<_> = servers.iter().map(|server| self.last_seen(repo, server)).collect();
        let (tokens, sign_ins) = (self.tokens.clone(), self.sign_ins.clone());
        let data_dir = self.data_dir.clone();
        // The sign-ins are in files and the keychain.
        let states = blocking(move || {
            let of = |(server, seen): (Defined, Option<&'static str>)| {
                let auth = match server.teams() {
                    Some(url) => (teams_status(sign_ins.teams_account(&data_dir, &url)), None),
                    None => {
                        let info = tokens.of(mode, &server);
                        (info.status.as_str(), info.expires_at)
                    }
                };
                let state = state(&server, auth, seen);
                (server.name, state)
            };
            Ok(servers.into_iter().zip(seen).map(of).collect::<Map<_, _>>())
        });
        Ok(json!({ "servers": states.await?, "tools": tools }))
    }

    /// What connecting to `server` showed lately, if it is one that is asked.
    fn last_seen(&self, repo: &str, server: &Defined) -> Option<&'static str> {
        if !(server.on && server.is_remote()) {
            return None;
        }
        let seen = self.seen.lock().unwrap_or_else(PoisonError::into_inner);
        let seen = seen.get(&server.key(repo)).filter(|seen| seen.at.elapsed() < SEEN_FOR);
        seen.map(|seen| seen.status)
    }

    /// Connect to those that are on; what each gave, by name.
    async fn probe(&self, mode: Mode, repo: &str, servers: &[Defined]) -> Map<String, Value> {
        let sequence = self.probes.fetch_add(1, Ordering::Relaxed);
        let mut probes = Vec::new();
        for server in servers.iter().filter(|server| server.on) {
            let Some(endpoint) = server.endpoint() else { continue };
            let probe = async move {
                let found = self.connect(mode, servers, server, endpoint).await;
                self.saw(repo, server, sequence, &found);
                let found = found.unwrap_or_else(|(why, kind)| {
                    let mut found = json!({ "status": "error", "tools": [], "error": why });
                    if let Some(kind) = kind {
                        found["errorKind"] = json!(kind);
                    }
                    found
                });
                (server.name.clone(), found)
            };
            probes.push(probe.boxed());
        }
        stream::iter(probes).buffer_unordered(PROBES_AT_ONCE).collect().await
    }

    /// Connect to `server`, one of the repo's `servers`, the way that has its
    /// sign-in.
    async fn connect(
        &self,
        mode: Mode,
        servers: &[Defined],
        server: &Defined,
        endpoint: Endpoint,
    ) -> Result<Value, Refused> {
        if let Some(url) = server.teams() {
            return self.connect_to_teams(server, endpoint, &url).await;
        }
        if mode != Mode::Copilot || !server.is_remote() {
            return connect(server, endpoint).await;
        }
        let others = servers.iter().map(|other| other.name.clone());
        let others: Vec<String> = others.filter(|name| *name != server.name).collect();
        // On its own task: what takes too long, such as the first install in a
        // distribution, is there the next time.
        let place =
            tokio::spawn(place(self.providers.clone(), self.wsl.clone(), server.root.clone()));
        let place = timeout(PROBE_TIMEOUT, place).await.map_err(|_| late())?;
        let place = place.unwrap_or_else(|error| Err(error.to_string()));
        connect_with_copilot(place, server, &others).await
    }

    fn saw(&self, repo: &str, server: &Defined, sequence: u64, found: &Result<Value, Refused>) {
        if !server.is_remote() {
            return;
        }
        let status = match found {
            Ok(_) => "ok",
            Err((_, Some("auth"))) => "auth",
            Err((_, Some("disabled"))) => "off",
            Err(_) => "err",
        };
        let mut seen = self.seen.lock().unwrap_or_else(PoisonError::into_inner);
        seen.retain(|_, seen| seen.at.elapsed() < SEEN_FOR);
        let key = server.key(repo);
        if seen.get(&key).is_none_or(|seen| seen.sequence <= sequence) {
            seen.insert(key, Seen { sequence, status, at: Instant::now() });
        }
    }

    /// With the token of the account that is connected to it in CoC, in place of
    /// one that the config has.
    async fn connect_to_teams(
        &self,
        server: &Defined,
        endpoint: Endpoint,
        url: &str,
    ) -> Result<Value, Refused> {
        let token = timeout(PROBE_TIMEOUT, self.sign_ins.teams_token(&self.data_dir, url)).await;
        let token = token.unwrap_or_else(|_| Err(AuthError::new(ErrorCode::TimedOut)));
        let token = token.map_err(|error| {
            let kind = match error.code {
                ErrorCode::InteractionRequired | ErrorCode::LoginRequired => "auth",
                _ => "connection",
            };
            (format!("{:?}", error.code), Some(kind))
        })?;
        connect(server, signed_in(endpoint, token.expose())).await
    }

    // ── The end of a sign-in ────────────────────────────────────────────────

    /// Tell the chat that its sign-in is done and send it its message again;
    /// whether it took that.
    async fn completed(&self, entry: &PendingMcpOAuth) -> bool {
        tell(&self.chats, "mcp-oauth-completed", entry);
        let (Some(chat), Some(message)) = (&entry.process_id, &entry.original_message) else {
            return false;
        };
        if message.is_empty() {
            return false;
        }
        let Some(send) = self.served.get().and_then(|served| served.handler(SEND_MESSAGE)) else {
            eprintln!("[coc-server] a chat's message is not sent again after its sign-in: this server doesn't take messages");
            return false;
        };
        let body = json!({
            "chatId": chat,
            "text": message,
            // Asking twice sends it once.
            "idempotencyKey": format!("mcp-sign-in-{}-{}", entry.id, entry.created_at),
            "deliveryOnly": true,
        });
        // The user can send it by hand when this fails.
        let why = match send(Codec::Json, Bytes::from(body.to_string())).await {
            Answer::Message(_) => return true,
            Answer::Error(error) => format!("{:?}", error.code),
            Answer::Decline => "this server doesn't take it".to_owned(),
        };
        eprintln!("[coc-server] a chat's message is not sent again after its sign-in: {why}");
        false
    }
}

fn teams_status(account: Result<(), AuthError>) -> &'static str {
    match account {
        Ok(()) => "authenticated",
        Err(error) if error.code == ErrorCode::LoginRequired => "required",
        Err(_) => "unknown",
    }
}

#[cfg(test)]
mod tests;
