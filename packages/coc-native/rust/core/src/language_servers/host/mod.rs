//! The language-server host (was coc's `server/language-servers/{ws-bridge,
//! manager,session}.ts`): every live session on this machine, the browser
//! sockets attached to them, and the traffic between the two.
//!
//! A session is keyed on the workspace, definition, project root and normally
//! the browser editing session. One socket belongs to one workspace and one
//! editing session, both validated before it is opened here; it attaches
//! documents, and each attachment holds a session and relays LSP requests and
//! notifications for that document. Nothing here knows about a particular
//! language.
//!
//! Everything runs on one thread that owns the state and takes messages in
//! order (sockets, server output, timers, calls), so each step is a plain
//! function over it: [`session`] is a process's lifecycle, [`manager`] finds
//! sessions for documents and closes them, [`bridge`] speaks to the browser.
//! [`watched_files`] follows the disk on a thread of its own.

mod bridge;
mod definition;
mod external;
mod manager;
mod session;
mod watched_files;

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsStr;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::LazyLock;
use std::thread;
use std::time::{Duration, Instant};

use coc_base::store_owner::is_rust_switch;
use serde::Deserialize;

use super::connection::LspEvent;
use super::runtimes::{EnvView, NativeHost, Probe, RuntimeContext, RuntimeHost};
use super::search_paths::language_server_path_entry;
use super::session_registry::SessionRegistry;
use super::uri_mapping::PathFlavor;
use crate::transcripts::json::Json;

pub use external::{
    EXTERNAL_SOURCE_MAX_BYTES, EXTERNAL_SOURCE_TTL, MAX_EXTERNAL_SOURCES_PER_CLIENT,
};

const DEFAULT_START_TIMEOUT_MS: f64 = 20_000.0;
const DEFAULT_REQUEST_TIMEOUT_MS: f64 = 30_000.0;
const DEFAULT_IDLE_TIMEOUT_MS: f64 = 5.0 * 60_000.0;
const DEFAULT_KILL_GRACE_MS: f64 = 2_000.0;

static CWD: LazyLock<String> = LazyLock::new(|| {
    std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default()
});

fn flavor() -> PathFlavor<'static> {
    PathFlavor { win32: cfg!(windows), cwd: &CWD }
}

/// What only the Node process knows about this machine.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HostFacts {
    /// Node, to run a server that is a JavaScript entry point.
    pub node_path: String,
    pub home_dir: String,
    /// Packages CoC ships, by specifier ([`super::runtimes::BUNDLED_SPECIFIERS`]).
    pub bundled: HashMap<String, String>,
    /// The bundled `coc-symbols-lsp`, when built for this platform.
    pub symbols_binary: Option<String>,
}

impl HostFacts {
    /// The adapters' view of this machine. `env` replaces the inherited
    /// environment when given.
    pub fn context(
        &self,
        data_dir: &str,
        workspace_id: Option<&str>,
        env: Option<&[(String, String)]>,
    ) -> RuntimeContext {
        let inherited;
        let vars = match env {
            Some(env) => env,
            None => {
                inherited = inherited_env();
                &inherited
            }
        };
        let get = |name: &str| {
            vars.iter()
                .find(|(key, _)| key == name)
                .or_else(|| {
                    vars.iter().find(|(key, _)| cfg!(windows) && key.eq_ignore_ascii_case(name))
                })
                .map(|(_, value)| value.clone())
        };
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            other => other,
        };
        RuntimeContext {
            cwd: CWD.clone(),
            host_platform: platform.to_owned(),
            platform: platform.to_owned(),
            path_win32: None,
            env: EnvView {
                path: get("PATH").or_else(|| get("Path")).or_else(|| get("path")),
                pathext: get("PATHEXT"),
                appdata: get("APPDATA"),
                program_files: get("ProgramFiles"),
                program_files_x86: get("ProgramFiles(x86)"),
                gobin: get("GOBIN"),
                gopath: get("GOPATH"),
                java_home: get("JAVA_HOME"),
            },
            spawn_env: env.map(<[_]>::to_vec),
            node_path: self.node_path.clone(),
            home_dir: self.home_dir.clone(),
            data_dir: Some(data_dir.to_owned()),
            workspace_id: workspace_id.map(str::to_owned),
        }
    }

    /// The whole environment for discovery and servers when the workspace
    /// adds search paths; `None` inherits.
    fn server_env(&self, search_paths: &[String]) -> Option<Vec<(String, String)>> {
        let mut env = inherited_env();
        let optional: Vec<(String, Option<String>)> =
            env.iter().map(|(key, value)| (key.clone(), Some(value.clone()))).collect();
        let entry =
            language_server_path_entry(search_paths, cfg!(windows), &optional, &self.home_dir)?;
        match env.iter_mut().find(|(key, _)| *key == entry.key) {
            Some(existing) => existing.1 = entry.value,
            None => env.push((entry.key, entry.value)),
        }
        Some(env)
    }
}

/// `env`, or the inherited one, with `added` set; `None` still inherits. A
/// server never sees CoC's own Rust switches.
fn with_added(
    env: Option<Vec<(String, String)>>,
    added: Vec<(String, String)>,
) -> Option<Vec<(String, String)>> {
    let switches = env.is_none() && std::env::vars_os().any(|(key, _)| is_switch(&key));
    if added.is_empty() && !switches {
        return env;
    }
    let mut env = env.unwrap_or_else(inherited_env);
    env.retain(|(key, _)| !added.iter().any(|(name, _)| name == key));
    env.extend(added);
    Some(env)
}

fn is_switch(name: &OsStr) -> bool {
    name.to_str().is_some_and(is_rust_switch)
}

fn inherited_env() -> Vec<(String, String)> {
    std::env::vars_os()
        .filter(|(key, _)| !is_switch(key))
        .map(|(key, value)| {
            (key.to_string_lossy().into_owned(), value.to_string_lossy().into_owned())
        })
        .collect()
}

/// [`NativeHost`] plus the answers only Node has.
impl RuntimeHost for HostFacts {
    fn exists(&self, candidate: &str) -> Probe<bool> {
        NativeHost.exists(candidate)
    }
    fn read_json(&self, file: &str) -> Probe<Option<Json>> {
        NativeHost.read_json(file)
    }
    fn read_file(&self, file: &str) -> Probe<Option<String>> {
        NativeHost.read_file(file)
    }
    fn is_executable(&self, candidate: &str) -> Probe<bool> {
        NativeHost.is_executable(candidate)
    }
    fn realpath(&self, candidate: &str) -> Probe<Option<String>> {
        NativeHost.realpath(candidate)
    }
    fn read_dir(&self, directory: &str) -> Probe<Vec<String>> {
        NativeHost.read_dir(directory)
    }
    fn resolve_bundled(&self, specifier: &str) -> Probe<Option<String>> {
        Ok(self.bundled.get(specifier).cloned())
    }
    fn resolve_symbols_binary(&self) -> Probe<Option<String>> {
        Ok(self.symbols_binary.clone())
    }
    fn resolve_on_path(&self, _command: &str) -> Option<Probe<Option<String>>> {
        None
    }
    fn run_rustup_which(&self, _root: &str, _timeout_ms: u64) -> Option<Probe<Option<String>>> {
        None
    }
    fn is_rustup_proxy(&self, _candidate: &str) -> Option<Probe<bool>> {
        None
    }
}

/// How the host runs. Timeouts are milliseconds; `None` takes the default.
#[derive(Clone, Debug, Default)]
pub struct HostOptions {
    /// Resolved CoC data directory; per-workspace config lives beneath it.
    pub data_dir: String,
    pub facts: HostFacts,
    /// Bound on the initialize handshake (20 s).
    pub start_timeout_ms: Option<f64>,
    /// Bound on a request whose definition names none (30 s).
    pub request_timeout_ms: Option<f64>,
    /// How long a process outlives its last document (5 min).
    pub idle_timeout_ms: Option<f64>,
    /// Grace a stopping process gets before it is killed outright (2 s).
    pub kill_grace_ms: Option<f64>,
}

/// The live bounds on sessions, sent with every socket message.
#[derive(Clone, Copy, Debug)]
pub struct SessionLimits {
    pub total: f64,
    pub per_workspace: f64,
}

/// What the host tells its caller, in order.
#[derive(Clone, Debug, PartialEq)]
pub enum HostEvent {
    /// Send `text` on a socket; ignore a socket already gone.
    Send { client: String, text: String },
    /// A problem for the server log.
    Warn { message: String },
    /// The answer to [`LanguageServerHost::call`]: JSON text or an error.
    Reply { call: u32, result: Result<String, String> },
}

/// A question for the host, answered with [`HostEvent::Reply`].
#[derive(Clone, Debug)]
pub enum HostCall {
    /// Live sessions of a workspace (or all), most recently used first.
    States(Option<String>),
    /// Restart one session; false when it is not the workspace's.
    Retry { workspace_id: String, session_id: String },
    /// Replace the sessions whose definition changed or disappeared.
    ConfigChanged(String),
    /// Drop every session of a workspace; answered once their processes ended.
    DisposeWorkspace(String),
    /// Drop every session; answered once no language server is left.
    Dispose,
}

enum Msg {
    Open {
        client: String,
        workspace_id: String,
        workspace_root: String,
        editing_session_id: String,
    },
    Text {
        client: String,
        text: String,
        limits: SessionLimits,
    },
    Closed {
        client: String,
    },
    Call {
        call: u32,
        op: HostCall,
    },
    Lsp {
        serial: u32,
        epoch: u64,
        events: Vec<LspEvent>,
    },
    /// Files a server watches changed on disk.
    Files {
        serial: u32,
        epoch: u64,
        params: Json,
    },
    Abandon,
}

/// A running host. Dropping it kills what it still runs.
pub struct LanguageServerHost {
    tx: Sender<Msg>,
}

impl LanguageServerHost {
    pub fn start(options: HostOptions, on_event: impl Fn(HostEvent) + Send + 'static) -> Self {
        let (tx, rx) = channel();
        let state = Host::new(options, tx.clone(), Box::new(on_event));
        thread::Builder::new()
            .name("language-servers".into())
            .spawn(move || state.run(&rx))
            .expect("spawning the language-server thread");
        Self { tx }
    }

    /// A socket connected; its workspace is known.
    pub fn client_open(
        &self,
        client: String,
        workspace_id: String,
        workspace_root: String,
        editing_session_id: String,
    ) {
        self.post(Msg::Open { client, workspace_id, workspace_root, editing_session_id });
    }

    /// A message arrived on a socket.
    pub fn client_text(&self, client: String, text: String, limits: SessionLimits) {
        self.post(Msg::Text { client, text, limits });
    }

    /// A socket is gone: everything it held is released.
    pub fn client_closed(&self, client: String) {
        self.post(Msg::Closed { client });
    }

    pub fn call(&self, call: u32, op: HostCall) {
        self.post(Msg::Call { call, op });
    }

    fn post(&self, msg: Msg) {
        let _ = self.tx.send(msg);
    }
}

impl Drop for LanguageServerHost {
    fn drop(&mut self) {
        self.post(Msg::Abandon);
    }
}

#[derive(Clone, Copy, Debug)]
enum Timer {
    Restart(u32),
    Idle(u32),
    /// The grace after `SIGTERM` passed.
    Kill(u32),
    /// The grace after `SIGKILL` passed.
    GiveUp(u32),
}

type TimerKey = (Instant, u64);

/// Everything the host thread owns.
struct Host {
    options: HostOptions,
    tx: Sender<Msg>,
    on_event: Box<dyn Fn(HostEvent) + Send>,
    registry: SessionRegistry,
    /// Sessions by registry serial; a closed one stays until its process ended.
    sessions: BTreeMap<u32, session::Session>,
    clients: Vec<bridge::Client>,
    requests: HashMap<u64, bridge::Request>,
    externals: bridge::Externals,
    close_waiters: Vec<manager::CloseWaiter>,
    /// Started by the first server that watches files.
    watched_files: Option<watched_files::WatchedFiles>,
    timers: BTreeMap<TimerKey, Timer>,
    next_id: u64,
    disposed: bool,
}

impl Host {
    fn new(options: HostOptions, tx: Sender<Msg>, on_event: Box<dyn Fn(HostEvent) + Send>) -> Self {
        Self {
            options,
            tx,
            on_event,
            registry: SessionRegistry::new(cfg!(windows), CWD.clone()),
            sessions: BTreeMap::new(),
            clients: Vec::new(),
            requests: HashMap::new(),
            externals: bridge::Externals::default(),
            close_waiters: Vec::new(),
            watched_files: None,
            timers: BTreeMap::new(),
            next_id: 0,
            disposed: false,
        }
    }

    fn run(mut self, rx: &Receiver<Msg>) {
        loop {
            let msg = match self.timers.first_key_value() {
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                Some(((at, _), _)) => rx.recv_timeout(at.saturating_duration_since(Instant::now())),
            };
            if matches!(msg, Ok(Msg::Abandon) | Err(RecvTimeoutError::Disconnected)) {
                self.abandon();
                return;
            }
            // One message must not take every other server down with it.
            let step = catch_unwind(AssertUnwindSafe(|| {
                if let Ok(msg) = msg {
                    self.handle(msg);
                }
                self.fire_timers();
            }));
            if step.is_err() {
                self.warn("the language-server host dropped a message it could not handle".into());
            }
        }
    }

    fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Open { client, workspace_id, workspace_root, editing_session_id } => {
                self.open_client(client, workspace_id, workspace_root, editing_session_id);
            }
            Msg::Text { client, text, limits } => self.client_text(&client, &text, limits),
            Msg::Closed { client } => self.drop_client(&client),
            Msg::Call { call, op } => self.answer_call(call, op),
            Msg::Lsp { serial, epoch, events } => self.server_events(serial, epoch, events),
            Msg::Files { serial, epoch, params } => self.files_changed(serial, epoch, &params),
            Msg::Abandon => {}
        }
    }

    fn fire_timers(&mut self) {
        while let Some((&key, _)) = self.timers.first_key_value() {
            if key.0 > Instant::now() {
                return;
            }
            match self.timers.remove(&key) {
                Some(Timer::Restart(serial)) => self.restart_due(serial),
                Some(Timer::Idle(serial)) => self.idle_due(serial),
                Some(Timer::Kill(serial)) => self.kill_due(serial),
                Some(Timer::GiveUp(serial)) => self.give_up_due(serial),
                None => {}
            }
        }
    }

    fn schedule(&mut self, delay_ms: f64, timer: Timer) -> TimerKey {
        let delay = Duration::try_from_secs_f64(delay_ms.max(0.0) / 1000.0)
            .unwrap_or(Duration::from_secs(24 * 3600));
        let key = (Instant::now() + delay, self.new_id());
        self.timers.insert(key, timer);
        key
    }

    fn cancel_timer(&mut self, key: Option<TimerKey>) {
        if let Some(key) = key {
            self.timers.remove(&key);
        }
    }

    fn new_id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    fn warn(&self, message: String) {
        (self.on_event)(HostEvent::Warn { message });
    }

    fn reply(&self, call: u32, result: Result<String, String>) {
        (self.on_event)(HostEvent::Reply { call, result });
    }
}
