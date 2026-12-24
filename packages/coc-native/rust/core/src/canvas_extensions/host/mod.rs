//! One running canvas extension: a Node child process that joined CoC as if
//! it were the Copilot CLI, over the Copilot SDK's JSON-RPC on its stdio.
//! Provider clients and sessions are never involved.
//!
//! One thread owns the state and takes messages in order (the child's
//! output, timers, the caller's requests), so each step is a plain function
//! over it. What only the caller can answer (the conversation, sending a
//! message, running a tool) goes out as [`HostEvent::Call`] and comes back
//! through [`ExtensionHost::answer`]; the step that asked continues then.
//!
//! [`events`] turns the conversation's output into session events, [`rpc`]
//! answers the read-only `session.*` methods, [`script_tools`] checks tool
//! declarations and [`files`] serves `file://` pages.

pub mod events;
pub mod files;
pub mod rpc;
pub mod script_tools;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;

use self::events::{Effect, SessionEvents};
use self::files::FilePages;
use self::rpc::Source;
use super::paths::{self, Flavor};
use super::session_workspace::session_workspace_path;
use super::{Failure, Owner};
use crate::child_process::{self, SIGKILL, SIGTERM};
use crate::dreams::{iso_from_millis, now_millis, set, string as str};
use crate::jsonrpc_stdio::{
    Classified, Connection, Event, Framing, Protocol, SpawnOptions, StderrCapture,
};
use crate::language_servers::connection::{Lsp, LspOutcome, LspPayload, LspRpcError};
use crate::transcripts::json::Json;

const METHOD_NOT_FOUND: f64 = -32601.0;
const INVALID_PARAMS: f64 = -32602.0;
const INTERNAL_ERROR: f64 = -32603.0;

const REQUEST_TIMEOUT_MS: f64 = 60_000.0;
const ACTION_TIMEOUT_MS: f64 = 360_000.0;
const HOOK_TIMEOUT_MS: f64 = 30_000.0;
const TOOL_CALL_TIMEOUT_MS: f64 = 300_000.0;
const COMMAND_TIMEOUT_MS: f64 = 360_000.0;
const TOOL_METADATA_TIMEOUT_MS: f64 = 30_000.0;
const TOOL_EXECUTE_TIMEOUT_MS: f64 = 300_000.0;
const KILL_GRACE_MS: f64 = 2_000.0;
/// Tool requests and scripts one extension may have pending.
const MAX_PENDING_TOOLS: usize = 4;
const MAX_SCRIPT_BYTES: usize = 256 * 1024;
const MAX_SCRIPT_REQUEST_ID: usize = 128;

const NOT_RUNNING: &str = "Canvas extension is not running";
const STOPPED: &str = "Canvas extension stopped";
const TIMED_OUT: &str = "Canvas extension request timed out";
const TOOL_SCRIPTS: &str = "coc.toolScripts.v1.";
const STDERR: &str = "$stderr";

fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn now_iso() -> String {
    iso_from_millis(now_millis())
}

fn obj<const N: usize>(entries: [(&str, Json); N]) -> Json {
    Json::Obj(entries.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

/// The Copilot SDK's JSON-RPC: LSP framing and messages, with stderr
/// followed live.
struct ExtensionRpc;

impl Protocol for ExtensionRpc {
    type Params = LspPayload;
    type Outcome = LspOutcome;
    const NAME: &'static str = "canvas-ext";
    const FRAMING: Framing = Framing::Lsp;
    const STDERR: StderrCapture = StderrCapture::Tail(0);
    const DISPOSED_REASON: &'static str = STOPPED;

    fn classify(line: &str) -> Option<Classified<LspPayload, LspOutcome>> {
        Lsp::classify(line)
    }

    fn spawn_failure(command: &str, error: &io::Error) -> String {
        child_process::spawn_error_message(command, error)
    }

    fn exit_reason(code: Option<i32>, signal: Option<&str>, _stderr: &str) -> String {
        let how = match (signal, code) {
            (Some(signal), _) => signal.to_owned(),
            (None, Some(code)) => code.to_string(),
            (None, None) => "null".to_owned(),
        };
        format!("Canvas extension exited ({how})")
    }

    fn stderr_event(text: &str) -> Option<Classified<LspPayload, LspOutcome>> {
        (!text.is_empty()).then(|| Classified::Notification {
            method: STDERR.to_owned(),
            params: LspPayload::Report(text.trim_end().to_owned()),
        })
    }
}

/// How to run one extension for one conversation.
#[derive(Clone, Debug, Default)]
pub struct HostOptions {
    /// The Node command line that runs the extension.
    pub spawn: SpawnOptions,
    pub workspace_id: String,
    /// The owning conversation; the session id the extension sees.
    pub process_id: String,
    /// Resolved CoC data directory.
    pub data_dir: String,
    pub extension_key: String,
    pub extension_path: String,
    pub working_directory: String,
    /// The package id of an extension generated in a conversation.
    pub generated_id: Option<String>,
    /// The installed Copilot SDK's protocol version.
    pub protocol_version: f64,
    /// Replaces every request deadline.
    pub timeout_ms: Option<f64>,
    /// The [`HostEvent::Call`] methods the caller answers.
    pub callbacks: Vec<String>,
}

/// What the host tells its caller, in order.
#[derive(Clone, Debug, PartialEq)]
pub enum HostEvent {
    /// A line for the server log.
    Log { line: String },
    /// The extension joined: `{ declarations, tools, commands }`.
    Joined { registrations: String },
    /// It never joined; its process is gone.
    StartFailed { message: String },
    /// It takes no more requests; from now on [`ExtensionHost::running`] is
    /// false. Comes before the failures of what was pending.
    Stopped,
    /// Answer with [`ExtensionHost::answer`]. `params` is JSON text.
    Call { id: u32, method: &'static str, params: String },
    /// The work behind a call is no longer wanted; answering is still fine.
    Abort { id: u32, reason: Option<String> },
    /// The outcome of a request: JSON text, or `{ message, code?, data? }`.
    Reply { request: u32, result: Result<String, String> },
}

/// Something to do in the extension, answered with [`HostEvent::Reply`].
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HostRequest {
    /// `canvas.open`; a `file://` page is served on loopback.
    Open,
    /// `canvas.action.invoke`.
    Invoke,
    /// `canvas.close`; revokes outstanding scripts first.
    Close,
    /// Run a `joinSession` tool: `{ name, arguments, toolCallId }`.
    CallTool,
    /// Run a slash command: `{ name, args }`.
    RunCommand,
    /// Stop; answered once the process ended.
    Dispose,
}

enum Msg {
    Rpc(Vec<Event<LspPayload, LspOutcome>>),
    Request { request: u32, op: HostRequest, params: String },
    Cancel { request: u32 },
    Answer { id: u32, result: Result<String, String> },
    Output { event: String, snapshot: Option<String> },
    CancelScripts,
    Abandon,
}

/// A running extension. Dropping it kills the process.
pub struct ExtensionHost {
    tx: Sender<Msg>,
    stopped: Arc<AtomicBool>,
}

impl ExtensionHost {
    /// Start the extension. Its first news is [`HostEvent::Joined`] or
    /// [`HostEvent::StartFailed`].
    pub fn start(options: HostOptions, on_event: impl Fn(HostEvent) + Send + 'static) -> Self {
        let (tx, rx) = channel();
        let stopped = Arc::new(AtomicBool::new(false));
        let host = Host::new(options, tx.clone(), Arc::clone(&stopped), Box::new(on_event));
        thread::Builder::new()
            .name("canvas-extension".into())
            .spawn(move || host.run(&rx))
            .expect("spawning the canvas extension thread");
        Self { tx, stopped }
    }

    pub fn running(&self) -> bool {
        !self.stopped.load(Ordering::SeqCst)
    }

    pub fn request(&self, request: u32, op: HostRequest, params: String) {
        if op == HostRequest::Dispose {
            self.stopped.store(true, Ordering::SeqCst);
        }
        self.post(Msg::Request { request, op, params });
    }

    /// Give up on a tool or command request.
    pub fn cancel(&self, request: u32) {
        self.post(Msg::Cancel { request });
    }

    /// The outcome of a [`HostEvent::Call`]: JSON text or an error message.
    pub fn answer(&self, id: u32, result: Result<String, String>) {
        self.post(Msg::Answer { id, result });
    }

    /// The owning conversation's process output. `snapshot` is the
    /// conversation as read for `message-queued`, `token-usage` and
    /// `complete`.
    pub fn output(&self, event: String, snapshot: Option<String>) {
        self.post(Msg::Output { event, snapshot });
    }

    /// Revoke outstanding scripts and tool requests at once.
    pub fn cancel_scripts(&self) {
        self.post(Msg::CancelScripts);
    }

    fn post(&self, msg: Msg) {
        let _ = self.tx.send(msg);
    }
}

impl Drop for ExtensionHost {
    fn drop(&mut self) {
        self.post(Msg::Abandon);
    }
}

/// A JSON-RPC request the extension waits on.
#[derive(Clone, Debug)]
struct Asker {
    /// Its id as JSON text.
    id: String,
    method: String,
}

/// What continues when the caller answers a [`HostEvent::Call`].
enum Continuation {
    /// Answer with the caller's result as it is.
    Forward(Asker),
    Rpc(Asker),
    Send(Asker),
    SendAndWait(Asker),
    /// A tool request, by its key in `scripts`; `true` keeps the result.
    Tool(Asker, String, bool),
    Script(Asker, String),
}

/// A request sent to the extension.
enum Outgoing {
    Open(u32),
    Request(u32),
    Hook(&'static str),
}

/// A tool or command the extension runs, answered by `handlePending*`.
struct Handler {
    request: u32,
    tool: bool,
}

#[derive(Clone, Debug)]
enum Timer {
    Start,
    Outgoing(u32),
    Handler(String),
    Tool(u32),
    Kill,
}

struct Host {
    options: HostOptions,
    tx: Sender<Msg>,
    stopped: Arc<AtomicBool>,
    on_event: Box<dyn Fn(HostEvent) + Send>,
    connection: Option<Connection<ExtensionRpc>>,
    /// Set by [`Host::stop`], unlike `stopped`, which a dispose sets early.
    halted: bool,
    joined: bool,
    start_failure: Option<String>,
    killing: bool,
    disposing: Vec<u32>,
    pages: FilePages,
    events: SessionEvents,
    workspace_path: Option<String>,
    tools: Vec<String>,
    commands: Vec<String>,
    hooks: bool,
    outgoing: HashMap<u32, Outgoing>,
    handlers: HashMap<String, Handler>,
    calls: HashMap<u32, Continuation>,
    /// Pending tool requests and scripts: their request id and call.
    scripts: BTreeMap<String, u32>,
    script_tools: Option<Vec<String>>,
    timers: BTreeMap<(Instant, u64), Timer>,
    next_id: u32,
}

impl Host {
    fn new(
        options: HostOptions,
        tx: Sender<Msg>,
        stopped: Arc<AtomicBool>,
        on_event: Box<dyn Fn(HostEvent) + Send>,
    ) -> Self {
        let folder = paths::dirname(Flavor::host(), &options.extension_path);
        Self {
            options,
            tx,
            stopped,
            on_event,
            connection: None,
            halted: false,
            joined: false,
            start_failure: None,
            killing: false,
            disposing: Vec::new(),
            pages: FilePages::new(folder),
            events: SessionEvents::default(),
            workspace_path: None,
            tools: Vec::new(),
            commands: Vec::new(),
            hooks: false,
            outgoing: HashMap::new(),
            handlers: HashMap::new(),
            calls: HashMap::new(),
            scripts: BTreeMap::new(),
            script_tools: None,
            timers: BTreeMap::new(),
            next_id: 0,
        }
    }

    fn run(mut self, rx: &Receiver<Msg>) {
        self.spawn();
        loop {
            let msg = match self.timers.first_key_value() {
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                Some(((at, _), _)) => rx.recv_timeout(at.saturating_duration_since(Instant::now())),
            };
            if matches!(msg, Ok(Msg::Abandon) | Err(RecvTimeoutError::Disconnected)) {
                if let Some(connection) = &self.connection {
                    connection.kill(SIGKILL);
                }
                return;
            }
            // A message the host cannot handle must not leave the caller
            // waiting for ever.
            let step = catch_unwind(AssertUnwindSafe(|| {
                if let Ok(msg) = msg {
                    self.handle(msg);
                }
                self.fire_timers();
            }));
            if step.is_err() {
                self.shut_down("Canvas extension host failed");
            }
        }
    }

    fn spawn(&mut self) {
        let tx = self.tx.clone();
        let spawned = Connection::spawn(&self.options.spawn, move |events| {
            let _ = tx.send(Msg::Rpc(events));
        });
        match spawned {
            Ok(connection) => {
                self.connection = Some(connection);
                self.arm(Timer::Start, REQUEST_TIMEOUT_MS);
            }
            Err(message) => self.stop(&message),
        }
    }

    fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Rpc(events) => {
                for event in events {
                    self.extension_event(event);
                }
            }
            Msg::Request { request, op, params } => self.request(request, op, &params),
            Msg::Cancel { request } => {
                let handler = self.handlers.iter().find(|(_, h)| h.request == request);
                if let Some(id) = handler.map(|(id, _)| id.clone()) {
                    self.finish_handler(&id, Err("Cancelled".to_owned()));
                }
            }
            Msg::Answer { id, result } => self.answered(id, result),
            Msg::Output { event, snapshot } => {
                if self.halted {
                    return;
                }
                if let Some(event) = Json::parse(&event) {
                    let snapshot = snapshot.as_deref().and_then(Json::parse);
                    let effects = self.events.output(&event, snapshot.as_ref());
                    self.apply(effects);
                }
            }
            Msg::CancelScripts => self.cancel_scripts(),
            Msg::Abandon => {}
        }
    }

    // ------------------------------------------------------------ life cycle

    /// The extension takes no more work: fail everything that waits on it.
    fn stop(&mut self, reason: &str) {
        if self.halted {
            return;
        }
        self.halted = true;
        self.stopped.store(true, Ordering::SeqCst);
        self.emit(HostEvent::Stopped);
        self.cancel_scripts();
        self.pages.stop();
        for (_, outgoing) in std::mem::take(&mut self.outgoing) {
            if let Outgoing::Open(request) | Outgoing::Request(request) = outgoing {
                self.reply_error(request, reason);
            }
        }
        for (_, handler) in std::mem::take(&mut self.handlers) {
            self.reply_error(handler.request, reason);
        }
        if !self.joined {
            self.start_failure = Some(reason.to_owned());
        }
        if self.connection.is_none() {
            self.ended();
        }
    }

    /// Stop, and end the process.
    fn shut_down(&mut self, reason: &str) {
        self.stop(reason);
        if let (Some(connection), false) = (&self.connection, self.killing) {
            self.killing = true;
            connection.kill(SIGTERM);
            self.arm_exact(Timer::Kill, KILL_GRACE_MS);
        }
    }

    /// The process is gone.
    fn ended(&mut self) {
        self.connection = None;
        self.timers.clear();
        if let Some(message) = self.start_failure.take() {
            self.emit(HostEvent::StartFailed { message });
        }
        for request in std::mem::take(&mut self.disposing) {
            self.reply(request, &Json::Null);
        }
    }

    fn arm(&mut self, timer: Timer, default_ms: f64) {
        let ms = self.options.timeout_ms.unwrap_or(default_ms);
        self.arm_exact(timer, ms);
    }

    fn arm_exact(&mut self, timer: Timer, ms: f64) {
        self.next_id += 1;
        let wait = Duration::try_from_secs_f64(ms / 1000.0).unwrap_or_default();
        self.timers.insert((Instant::now() + wait, u64::from(self.next_id)), timer);
    }

    /// A timer whose subject already settled does nothing.
    fn fire_timers(&mut self) {
        while let Some((&key, _)) = self.timers.first_key_value() {
            if key.0 > Instant::now() {
                return;
            }
            match self.timers.remove(&key) {
                Some(Timer::Start) if !self.joined => self.shut_down(TIMED_OUT),
                Some(Timer::Outgoing(id)) => match self.outgoing.remove(&id) {
                    Some(Outgoing::Open(request) | Outgoing::Request(request)) => {
                        self.stopped.store(true, Ordering::SeqCst);
                        self.emit(HostEvent::Stopped);
                        self.reply_error(request, TIMED_OUT);
                        self.shut_down(STOPPED);
                    }
                    Some(Outgoing::Hook(kind)) => {
                        self.hook_failed(kind, TIMED_OUT);
                        self.shut_down(STOPPED);
                    }
                    None => {}
                },
                Some(Timer::Handler(id)) => {
                    let late = "Canvas extension did not answer in time";
                    self.finish_handler(&id, Err(late.to_owned()));
                }
                Some(Timer::Tool(call)) => {
                    self.abort_tool(call, Some("Extension tool request timed out"));
                }
                Some(Timer::Kill) => {
                    if let Some(connection) = &self.connection {
                        connection.kill(SIGKILL);
                    }
                }
                Some(Timer::Start) | None => {}
            }
        }
    }

    // -------------------------------------------------- the caller's requests

    fn request(&mut self, request: u32, op: HostRequest, params: &str) {
        if op == HostRequest::Dispose {
            self.disposing.push(request);
            self.shut_down(STOPPED);
            if self.connection.is_none() {
                self.ended();
            }
            return;
        }
        if op == HostRequest::Close {
            self.cancel_scripts();
        }
        if self.halted {
            self.reply_error(request, NOT_RUNNING);
            return;
        }
        let params = Json::parse(params).unwrap_or(Json::Null);
        match op {
            HostRequest::Open => {
                self.canvas("canvas.open", params, REQUEST_TIMEOUT_MS, Outgoing::Open(request));
            }
            HostRequest::Invoke => {
                let outgoing = Outgoing::Request(request);
                self.canvas("canvas.action.invoke", params, ACTION_TIMEOUT_MS, outgoing);
            }
            HostRequest::Close => {
                let outgoing = Outgoing::Request(request);
                self.canvas("canvas.close", params, REQUEST_TIMEOUT_MS, outgoing);
            }
            HostRequest::CallTool => self.call_tool(request, &params),
            HostRequest::RunCommand => self.run_command(request, &params),
            HostRequest::Dispose => {}
        }
    }

    fn canvas(&mut self, method: &str, mut params: Json, timeout_ms: f64, outgoing: Outgoing) {
        set(&mut params, "sessionId", str(&self.options.process_id));
        set(&mut params, "extensionId", str(&self.options.extension_key));
        let session = obj([("workingDirectory", str(&self.options.working_directory))]);
        set(&mut params, "session", session);
        self.send_request(method, &params, timeout_ms, outgoing);
    }

    fn send_request(&mut self, method: &str, params: &Json, timeout_ms: f64, outgoing: Outgoing) {
        let sent = self.connection.as_ref().map(|c| c.request(method, Some(&params.stringify())));
        match (sent, outgoing) {
            (Some(Ok(id)), outgoing) => {
                self.outgoing.insert(id, outgoing);
                self.arm(Timer::Outgoing(id), timeout_ms);
            }
            // The process just ended; its exit is on the way.
            (_, Outgoing::Open(request) | Outgoing::Request(request)) => {
                self.reply_error(request, NOT_RUNNING);
            }
            (_, Outgoing::Hook(_)) => {}
        }
    }

    /// Run one of the extension's `joinSession` tools the way the CLI does:
    /// an `external_tool.requested` event, answered by
    /// `session.tools.handlePendingToolCall`.
    fn call_tool(&mut self, request: u32, params: &Json) {
        let field = |key: &str| params.get(key).cloned().unwrap_or(Json::Null);
        let name = field("name").as_str().unwrap_or_default().to_owned();
        if !self.tools.contains(&name) {
            self.reply_error(request, &format!("Unknown extension tool: {name}"));
            return;
        }
        let id = uuid();
        self.handlers.insert(id.clone(), Handler { request, tool: true });
        self.arm_exact(Timer::Handler(id.clone()), TOOL_CALL_TIMEOUT_MS);
        let data = obj([
            ("requestId", str(&id)),
            ("sessionId", str(&self.options.process_id)),
            ("toolCallId", field("toolCallId")),
            ("toolName", str(&name)),
            ("arguments", field("arguments")),
            ("workingDirectory", str(&self.options.working_directory)),
            ("hasHandler", Json::Bool(true)),
        ]);
        self.publish("external_tool.requested", data, false);
    }

    /// Run one of the extension's slash commands: `command.execute`,
    /// answered by `session.commands.handlePendingCommand`.
    fn run_command(&mut self, request: u32, params: &Json) {
        let text = |key: &str| params.get(key).and_then(Json::as_str).unwrap_or_default();
        let (name, args) = (text("name"), text("args"));
        if !self.commands.iter().any(|command| command == name) {
            self.reply_error(request, &format!("Unknown extension command: {name}"));
            return;
        }
        let id = uuid();
        self.handlers.insert(id.clone(), Handler { request, tool: false });
        self.arm_exact(Timer::Handler(id.clone()), COMMAND_TIMEOUT_MS);
        let command = if args.is_empty() { format!("/{name}") } else { format!("/{name} {args}") };
        let data = obj([
            ("requestId", str(&id)),
            ("command", Json::Str(command)),
            ("commandName", str(name)),
            ("args", str(args)),
        ]);
        self.publish("command.execute", data, true);
    }

    /// The extension answered a tool or command, or it no longer matters.
    fn finish_handler(&mut self, id: &str, outcome: Result<Json, String>) -> bool {
        let Some(handler) = self.handlers.remove(id) else { return false };
        let done = if handler.tool { "external_tool.completed" } else { "command.completed" };
        self.publish(done, obj([("requestId", str(id))]), true);
        match outcome {
            Ok(Json::Null) if handler.tool => self.reply(handler.request, &str("")),
            Ok(result) => self.reply(handler.request, &result),
            Err(message) => self.reply_error(handler.request, &message),
        }
        true
    }

    // ------------------------------------------------- the extension's output

    fn extension_event(&mut self, event: Event<LspPayload, LspOutcome>) {
        match event {
            Event::Closed { reason } => {
                self.stop(&reason);
                self.ended();
            }
            Event::Notification { params: LspPayload::Report(text), .. } => self.log(&text),
            _ if self.halted => {}
            Event::Notification { method, params: LspPayload::Params(params) } => {
                if method == "$/cancelRequest" {
                    let id = params.as_deref().and_then(Json::parse);
                    if let Some(id) = id.as_ref().and_then(|params| params.get("id")) {
                        self.cancelled(&id.stringify());
                    }
                }
            }
            Event::Request { id, method, params: LspPayload::Params(params) } => {
                let params = params.as_deref().and_then(Json::parse);
                self.extension_request(Asker { id, method }, params.as_ref());
            }
            Event::Notification { .. } | Event::Request { .. } => {}
            Event::Response { id, outcome } => self.extension_response(id, outcome),
        }
    }

    fn extension_response(&mut self, id: u32, outcome: LspOutcome) {
        let Some(outgoing) = self.outgoing.remove(&id) else { return };
        match (outgoing, outcome) {
            (Outgoing::Hook(kind), Err(error)) => self.hook_failed(kind, &error.message),
            (Outgoing::Hook(_), Ok(_)) => {}
            (Outgoing::Open(request) | Outgoing::Request(request), Err(error)) => {
                self.emit(HostEvent::Reply { request, result: Err(rpc_error(&error)) });
            }
            (Outgoing::Request(request), Ok(result)) => {
                let result = Ok(result.unwrap_or_else(|| "null".to_owned()));
                self.emit(HostEvent::Reply { request, result });
            }
            (Outgoing::Open(request), Ok(result)) => {
                let mut opened = result.as_deref().and_then(Json::parse).unwrap_or(Json::Null);
                let page = opened.get("url").and_then(Json::as_str).filter(|url| !url.is_empty());
                match page.map(|url| self.pages.resolve(url)) {
                    Some(Ok(url)) => set(&mut opened, "url", Json::Str(url)),
                    Some(Err(message)) => return self.reply_error(request, &message),
                    None => {}
                }
                self.reply(request, &opened);
            }
        }
    }

    /// The extension cancelled a request; only a reply can still be awaited.
    fn cancelled(&mut self, id: &str) {
        if self.events.forget(id) {
            let asker = Asker { id: id.to_owned(), method: "session.sendAndWait".to_owned() };
            self.refuse(&asker, "Request cancelled");
        }
    }

    fn has(&self, callback: &str) -> bool {
        self.options.callbacks.iter().any(|name| name == callback)
    }

    fn supports(&self, method: &str) -> bool {
        match method {
            "session.resume"
            | "session.log"
            | "session.send"
            | "session.ui.ephemeralQuery"
            | "session.mcp.list"
            | "session.tools.handlePendingToolCall"
            | "session.commands.handlePendingCommand"
            | "session.tools.getCurrentMetadata"
            | "session.tools.initializeAndValidate"
            | "session.tools.execute" => true,
            // Answered from the conversation the caller follows.
            "session.sendAndWait" => self.has("read"),
            method => self.has("read") && rpc::source(method).is_some(),
        }
    }

    fn extension_request(&mut self, asker: Asker, params: Option<&Json>) {
        let method = asker.method.clone();
        if method == "connect" || method == "ping" {
            let version = Json::Num(self.options.protocol_version);
            return self.respond(&asker, &obj([("protocolVersion", version)]));
        }
        if let Some(action) = method.strip_prefix(TOOL_SCRIPTS) {
            return self.tool_script(asker, action, params);
        }
        if !self.supports(&method) {
            self.log_unknown(&method);
            let message = format!("Method not found: {method}");
            return self.respond_error(&asker, METHOD_NOT_FOUND, &message);
        }
        let field = |key: &str| params.and_then(|params| params.get(key));
        let text = |key: &str| field(key).and_then(Json::as_str);
        if text("sessionId") != Some(&self.options.process_id) {
            let message = "Invalid canvas extension sessionId";
            return self.respond_error(&asker, INVALID_PARAMS, message);
        }
        if let Some(source) = rpc::source(&method) {
            let callback = match source {
                Source::Conversation => "read",
                Source::Canvases => "listCanvases",
                Source::Extensions => "listExtensions",
                Source::McpServers => "listMcpServers",
                Source::Nothing => return self.answer_rpc(&asker, &Json::Null),
            };
            if !self.has(callback) {
                return self.answer_rpc(&asker, &Json::Null);
            }
            self.call(callback, &obj([]), Continuation::Rpc(asker));
            return;
        }
        let needed = match method.as_str() {
            "session.log" => "message",
            "session.send" | "session.sendAndWait" => "prompt",
            "session.ui.ephemeralQuery" => "question",
            _ => "",
        };
        let value = match (needed, text(needed)) {
            ("", _) => "",
            (_, Some(value)) => value,
            (_, None) => {
                return self.respond_error(&asker, INVALID_PARAMS, &format!("Expected {needed}"))
            }
        };
        match method.as_str() {
            "session.resume" => {
                let empty = obj([]);
                self.resume(&asker, params.unwrap_or(&empty));
            }
            "session.log" => {
                self.log(value);
                self.respond(&asker, &obj([("eventId", Json::Str(uuid()))]));
            }
            "session.send" => {
                self.call("send", &obj([("prompt", str(value))]), Continuation::Send(asker));
            }
            "session.sendAndWait" => {
                self.events.wait_for_reply(asker.id.clone());
                let continuation = Continuation::SendAndWait(asker);
                self.call("send", &obj([("prompt", str(value))]), continuation);
            }
            "session.ui.ephemeralQuery" => {
                let params = obj([("question", str(value))]);
                self.call("ephemeralQuery", &params, Continuation::Forward(asker));
            }
            "session.mcp.list" => {
                if !self.has("listMcpServers") {
                    return self.refuse(&asker, "Canvas extension MCP server list is unavailable");
                }
                self.call("listMcpServers", &obj([]), Continuation::Forward(asker));
            }
            "session.tools.getCurrentMetadata" | "session.tools.initializeAndValidate" => {
                if !self.has("getToolMetadata") {
                    return self.refuse(&asker, "Canvas extension tool metadata is unavailable");
                }
                let keep = method == "session.tools.getCurrentMetadata";
                let timeout_ms = TOOL_METADATA_TIMEOUT_MS;
                self.tool_request(asker, "getToolMetadata", &obj([]), keep, timeout_ms);
            }
            "session.tools.execute" => {
                let name = text("name").filter(|name| !name.is_empty());
                let arguments = field("arguments").filter(|arguments| arguments.is_object());
                let (Some(name), Some(arguments)) = (name, arguments) else {
                    let message = "Expected tool name and object arguments";
                    return self.respond_error(&asker, INVALID_PARAMS, message);
                };
                if !self.has("executeTool") {
                    return self.refuse(&asker, "Canvas extension tool execution is unavailable");
                }
                let params = obj([("name", str(name)), ("arguments", arguments.clone())]);
                self.tool_request(asker, "executeTool", &params, true, TOOL_EXECUTE_TIMEOUT_MS);
            }
            // `handlePendingToolCall` and `handlePendingCommand`.
            _ => {
                let outcome = match text("error") {
                    Some(error) => Err(error.to_owned()),
                    None => Ok(field("result").cloned().unwrap_or(Json::Null)),
                };
                let success = text("requestId").is_some_and(|id| self.finish_handler(id, outcome));
                self.respond(&asker, &obj([("success", Json::Bool(success))]));
            }
        }
    }

    /// `joinSession`: what the extension offers, and where its state lives.
    fn resume(&mut self, asker: &Asker, params: &Json) {
        let empty = Json::Arr(Vec::new());
        let canvases = match params.get("canvases") {
            None | Some(Json::Null) => &empty,
            Some(canvases) => canvases,
        };
        let described = |canvas: &Json| {
            ["id", "displayName", "description"]
                .iter()
                .all(|key| canvas.get(key).and_then(Json::as_str).is_some())
        };
        if !canvases.as_array().is_some_and(|canvases| canvases.iter().all(described)) {
            return self.respond_error(asker, INVALID_PARAMS, "Invalid canvas declarations");
        }
        let workspace_path = match self.prepare_workspace() {
            Ok(path) => path,
            Err(failure) => {
                self.refuse(asker, &failure.message);
                if !self.joined {
                    self.shut_down(&failure.message);
                }
                return;
            }
        };
        let list = |key: &str| params.get(key).and_then(Json::as_array).unwrap_or_default();
        let tools: Vec<Json> = list("tools").iter().filter_map(tool_declaration).collect();
        let commands: Vec<Json> = list("commands").iter().filter_map(command_declaration).collect();
        let names = |items: &[Json]| {
            items.iter().filter_map(|i| i.get("name")?.as_str().map(str::to_owned)).collect()
        };
        self.tools = names(&tools);
        self.commands = names(&commands);
        self.hooks = params.get("hooks") == Some(&Json::Bool(true));
        self.joined = true;
        let registrations = obj([
            ("declarations", canvases.clone()),
            ("tools", Json::Arr(tools)),
            ("commands", Json::Arr(commands)),
        ]);
        self.emit(HostEvent::Joined { registrations: registrations.stringify() });
        let session = obj([
            ("sessionId", str(&self.options.process_id)),
            ("capabilities", obj([])),
            ("workspacePath", str(&workspace_path)),
        ]);
        self.workspace_path = Some(workspace_path);
        self.respond(asker, &session);
        // The CLI runs sessionStart hooks once the session is up.
        self.run_hook("sessionStart", obj([("source", str("new"))]));
    }

    fn prepare_workspace(&self) -> Result<String, Failure> {
        let flavor = Flavor::host();
        let owner = Owner {
            workspace_id: self.options.workspace_id.clone(),
            process_id: self.options.process_id.clone(),
        };
        let cwd = paths::process_cwd();
        let mut path = session_workspace_path(flavor, &cwd, &self.options.data_dir, &owner)?;
        if let Some(id) = self.options.generated_id.as_deref().filter(|id| !id.is_empty()) {
            path = paths::join(flavor, &[&path, "generated", id]);
        }
        std::fs::create_dir_all(&path).map_err(|e| Failure::io(&e, "mkdir", &path, None))?;
        #[cfg(unix)]
        {
            let c_path = std::ffi::CString::new(path.as_str())
                .map_err(|_| Failure::error("Invalid canvas workspace path"))?;
            // SAFETY: `access(2)` only reads the NUL-terminated path.
            if unsafe { libc::access(c_path.as_ptr(), libc::W_OK) } != 0 {
                return Err(Failure::io(&io::Error::last_os_error(), "access", &path, None));
            }
        }
        Ok(path)
    }

    // -------------------------------------------- questions for the caller

    fn call(&mut self, method: &'static str, params: &Json, continuation: Continuation) -> u32 {
        self.next_id += 1;
        let id = self.next_id;
        self.calls.insert(id, continuation);
        self.emit(HostEvent::Call { id, method, params: params.stringify() });
        id
    }

    fn answered(&mut self, id: u32, result: Result<String, String>) {
        let Some(continuation) = self.calls.remove(&id) else { return };
        if let Continuation::Tool(_, key, _) | Continuation::Script(_, key) = &continuation {
            self.scripts.remove(key);
        }
        let value = result.map(|text| Json::parse(&text).unwrap_or(Json::Null));
        match (continuation, value) {
            (Continuation::SendAndWait(asker), Ok(delivery)) => {
                let index = match delivery.get("turnIndex") {
                    Some(Json::Num(index)) => *index,
                    _ => f64::NAN,
                };
                let content = delivery.get("content").and_then(Json::as_str).unwrap_or_default();
                let effects = self.events.delivered(&asker.id, index, content.to_owned());
                self.apply(effects);
            }
            (Continuation::SendAndWait(asker), Err(message)) => {
                if self.events.forget(&asker.id) {
                    self.refuse(&asker, &message);
                }
            }
            (Continuation::Rpc(asker), Ok(data)) => self.answer_rpc(&asker, &data),
            (Continuation::Send(asker), Ok(delivery)) => {
                let message_id = delivery.get("messageId").cloned().unwrap_or(Json::Null);
                self.respond(&asker, &obj([("messageId", message_id)]));
            }
            (Continuation::Tool(asker, _, false), Ok(_)) => self.respond(&asker, &obj([])),
            (
                Continuation::Forward(asker)
                | Continuation::Tool(asker, _, true)
                | Continuation::Script(asker, _),
                Ok(result),
            ) => self.respond(&asker, &result),
            (
                Continuation::Forward(asker)
                | Continuation::Rpc(asker)
                | Continuation::Send(asker)
                | Continuation::Tool(asker, ..)
                | Continuation::Script(asker, _),
                Err(message),
            ) => self.refuse(&asker, &message),
        }
    }

    fn answer_rpc(&self, asker: &Asker, data: &Json) {
        let session = rpc::Session {
            id: &self.options.process_id,
            working_directory: &self.options.working_directory,
            workspace_path: self.workspace_path.as_deref(),
        };
        self.respond(asker, &rpc::answer(&asker.method, &session, data));
    }

    fn tool_request(
        &mut self,
        asker: Asker,
        method: &'static str,
        params: &Json,
        keep: bool,
        timeout_ms: f64,
    ) {
        if self.scripts.len() >= MAX_PENDING_TOOLS {
            return self.refuse(&asker, "Canvas extension has too many pending tool requests");
        }
        let key = uuid();
        let call = self.call(method, params, Continuation::Tool(asker, key.clone(), keep));
        self.scripts.insert(key, call);
        self.arm_exact(Timer::Tool(call), timeout_ms);
    }

    /// The extension closed or stopped: nothing it asked for may go on.
    fn cancel_scripts(&mut self) {
        for call in self.scripts.values().copied().collect::<Vec<_>>() {
            self.abort_tool(call, None);
        }
    }

    /// Abort a tool request or script. A tool request fails at once; a
    /// script answers with its own outcome.
    fn abort_tool(&mut self, call: u32, reason: Option<&str>) {
        let Some(continuation) = self.calls.get(&call) else { return };
        let tool = match continuation {
            Continuation::Tool(asker, key, _) => Some((asker.clone(), key.clone())),
            _ => None,
        };
        self.emit(HostEvent::Abort { id: call, reason: reason.map(str::to_owned) });
        if let Some((asker, key)) = tool {
            self.calls.remove(&call);
            self.scripts.remove(&key);
            self.refuse(&asker, reason.unwrap_or("This operation was aborted"));
        }
    }

    /// CoC-owned RPC, not a GitHub SDK API. `register`: `{sessionId, tools}`;
    /// `run`: `{sessionId, requestId, code, state?}`; `cancel`: `{sessionId,
    /// requestId}`. Ownership and permissions come from this host, never the
    /// payload.
    fn tool_script(&mut self, asker: Asker, action: &str, params: Option<&Json>) {
        let fields: &[&str] = match action {
            "register" => &["sessionId", "tools"],
            "run" => &["sessionId", "requestId", "code", "state"],
            "cancel" => &["sessionId", "requestId"],
            _ => {
                let message = format!("Method not found: {}", asker.method);
                return self.respond_error(&asker, METHOD_NOT_FOUND, &message);
            }
        };
        let Some(Json::Obj(entries)) = params else {
            return self.respond_error(&asker, INVALID_PARAMS, "Invalid tool script request");
        };
        let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, value)| value);
        let text = |key: &str| field(key).and_then(Json::as_str);
        if text("sessionId") != Some(&self.options.process_id)
            || entries.iter().any(|(key, _)| !fields.contains(&key.as_str()))
        {
            let message = "Invalid tool script identity or fields";
            return self.respond_error(&asker, INVALID_PARAMS, message);
        }
        if action == "register" {
            if self.script_tools.is_some() {
                let message = "Tool script declaration is already registered";
                return self.respond_error(&asker, INVALID_PARAMS, message);
            }
            match script_tools::validate(field("tools")) {
                Ok(tools) => self.script_tools = Some(tools),
                Err(message) => return self.respond_error(&asker, INVALID_PARAMS, &message),
            }
            return self.respond(&asker, &obj([("version", Json::Num(1.0))]));
        }
        let id = text("requestId")
            .filter(|id| !id.is_empty() && id.encode_utf16().count() <= MAX_SCRIPT_REQUEST_ID);
        let Some(id) = id else {
            let message = "Invalid tool script requestId";
            return self.respond_error(&asker, INVALID_PARAMS, message);
        };
        if action == "cancel" {
            if let Some(&call) = self.scripts.get(id) {
                self.abort_tool(call, None);
            }
            return self.respond(&asker, &obj([]));
        }
        let code =
            text("code").filter(|code| !code.trim().is_empty() && code.len() <= MAX_SCRIPT_BYTES);
        let Some(code) = code else {
            let message = "Tool script code must be non-empty and at most 256 KiB";
            return self.respond_error(&asker, INVALID_PARAMS, message);
        };
        let tools = match &self.script_tools {
            Some(tools) if self.has("runScript") => tools.iter().map(|tool| str(tool)).collect(),
            _ => {
                let error = "Tool script bridge or declaration is unavailable";
                let outcome = obj([
                    ("ok", Json::Bool(false)),
                    ("code", str("unavailable")),
                    ("error", str(error)),
                    ("logs", Json::Arr(Vec::new())),
                    ("callCount", Json::Num(0.0)),
                ]);
                return self.respond(&asker, &outcome);
            }
        };
        if self.scripts.contains_key(id) || self.scripts.len() >= MAX_PENDING_TOOLS {
            let message = "Duplicate requestId or too many pending tool scripts";
            return self.respond_error(&asker, INVALID_PARAMS, message);
        }
        let mut request = obj([("code", str(code)), ("tools", Json::Arr(tools))]);
        if let Some(state) = field("state") {
            set(&mut request, "state", state.clone());
        }
        let id = id.to_owned();
        let call = self.call("runScript", &request, Continuation::Script(asker, id.clone()));
        self.scripts.insert(id, call);
    }

    // ---------------------------------------------------------------- output

    fn publish(&mut self, kind: &str, data: Json, ephemeral: bool) {
        let effects = self.events.publish(kind, data, ephemeral);
        self.apply(effects);
    }

    fn apply(&mut self, effects: Vec<Effect>) {
        for effect in effects {
            match effect {
                Effect::Emit(event) => {
                    let session_id = str(&self.options.process_id);
                    let params = obj([("sessionId", session_id), ("event", event)]);
                    if let (Some(connection), false) = (&self.connection, self.halted) {
                        let _ = connection.notify("session.event", Some(&params.stringify()));
                    }
                }
                Effect::Hook(kind, input) => self.run_hook(kind, input),
                Effect::Settle(id, result) => {
                    let asker = Asker { id, method: "session.sendAndWait".to_owned() };
                    self.respond(&asker, &result);
                }
            }
        }
    }

    /// Hooks observe CoC's turn; their outputs cannot change CoC's prompt or
    /// tool decisions.
    fn run_hook(&mut self, kind: &'static str, input: Json) {
        if !self.hooks || self.halted {
            return;
        }
        let mut fields = obj([
            ("sessionId", str(&self.options.process_id)),
            ("timestamp", Json::Num(now_millis() as f64)),
            ("cwd", str(&self.options.working_directory)),
        ]);
        if let Json::Obj(entries) = input {
            for (key, value) in entries {
                set(&mut fields, &key, value);
            }
        }
        let params = obj([
            ("sessionId", str(&self.options.process_id)),
            ("hookType", str(kind)),
            ("input", fields),
        ]);
        self.send_request("hooks.invoke", &params, HOOK_TIMEOUT_MS, Outgoing::Hook(kind));
    }

    fn hook_failed(&self, kind: &str, message: &str) {
        self.log(&format!("Canvas extension {kind} hook failed: Error: {message}"));
    }

    fn respond(&self, asker: &Asker, result: &Json) {
        if let (Some(connection), false) = (&self.connection, self.halted) {
            let _ = connection.respond(&asker.id, &result.stringify());
        }
    }

    fn respond_error(&self, asker: &Asker, code: f64, message: &str) {
        if let (Some(connection), false) = (&self.connection, self.halted) {
            connection.respond_error(&asker.id, code, message);
        }
    }

    /// A failure that is not a protocol error, worded like `vscode-jsonrpc`.
    fn refuse(&self, asker: &Asker, message: &str) {
        let message = format!("Request {} failed with message: {message}", asker.method);
        self.respond_error(asker, INTERNAL_ERROR, &message);
    }

    fn reply(&self, request: u32, result: &Json) {
        self.emit(HostEvent::Reply { request, result: Ok(result.stringify()) });
    }

    fn reply_error(&self, request: u32, message: &str) {
        let error = obj([("message", str(message))]).stringify();
        self.emit(HostEvent::Reply { request, result: Err(error) });
    }

    fn log(&self, text: &str) {
        for line in text.split('\n') {
            let line = line.strip_suffix('\r').unwrap_or(line);
            let line = format!("[canvas-extension {}] {line}", self.options.extension_key);
            self.emit(HostEvent::Log { line });
        }
    }

    /// Once per extension and method, across its runtimes.
    fn log_unknown(&self, method: &str) {
        static LOGGED: LazyLock<Mutex<HashSet<(String, String)>>> = LazyLock::new(Mutex::default);
        let key = (self.options.extension_key.clone(), method.to_owned());
        if LOGGED.lock().unwrap_or_else(|e| e.into_inner()).insert(key) {
            self.log(&format!("Unsupported JSON-RPC method: {method}"));
        }
    }

    fn emit(&self, event: HostEvent) {
        (self.on_event)(event);
    }
}

/// The extension's own error, with its `code` and `data`.
fn rpc_error(error: &LspRpcError) -> String {
    let mut fields = obj([("message", str(&error.message))]);
    for (key, value) in [("code", &error.code), ("data", &error.data)] {
        if let Some(value) = value.as_deref().and_then(Json::parse) {
            set(&mut fields, key, value);
        }
    }
    fields.stringify()
}

fn is_name(name: &str, extra: &str) -> bool {
    (1..=64).contains(&name.len())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
}

/// The declaration of a `joinSession` tool CoC can run.
fn tool_declaration(tool: &Json) -> Option<Json> {
    let name = tool.get("name")?.as_str().filter(|name| is_name(name, "_-"))?;
    if tool.get("hasHandler") == Some(&Json::Bool(false)) {
        return None;
    }
    let mut declaration = obj([("name", str(name))]);
    if let Some(description) = tool.get("description").filter(|d| d.as_str().is_some()) {
        set(&mut declaration, "description", description.clone());
    }
    if let Some(parameters) = tool.get("parameters").filter(|p| p.is_object()) {
        set(&mut declaration, "parameters", parameters.clone());
    }
    for key in ["skipPermission", "overridesBuiltInTool"] {
        if tool.get(key) == Some(&Json::Bool(true)) {
            set(&mut declaration, key, Json::Bool(true));
        }
    }
    Some(declaration)
}

fn command_declaration(command: &Json) -> Option<Json> {
    let name = command.get("name")?.as_str().filter(|name| is_name(name, "_.:-"))?;
    let description = command.get("description").and_then(Json::as_str).unwrap_or_default();
    Some(obj([("name", str(name)), ("description", str(description))]))
}

// An action may run a tool, and the extension answers after the tool did.
const _: () = assert!(ACTION_TIMEOUT_MS > TOOL_EXECUTE_TIMEOUT_MS);
