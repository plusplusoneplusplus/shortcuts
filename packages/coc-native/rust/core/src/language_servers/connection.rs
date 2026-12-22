//! The JSON-RPC connection to one language-server process (was coc's
//! `server/language-servers/{jsonrpc,connection}.ts`): the shared
//! [`crate::jsonrpc_stdio`] connection with LSP's [`Protocol`], plus the
//! request bookkeeping the host needs on top of it: per-request deadlines
//! that pause while the server reports background work, cancellation with
//! `$/cancelRequest`, and a close that keeps reporting the process exit.
//!
//! Frames are `Content-Length` framed ([`Framing::Lsp`]). Classification
//! follows the TypeScript's property checks: no `method` but an `id` is a
//! response, `method` and `id` a server→client request (one whose `method`
//! is not a string is refused `-32601 Unhandled request: <String(method)>`),
//! `method` alone a notification. Anything else, and every framing problem,
//! is a [`LspEvent::Report`] for the host's log.

use std::collections::HashMap;
use std::io;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use super::pull_diagnostics::{
    announce, PullDiagnostics, PUBLISH_METHOD, PULL_METHOD, REFRESH_METHOD,
};
use crate::child_process;
use crate::codex::wire::js_string;
use crate::jsonrpc_stdio::wire::{
    as_number, as_string, is_null, is_truthy, parse_object, LSP_REPORT,
};
use crate::jsonrpc_stdio::{self, CallError, Classified, Event, Framing, Protocol, StderrCapture};
use crate::sandbox_manager::js_number;
use crate::transcripts::json::Json;

/// Stderr kept for failure messages, in UTF-16 code units.
pub const STDERR_TAIL_CHARS: usize = 4_000;
/// JSON-RPC method-not-found.
pub const METHOD_NOT_FOUND: f64 = -32601.0;
/// JSON-RPC internal error, for a client handler that threw.
pub const INTERNAL_ERROR: f64 = -32603.0;
const DEFAULT_ERROR_MESSAGE: &str = "Language server error";

/// What a message carries to the host.
#[derive(Clone, Debug, PartialEq)]
pub enum LspPayload {
    /// `params` as the server's JSON text; `None` when absent.
    Params(Option<String>),
    /// A request the protocol already refused.
    Refused,
    /// Not a message: a problem for the host's log.
    Report(String),
}

/// A JSON-RPC error the server answered.
#[derive(Clone, Debug, PartialEq)]
pub struct LspRpcError {
    /// `String(error.message ?? 'Language server error')`.
    pub message: String,
    /// `error.code` as JSON text, when present.
    pub code: Option<String>,
    /// `error.data` as JSON text, when present.
    pub data: Option<String>,
}

/// A response: `result` as JSON text (`None` when absent) or the error.
pub type LspOutcome = Result<Option<String>, LspRpcError>;

/// The Language Server Protocol over a child's stdio.
pub struct Lsp;

fn report(message: String) -> Option<Classified<LspPayload, LspOutcome>> {
    Some(Classified::Notification { method: String::new(), params: LspPayload::Report(message) })
}

/// `JSON.stringify(JSON.parse(raw))`.
fn restringify(raw: &str) -> String {
    Json::parse(raw).map_or_else(|| raw.to_owned(), |value| value.stringify())
}

/// `String(JSON.parse(raw))`.
fn js_string_of(raw: &str) -> String {
    Json::parse(raw).map_or_else(|| raw.to_owned(), |value| js_string(&value))
}

impl Protocol for Lsp {
    type Params = LspPayload;
    type Outcome = LspOutcome;
    const NAME: &'static str = "lsp";
    const FRAMING: Framing = Framing::Lsp;
    const STDERR: StderrCapture = StderrCapture::Tail(STDERR_TAIL_CHARS);
    const DISPOSED_REASON: &'static str = "Connection disposed";

    fn classify(line: &str) -> Option<Classified<LspPayload, LspOutcome>> {
        if let Some(problem) = line.strip_prefix(LSP_REPORT) {
            return report(problem.to_owned());
        }
        if let Err(error) = serde_json::from_str::<serde::de::IgnoredAny>(line) {
            return report(format!("Message body is not JSON: SyntaxError: {error}"));
        }
        let Some(message) = parse_object(line) else {
            let text = Json::parse(line).map_or_else(|| line.to_owned(), |v| v.stringify());
            return report(format!("Unroutable message: {text}"));
        };
        let raw = |key: &str| message.get(key).map(|value| value.get().to_owned());
        match (message.get("method"), message.get("id")) {
            (None, Some(id)) => {
                if is_null(id) {
                    let detail = message
                        .get("error")
                        .and_then(|error| parse_object(error.get()))
                        .and_then(|error| {
                            error
                                .get("message")
                                .filter(|m| !is_null(m))
                                .map(|m| js_string_of(m.get()))
                        })
                        .unwrap_or_else(|| "no error body".to_owned());
                    return report(format!("Response without an id: {detail}"));
                }
                let id = as_number(id)?;
                let outcome = match message.get("error").filter(|e| is_truthy(e)) {
                    Some(error) => Err(rpc_error(error.get())),
                    None => Ok(raw("result")),
                };
                Some(Classified::Response { id, outcome })
            }
            (Some(method), Some(id)) => {
                let id = restringify(id.get());
                Some(match as_string(method) {
                    Some(method) => Classified::Request {
                        id,
                        method,
                        params: LspPayload::Params(raw("params")),
                        refusal: None,
                    },
                    None => {
                        let refusal = format!("Unhandled request: {}", js_string_of(method.get()));
                        Classified::Request {
                            id,
                            method: String::new(),
                            params: LspPayload::Refused,
                            refusal: Some((METHOD_NOT_FOUND, refusal)),
                        }
                    }
                })
            }
            // No handler is ever registered under a non-string method.
            (Some(method), None) => as_string(method).map(|method| Classified::Notification {
                method,
                params: LspPayload::Params(raw("params")),
            }),
            (None, None) => {
                let text = Json::parse(line).map_or_else(|| line.to_owned(), |v| v.stringify());
                report(format!("Unroutable message: {text}"))
            }
        }
    }

    /// `<Node error code>\n<Node error message>` (`spawn <cmd> ENOENT`).
    fn spawn_failure(command: &str, error: &io::Error) -> String {
        let code = child_process::spawn_error_code(error).unwrap_or_default();
        format!("{code}\n{}", child_process::spawn_error_message(command, error))
    }

    /// How the process ended, as the host words it: `signal SIGTERM` or
    /// `exit code 3`.
    fn exit_reason(code: Option<i32>, signal: Option<&str>, _stderr: &str) -> String {
        match (signal, code) {
            (Some(signal), _) => format!("signal {signal}"),
            (None, Some(code)) => format!("exit code {code}"),
            (None, None) => "exit code null".to_owned(),
        }
    }
}

/// `new LanguageServerRequestError('server-error', method, error.message ??
/// 'Language server error', error)` for a truthy `error`.
fn rpc_error(error: &str) -> LspRpcError {
    let Some(fields) = parse_object(error) else {
        return LspRpcError { message: DEFAULT_ERROR_MESSAGE.into(), code: None, data: None };
    };
    let message = match fields.get("message").filter(|m| !is_null(m)) {
        None => DEFAULT_ERROR_MESSAGE.to_owned(),
        Some(raw) => js_string_of(raw.get()),
    };
    LspRpcError {
        message,
        code: fields.get("code").map(|c| c.get().to_owned()),
        data: fields.get("data").map(|d| d.get().to_owned()),
    }
}

/// How to start the server.
pub type LspSpawnOptions = jsonrpc_stdio::SpawnOptions;

/// Why the server could not start.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LspSpawnFailure {
    /// Node's error `code` (`ENOENT`, `EACCES`), when it has one.
    pub code: Option<String>,
    /// Node's error message.
    pub message: String,
}

/// One thing that happened on the connection.
#[derive(Clone, Debug, PartialEq)]
pub enum LspEvent {
    Notification {
        method: String,
        params: Option<String>,
    },
    /// Answer with [`LspClient::respond`] or [`LspClient::respond_error`].
    /// `id` is its JSON text.
    Request {
        id: String,
        method: String,
        params: Option<String>,
    },
    /// The result of the request [`LspClient::request`] returned `id` for.
    Result {
        id: u32,
        result: Option<String>,
    },
    /// The request failed: `failure` is `server-error` (with the server's
    /// `code` and `data`) or `timeout`.
    Failure {
        id: u32,
        failure: &'static str,
        error: LspRpcError,
    },
    /// A framing problem or unroutable message, for the log.
    Report {
        message: String,
    },
    /// The process exited (`signal SIGTERM`, `exit code 1`); last, once.
    Exit {
        how: String,
    },
}

type Sink = Box<dyn Fn(Vec<LspEvent>) + Send + Sync>;

struct Pending {
    method: String,
    timeout_ms: f64,
    remaining_ms: f64,
    started: Option<Instant>,
    suspendable: bool,
}

impl Pending {
    fn arm(&mut self) {
        if self.started.is_none() && self.timeout_ms > 0.0 {
            self.started = Some(Instant::now());
        }
    }

    fn pause(&mut self) {
        if let Some(started) = self.started.take() {
            let elapsed = started.elapsed().as_secs_f64() * 1000.0;
            self.remaining_ms = (self.remaining_ms - elapsed).max(0.0);
        }
    }

    fn deadline(&self) -> Option<Instant> {
        let started = self.started?;
        Some(started + Duration::from_secs_f64(self.remaining_ms.max(0.0) / 1000.0))
    }
}

#[derive(Default)]
struct State {
    pending: HashMap<u32, Pending>,
    suspended: bool,
    /// The host stopped listening: messages are dropped, timers stop.
    closed: bool,
    /// The process exited; nothing more will be delivered.
    exited: bool,
    /// Set for a server that must be asked for diagnostics.
    pull: Option<PullDiagnostics>,
    /// Refresh requests to acknowledge and diagnostics requests to abandon,
    /// sent by the timer thread: a received event cannot send.
    refreshed: Vec<String>,
    outdated: Vec<u32>,
}

struct Shared {
    state: Mutex<State>,
    timers: Condvar,
    sink: Mutex<Option<Sink>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Shared {
    fn emit(&self, events: Vec<LspEvent>) {
        if events.is_empty() {
            return;
        }
        if let Some(sink) = lock(&self.sink).as_ref() {
            sink(events);
        }
    }

    /// Handles an event that belongs to `pull`: true when the host must not
    /// see it.
    fn take_pull_event(
        state: &mut State,
        event: &Event<LspPayload, LspOutcome>,
        out: &mut Vec<LspEvent>,
    ) -> bool {
        if state.closed {
            return false;
        }
        let Some(pull) = &mut state.pull else {
            return false;
        };
        match event {
            Event::Request { id, method, .. } if method == REFRESH_METHOD => {
                state.outdated.extend(pull.refresh(Instant::now()));
                state.refreshed.push(id.clone());
                true
            }
            Event::Response { id, outcome } => {
                let reply = match outcome {
                    Ok(result) => Ok(result.as_deref()),
                    Err(error) => Err(error.code.as_deref()),
                };
                let Some(params) = pull.answered(*id, reply, Instant::now()) else {
                    return false;
                };
                if params.is_some() {
                    out.push(LspEvent::Notification { method: PUBLISH_METHOD.into(), params });
                }
                true
            }
            _ => false,
        }
    }

    fn on_events(&self, events: Vec<Event<LspPayload, LspOutcome>>) {
        let mut out = Vec::with_capacity(events.len());
        let mut exited = false;
        let pulling;
        {
            let mut state = lock(&self.state);
            for event in events {
                if Self::take_pull_event(&mut state, &event, &mut out) {
                    continue;
                }
                match event {
                    Event::Notification { params: LspPayload::Report(message), .. } => {
                        if !state.closed {
                            out.push(LspEvent::Report { message });
                        }
                    }
                    Event::Notification { method, params: LspPayload::Params(params) } => {
                        if !state.closed {
                            out.push(LspEvent::Notification { method, params });
                        }
                    }
                    Event::Request { id, method, params: LspPayload::Params(params) } => {
                        if !state.closed {
                            out.push(LspEvent::Request { id, method, params });
                        }
                    }
                    Event::Notification { .. } | Event::Request { .. } => {}
                    Event::Response { id, outcome } => {
                        if state.pending.remove(&id).is_none() {
                            // A late reply to a cancelled or timed-out request.
                            continue;
                        }
                        out.push(match outcome {
                            Ok(result) => LspEvent::Result { id, result },
                            Err(error) => LspEvent::Failure { id, failure: "server-error", error },
                        });
                    }
                    Event::Closed { reason } => {
                        state.closed = true;
                        state.exited = true;
                        state.pending.clear();
                        exited = true;
                        out.push(LspEvent::Exit { how: reason });
                    }
                }
            }
            pulling = state.pull.is_some();
        }
        if exited || pulling {
            self.timers.notify_all();
        }
        self.emit(out);
        if exited {
            lock(&self.sink).take();
        }
    }
}

/// A live connection to one language-server process. Dropping it kills the
/// process tree if it still runs.
pub struct LspClient {
    connection: Arc<jsonrpc_stdio::Connection<Lsp>>,
    shared: Arc<Shared>,
    default_timeout_ms: f64,
}

impl LspClient {
    /// Spawn the server. Events arrive on `on_events` in wire order; request
    /// deadlines default to `default_timeout_ms` (none when `<= 0`).
    pub fn spawn(
        options: &LspSpawnOptions,
        default_timeout_ms: f64,
        on_events: impl Fn(Vec<LspEvent>) + Send + Sync + 'static,
    ) -> Result<Self, LspSpawnFailure> {
        let shared = Arc::new(Shared {
            state: Mutex::new(State::default()),
            timers: Condvar::new(),
            sink: Mutex::new(Some(Box::new(on_events))),
        });
        let receiver = Arc::clone(&shared);
        let connection = jsonrpc_stdio::Connection::<Lsp>::spawn(options, move |events| {
            receiver.on_events(events)
        })
        .map_err(|reason| {
            let (code, message) = reason.split_once('\n').unwrap_or(("", &reason));
            LspSpawnFailure {
                code: (!code.is_empty()).then(|| code.to_owned()),
                message: message.to_owned(),
            }
        })?;
        let connection = Arc::new(connection);
        let timer_shared = Arc::clone(&shared);
        let timer_connection = Arc::clone(&connection);
        thread::Builder::new()
            .name("lsp-timers".into())
            .spawn(move || run_timers(&timer_shared, &timer_connection))
            .map_err(|error| LspSpawnFailure { code: None, message: error.to_string() })?;
        Ok(Self { connection, shared, default_timeout_ms })
    }

    /// Asks this server for diagnostics as documents change and delivers the
    /// answers as `textDocument/publishDiagnostics`, for a server that never
    /// publishes them itself. Call before `initialize`, which then announces
    /// the capability.
    pub fn enable_pull_diagnostics(&self) {
        lock(&self.shared.state).pull = Some(PullDiagnostics::default());
    }

    pub fn pid(&self) -> u32 {
        self.connection.pid()
    }

    /// Send a request. `Err(Closed)` once the host closed the connection or
    /// the process exited. `params` is JSON text, omitted when `None`.
    pub fn request(
        &self,
        method: &str,
        params: Option<&str>,
        timeout_ms: Option<f64>,
        suspendable: bool,
    ) -> Result<u32, CallError> {
        let mut state = lock(&self.shared.state);
        if state.closed {
            return Err(CallError::Closed(String::new()));
        }
        let announced = match params {
            Some(params) if method == "initialize" && state.pull.is_some() => announce(params),
            _ => None,
        };
        // Registered before the bytes leave, so the reply cannot outrun it.
        let id = self.connection.request(method, announced.as_deref().or(params))?;
        let timeout_ms = timeout_ms.unwrap_or(self.default_timeout_ms);
        let mut entry = Pending {
            method: method.to_owned(),
            timeout_ms,
            remaining_ms: timeout_ms,
            started: None,
            suspendable,
        };
        if !state.suspended || !suspendable {
            entry.arm();
        }
        state.pending.insert(id, entry);
        drop(state);
        self.shared.timers.notify_all();
        Ok(id)
    }

    /// Send a notification; false once closed.
    pub fn notify(&self, method: &str, params: Option<&str>) -> Result<bool, CallError> {
        if lock(&self.shared.state).closed {
            return Ok(false);
        }
        self.connection.notify(method, params)?;
        // After the notification itself, so the server answers for this text.
        let mut state = lock(&self.shared.state);
        if let Some(pull) = &mut state.pull {
            let outdated = pull.sent(method, params, Instant::now());
            state.outdated.extend(outdated);
            drop(state);
            self.shared.timers.notify_all();
        }
        Ok(true)
    }

    /// Abandon a pending request: true (and `$/cancelRequest` sent) when it
    /// was still pending.
    pub fn cancel(&self, id: u32) -> bool {
        let removed = {
            let mut state = lock(&self.shared.state);
            !state.closed && state.pending.remove(&id).is_some()
        };
        if removed {
            send_cancel(&self.connection, id);
        }
        removed
    }

    /// Answer a server→client request with JSON `result`.
    pub fn respond(&self, id: &str, result: &str) -> Result<(), CallError> {
        if lock(&self.shared.state).closed {
            return Ok(());
        }
        self.connection.respond(id, result)
    }

    /// Answer a server→client request with an error.
    pub fn respond_error(&self, id: &str, code: f64, message: &str) {
        if !lock(&self.shared.state).closed {
            self.connection.respond_error(id, code, message);
        }
    }

    /// Pause (or resume) the deadlines of suspendable requests while the
    /// server reports long-running work.
    pub fn set_timeouts_suspended(&self, suspended: bool) {
        let mut state = lock(&self.shared.state);
        if state.suspended == suspended {
            return;
        }
        state.suspended = suspended;
        for entry in state.pending.values_mut() {
            if !entry.suspendable || entry.timeout_ms <= 0.0 {
                continue;
            }
            if suspended {
                entry.pause();
            } else {
                entry.arm();
            }
        }
        drop(state);
        self.shared.timers.notify_all();
    }

    /// Requests awaiting a reply.
    pub fn pending_count(&self) -> usize {
        lock(&self.shared.state).pending.len()
    }

    /// Stop delivering messages and forget pending requests (the host fails
    /// them); the process exit is still reported.
    pub fn close(&self) {
        {
            let mut state = lock(&self.shared.state);
            state.closed = true;
            state.pending.clear();
        }
        self.shared.timers.notify_all();
    }

    /// Signal the process tree; its exit arrives as [`LspEvent::Exit`].
    pub fn kill(&self, signal: i32) {
        self.connection.kill(signal);
    }

    /// The stderr tail so far (last [`STDERR_TAIL_CHARS`] units).
    pub fn stderr(&self) -> String {
        self.connection.stderr()
    }
}

impl Drop for LspClient {
    fn drop(&mut self) {
        self.close();
    }
}

fn send_cancel(connection: &jsonrpc_stdio::Connection<Lsp>, id: u32) {
    let _ = connection.notify("$/cancelRequest", Some(&format!("{{\"id\":{id}}}")));
}

/// Sends what pull diagnostics owe the server by `now`.
fn send_pulls(state: &mut State, connection: &jsonrpc_stdio::Connection<Lsp>, now: Instant) {
    for id in std::mem::take(&mut state.outdated) {
        send_cancel(connection, id);
    }
    for id in std::mem::take(&mut state.refreshed) {
        let _ = connection.respond(&id, "null");
    }
    let Some(pull) = &mut state.pull else {
        return;
    };
    for (uri, params) in pull.take_due(now) {
        // Still locked, so the reply cannot outrun the registration.
        if let Ok(id) = connection.request(PULL_METHOD, Some(&params)) {
            pull.requested(&uri, id);
        }
    }
}

/// Fails each request whose deadline passed with a `timeout` and asks the
/// server to abandon it, until the host closes the connection.
fn run_timers(shared: &Shared, connection: &jsonrpc_stdio::Connection<Lsp>) {
    let mut state = lock(&shared.state);
    loop {
        if state.closed {
            return;
        }
        let now = Instant::now();
        send_pulls(&mut state, connection, now);
        let mut expired: Vec<u32> = state
            .pending
            .iter()
            .filter(|(_, entry)| entry.deadline().is_some_and(|deadline| deadline <= now))
            .map(|(id, _)| *id)
            .collect();
        if !expired.is_empty() {
            expired.sort_unstable();
            let events: Vec<LspEvent> = expired
                .iter()
                .filter_map(|id| state.pending.remove(id).map(|entry| (*id, entry)))
                .map(|(id, entry)| LspEvent::Failure {
                    id,
                    failure: "timeout",
                    error: LspRpcError {
                        message: format!(
                            "{} timed out after {}ms",
                            entry.method,
                            js_number(entry.timeout_ms)
                        ),
                        code: None,
                        data: None,
                    },
                })
                .collect();
            drop(state);
            // Cancel first: the host may send its next request as soon as it
            // hears of the timeout, and the server must see the cancel before it.
            for id in expired {
                send_cancel(connection, id);
            }
            shared.emit(events);
            state = lock(&shared.state);
            continue;
        }
        let next = state
            .pending
            .values()
            .filter_map(Pending::deadline)
            .chain(state.pull.as_ref().and_then(PullDiagnostics::next_due))
            .min();
        state = match next {
            Some(deadline) => {
                let wait = deadline.saturating_duration_since(now);
                shared.timers.wait_timeout(state, wait).unwrap_or_else(|e| e.into_inner()).0
            }
            None => shared.timers.wait(state).unwrap_or_else(|e| e.into_inner()),
        };
    }
}
