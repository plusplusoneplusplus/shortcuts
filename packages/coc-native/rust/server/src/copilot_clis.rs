//! The Copilot CLIs coc-server starts by itself, for the chat turns it takes
//! from its own queue: which program, with which environment and sign-in, and
//! which running one a chat's next turn can use again.
//!
//! The same choices as Node's `agents/sdk-client-factory.ts`,
//! `cli-stored-token.ts`, `copilot-cli/client.ts` (start and stop) and
//! `warm-client-registry.ts`. On purpose unlike Node:
//! - Only the native runtime (`@github/copilot-sdk-<platform>`, or the
//!   `copilot` program of `@github/copilot-<platform>`) is started.
//! - A chat whose warm CLI cannot start fails; no second start is tried.
//! - A parked CLI that died is replaced instead of failing the next turn.
//!
//! A chat of a sandbox in WSL has its CLI there ([`crate::wsl_agent`]), with
//! the sign-in of this computer's CLI passed along: it can't open Windows'
//! credential store.
//!
//! The sign-in token goes into the CLI's environment only. It is never logged
//! or kept.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_base::workspace::node_path_resolve_from;
use coc_native_core::copilot::stored_token::stored_token;
use coc_native_core::copilot::trusted_folders::ensure_trusted;
use coc_native_core::copilot::{CopilotSpawnOptions, HEADLESS_ARGS};
use coc_native_core::warm_scopes::{AcquirePath, ReleaseAction, StatusChange, WarmScopes};
use serde_json::{json, Value};
use tokio::sync::{mpsc, OnceCell};
use tokio::task::JoinHandle;
use tokio::time::{timeout, Instant};

use crate::agent_catalog as catalog;
use crate::copilot_turns::Conn;
use crate::warmth::Warmth;
use crate::wsl_agent::{host_folder, Launch, WslAgent};

/// The protocol of `connect` this speaks.
const PROTOCOL_VERSION: u64 = 3;
/// How long the CLI gets to shut down, and then to exit.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);
/// How long one look at the CLI's own sign-in may take.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const METHOD_NOT_FOUND: f64 = -32601.0;
/// The Microsoft app the CLI signs in with (auth-sdk's
/// `DEFAULT_MICROSOFT_CLIENT_ID`).
pub(crate) const MICROSOFT_CLIENT_ID: &str = "aebc6443-996d-45c2-90f0-388ff96faa56";
/// With one of these set, the CLI signs in with it and no token is looked up.
const TOKEN_VARS: [&str; 4] =
    ["COPILOT_SDK_AUTH_TOKEN", "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];
/// How long this computer's CLI may take to hand over its sign-in.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(30);
/// With one of these set, a CLI in WSL gets it along and signs in with it.
const WSL_TOKEN_VARS: [&str; 3] = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];
/// The kinds of tokens the CLI signs in with.
const TOKEN_KINDS: [&str; 5] = ["gho_", "ghu_", "ghp_", "ghs_", "github_pat_"];
const SCOPE_BINDING_VAR: &str = "COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE";
const DEFAULT_TTL_MS: f64 = 300_000.0;
const DEFAULT_PINNED_MAX: f64 = 8.0;

type Env = HashMap<String, String>;

/// What the CLIs are started with.
#[derive(Clone, Debug)]
pub struct CliSettings {
    /// Where the search for `node_modules/@github` starts and walks up from:
    /// the real folder of CoC's Node entry.
    pub start_dir: PathBuf,
    /// A program to start instead of the installed runtime (tests).
    pub program: Option<(String, Vec<String>)>,
    pub home: PathBuf,
    /// The environment the CLIs get.
    pub env: Env,
}

impl CliSettings {
    /// For this process, with CoC's Node entry at `entry`.
    pub fn for_process(entry: &Path) -> Option<Self> {
        Self::in_folder(coc_base::paths::real_entry(entry).parent()?)
    }

    /// [`for_process`](Self::for_process), looking for the runtime from `start_dir` up.
    pub(crate) fn in_folder(start_dir: &Path) -> Option<Self> {
        // A value that is no text cannot be Node's either.
        let env = std::env::vars_os()
            .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
            .collect();
        Some(Self {
            start_dir: start_dir.to_owned(),
            program: None,
            home: coc_base::paths::home_dir()?,
            env,
        })
    }

    fn var(&self, name: &str) -> Option<&str> {
        self.env.get(name).map(String::as_str).filter(|value| !value.is_empty())
    }

    /// A number setting: a missing, empty or bad value is `default`.
    fn number(&self, name: &str, default: f64) -> f64 {
        let value = self.var(name).and_then(|value| value.trim().parse::<f64>().ok());
        value.filter(|n| n.is_finite() && *n >= 0.0).map_or(default, f64::floor)
    }

    /// The config of the CLI's own sign-in.
    fn sign_in_config(&self) -> PathBuf {
        let folder = match self.var("COPILOT_HOME") {
            Some(home) => {
                node_path_resolve_from(cfg!(windows), &self.home.to_string_lossy(), home).into()
            }
            None => self.home.join(".copilot"),
        };
        folder.join("config.json")
    }

    /// The config with the folders the CLI trusts.
    fn trust_config(&self) -> PathBuf {
        let folder = self.env.get("XDG_CONFIG_HOME").map(PathBuf::from);
        folder.unwrap_or_else(|| self.home.join(".copilot")).join("config.json")
    }

    fn program(&self) -> Result<(String, Vec<String>), String> {
        if let Some(program) = &self.program {
            return Ok(program.clone());
        }
        let found = find_runtime(&self.start_dir).ok_or(
            "Copilot CLI runtime not found: install the Copilot SDK runtime package for this platform.",
        )?;
        Ok((found.to_string_lossy().into_owned(), Vec::new()))
    }

    /// How a CLI starts that is no chat's (coc's `copilotCatalogLaunch`).
    pub(crate) fn catalog_launch(&self) -> Result<catalog::Launch, String> {
        let (command, args) = self.program()?;
        let bound = self.env.get(SCOPE_BINDING_VAR).map_or("allow_unbound_scopes", String::as_str);
        Ok(catalog::Launch {
            command,
            args,
            set: HashMap::from([
                ("COPILOT_AUTO_UPDATE".into(), "false".into()),
                (SCOPE_BINDING_VAR.into(), bound.into()),
            ]),
            unset: vec!["ELECTRON_RUN_AS_NODE".into()],
            entra_client_id: Some(MICROSOFT_CLIENT_ID.into()),
            ..Default::default()
        })
    }

    /// The CLI's start in `cwd`, with `extra` added to its environment.
    fn launch(
        &self,
        cwd: Option<&str>,
        extra: &Env,
        token: Option<&str>,
    ) -> Result<CopilotSpawnOptions, String> {
        let (command, mut args) = self.program()?;
        let (own, env) = self.start(extra, token);
        args.extend(own);
        let env = Some(env.into_iter().collect());
        Ok(CopilotSpawnOptions { command, args, cwd: cwd.map(str::to_owned), env })
    }

    /// [`launch`](Self::launch) in a WSL distribution.
    fn launch_in(
        &self,
        wsl: &WslAgent,
        extra: &Env,
        token: Option<&str>,
    ) -> Result<CopilotSpawnOptions, String> {
        let (args, env) = self.start(extra, token);
        let Launch { command, args, env } = wsl.launch(&args, env.iter())?;
        Ok(CopilotSpawnOptions { command, args, cwd: None, env: Some(env) })
    }

    /// The CLI's start in a WSL distribution, signed in as this computer's CLI
    /// is; `extra` is added to its environment.
    pub(crate) async fn start_in(
        &self,
        wsl: &WslAgent,
        extra: &Env,
    ) -> Result<CopilotSpawnOptions, String> {
        let token = self.shared_token(extra).await?;
        self.launch_in(wsl, extra, token.as_deref())
    }

    /// The token of the account this computer's CLI is signed in to, for one in
    /// WSL. `None` when the environment names a token.
    async fn shared_token(&self, extra: &Env) -> Result<Option<String>, String> {
        let given = |name: &str| {
            extra.get(name).is_some_and(|value| !value.is_empty()) || self.var(name).is_some()
        };
        if WSL_TOKEN_VARS.iter().any(|name| given(name)) {
            return Ok(None);
        }
        let late = |_| "The Copilot CLI did not say how it is signed in.".to_owned();
        let conn = connect(self.launch(None, &Env::new(), None)?, None);
        let conn = timeout(SIGN_IN_TIMEOUT, conn).await.map_err(late)??;
        let token = timeout(SIGN_IN_TIMEOUT, signed_in_token(&conn)).await;
        stop(conn).await;
        token.map_err(late)?
    }

    /// The CLI's arguments and environment.
    fn start(&self, extra: &Env, token: Option<&str>) -> (Vec<String>, Env) {
        let mut args = Vec::new();
        let mut env = self.env.clone();
        for (name, value) in extra {
            set(&mut env, name, value);
        }
        unset(&mut env, "ELECTRON_RUN_AS_NODE");
        unset(&mut env, "NODE_DEBUG");
        set(&mut env, "COPILOT_AUTO_UPDATE", "false");
        set(&mut env, "COPILOT_RUNTIME_PROCESS_FILE_LOGGING", "1");
        env.entry(SCOPE_BINDING_VAR.into()).or_insert_with(|| "allow_unbound_scopes".into());
        if let Some(token) = token {
            set(&mut env, "COPILOT_SDK_AUTH_TOKEN", token);
            args.extend(["--auth-token-env".into(), "COPILOT_SDK_AUTH_TOKEN".into()]);
        }
        args.extend(HEADLESS_ARGS.map(str::to_owned));
        (args, env)
    }
}

/// Remove a variable, on Windows whatever the case of its name.
fn unset(env: &mut Env, name: &str) {
    env.retain(|key, _| key != name && !(cfg!(windows) && key.eq_ignore_ascii_case(name)));
}

fn set(env: &mut Env, name: &str, value: &str) {
    unset(env, name);
    env.insert(name.to_owned(), value.to_owned());
}

/// The native runtime installed for this platform, in `start` or a folder
/// above it. A packaged desktop app has its programs next to `app.asar`, in
/// `app.asar.unpacked`.
fn find_runtime(start: &Path) -> Option<PathBuf> {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    let exe = std::env::consts::EXE_SUFFIX;
    let platforms: &[&str] = match std::env::consts::OS {
        "windows" => &["win32"],
        "macos" => &["darwin"],
        _ => &["linux", "linuxmusl"],
    };
    let sdk = platforms.iter().map(|platform| {
        let name = format!("{platform}-{arch}");
        Path::new(&format!("copilot-sdk-{name}"))
            .join("prebuilds")
            .join(name)
            .join(format!("copilot-runtime{exe}"))
    });
    let cli = Path::new(&format!("copilot-{}-{arch}", platforms[0])).join(format!("copilot{exe}"));
    let start: PathBuf = start
        .iter()
        .map(|part| if part == "app.asar" { "app.asar.unpacked".as_ref() } else { part })
        .collect();
    let find = |program: PathBuf| {
        let above = start.ancestors().map(|dir| dir.join("node_modules/@github").join(&program));
        above.into_iter().find(|candidate| candidate.is_file())
    };
    sdk.chain([cli]).find_map(find)
}

/// A start of one warm key, shared by the turns that wait for it.
type Start = Arc<OnceCell<Result<Arc<Conn>, String>>>;

struct Warm {
    scopes: WarmScopes,
    /// By key, with the generation the start belongs to.
    starts: HashMap<String, (u64, Start)>,
    /// Wakes for the next idle CLI.
    timer: Option<JoinHandle<()>>,
}

struct Inner {
    settings: CliSettings,
    warm: Mutex<Warm>,
    /// One writer of the trusted folders at a time.
    trust: Mutex<()>,
    began: Instant,
    warmth: Warmth,
}

/// The Copilot CLIs of this process's own turns.
#[derive(Clone)]
pub struct CopilotClis(Arc<Inner>);

/// A started CLI, held for one turn; every one is [released](Self::release).
pub struct CliLease {
    clis: CopilotClis,
    /// The warm key; `None` for a CLI of this turn alone.
    key: Option<String>,
    conn: Arc<Conn>,
}

/// Which CLI a turn asks for.
#[derive(Clone, Debug, Default)]
pub struct CliRequest {
    pub working_directory: Option<String>,
    /// Added to the CLI's environment.
    pub env: Env,
    /// Keep the CLI for the next turn with this key (the chat's id).
    pub warm_key: Option<String>,
    /// Keep it without a time limit (project orchestrators).
    pub pin: bool,
    /// Runs the CLI in a WSL distribution.
    pub wsl: Option<Arc<WslAgent>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl CopilotClis {
    pub fn new(settings: CliSettings, warmth: Warmth) -> Self {
        let ttl = settings.number("COC_WARM_CLIENT_TTL_MS", DEFAULT_TTL_MS);
        let pinned = settings.number("COC_PINNED_WARM_MAX", DEFAULT_PINNED_MAX);
        Self(Arc::new(Inner {
            settings,
            warm: Mutex::new(Warm {
                scopes: WarmScopes::new(ttl, pinned),
                starts: HashMap::new(),
                timer: None,
            }),
            trust: Mutex::new(()),
            began: Instant::now(),
            warmth,
        }))
    }

    /// Under the lock, so that changes are told in their order.
    fn tell(&self, changes: Vec<StatusChange>) {
        self.0.warmth.tell("copilot", changes);
    }

    fn now(&self) -> f64 {
        self.0.began.elapsed().as_secs_f64() * 1000.0
    }

    /// A started CLI for one turn: the parked one of its warm key, or a new
    /// one. Wait for it to its end, also when the turn is stopped meanwhile;
    /// only then can the CLI be released.
    pub async fn acquire(&self, request: &CliRequest) -> Result<CliLease, String> {
        let warm = request.warm_key.as_deref().filter(|key| !key.is_empty());
        let Some(key) = warm.filter(|_| lock(&self.0.warm).scopes.warming_enabled()) else {
            let conn = self.start(request).await?;
            return Ok(CliLease { clis: self.clone(), key: None, conn });
        };
        if self.parked_is_dead(key) {
            self.evict(key).await;
        }
        let (generation, path, start) = {
            let mut warm = lock(&self.0.warm);
            let (generation, path, changes) = warm.scopes.acquire(key, request.pin, self.now());
            self.tell(changes);
            let entry = warm.starts.entry(key.to_owned()).or_default();
            if entry.0 != generation {
                *entry = (generation, Start::default());
            }
            let start = Arc::clone(&entry.1);
            self.schedule(&mut warm);
            (generation, path, start)
        };
        let started = start.get_or_init(|| self.start(request)).await.clone();
        let mut warm = lock(&self.0.warm);
        match started {
            Ok(conn) => {
                if path == AcquirePath::Cold {
                    warm.scopes.cold_started(key, generation);
                }
                Ok(CliLease { clis: self.clone(), key: Some(key.to_owned()), conn })
            }
            Err(message) => {
                if path == AcquirePath::Cold {
                    self.tell(warm.scopes.cold_failed(key, generation));
                } else {
                    self.tell(warm.scopes.attach_failed(key, generation));
                }
                if !warm.scopes.has(key) {
                    warm.starts.remove(key);
                }
                Err(message)
            }
        }
    }

    /// The running CLI kept for this key's next turn, if it has one.
    pub fn parked(&self, key: &str) -> Option<CliLease> {
        let mut warm = lock(&self.0.warm);
        if !warm.scopes.is_warm(key) || warm.scopes.is_active(key) {
            return None;
        }
        let started = warm.starts.get(key).and_then(|(_, start)| start.get());
        let conn = started.and_then(|started| started.as_ref().ok());
        let conn = Arc::clone(conn.filter(|conn| !conn.is_closed())?);
        self.tell(warm.scopes.acquire(key, false, self.now()).2);
        self.schedule(&mut warm);
        Some(CliLease { clis: self.clone(), key: Some(key.to_owned()), conn })
    }

    fn parked_is_dead(&self, key: &str) -> bool {
        let warm = lock(&self.0.warm);
        let start = warm.starts.get(key).filter(|_| !warm.scopes.is_active(key));
        let started = start.and_then(|(_, start)| start.get());
        started.is_some_and(|started| started.as_ref().is_ok_and(|conn| conn.is_closed()))
    }

    /// Keys of chats with clients.
    pub fn warm_keys(&self) -> Vec<String> {
        lock(&self.0.warm).scopes.keys()
    }

    /// Stop a chat's parked CLI, if it has one.
    pub async fn evict(&self, key: &str) {
        let start = {
            let mut warm = lock(&self.0.warm);
            let (generation, changes) = warm.scopes.evict(key);
            self.tell(changes);
            let start = generation.and_then(|_| warm.starts.remove(key));
            self.schedule(&mut warm);
            start
        };
        let Some((_, start)) = start else { return };
        // One that still starts is stopped once it has.
        let started = start
            .get_or_init(|| async {
                Err("The chat's Copilot CLI was stopped while it started".to_owned())
            })
            .await;
        if let Ok(conn) = started {
            stop(Arc::clone(conn)).await;
        }
    }

    /// Stop every parked CLI. One in a turn ends with this process.
    pub async fn stop(&self) {
        let keys: Vec<String> = lock(&self.0.warm).starts.keys().cloned().collect();
        let mut stops = tokio::task::JoinSet::new();
        for key in keys {
            let clis = self.clone();
            stops.spawn(async move { clis.evict(&key).await });
        }
        stops.join_all().await;
    }

    /// Wake when the next parked CLI has been idle for long enough.
    fn schedule(&self, warm: &mut Warm) {
        if let Some(timer) = warm.timer.take() {
            timer.abort();
        }
        let Some(at) = warm.scopes.next_deadline() else { return };
        let clis = self.clone();
        warm.timer = Some(tokio::spawn(async move {
            let wait = Duration::from_secs_f64((at - clis.now()).max(0.0) / 1000.0);
            tokio::time::sleep(wait).await;
            let due = {
                let mut warm = lock(&clis.0.warm);
                // The deadline is this timer's own, whatever the clock's fractions say.
                let due = warm.scopes.take_due(clis.now().max(at));
                warm.timer = None;
                clis.schedule(&mut warm);
                due
            };
            for key in due {
                let clis = clis.clone();
                tokio::spawn(async move { clis.evict(&key).await });
            }
        }));
    }

    /// Start a CLI that is ready for sessions.
    async fn start(&self, request: &CliRequest) -> Result<Arc<Conn>, String> {
        let settings = &self.0.settings;
        if let Some(wsl) = &request.wsl {
            let launch = settings.start_in(wsl, &request.env).await?;
            return connect(launch, Some(Arc::clone(wsl))).await;
        }
        let cwd = request.working_directory.as_deref().filter(|cwd| !cwd.is_empty());
        let cwd = cwd.map(host_folder).transpose()?;
        let cwd = cwd.as_deref();
        let token = self.stored_token().await?;
        if let Some(cwd) = cwd {
            if !Path::new(cwd).is_dir() {
                return Err(format!(
                    "Working directory {cwd} does not exist or is not a directory"
                ));
            }
            let _one = lock(&self.0.trust);
            // Not fatal: the CLI works in a folder it does not trust yet.
            if let Err(error) = ensure_trusted(&settings.trust_config(), cfg!(windows), cwd) {
                eprintln!("[coc-server] Copilot's trusted folders were not updated: {error}");
            }
        }
        connect(settings.launch(cwd, &request.env, token.as_deref())?, None).await
    }

    /// The token the CLI kept in its config file, when it is the sign-in to
    /// use: the CLI's keyring and explicit tokens win, a `gh` sign-in loses.
    async fn stored_token(&self) -> Result<Option<String>, String> {
        let settings = &self.0.settings;
        let in_process = settings
            .var("COPILOT_SDK_DEFAULT_CONNECTION")
            .is_some_and(|value| value.eq_ignore_ascii_case("inprocess"));
        let config = settings.sign_in_config();
        if in_process || TOKEN_VARS.iter().any(|name| settings.var(name).is_some()) {
            return Ok(None);
        }
        if !config.exists() {
            return Ok(None);
        }
        for attempt in 1..=2 {
            let probe = connect(settings.launch(None, &Env::new(), None)?, None);
            let signed_in = match timeout(PROBE_TIMEOUT, probe).await {
                Ok(Ok(conn)) => {
                    let answer = conn.call("account.getCurrentAuth", "{}");
                    let answer = timeout(PROBE_TIMEOUT, answer).await.ok().and_then(Result::ok);
                    stop(conn).await;
                    answer.and_then(|answer| serde_json::from_str::<Value>(&answer).ok())
                }
                _ => None,
            };
            let Some(signed_in) = signed_in else {
                eprintln!("[coc-server] Copilot did not say how it is signed in (try {attempt})");
                continue;
            };
            let info = &signed_in["authInfo"];
            if !info.is_null() && info["type"] != "gh-cli" {
                return Ok(None);
            }
            return stored_token(&config).map_err(|_| {
                "Copilot CLI credential config could not be read or contains invalid credentials."
                    .into()
            });
        }
        Err("Copilot runtime authentication discovery failed.".into())
    }
}

impl CliLease {
    /// The CLI, to run a turn on.
    pub(crate) fn conn(&self) -> &Arc<Conn> {
        &self.conn
    }

    /// The process id of the CLI (tests).
    pub fn pid(&self) -> u32 {
        self.conn.pid()
    }

    /// The turn is over. `keep` parks a warm CLI for the chat's next turn: say
    /// it only after a turn that ended well and was not stopped.
    pub async fn release(self, keep: bool) {
        let Some(key) = self.key else { return stop(self.conn).await };
        let action = {
            let mut warm = lock(&self.clis.0.warm);
            let (action, changes) = warm.scopes.release(&key, keep, self.clis.now());
            self.clis.tell(changes);
            self.clis.schedule(&mut warm);
            action
        };
        if action == ReleaseAction::Evict {
            self.clis.evict(&key).await;
        }
    }
}

/// Start the CLI and agree on the protocol. Requests it makes outside a turn
/// are refused.
async fn connect(
    options: CopilotSpawnOptions,
    wsl: Option<Arc<WslAgent>>,
) -> Result<Arc<Conn>, String> {
    let (lines, mut unrouted) = mpsc::unbounded_channel::<Vec<Value>>();
    let conn = Conn::start(options, wsl, move |batch| {
        let _ = lines.send(batch);
    })
    .await?;
    let answering = Arc::downgrade(&conn);
    tokio::spawn(async move {
        while let Some(batch) = unrouted.recv().await {
            for line in batch.iter().filter(|line| line["kind"] == "request") {
                let (Some(conn), Some(id)) = (answering.upgrade(), line["requestId"].as_str())
                else {
                    continue;
                };
                let method = line["method"].as_str().unwrap_or_default();
                conn.respond_error(id, METHOD_NOT_FOUND, &format!("Unhandled method {method}"));
            }
        }
    });
    let params = json!({
        "entra": { "clientId": MICROSOFT_CLIENT_ID },
        "supportedTaskKinds": ["agent", "client", "shell"],
    });
    let agreed = conn.call("connect", &params.to_string()).await.and_then(|answer| {
        let answer: Value = serde_json::from_str(&answer).unwrap_or_default();
        let version = &answer["protocolVersion"];
        if version.as_u64() == Some(PROTOCOL_VERSION) {
            return Ok(());
        }
        Err(format!("Copilot CLI speaks protocol {version}; CoC needs {PROTOCOL_VERSION}"))
    });
    match agreed {
        Ok(()) => Ok(conn),
        Err(message) => {
            conn.dispose().await;
            Err(message)
        }
    }
}

/// The token of the account the CLI on `conn` works with.
async fn signed_in_token(conn: &Conn) -> Result<Option<String>, String> {
    let ask = async |method: &str| {
        let answer = conn.call(method, "{}").await?;
        serde_json::from_str::<Value>(&answer).map_err(|error| error.to_string())
    };
    let auth = &ask("account.getCurrentAuth").await?["authInfo"];
    if !["user", "env", "gh-cli", "token"].iter().any(|kind| auth["type"] == *kind) {
        return Err("Sign in with the Copilot CLI using a supported GitHub account.".into());
    }
    let token = match &auth["token"] {
        Value::Null => {
            let users = ask("account.getAllUsers").await?;
            let same = |user: &&Value| {
                ["type", "host", "login"].iter().all(|key| user["authInfo"][key] == auth[key])
            };
            let user = users.as_array().into_iter().flatten().find(same);
            user.map(|user| user["token"].clone()).unwrap_or_default()
        }
        token => token.clone(),
    };
    let usable = |token: &&str| {
        let rest = TOKEN_KINDS.iter().find_map(|kind| token.strip_prefix(kind));
        let plain = |c: char| c.is_ascii_alphanumeric() || c == '_';
        rest.is_some_and(|rest| !rest.is_empty() && rest.chars().all(plain))
    };
    let token = token.as_str().filter(usable).map(str::to_owned);
    token.map(Some).ok_or_else(|| {
        "Selected Copilot credential is missing or has an unsupported token type.".into()
    })
}

/// Ask the CLI to shut down and let it exit by itself; killed if it lingers.
async fn stop(conn: Arc<Conn>) {
    if !conn.is_closed() {
        let _ = timeout(SHUTDOWN_TIMEOUT, conn.call("runtime.shutdown", "{}")).await;
        conn.end_input();
        let exited = async {
            while !conn.is_closed() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let _ = timeout(SHUTDOWN_TIMEOUT, exited).await;
    }
    conn.dispose().await;
}

#[cfg(test)]
pub(crate) mod tests;
