//! An ACP client connection to an agent child process.
//!
//! Threads per connection: a writer (so a large prompt never blocks the
//! caller on a full stdin pipe), a stdout reader, a stderr reader keeping the
//! last [`STDERR_TAIL_CHARS`] for the exit message, and the waiter.
//!
//! Everything the agent says reaches the callback as [`AcpEvent`] batches, one
//! per stdout read, in wire order: notifications, agent→client requests and
//! responses to [`AcpConnection::request`] travel the same channel, so a
//! caller sees a turn's last update before the response that ends it.
//! [`AcpEvent::Closed`] comes last and once, after the process exited and its
//! output drained (at most [`DRAIN_GRACE`]); it fails every pending request.
//! [`AcpConnection::dispose`] closes without an event and kills the tree.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::process::{ChildStdin, Stdio};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

use super::wire::{self, Inbound, LineSplitter, RpcError};
use crate::child_process::{self, exit_code_and_signal, Supervised};
use crate::pty::Utf8StreamDecoder;
use crate::transcripts::turns::js_trim;

/// How long output is drained after the agent exits.
pub const DRAIN_GRACE: Duration = Duration::from_secs(1);
/// Stderr kept for the exit message, in UTF-16 code units.
pub const STDERR_TAIL_CHARS: usize = 4096;
/// The close reason [`AcpConnection::dispose`] gives.
pub const DISPOSED_REASON: &str = "connection disposed";

/// How to start the agent.
#[derive(Clone, Debug, Default)]
pub struct AcpSpawnOptions {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    /// The whole environment; `None` inherits this process's.
    pub env: Option<Vec<(String, String)>>,
}

/// One thing the agent did.
#[derive(Clone, Debug, PartialEq)]
pub enum AcpEvent {
    Notification {
        method: String,
        params: String,
    },
    /// Answer with [`AcpConnection::respond`] or [`AcpConnection::respond_error`].
    Request {
        id: String,
        method: String,
        params: String,
    },
    /// The outcome of the [`AcpConnection::request`] that returned `id`.
    Response {
        id: u32,
        outcome: Result<String, RpcError>,
    },
    /// The agent exited; every pending request failed with `reason`.
    Closed {
        reason: String,
    },
}

/// Why a call could not be made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AcpError {
    /// The connection is closed; the reason it closed.
    Closed(String),
    /// Caller-supplied JSON did not parse.
    InvalidJson(String),
}

impl std::fmt::Display for AcpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Closed(reason) => f.write_str(reason),
            Self::InvalidJson(error) => write!(f, "invalid JSON: {error}"),
        }
    }
}

impl std::error::Error for AcpError {}

type Callback = Box<dyn Fn(Vec<AcpEvent>) + Send + Sync>;

struct State {
    closed: Option<String>,
    next_id: u32,
    pending: HashSet<u32>,
    writer: Option<Sender<Vec<u8>>>,
}

struct Inner {
    state: Mutex<State>,
    callback: Mutex<Option<Callback>>,
    stderr_tail: Mutex<String>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Inner {
    fn emit(&self, events: Vec<AcpEvent>) {
        if events.is_empty() {
            return;
        }
        if let Some(callback) = lock(&self.callback).as_ref() {
            callback(events);
        }
    }

    /// Mark closed (once), fail every pending request, close stdin. True if
    /// this call closed it.
    fn close(&self, reason: &str) -> bool {
        let mut state = lock(&self.state);
        if state.closed.is_some() {
            return false;
        }
        state.closed = Some(reason.to_owned());
        state.pending.clear();
        state.writer = None;
        true
    }

    fn on_lines(&self, lines: Vec<String>) {
        let mut events = Vec::with_capacity(lines.len());
        for line in lines {
            match wire::parse_line(&line) {
                Some(Inbound::Notification { method, params }) => {
                    events.push(AcpEvent::Notification { method, params })
                }
                Some(Inbound::Request { id, method, params }) => {
                    events.push(AcpEvent::Request { id, method, params })
                }
                Some(Inbound::Response { id, outcome }) => {
                    if id.fract() != 0.0 || !(0.0..=f64::from(u32::MAX)).contains(&id) {
                        continue;
                    }
                    let id = id as u32;
                    if lock(&self.state).pending.remove(&id) {
                        events.push(AcpEvent::Response { id, outcome });
                    }
                }
                None => {}
            }
        }
        self.emit(events);
    }
}

/// A live ACP connection. Dropping it disposes it.
pub struct AcpConnection {
    inner: Arc<Inner>,
    child: Supervised,
}

impl AcpConnection {
    /// Spawn the agent. `Err` is the close reason for a program that cannot
    /// start: `failed to start '<command>': spawn <command> ENOENT`.
    pub fn spawn(
        options: &AcpSpawnOptions,
        on_events: impl Fn(Vec<AcpEvent>) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let failed = |error: std::io::Error| {
            format!(
                "failed to start '{}': {}",
                options.command,
                child_process::spawn_error_message(&options.command, &error)
            )
        };
        let mut command = child_process::command(&options.command, &options.args, Stdio::piped());
        if let Some(cwd) = &options.cwd {
            command.current_dir(cwd);
        }
        if let Some(env) = &options.env {
            command.env_clear().envs(env.iter().map(|(k, v)| (k, v)));
        }
        let mut child = command.spawn().map_err(failed)?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let (writer, lines) = mpsc::channel::<Vec<u8>>();
        let inner = Arc::new(Inner {
            state: Mutex::new(State {
                closed: None,
                next_id: 1,
                pending: HashSet::new(),
                writer: Some(writer),
            }),
            callback: Mutex::new(Some(Box::new(on_events))),
            stderr_tail: Mutex::new(String::new()),
        });

        let spawn_thread = |name: &str, body: Box<dyn FnOnce() + Send>| {
            thread::Builder::new().name(name.into()).spawn(body).map_err(failed)
        };
        if let Some(stdin) = stdin {
            spawn_thread("acp-writer", Box::new(move || write_lines(stdin, lines)))?;
        }
        let (done_sender, done_receiver) = mpsc::channel::<()>();
        let mut readers = 0;
        if let Some(mut stdout) = stdout {
            readers += 1;
            let inner = Arc::clone(&inner);
            let done = done_sender.clone();
            spawn_thread(
                "acp-stdout",
                Box::new(move || {
                    let mut splitter = LineSplitter::new();
                    let mut chunk = vec![0u8; 64 * 1024];
                    while let Ok(read @ 1..) = stdout.read(&mut chunk) {
                        inner.on_lines(splitter.push(&chunk[..read]));
                    }
                    let _ = done.send(());
                }),
            )?;
        }
        if let Some(mut stderr) = stderr {
            readers += 1;
            let inner = Arc::clone(&inner);
            let done = done_sender.clone();
            spawn_thread(
                "acp-stderr",
                Box::new(move || {
                    let mut decoder = Utf8StreamDecoder::new();
                    let mut chunk = [0u8; 8192];
                    while let Ok(read @ 1..) = stderr.read(&mut chunk) {
                        append_tail(&mut lock(&inner.stderr_tail), &decoder.decode(&chunk[..read]));
                    }
                    append_tail(&mut lock(&inner.stderr_tail), &decoder.finish());
                    let _ = done.send(());
                }),
            )?;
        }
        drop(done_sender);

        let waited = Arc::clone(&inner);
        let child = Supervised::watch(
            child,
            "acp-waiter",
            done_receiver,
            readers,
            DRAIN_GRACE,
            move |status| {
                let (code, signal) = exit_code_and_signal(status);
                let how = match (signal, code) {
                    (Some(signal), _) => format!("signal {signal}"),
                    (None, Some(code)) => format!("code {code}"),
                    (None, None) => "code null".to_owned(),
                };
                let tail = lock(&waited.stderr_tail).clone();
                let stderr = js_trim(&tail);
                let reason = if stderr.is_empty() {
                    format!("agent process exited ({how})")
                } else {
                    format!("agent process exited ({how}): {stderr}")
                };
                if waited.close(&reason) {
                    waited.emit(vec![AcpEvent::Closed { reason }]);
                }
                // Nothing follows the close; release the callback.
                lock(&waited.callback).take();
            },
        )
        .map_err(failed)?;
        Ok(Self { inner, child })
    }

    pub fn pid(&self) -> u32 {
        self.child.pid()
    }

    /// Why the connection closed, once it has.
    pub fn closed_reason(&self) -> Option<String> {
        lock(&self.inner.state).closed.clone()
    }

    /// Send a request; its outcome arrives as [`AcpEvent::Response`] with the
    /// returned id, or the [`AcpEvent::Closed`] that fails it. `params` is
    /// JSON text, omitted from the message when `None`.
    pub fn request(&self, method: &str, params: Option<&str>) -> Result<u32, AcpError> {
        let params = checked(params)?;
        let mut state = lock(&self.inner.state);
        if let Some(reason) = &state.closed {
            return Err(AcpError::Closed(reason.clone()));
        }
        let id = state.next_id;
        state.next_id = state.next_id.wrapping_add(1).max(1);
        state.pending.insert(id);
        send(&state, wire::request_line(id, method, params));
        Ok(id)
    }

    /// Send a notification; a no-op once closed.
    pub fn notify(&self, method: &str, params: Option<&str>) -> Result<(), AcpError> {
        let params = checked(params)?;
        send(&lock(&self.inner.state), wire::notification_line(method, params));
        Ok(())
    }

    /// Answer an agent→client request with JSON `result`; a no-op once closed.
    pub fn respond(&self, id: &str, result: &str) -> Result<(), AcpError> {
        let result = checked(Some(result))?.unwrap_or("{}");
        send(&lock(&self.inner.state), wire::result_line(id, result));
        Ok(())
    }

    /// Answer an agent→client request with an error; a no-op once closed.
    pub fn respond_error(&self, id: &str, code: f64, message: &str) {
        send(&lock(&self.inner.state), wire::error_line(id, code, message));
    }

    /// Close with [`DISPOSED_REASON`] (no event; pending requests are the
    /// caller's to fail), stop all events, and `SIGTERM` the agent's process
    /// group (`taskkill /T /F` on Windows) if it is still running.
    pub fn dispose(&self) {
        self.inner.close(DISPOSED_REASON);
        lock(&self.inner.callback).take();
        self.child.kill(child_process::SIGTERM);
    }
}

impl Drop for AcpConnection {
    fn drop(&mut self) {
        self.dispose();
    }
}

fn checked(json: Option<&str>) -> Result<Option<&str>, AcpError> {
    json.map(wire::checked_json)
        .transpose()
        .map_err(|error| AcpError::InvalidJson(error.to_string()))
}

fn send(state: &State, line: String) {
    if state.closed.is_none() {
        if let Some(writer) = &state.writer {
            let _ = writer.send(line.into_bytes());
        }
    }
}

fn write_lines(mut stdin: ChildStdin, lines: mpsc::Receiver<Vec<u8>>) {
    for line in lines {
        if stdin.write_all(&line).and_then(|()| stdin.flush()).is_err() {
            // The agent stopped reading; its exit reports why.
            return;
        }
    }
}

/// Append to the stderr tail, keeping its last [`STDERR_TAIL_CHARS`] UTF-16
/// units (`.slice(-4096)`).
fn append_tail(tail: &mut String, text: &str) {
    tail.push_str(text);
    let mut units: usize = tail.chars().map(char::len_utf16).sum();
    if units <= STDERR_TAIL_CHARS {
        return;
    }
    let mut cut = 0;
    for ch in tail.chars() {
        if units <= STDERR_TAIL_CHARS {
            break;
        }
        units -= ch.len_utf16();
        cut += ch.len_utf8();
    }
    tail.drain(..cut);
}
