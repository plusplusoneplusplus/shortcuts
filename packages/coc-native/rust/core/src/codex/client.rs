//! A Codex client on one `codex app-server` process: threads started or
//! resumed on it stay loaded, turns run on them and stream exec-style events,
//! a running turn can be steered or interrupted.
//!
//! Ported from coc's agent `CodexAppServerClient`. One actor thread owns
//! the [`CodexClientConnection`] and all state; callers talk to it through
//! a channel, and the connection's events come through the same channel, so
//! every decision sees events in wire order. Turn output goes to the caller's
//! sink in batches, one per wire batch.
//!
//! - The process starts on first use (`initialize` / `initialized`), and is
//!   restarted when it died or when the thread config it loaded threads with
//!   changed (`set_thread_config`), so no thread keeps a stale tool list.
//!   A restart fails turns still running on the old process with
//!   `Codex app-server closed`.
//! - A turn loads its thread first (`thread/start`, then a `thread.started`
//!   event, or `thread/resume` for a thread this process has not loaded),
//!   then `turn/start`. Notifications are buffered from the moment the thread
//!   loads, so nothing sent before `turn/start` answers is lost; which belong
//!   to the turn and what they become is [`super::turn::CodexTurn`]'s call.
//! - Cancelling a running turn sends `turn/interrupt` (once, a cancel that
//!   comes earlier waits for the turn to start) and gives the server
//!   [`INTERRUPT_GRACE`] to end it; either way the turn ends
//!   `Request aborted`. A failed turn still reports `turn.failed`.
//! - A turn that did not end with its own `turn/completed` leaves its thread
//!   in an unknown state, so the next turn on it resumes it again.
//! - With `idle_close`, the process stops whenever no turn runs.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use tokio::sync::oneshot;

use super::connection::CodexClientConnection;
use super::turn::{app_server_input, CodexTurn, TurnEnd};
use super::wire::{self, COMMAND_APPROVAL, FILE_CHANGE_APPROVAL, MCP_ELICITATION};
use super::wire::{Outcome, Params};
use super::{CodexAppServerEvent, CodexAppServerSpawnOptions};
use crate::agent_work::{at_work, AtWork};
use crate::transcripts::json::{write_js_string, Json};

/// How long a request may wait for its answer.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// How long `turn/steer` may wait for its answer.
pub const STEER_TIMEOUT: Duration = Duration::from_secs(15);
/// How long an interrupted turn has to end before it is given up.
pub const INTERRUPT_GRACE: Duration = Duration::from_secs(5);
/// The error a cancelled turn ends with.
pub const ABORTED: &str = "Request aborted";
/// The error turns get when the client or its process is closed.
pub const CLOSED: &str = "Codex app-server closed";
/// The error for work handed to a closed client.
pub const CLIENT_CLOSED: &str = "Codex app-server client is closed";

pub(crate) const CLIENT_INFO: &str = r#"{"clientInfo":{"name":"coc","title":"Copilot of Copilot","version":"0.1.0"},"capabilities":null}"#;

/// Thread options, in the SDK's `ThreadOptions` vocabulary.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ThreadOptions {
    pub model: Option<String>,
    pub working_directory: Option<String>,
    /// `sandbox` (default `danger-full-access`).
    pub sandbox_mode: Option<String>,
    /// `approvalPolicy` (default `never`).
    pub approval_policy: Option<String>,
    /// `turn/start`'s `effort`.
    pub reasoning_effort: Option<String>,
    /// `thread/start`'s `baseInstructions`: replaces Codex's own instructions.
    pub base_instructions: Option<String>,
    /// `thread/start`'s `ephemeral`: Codex keeps no rollout of the thread.
    pub ephemeral: bool,
}

/// What a turn produced, in order. `Done` or `Error` comes last, once.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnOutput {
    /// An exec-style event as JSON text.
    Event(String),
    /// Codex asks whether to run a command, as JSON text:
    /// `{"approvalId":n,"command":"...","cwd":"..."}`. The turn waits for
    /// [`CodexClient::answer_approval`].
    Approval(String),
    /// The turn ended after its last event.
    Done,
    /// The turn failed: the message the TypeScript client threw.
    Error(String),
}

/// Receives a turn's output batches, on the client's thread.
pub type TurnSink = Box<dyn FnMut(Vec<TurnOutput>) + Send>;

/// Handle of one running turn.
pub type TurnId = u64;

/// One app-server process and the threads and turns on it.
pub struct CodexClient {
    tx: Sender<Message>,
    active: Arc<Mutex<HashMap<String, String>>>,
    closed: AtomicBool,
    next_turn: Mutex<TurnId>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

enum Message {
    Wire(u64, Vec<CodexAppServerEvent>),
    Connect(CodexAppServerSpawnOptions, oneshot::Sender<Result<(), String>>),
    SetThreadConfig(Option<String>),
    SetSkillRoots(Vec<String>),
    RunTurn(Box<TurnRequest>),
    Cancel(TurnId),
    Steer(String, String, oneshot::Sender<bool>),
    Approve(TurnId, u64, bool),
    Close,
}

struct TurnRequest {
    id: TurnId,
    spawn: CodexAppServerSpawnOptions,
    thread_id: Option<String>,
    options: ThreadOptions,
    input: String,
    sink: TurnSink,
}

impl CodexClient {
    /// A client with no process yet. With `idle_close`, the process stops
    /// whenever no turn runs.
    pub fn new(idle_close: bool) -> Self {
        let (tx, rx) = mpsc::channel();
        let active = Arc::new(Mutex::new(HashMap::new()));
        let actor = Actor::new(tx.clone(), Arc::clone(&active), idle_close);
        let worker = thread::Builder::new()
            .name("codex-client".into())
            .spawn(move || actor.run(rx))
            .expect("spawn codex-client thread");
        Self {
            tx,
            active,
            closed: AtomicBool::new(false),
            next_turn: Mutex::new(0),
            worker: Mutex::new(Some(worker)),
        }
    }

    /// Hand `message` to the actor, or refuse it once the client is closed.
    fn send(&self, message: Message) {
        if self.closed.load(Ordering::SeqCst) {
            refuse(message);
        } else if let Err(mpsc::SendError(message)) = self.tx.send(message) {
            refuse(message);
        }
    }

    /// Start the process now; resolves once `initialize` answered.
    pub fn connect(
        &self,
        spawn: CodexAppServerSpawnOptions,
    ) -> oneshot::Receiver<Result<(), String>> {
        let (reply, rx) = oneshot::channel();
        self.send(Message::Connect(spawn, reply));
        rx
    }

    /// The `config` (JSON object text, e.g. `mcp_servers`) threads load with.
    pub fn set_thread_config(&self, config: Option<String>) {
        self.send(Message::SetThreadConfig(config));
    }

    /// Skill folders (one subfolder per skill) the process offers on top of
    /// Codex's own; a change restarts a process that loaded threads.
    pub fn set_skill_roots(&self, roots: Vec<String>) {
        self.send(Message::SetSkillRoots(roots));
    }

    /// Run a turn on `thread_id` (`None` starts a thread). `input` is the
    /// SDK-style input as JSON text; `spawn` is used if a process must start.
    pub fn run_turn(
        &self,
        spawn: CodexAppServerSpawnOptions,
        thread_id: Option<String>,
        options: ThreadOptions,
        input: String,
        sink: TurnSink,
    ) -> TurnId {
        let id = {
            let mut next = self.next_turn.lock().unwrap_or_else(|e| e.into_inner());
            *next += 1;
            *next
        };
        let request = TurnRequest { id, spawn, thread_id, options, input, sink };
        self.send(Message::RunTurn(Box::new(request)));
        id
    }

    /// Abort a turn: interrupt it once it runs, end it `Request aborted`.
    pub fn cancel(&self, turn: TurnId) {
        self.send(Message::Cancel(turn));
    }

    /// Whether a turn of `thread_id` is running.
    pub fn has_active_turn(&self, thread_id: &str) -> bool {
        self.active.lock().unwrap_or_else(|e| e.into_inner()).contains_key(thread_id)
    }

    /// Steer the running turn of `thread_id` with SDK-style `input` (JSON
    /// text). A turn that is just starting gets it once it runs. `false` when
    /// no turn is live or Codex refused.
    pub fn steer(&self, thread_id: String, input: String) -> oneshot::Receiver<bool> {
        let (reply, rx) = oneshot::channel();
        self.send(Message::Steer(thread_id, input, reply));
        rx
    }

    /// Answer a [`TurnOutput::Approval`]: run the command (`allow`) or decline
    /// it. A turn that ended meanwhile ignores it.
    pub fn answer_approval(&self, turn: TurnId, approval: u64, allow: bool) {
        self.send(Message::Approve(turn, approval, allow));
    }

    /// Stop the process and fail running turns with `Codex app-server closed`;
    /// later work fails with `Codex app-server client is closed`.
    pub fn close(&self) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            let _ = self.tx.send(Message::Close);
        }
    }
}

impl Drop for CodexClient {
    fn drop(&mut self) {
        self.close();
        if let Some(worker) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = worker.join();
        }
    }
}

/// Answer work that reached a closed client.
fn refuse(message: Message) {
    match message {
        Message::Connect(_, reply) => {
            let _ = reply.send(Err(CLIENT_CLOSED.into()));
        }
        Message::RunTurn(mut request) => {
            (request.sink)(vec![TurnOutput::Error(CLIENT_CLOSED.into())])
        }
        Message::Steer(_, _, reply) => {
            let _ = reply.send(false);
        }
        Message::Wire(..)
        | Message::Approve(..)
        | Message::SetThreadConfig(_)
        | Message::SetSkillRoots(_)
        | Message::Cancel(_)
        | Message::Close => {}
    }
}

/// The approval policy under which Codex asks the client before it runs a
/// command that is not known to be read-only, whatever the sandbox allows.
pub const ASKING_POLICY: &str = "untrusted";

/// Refuse a server→client request as the wire does.
fn refuse_request(live: &Live, id: &str, method: Option<&str>) {
    let message = wire::refusal_for(method.unwrap_or("this request"));
    live.connection.respond_error(id, wire::METHOD_NOT_FOUND, &message);
}

fn decision(allow: bool) -> &'static str {
    if allow {
        r#"{"decision":"accept"}"#
    } else {
        r#"{"decision":"decline"}"#
    }
}

/// The key a process's loaded threads are compared with: the thread config
/// plus the skill roots, so a change to either reloads them.
fn roots_config_key(config: &Option<String>, roots: &[String]) -> String {
    let mut key = config.clone().unwrap_or_default();
    if !roots.is_empty() {
        key.push_str("\u{0}skill-roots:");
        key.push_str(&roots.join("\u{0}"));
    }
    key
}

/// What a pending request is for.
enum Purpose {
    Initialize,
    SkillRoots,
    ThreadStart(TurnId),
    ThreadResume(TurnId),
    TurnStart(TurnId),
    Steer(oneshot::Sender<bool>),
    Interrupt,
}

struct Pending {
    method: &'static str,
    purpose: Purpose,
    deadline: Instant,
}

struct Live {
    connection: CodexClientConnection,
    generation: u64,
    ready: bool,
    alive: bool,
}

enum Phase {
    /// Waiting for the process to answer `initialize`.
    Connecting,
    /// `thread/start` or `thread/resume` sent.
    Loading,
    /// `turn/start` sent.
    Starting,
    Running,
}

struct Turn {
    sink: TurnSink,
    generation: u64,
    thread_id: Option<String>,
    options: ThreadOptions,
    input: String,
    phase: Phase,
    cancelled: bool,
    interrupt_deadline: Option<Instant>,
    buffer: Vec<(String, Params)>,
    translator: Option<CodexTurn>,
    turn_id: Option<String>,
    out: Vec<TurnOutput>,
    /// Command approvals asked of the caller, by approval id: the request's id.
    approvals: HashMap<u64, String>,
    /// Steers that came while `turn/start` waits for its answer.
    early_steers: Vec<(String, oneshot::Sender<bool>)>,
    at_work: Option<AtWork>,
}

struct Actor {
    tx: Sender<Message>,
    active: Arc<Mutex<HashMap<String, String>>>,
    idle_close: bool,
    closed: bool,
    live: Option<Live>,
    generation: u64,
    connect_waiters: Vec<oneshot::Sender<Result<(), String>>>,
    pending: HashMap<(u64, u32), Pending>,
    turns: HashMap<TurnId, Turn>,
    loaded: HashSet<String>,
    config: Option<String>,
    config_key: String,
    loaded_config_key: String,
    skill_roots: Vec<String>,
    /// Process generation that last got `skill_roots`.
    skill_roots_generation: u64,
    next_approval: u64,
}

impl Actor {
    fn new(
        tx: Sender<Message>,
        active: Arc<Mutex<HashMap<String, String>>>,
        idle_close: bool,
    ) -> Self {
        Self {
            tx,
            active,
            idle_close,
            closed: false,
            live: None,
            generation: 0,
            connect_waiters: Vec::new(),
            pending: HashMap::new(),
            turns: HashMap::new(),
            loaded: HashSet::new(),
            config: None,
            config_key: String::new(),
            loaded_config_key: String::new(),
            skill_roots: Vec::new(),
            skill_roots_generation: 0,
            next_approval: 0,
        }
    }

    fn run(mut self, rx: Receiver<Message>) {
        loop {
            let message = match self.next_deadline() {
                Some(deadline) => {
                    match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                        Ok(message) => Some(message),
                        Err(RecvTimeoutError::Timeout) => None,
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
                None => match rx.recv() {
                    Ok(message) => Some(message),
                    Err(_) => break,
                },
            };
            match message {
                Some(Message::Close) => {
                    // Later calls see the channel gone and answer
                    // `CLIENT_CLOSED` themselves.
                    self.close();
                    self.flush();
                    // Work sent before the client saw itself closed.
                    while let Ok(message) = rx.try_recv() {
                        refuse(message);
                    }
                    return;
                }
                Some(message) => self.handle(message),
                None => {}
            }
            self.expire(Instant::now());
            self.flush();
        }
        self.close();
    }

    fn handle(&mut self, message: Message) {
        match message {
            Message::Wire(generation, events) => self.on_wire(generation, events),
            Message::Connect(spawn, reply) => {
                if self.closed {
                    let _ = reply.send(Err(CLIENT_CLOSED.into()));
                } else if self.usable() {
                    let _ = reply.send(Ok(()));
                } else {
                    self.connect_waiters.push(reply);
                    self.ensure_connection(&spawn);
                }
            }
            Message::SetThreadConfig(config) => {
                self.config = config;
                self.config_key = roots_config_key(&self.config, &self.skill_roots);
            }
            Message::SetSkillRoots(roots) => {
                self.config_key = roots_config_key(&self.config, &roots);
                if roots != self.skill_roots {
                    // A live process must get the new roots even if no restart follows.
                    self.skill_roots_generation = 0;
                }
                self.skill_roots = roots;
            }
            Message::RunTurn(request) => self.start_turn(*request),
            Message::Cancel(id) => self.cancel(id),
            Message::Steer(thread_id, input, reply) => self.steer(thread_id, input, reply),
            Message::Approve(turn, approval, allow) => self.answer_approval(turn, approval, allow),
            Message::Close => self.close(),
        }
    }

    // ── Process ─────────────────────────────────────────────────────────────

    fn needs_reload(&self) -> bool {
        !self.loaded.is_empty() && self.loaded_config_key != self.config_key
    }

    fn usable(&self) -> bool {
        self.live.as_ref().is_some_and(|live| live.ready && live.alive) && !self.needs_reload()
    }

    fn connecting(&self) -> bool {
        self.live.as_ref().is_some_and(|live| !live.ready && live.alive)
    }

    /// Make sure a usable process exists or is starting.
    fn ensure_connection(&mut self, spawn: &CodexAppServerSpawnOptions) {
        if self.usable() {
            self.on_ready();
            return;
        }
        if self.connecting() {
            return;
        }
        self.stop_process(CLOSED);
        self.generation += 1;
        let generation = self.generation;
        let tx = self.tx.clone();
        let spawned = CodexClientConnection::spawn(&spawn.to_spawn_options(), move |events| {
            let _ = tx.send(Message::Wire(generation, events));
        });
        match spawned {
            Ok(connection) => {
                let initialize = connection.request("initialize", Some(CLIENT_INFO));
                self.live = Some(Live { connection, generation, ready: false, alive: true });
                match initialize {
                    Ok(id) => self.track(
                        generation,
                        id,
                        "initialize",
                        Purpose::Initialize,
                        REQUEST_TIMEOUT,
                    ),
                    Err(error) => self.connect_failed(&error.to_string()),
                }
            }
            Err(reason) => self.connect_failed(&reason),
        }
    }

    fn connect_failed(&mut self, reason: &str) {
        if let Some(live) = self.live.take() {
            live.connection.dispose();
        }
        self.pending.retain(|_, pending| !matches!(pending.purpose, Purpose::Initialize));
        for waiter in self.connect_waiters.drain(..) {
            let _ = waiter.send(Err(reason.to_owned()));
        }
        let waiting: Vec<TurnId> = self
            .turns
            .iter()
            .filter(|(_, turn)| matches!(turn.phase, Phase::Connecting))
            .map(|(id, _)| *id)
            .collect();
        for id in waiting {
            self.fail(id, reason, false);
        }
    }

    /// The process answered `initialize` (or was already up): start what waited.
    fn on_ready(&mut self) {
        for waiter in self.connect_waiters.drain(..) {
            let _ = waiter.send(Ok(()));
        }
        let waiting: Vec<TurnId> = self
            .turns
            .iter()
            .filter(|(_, turn)| matches!(turn.phase, Phase::Connecting))
            .map(|(id, _)| *id)
            .collect();
        for id in waiting {
            self.load_thread(id);
        }
    }

    /// Stop the process; turns and requests on it fail with `reason`.
    fn stop_process(&mut self, reason: &str) {
        let Some(live) = self.live.take() else {
            return;
        };
        live.connection.dispose();
        self.fail_generation(live.generation, reason, !live.ready);
        self.loaded.clear();
        self.active.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    /// Fail what ran on process `generation`; with `connecting` (it never
    /// answered `initialize`) also what waited for it to come up. A process
    /// stopped for a reload leaves the waiting turns to its successor.
    fn fail_generation(&mut self, generation: u64, reason: &str, connecting: bool) {
        let keys: Vec<(u64, u32)> =
            self.pending.keys().filter(|(g, _)| *g == generation).copied().collect();
        for key in keys {
            if let Some(pending) = self.pending.remove(&key) {
                self.on_failure(pending, reason);
            }
        }
        let ids: Vec<TurnId> = self
            .turns
            .iter()
            .filter(|(_, turn)| {
                turn.generation == generation && !matches!(turn.phase, Phase::Connecting)
            })
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            self.fail(id, reason, false);
        }
        if connecting {
            for waiter in self.connect_waiters.drain(..) {
                let _ = waiter.send(Err(reason.to_owned()));
            }
            let waiting: Vec<TurnId> = self
                .turns
                .iter()
                .filter(|(_, turn)| matches!(turn.phase, Phase::Connecting))
                .map(|(id, _)| *id)
                .collect();
            for id in waiting {
                self.fail(id, reason, false);
            }
        }
    }

    fn close(&mut self) {
        if !self.closed {
            self.closed = true;
            self.stop_process(CLOSED);
            for waiter in self.connect_waiters.drain(..) {
                let _ = waiter.send(Err(CLOSED.into()));
            }
            let ids: Vec<TurnId> = self.turns.keys().copied().collect();
            for id in ids {
                self.fail(id, CLOSED, false);
            }
        }
    }

    // ── Requests ────────────────────────────────────────────────────────────

    fn track(
        &mut self,
        generation: u64,
        id: u32,
        method: &'static str,
        purpose: Purpose,
        timeout: Duration,
    ) {
        self.pending.insert(
            (generation, id),
            Pending { method, purpose, deadline: Instant::now() + timeout },
        );
    }

    /// Send a request on the current process.
    fn request(&mut self, method: &'static str, params: &str, purpose: Purpose, timeout: Duration) {
        let sent = match &self.live {
            Some(live) if live.alive => live
                .connection
                .request(method, Some(params))
                .map(|id| (live.generation, id))
                .map_err(|e| e.to_string()),
            Some(live) => Err(live.connection.closed_reason().unwrap_or_else(|| CLOSED.into())),
            None => Err(CLOSED.into()),
        };
        match sent {
            Ok((generation, id)) => self.track(generation, id, method, purpose, timeout),
            Err(reason) => {
                self.on_failure(Pending { method, purpose, deadline: Instant::now() }, &reason)
            }
        }
    }

    fn on_response(&mut self, pending: Pending, outcome: Outcome) {
        match outcome {
            Err(error) => self.on_failure(pending, &error.message),
            Ok(result) => {
                let result = result.as_deref().and_then(Json::parse).unwrap_or(Json::Null);
                match pending.purpose {
                    Purpose::Initialize => {
                        if let Some(live) = &mut self.live {
                            let _ = live.connection.notify("initialized", Some("{}"));
                            live.ready = true;
                        }
                        self.on_ready();
                    }
                    Purpose::ThreadStart(id) => {
                        let thread_id =
                            result.get("thread").and_then(|t| t.get("id")).and_then(Json::as_str);
                        match thread_id {
                            Some(thread_id) => {
                                let thread_id = thread_id.to_owned();
                                self.loaded.insert(thread_id.clone());
                                self.loaded_config_key = self.config_key.clone();
                                if let Some(turn) = self.turns.get_mut(&id) {
                                    let mut event =
                                        String::from(r#"{"type":"thread.started","thread_id":"#);
                                    write_js_string(&mut event, &thread_id);
                                    event.push('}');
                                    turn.out.push(TurnOutput::Event(event));
                                    turn.thread_id = Some(thread_id);
                                }
                                self.send_turn_start(id);
                            }
                            None => self.fail(
                                id,
                                "Codex app-server thread/start answered without a thread id",
                                false,
                            ),
                        }
                    }
                    Purpose::ThreadResume(id) => {
                        if let Some(thread_id) =
                            self.turns.get(&id).and_then(|t| t.thread_id.clone())
                        {
                            self.loaded.insert(thread_id);
                            self.loaded_config_key = self.config_key.clone();
                        }
                        self.send_turn_start(id);
                    }
                    Purpose::TurnStart(id) => {
                        let turn_id =
                            result.get("turn").and_then(|t| t.get("id")).and_then(Json::as_str);
                        match turn_id {
                            Some(turn_id) => self.on_turn_started(id, turn_id.to_owned()),
                            None => self.fail(
                                id,
                                "Codex app-server turn/start answered without a turn id",
                                false,
                            ),
                        }
                    }
                    Purpose::SkillRoots => {}
                    Purpose::Steer(reply) => {
                        let _ = reply.send(true);
                    }
                    Purpose::Interrupt => {}
                }
            }
        }
    }

    fn on_failure(&mut self, pending: Pending, reason: &str) {
        match pending.purpose {
            Purpose::Initialize => self.connect_failed(reason),
            Purpose::ThreadStart(id) | Purpose::ThreadResume(id) | Purpose::TurnStart(id) => {
                self.fail(id, reason, false)
            }
            Purpose::Steer(reply) => {
                let _ = reply.send(false);
            }
            Purpose::SkillRoots | Purpose::Interrupt => {}
        }
    }

    fn next_deadline(&self) -> Option<Instant> {
        let requests = self.pending.values().map(|p| p.deadline);
        let interrupts = self.turns.values().filter_map(|t| t.interrupt_deadline);
        requests.chain(interrupts).min()
    }

    fn expire(&mut self, now: Instant) {
        let expired: Vec<(u64, u32)> =
            self.pending.iter().filter(|(_, p)| p.deadline <= now).map(|(key, _)| *key).collect();
        for key in expired {
            if let Some(pending) = self.pending.remove(&key) {
                let reason = format!("Codex app-server {} timed out", pending.method);
                self.on_failure(pending, &reason);
            }
        }
        let gave_up: Vec<TurnId> = self
            .turns
            .iter()
            .filter(|(_, t)| t.interrupt_deadline.is_some_and(|d| d <= now))
            .map(|(id, _)| *id)
            .collect();
        for id in gave_up {
            self.fail(id, ABORTED, false);
        }
    }

    // ── Wire ────────────────────────────────────────────────────────────────

    fn on_wire(&mut self, generation: u64, events: Vec<CodexAppServerEvent>) {
        if !self.live.as_ref().is_some_and(|live| live.generation == generation && live.alive) {
            return;
        }
        for event in events {
            match event {
                CodexAppServerEvent::Notification { method, params } => {
                    self.on_notification(&method, params)
                }
                CodexAppServerEvent::Request { id, method, params } => {
                    self.on_request(&id, &method, params.as_deref())
                }
                CodexAppServerEvent::Response { id, outcome } => {
                    if let Some(pending) = self.pending.remove(&(generation, id)) {
                        self.on_response(pending, outcome);
                    }
                }
                CodexAppServerEvent::Closed { reason } => {
                    let connecting = match &mut self.live {
                        Some(live) => {
                            live.alive = false;
                            !live.ready
                        }
                        None => false,
                    };
                    self.fail_generation(generation, &reason, connecting);
                    self.loaded.clear();
                    self.active.lock().unwrap_or_else(|e| e.into_inner()).clear();
                    return;
                }
            }
        }
    }

    /// An approval request of a thread that runs with the `untrusted`
    /// policy. Only a command is put to the caller; file changes and MCP tool
    /// calls Codex would otherwise have run are allowed, so a thread that asks
    /// about commands behaves as one that never asks about anything else.
    /// Anything else is refused as on the wire.
    fn on_request(&mut self, id: &str, method: &str, params: Option<&str>) {
        let method = Json::parse(method).and_then(|m| m.as_str().map(str::to_owned));
        let params = params.and_then(Json::parse);
        let generation = self.generation;
        let thread_id = params.as_ref().and_then(|p| p.get("threadId")).and_then(Json::as_str);
        let turn = thread_id.and_then(|thread_id| {
            self.turns.values_mut().find(|turn| {
                turn.generation == generation
                    && matches!(turn.phase, Phase::Starting | Phase::Running)
                    && turn.thread_id.as_deref() == Some(thread_id)
                    && turn.options.approval_policy.as_deref() == Some(ASKING_POLICY)
            })
        });
        let (Some(live), Some(turn), Some(method)) = (&self.live, turn, method) else {
            if let Some(live) = &self.live {
                refuse_request(live, id, None);
            }
            return;
        };
        let params = params.unwrap_or(Json::Null);
        match method.as_str() {
            COMMAND_APPROVAL => {
                // Only a plain command with its text can be screened; anything
                // else (`writeStdin`, a managed-network ask, a missing command)
                // is declined rather than run unseen.
                let command = params.get("command").and_then(Json::as_str);
                let is_command =
                    params.get("kind").and_then(Json::as_str).is_none_or(|kind| kind == "command");
                match command {
                    Some(command) if is_command => {
                        self.next_approval += 1;
                        let approval = self.next_approval;
                        turn.approvals.insert(approval, id.to_owned());
                        let mut entries = vec![
                            ("approvalId".to_owned(), Json::Num(approval as f64)),
                            ("command".to_owned(), Json::Str(command.to_owned())),
                        ];
                        if let Some(cwd) = params.get("cwd").and_then(Json::as_str) {
                            entries.push(("cwd".to_owned(), Json::Str(cwd.to_owned())));
                        }
                        turn.out.push(TurnOutput::Approval(Json::Obj(entries).stringify()));
                    }
                    _ => {
                        let _ = live.connection.respond(id, decision(false));
                    }
                }
            }
            FILE_CHANGE_APPROVAL => {
                let _ = live.connection.respond(id, decision(true));
            }
            MCP_ELICITATION
                if params
                    .get("_meta")
                    .and_then(|meta| meta.get("codex_approval_kind"))
                    .and_then(Json::as_str)
                    == Some("mcp_tool_call") =>
            {
                let _ = live.connection.respond(id, r#"{"action":"accept","content":null}"#);
            }
            _ => refuse_request(live, id, Some(&method)),
        }
    }

    fn answer_approval(&mut self, id: TurnId, approval: u64, allow: bool) {
        let request = self.turns.get_mut(&id).and_then(|turn| turn.approvals.remove(&approval));
        if let (Some(request), Some(live)) = (request, &self.live) {
            let _ = live.connection.respond(&request, decision(allow));
        }
    }

    fn on_notification(&mut self, method: &str, params: Params) {
        let generation = self.generation;
        let mut ended = Vec::new();
        for (id, turn) in self.turns.iter_mut() {
            if turn.generation != generation {
                continue;
            }
            match turn.phase {
                Phase::Connecting => {}
                Phase::Loading | Phase::Starting => {
                    turn.buffer.push((method.to_owned(), params.clone()))
                }
                Phase::Running => {
                    if let Some(end) = Self::translate(turn, method, params.as_deref()) {
                        ended.push((*id, end));
                    }
                }
            }
        }
        for (id, end) in ended {
            self.end(id, end);
        }
    }

    /// Feed one notification to a running turn; `Some` when it ended the turn.
    fn translate(turn: &mut Turn, method: &str, params: Option<&str>) -> Option<TurnEnd> {
        let translator = turn.translator.as_mut()?;
        let step = translator.push(method, params);
        turn.out.extend(step.events.into_iter().map(TurnOutput::Event));
        step.end
    }

    // ── Turns ───────────────────────────────────────────────────────────────

    fn start_turn(&mut self, request: TurnRequest) {
        let TurnRequest { id, spawn, thread_id, options, input, mut sink } = request;
        if self.closed {
            sink(vec![TurnOutput::Error(CLIENT_CLOSED.into())]);
            return;
        }
        let input = match Json::parse(&input).as_ref().and_then(app_server_input) {
            Some(input) => input,
            None => {
                sink(vec![TurnOutput::Error(
                    "Codex input must be a string or an array of parts".into(),
                )]);
                return;
            }
        };
        self.turns.insert(
            id,
            Turn {
                sink,
                generation: 0,
                thread_id,
                options,
                input,
                phase: Phase::Connecting,
                cancelled: false,
                interrupt_deadline: None,
                buffer: Vec::new(),
                translator: None,
                turn_id: None,
                out: Vec::new(),
                approvals: HashMap::new(),
                early_steers: Vec::new(),
                at_work: None,
            },
        );
        self.ensure_connection(&spawn);
    }

    fn thread_params(&self, options: &ThreadOptions) -> Vec<(String, Json)> {
        let mut entries = Vec::new();
        if let Some(cwd) = options.working_directory.as_deref().filter(|s| !s.is_empty()) {
            entries.push(("cwd".to_owned(), Json::Str(cwd.into())));
        }
        if let Some(model) = options.model.as_deref().filter(|s| !s.is_empty()) {
            entries.push(("model".to_owned(), Json::Str(model.into())));
        }
        entries.push((
            "approvalPolicy".to_owned(),
            Json::Str(options.approval_policy.clone().unwrap_or_else(|| "never".into())),
        ));
        entries.push((
            "sandbox".to_owned(),
            Json::Str(options.sandbox_mode.clone().unwrap_or_else(|| "danger-full-access".into())),
        ));
        if let Some(config) = self.config.as_deref().and_then(Json::parse) {
            entries.push(("config".to_owned(), config));
        }
        entries
    }

    /// Load the turn's thread on the ready process, then start the turn.
    fn load_thread(&mut self, id: TurnId) {
        let generation = self.live.as_ref().map_or(0, |live| live.generation);
        let pid = self.live.as_ref().map(|live| live.connection.pid());
        if !self.turns.contains_key(&id) {
            return;
        }
        self.send_skill_roots(generation);
        let Some(turn) = self.turns.get_mut(&id) else {
            return;
        };
        turn.generation = generation;
        turn.phase = Phase::Loading;
        // Stopping it on Windows ends all it ever started.
        turn.at_work = pid.map(|pid| at_work(pid, cfg!(unix)));
        let thread_id = turn.thread_id.clone();
        let options = turn.options.clone();
        match thread_id {
            None => {
                let mut entries = self.thread_params(&options);
                if let Some(instructions) = options.base_instructions.clone() {
                    entries.push(("baseInstructions".to_owned(), Json::Str(instructions)));
                }
                if options.ephemeral {
                    entries.push(("ephemeral".to_owned(), Json::Bool(true)));
                }
                let params = Json::Obj(entries).stringify();
                self.request("thread/start", &params, Purpose::ThreadStart(id), REQUEST_TIMEOUT);
            }
            Some(thread_id) if !self.loaded.contains(&thread_id) => {
                let mut entries = vec![("threadId".to_owned(), Json::Str(thread_id))];
                entries.extend(self.thread_params(&options));
                let params = Json::Obj(entries).stringify();
                self.request("thread/resume", &params, Purpose::ThreadResume(id), REQUEST_TIMEOUT);
            }
            Some(_) => self.send_turn_start(id),
        }
    }

    /// Offer the skill roots to a process that has not got them yet. The
    /// process handles requests in order, so threads loaded after this see them.
    fn send_skill_roots(&mut self, generation: u64) {
        if self.skill_roots.is_empty() || self.skill_roots_generation == generation {
            return;
        }
        self.skill_roots_generation = generation;
        let roots =
            Json::Arr(self.skill_roots.iter().map(|root| Json::Str(root.clone())).collect());
        let params = Json::Obj(vec![("extraRoots".to_owned(), roots)]).stringify();
        self.request("skills/extraRoots/set", &params, Purpose::SkillRoots, REQUEST_TIMEOUT);
    }

    fn send_turn_start(&mut self, id: TurnId) {
        let Some(turn) = self.turns.get_mut(&id) else {
            return;
        };
        turn.phase = Phase::Starting;
        let mut entries = vec![
            ("threadId".to_owned(), Json::Str(turn.thread_id.clone().unwrap_or_default())),
            ("input".to_owned(), Json::parse(&turn.input).unwrap_or(Json::Arr(Vec::new()))),
        ];
        // A thread this process already loaded keeps its last policy, so every
        // turn states it again: a chat that switches the guard on or off between
        // turns must not run under the old one.
        entries.push((
            "approvalPolicy".to_owned(),
            Json::Str(turn.options.approval_policy.clone().unwrap_or_else(|| "never".into())),
        ));
        if let Some(model) = turn.options.model.as_deref().filter(|s| !s.is_empty()) {
            entries.push(("model".to_owned(), Json::Str(model.into())));
        }
        if let Some(effort) = turn.options.reasoning_effort.as_deref().filter(|s| !s.is_empty()) {
            entries.push(("effort".to_owned(), Json::Str(effort.into())));
        }
        let params = Json::Obj(entries).stringify();
        self.request("turn/start", &params, Purpose::TurnStart(id), REQUEST_TIMEOUT);
    }

    fn on_turn_started(&mut self, id: TurnId, turn_id: String) {
        let Some(turn) = self.turns.get_mut(&id) else {
            return;
        };
        let thread_id = turn.thread_id.clone().unwrap_or_default();
        let early_steers = std::mem::take(&mut turn.early_steers);
        self.active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(thread_id.clone(), turn_id.clone());
        turn.phase = Phase::Running;
        turn.translator = Some(CodexTurn::new(thread_id.clone(), turn_id.clone()));
        turn.turn_id = Some(turn_id);
        let buffered = std::mem::take(&mut turn.buffer);
        let mut end = None;
        for (method, params) in buffered {
            if let Some(found) = Self::translate(turn, &method, params.as_deref()) {
                end = Some(found);
                break;
            }
        }
        let cancelled = turn.cancelled;
        match end {
            Some(end) => self.end(id, end),
            None if cancelled => self.interrupt(id),
            None => {
                for (input, reply) in early_steers {
                    self.steer(thread_id.clone(), input, reply);
                }
                return;
            }
        }
        for (_, reply) in early_steers {
            let _ = reply.send(false);
        }
    }

    fn cancel(&mut self, id: TurnId) {
        let Some(turn) = self.turns.get_mut(&id) else {
            return;
        };
        if turn.cancelled {
            return;
        }
        turn.cancelled = true;
        if matches!(turn.phase, Phase::Running) {
            self.interrupt(id);
        }
    }

    fn interrupt(&mut self, id: TurnId) {
        let Some(turn) = self.turns.get_mut(&id) else {
            return;
        };
        if turn.interrupt_deadline.is_some() {
            return;
        }
        turn.interrupt_deadline = Some(Instant::now() + INTERRUPT_GRACE);
        let mut params = String::from(r#"{"threadId":"#);
        write_js_string(&mut params, turn.thread_id.as_deref().unwrap_or(""));
        params.push_str(r#","turnId":"#);
        write_js_string(&mut params, turn.turn_id.as_deref().unwrap_or(""));
        params.push('}');
        self.request("turn/interrupt", &params, Purpose::Interrupt, INTERRUPT_GRACE);
    }

    fn steer(&mut self, thread_id: String, input: String, reply: oneshot::Sender<bool>) {
        let starting = self.turns.values_mut().find(|turn| {
            matches!(turn.phase, Phase::Starting) && turn.thread_id.as_ref() == Some(&thread_id)
        });
        if let Some(turn) = starting {
            turn.early_steers.push((input, reply));
            return;
        }
        let turn_id =
            self.active.lock().unwrap_or_else(|e| e.into_inner()).get(&thread_id).cloned();
        let alive = self.live.as_ref().is_some_and(|live| live.alive && live.ready);
        let input = Json::parse(&input).as_ref().and_then(app_server_input);
        let (Some(turn_id), true, Some(input)) = (turn_id, alive, input) else {
            let _ = reply.send(false);
            return;
        };
        let mut params = String::from(r#"{"threadId":"#);
        write_js_string(&mut params, &thread_id);
        params.push_str(r#","expectedTurnId":"#);
        write_js_string(&mut params, &turn_id);
        params.push_str(r#","input":"#);
        params.push_str(&input);
        params.push('}');
        self.request("turn/steer", &params, Purpose::Steer(reply), STEER_TIMEOUT);
    }

    /// The turn's own `turn/completed` arrived.
    fn end(&mut self, id: TurnId, end: TurnEnd) {
        let Some(turn) = self.turns.get_mut(&id) else {
            return;
        };
        match end {
            TurnEnd::Failed { event } => {
                turn.out.push(TurnOutput::Event(event));
                turn.out.push(TurnOutput::Done);
            }
            TurnEnd::Interrupted => turn.out.push(TurnOutput::Error(ABORTED.into())),
            TurnEnd::Completed { .. } if turn.cancelled => {
                turn.out.push(TurnOutput::Error(ABORTED.into()))
            }
            TurnEnd::Completed { event } => {
                turn.out.push(TurnOutput::Event(event));
                turn.out.push(TurnOutput::Done);
            }
        }
        self.finish(id, true);
    }

    /// End a turn with an error.
    fn fail(&mut self, id: TurnId, reason: &str, settled: bool) {
        let Some(turn) = self.turns.get_mut(&id) else {
            return;
        };
        turn.out.push(TurnOutput::Error(reason.to_owned()));
        self.finish(id, settled);
    }

    /// Deliver what is left, forget the turn and release the process if idle.
    fn finish(&mut self, id: TurnId, settled: bool) {
        let Some(mut turn) = self.turns.remove(&id) else {
            return;
        };
        if let (Some(thread_id), Some(turn_id)) = (&turn.thread_id, &turn.turn_id) {
            let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if active.get(thread_id) == Some(turn_id) {
                active.remove(thread_id);
            }
        }
        if !settled {
            if let Some(thread_id) = &turn.thread_id {
                self.loaded.remove(thread_id);
            }
        }
        for (_, reply) in std::mem::take(&mut turn.early_steers) {
            let _ = reply.send(false);
        }
        if let Some(live) = &self.live {
            for request in turn.approvals.values() {
                let _ = live.connection.respond(request, decision(false));
            }
        }
        let out = std::mem::take(&mut turn.out);
        (turn.sink)(out);
        if self.idle_close && self.turns.is_empty() {
            self.stop_process(CLOSED);
        }
    }

    /// Hand each turn the output gathered since the last flush.
    fn flush(&mut self) {
        for turn in self.turns.values_mut() {
            if !turn.out.is_empty() {
                let out = std::mem::take(&mut turn.out);
                (turn.sink)(out);
            }
        }
    }
}

#[cfg(test)]
mod tests;
