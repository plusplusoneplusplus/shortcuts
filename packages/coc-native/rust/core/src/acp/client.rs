//! One CoC turn on an ACP agent: spawn it, `initialize`, `session/load` (to
//! continue a conversation) or `session/new`, wait for the caller's prompt,
//! `session/prompt`, and translate the agent's updates on the way.
//!
//! Ported from coc-agent-sdk's `AcpSDKService.sendMessage`. Each turn is
//! cold: a fresh agent process, disposed when the turn ends; conversation
//! continuity is the agent's own session store. One thread per turn owns
//! the connection; the caller's calls and the agent's messages go through
//! one channel, so every decision sees them in wire order.
//!
//! - History replayed by `session/load` is not shown. A failed load starts a
//!   new session ([`TurnOutput::LoadFailed`]) unless the resume is strict.
//! - The turn stops at [`TurnOutput::Opened`] until [`AcpTurn::prompt`], so
//!   the caller can report the session and start its usage tracking first.
//! - Permission requests go to the caller ([`TurnOutput::Permission`]) and
//!   are answered with [`AcpTurn::answer`]; after a cancel they are
//!   answered `cancelled`.
//! - [`AcpTurn::cancel`] sends `session/cancel` (once the session exists)
//!   and kills the agent [`CANCEL_GRACE`] later; [`AcpTurn::dispose`] kills
//!   it now. Either way the last output is the turn's end or its error.

use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::session::{
    self, Attachment, Capabilities, PermissionVerdict, SkippedServer, ToolBridge,
    INITIALIZE_PARAMS, PERMISSION_CANCELLED,
};
use super::turn::{AcpTurn as Updates, TurnEvent};
use super::{AcpConnection, AcpEvent, AcpSpawnOptions, RpcError};
use crate::transcripts::json::{write_js_string, Json};

/// Between a soft cancel and killing the agent.
pub const CANCEL_GRACE: Duration = Duration::from_secs(5);
/// What a disposed turn's pending work fails with.
pub const DISPOSED: &str = "connection disposed";
/// JSON-RPC "method not found".
const METHOD_NOT_FOUND: f64 = -32601.0;

/// What the turn needs before the prompt.
#[derive(Clone, Debug, Default)]
pub struct TurnSpec {
    pub spawn: AcpSpawnOptions,
    /// The session's working directory.
    pub cwd: String,
    /// The agent session to continue.
    pub session_id: Option<String>,
    /// Fail instead of starting a new session when it can't be continued.
    pub strict_resume: bool,
    /// The chat's system message, already trimmed; empty for none.
    pub system_text: String,
    /// CoC's MCP servers as `[name, config JSON]`.
    pub mcp_servers: Vec<(String, String)>,
    /// CoC's own tools, when the turn has any.
    pub bridge: Option<ToolBridge>,
}

/// Why a turn failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnError {
    /// The message of what went wrong: a closed connection's reason, an
    /// agent's JSON-RPC error message, a protocol problem.
    Failed(String),
    /// A strict resume on an agent that can't load sessions.
    NoLoadSession,
}

/// What a turn produced, in order. `Ended` or `Error` comes last, once.
#[derive(Clone, Debug, PartialEq)]
pub enum TurnOutput {
    /// An MCP server left out because the agent can't use its transport.
    SkippedServer(SkippedServer),
    /// Continuing the session failed; a new one is being started.
    LoadFailed(String),
    /// The session is ready for [`AcpTurn::prompt`].
    Opened {
        session_id: String,
    },
    /// The agent sent an update for this session (idle timers restart).
    Activity,
    Event(TurnEvent),
    /// The agent asks to run a tool; answer with [`AcpTurn::answer`].
    Permission {
        ask: u64,
        tool_call_id: Option<String>,
        request: String,
    },
    /// `session/prompt` answered.
    Ended {
        stop_reason: Option<String>,
    },
    Error(TurnError),
}

/// Receives a turn's output batches, on the turn's thread.
pub type TurnSink = Box<dyn FnMut(Vec<TurnOutput>) + Send>;

enum Message {
    Wire(Vec<AcpEvent>),
    Prompt(String, Vec<Attachment>),
    Answer(u64, Option<PermissionVerdict>),
    Cancel,
    Dispose,
}

/// One running turn. Dropping it disposes the agent.
pub struct AcpTurn {
    tx: Sender<Message>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl AcpTurn {
    /// Start the agent and open the session.
    pub fn start(spec: TurnSpec, sink: TurnSink) -> Self {
        let (tx, rx) = mpsc::channel();
        let wire = tx.clone();
        let worker = thread::Builder::new()
            .name("acp-turn".into())
            .spawn(move || Actor::new(spec, sink).run(wire, rx))
            .expect("spawn acp-turn thread");
        Self { tx, worker: Mutex::new(Some(worker)) }
    }

    /// Send the prompt (after [`TurnOutput::Opened`]).
    pub fn prompt(&self, text: String, attachments: Vec<Attachment>) {
        let _ = self.tx.send(Message::Prompt(text, attachments));
    }

    /// Answer a permission request; `None` cancels it.
    pub fn answer(&self, ask: u64, verdict: Option<PermissionVerdict>) {
        let _ = self.tx.send(Message::Answer(ask, verdict));
    }

    /// Ask the agent to stop, and kill it [`CANCEL_GRACE`] later.
    pub fn cancel(&self) {
        let _ = self.tx.send(Message::Cancel);
    }

    /// Kill the agent now; the turn ends with [`DISPOSED`] unless it ended.
    pub fn dispose(&self) {
        let _ = self.tx.send(Message::Dispose);
    }
}

impl Drop for AcpTurn {
    fn drop(&mut self) {
        self.dispose();
        if let Some(worker) = self.worker.lock().unwrap().take() {
            let _ = worker.join();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    Initialize,
    Load,
    New,
    Opened,
    Prompt,
}

struct Actor {
    spec: TurnSpec,
    sink: TurnSink,
    connection: Option<AcpConnection>,
    stage: Stage,
    pending: Option<u32>,
    caps: Capabilities,
    servers: String,
    session_id: Option<String>,
    prepend_system: bool,
    updates: Updates,
    asks: HashMap<u64, (String, Json)>,
    next_ask: u64,
    cancelled: bool,
    kill_at: Option<Instant>,
    done: bool,
}

impl Actor {
    fn new(spec: TurnSpec, sink: TurnSink) -> Self {
        Self {
            spec,
            sink,
            connection: None,
            stage: Stage::Initialize,
            pending: None,
            caps: Capabilities::default(),
            servers: "[]".into(),
            session_id: None,
            prepend_system: false,
            updates: Updates::new(),
            asks: HashMap::new(),
            next_ask: 0,
            cancelled: false,
            kill_at: None,
            done: false,
        }
    }

    fn run(mut self, wire: Sender<Message>, rx: Receiver<Message>) {
        match AcpConnection::spawn(&self.spec.spawn, move |events| {
            let _ = wire.send(Message::Wire(events));
        }) {
            Ok(connection) => self.connection = Some(connection),
            Err(reason) => {
                self.fail(TurnError::Failed(reason), &mut Vec::new());
                return;
            }
        }
        let mut out = Vec::new();
        self.request("initialize", INITIALIZE_PARAMS.to_owned(), &mut out);
        self.flush(&mut out);
        while !self.done {
            let message = match self.kill_at {
                Some(at) => match rx.recv_timeout(at.saturating_duration_since(Instant::now())) {
                    Ok(message) => message,
                    Err(RecvTimeoutError::Timeout) => Message::Dispose,
                    Err(RecvTimeoutError::Disconnected) => return self.dispose(),
                },
                None => match rx.recv() {
                    Ok(message) => message,
                    Err(_) => return self.dispose(),
                },
            };
            self.handle(message, &mut out);
            self.flush(&mut out);
        }
        self.dispose();
    }

    fn flush(&mut self, out: &mut Vec<TurnOutput>) {
        if !out.is_empty() {
            (self.sink)(std::mem::take(out));
        }
    }

    fn dispose(&mut self) {
        if let Some(connection) = self.connection.take() {
            connection.dispose();
        }
    }

    fn fail(&mut self, error: TurnError, out: &mut Vec<TurnOutput>) {
        if self.done {
            return;
        }
        self.done = true;
        out.push(TurnOutput::Error(error));
        self.flush(out);
    }

    fn request(&mut self, method: &str, params: String, out: &mut Vec<TurnOutput>) {
        let Some(connection) = &self.connection else { return };
        match connection.request(method, Some(&params)) {
            Ok(id) => self.pending = Some(id),
            Err(error) => self.fail(TurnError::Failed(error.to_string()), out),
        }
    }

    fn handle(&mut self, message: Message, out: &mut Vec<TurnOutput>) {
        match message {
            Message::Wire(events) => {
                for event in events {
                    if self.done {
                        break;
                    }
                    self.on_wire(event, out);
                }
            }
            Message::Prompt(text, attachments) => self.prompt(text, attachments, out),
            Message::Answer(ask, verdict) => self.answer(ask, verdict),
            Message::Cancel => self.cancel(),
            Message::Dispose => {
                self.dispose();
                self.fail(TurnError::Failed(DISPOSED.into()), out);
            }
        }
    }

    fn on_wire(&mut self, event: AcpEvent, out: &mut Vec<TurnOutput>) {
        match event {
            AcpEvent::Notification { method, params } => {
                if method == "session/update" && self.stage != Stage::Load {
                    self.on_update(&params, out);
                }
            }
            AcpEvent::Request { id, method, params } => {
                if method == "session/request_permission" {
                    self.ask(id, &params, out);
                } else if let Some(connection) = &self.connection {
                    connection.respond_error(
                        &id,
                        METHOD_NOT_FOUND,
                        &format!("Method not found: {method}"),
                    );
                }
            }
            AcpEvent::Response { id, outcome } => {
                if self.pending == Some(id) {
                    self.pending = None;
                    self.on_response(outcome, out);
                }
            }
            AcpEvent::Closed { reason } => self.fail(TurnError::Failed(reason), out),
        }
    }

    fn on_update(&mut self, params: &str, out: &mut Vec<TurnOutput>) {
        let Some(params) = Json::parse(params) else { return };
        if let Some(session_id) = &self.session_id {
            if params.get("sessionId").and_then(Json::as_str) != Some(session_id.as_str()) {
                return;
            }
        }
        let Some(update) =
            params.get("update").filter(|u| matches!(u, Json::Obj(_) | Json::Arr(_)))
        else {
            return;
        };
        out.push(TurnOutput::Activity);
        out.extend(self.updates.on_update(update).into_iter().map(TurnOutput::Event));
    }

    fn ask(&mut self, id: String, params: &str, out: &mut Vec<TurnOutput>) {
        let params = Json::parse(params).unwrap_or(Json::Null);
        if self.cancelled {
            if let Some(connection) = &self.connection {
                let _ = connection.respond(&id, PERMISSION_CANCELLED);
            }
            return;
        }
        let (request, tool_call_id) = session::permission_request(&params);
        let ask = self.next_ask;
        self.next_ask += 1;
        self.asks.insert(ask, (id, params));
        out.push(TurnOutput::Permission { ask, tool_call_id, request });
    }

    fn answer(&mut self, ask: u64, verdict: Option<PermissionVerdict>) {
        let Some((id, params)) = self.asks.remove(&ask) else { return };
        let result = match verdict {
            Some(verdict) if !self.cancelled => session::permission_outcome(&params, verdict),
            _ => PERMISSION_CANCELLED.to_owned(),
        };
        if let Some(connection) = &self.connection {
            let _ = connection.respond(&id, &result);
        }
    }

    fn cancel(&mut self) {
        if self.cancelled {
            return;
        }
        self.cancelled = true;
        if let (Some(connection), Some(session_id)) = (&self.connection, &self.session_id) {
            let mut params = String::from("{\"sessionId\":");
            write_js_string(&mut params, session_id);
            params.push('}');
            let _ = connection.notify("session/cancel", Some(&params));
        }
        self.kill_at = Some(Instant::now() + CANCEL_GRACE);
    }

    fn on_response(&mut self, outcome: Result<String, RpcError>, out: &mut Vec<TurnOutput>) {
        match self.stage {
            Stage::Initialize => {
                let caps =
                    match outcome.map_err(|e| e.message).and_then(|r| session::read_initialize(&r))
                    {
                        Ok(caps) => caps,
                        Err(message) => return self.fail(TurnError::Failed(message), out),
                    };
                let (servers, skipped) =
                    session::mcp_servers(&self.spec.mcp_servers, self.spec.bridge.as_ref(), &caps);
                out.extend(skipped.into_iter().map(TurnOutput::SkippedServer));
                self.caps = caps;
                self.servers = servers;
                match self.spec.session_id.clone() {
                    Some(session_id) if self.caps.load_session => {
                        self.stage = Stage::Load;
                        let mut params = String::from("{\"sessionId\":");
                        write_js_string(&mut params, &session_id);
                        self.session_params(&mut params);
                        params.push('}');
                        self.request("session/load", params, out);
                    }
                    Some(_) if self.spec.strict_resume => self.fail(TurnError::NoLoadSession, out),
                    _ => self.new_session(out),
                }
            }
            Stage::Load => match outcome {
                Ok(_) => self.open(self.spec.session_id.clone().unwrap_or_default(), out),
                Err(error) if self.spec.strict_resume => {
                    self.fail(TurnError::Failed(error.message), out)
                }
                Err(error) => {
                    out.push(TurnOutput::LoadFailed(error.message));
                    self.new_session(out);
                }
            },
            Stage::New => {
                let session_id = outcome.map_err(|e| e.message).and_then(|result| {
                    Json::parse(&result)
                        .and_then(|r| r.get("sessionId").and_then(Json::as_str).map(str::to_owned))
                        .filter(|id| !id.is_empty())
                        .ok_or_else(|| "session/new returned no sessionId".to_owned())
                });
                match session_id {
                    Ok(session_id) => {
                        self.prepend_system =
                            !self.spec.system_text.is_empty() && !self.caps.system_prompt;
                        self.open(session_id, out);
                    }
                    Err(message) => self.fail(TurnError::Failed(message), out),
                }
            }
            Stage::Prompt => match outcome {
                Ok(result) => {
                    let stop_reason = Json::parse(&result).and_then(|r| {
                        r.get("stopReason").and_then(Json::as_str).map(str::to_owned)
                    });
                    self.done = true;
                    out.push(TurnOutput::Ended { stop_reason });
                }
                Err(error) => self.fail(TurnError::Failed(error.message), out),
            },
            Stage::Opened => {}
        }
    }

    /// `,"cwd":...,"mcpServers":[...]`.
    fn session_params(&self, params: &mut String) {
        params.push_str(",\"cwd\":");
        write_js_string(params, &self.spec.cwd);
        params.push_str(",\"mcpServers\":");
        params.push_str(&self.servers);
    }

    fn new_session(&mut self, out: &mut Vec<TurnOutput>) {
        self.stage = Stage::New;
        let mut params = String::from("{\"cwd\":");
        write_js_string(&mut params, &self.spec.cwd);
        params.push_str(",\"mcpServers\":");
        params.push_str(&self.servers);
        if !self.spec.system_text.is_empty() && self.caps.system_prompt {
            params.push_str(",\"systemPrompt\":");
            write_js_string(&mut params, &self.spec.system_text);
        }
        params.push('}');
        self.request("session/new", params, out);
    }

    fn open(&mut self, session_id: String, out: &mut Vec<TurnOutput>) {
        self.stage = Stage::Opened;
        self.session_id = Some(session_id.clone());
        out.push(TurnOutput::Opened { session_id });
    }

    fn prompt(&mut self, text: String, attachments: Vec<Attachment>, out: &mut Vec<TurnOutput>) {
        if self.done || self.stage != Stage::Opened {
            return;
        }
        let Some(session_id) = self.session_id.clone() else { return };
        let text = if self.prepend_system {
            session::with_system(&self.spec.system_text, &text)
        } else {
            text
        };
        let blocks = session::prompt_blocks(&text, &attachments, self.caps.images);
        let mut params = String::from("{\"sessionId\":");
        write_js_string(&mut params, &session_id);
        params.push_str(",\"prompt\":");
        params.push_str(&blocks);
        params.push('}');
        self.stage = Stage::Prompt;
        self.request("session/prompt", params, out);
    }
}

/// Start the agent and complete the `initialize` handshake, then stop it:
/// whether the agent can be used.
pub fn probe(spawn: &AcpSpawnOptions, timeout: Duration) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    let connection = AcpConnection::spawn(spawn, move |events| {
        let _ = tx.send(events);
    })?;
    let result = (|| {
        let id =
            connection.request("initialize", Some(INITIALIZE_PARAMS)).map_err(|e| e.to_string())?;
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let events = rx
                .recv_timeout(left)
                .map_err(|_| format!("no ACP handshake within {}ms", timeout.as_millis()))?;
            for event in events {
                match event {
                    AcpEvent::Response { id: answered, outcome } if answered == id => {
                        return outcome
                            .map_err(|e| e.message)
                            .and_then(|r| session::read_initialize(&r))
                            .map(|_| ());
                    }
                    AcpEvent::Closed { reason } => return Err(reason),
                    _ => {}
                }
            }
        }
    })();
    connection.dispose();
    result
}

#[cfg(test)]
mod tests;
