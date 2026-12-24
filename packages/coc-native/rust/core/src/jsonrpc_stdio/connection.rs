//! A JSON-RPC client connection to a child process over its stdio.
//!
//! Threads per connection: a writer (so a large message never blocks the
//! caller on a full stdin pipe), a stdout reader, a stderr reader keeping
//! what the [`Protocol`] wants of it for the exit message, and the waiter.
//!
//! Everything the child says reaches the callback as [`Event`] batches, one
//! per stdout read, in wire order: notifications, peer→client requests and
//! responses to [`Connection::request`] travel the same channel, so a caller
//! sees a turn's last update before the response that ends it.
//! [`Event::Closed`] comes last and once, after the process exited and its
//! output drained (at most [`DRAIN_GRACE`]); it fails every pending request.
//! [`Connection::dispose`] closes without an event and kills the tree.

use std::collections::HashSet;
use std::io::{self, Read, Write};
use std::marker::PhantomData;
use std::process::{ChildStdin, Stdio};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

use super::wire::{
    self, ContentLengthSplitter, Framing, LineSplitter, LspSplitter, ReadlineSplitter,
};
use crate::child_process::{self, exit_code_and_signal, Supervised};
use crate::pty::Utf8StreamDecoder;

/// How long output is drained after the child exits.
pub const DRAIN_GRACE: Duration = Duration::from_secs(1);

/// What of stderr is kept for the exit message, in UTF-16 code units.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StderrCapture {
    /// The last `n` units (`.slice(-n)` of everything).
    Tail(usize),
    /// Decoded chunks appended while fewer than `n` units are held
    /// (`if (stderr.length < n) stderr += chunk`).
    Head(usize),
}

/// One classified inbound line.
#[derive(Clone, Debug, PartialEq)]
pub enum Classified<P, O> {
    Notification {
        method: String,
        params: P,
    },
    /// A peer→client request. `id` is the JSON text to answer with. With
    /// `refusal`, the connection answers it at once with that error and the
    /// event is informational.
    Request {
        id: String,
        method: String,
        params: P,
        refusal: Option<(f64, String)>,
    },
    /// A response; `id` is whatever number the peer sent.
    Response {
        id: f64,
        outcome: O,
    },
}

/// The per-protocol part of a connection.
pub trait Protocol: Send + Sync + 'static {
    /// How `params` reach the caller.
    type Params: Send + 'static;
    /// How a response reaches the caller.
    type Outcome: Send + 'static;
    /// Thread-name prefix (`<NAME>-writer`, `-stdout`, `-stderr`, `-waiter`).
    const NAME: &'static str;
    const FRAMING: Framing;
    const STDERR: StderrCapture;
    /// The close reason [`Connection::dispose`] gives.
    const DISPOSED_REASON: &'static str;

    /// Classify one line from [`Self::FRAMING`]; `None` ignores it.
    fn classify(line: &str) -> Option<Classified<Self::Params, Self::Outcome>>;
    /// The close reason for a program that cannot start.
    fn spawn_failure(command: &str, error: &io::Error) -> String;
    /// The close reason for an exit: the code or Node's signal name, and the
    /// captured stderr.
    fn exit_reason(code: Option<i32>, signal: Option<&str>, stderr: &str) -> String;

    /// The notification a chunk of stderr becomes, for a protocol whose
    /// caller follows stderr live; `None` only captures it.
    fn stderr_event(_text: &str) -> Option<Classified<Self::Params, Self::Outcome>> {
        None
    }
    /// The line for a client→peer request (JSON-RPC unless overridden).
    fn request_line(id: u32, method: &str, params: Option<&str>) -> String {
        wire::request_line(id, method, params)
    }
    /// The line for a client→peer notification.
    fn notification_line(method: &str, params: Option<&str>) -> String {
        wire::notification_line(method, params)
    }
    /// The success reply to a peer→client request; `id` is its JSON text.
    fn result_line(id: &str, result: &str) -> String {
        wire::result_line(id, result)
    }
    /// The error reply to a peer→client request; `id` is its JSON text.
    fn error_line(id: &str, code: f64, message: &str) -> String {
        wire::error_line(id, code, message)
    }
}

/// How to start the child.
#[derive(Clone, Debug, Default)]
pub struct SpawnOptions {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    /// The whole environment; `None` inherits this process's.
    pub env: Option<Vec<(String, String)>>,
}

/// One thing the child did.
#[derive(Clone, Debug, PartialEq)]
pub enum Event<P, O> {
    Notification {
        method: String,
        params: P,
    },
    /// Answer with [`Connection::respond`] or [`Connection::respond_error`],
    /// unless the protocol already refused it.
    Request {
        id: String,
        method: String,
        params: P,
    },
    /// The outcome of the [`Connection::request`] that returned `id`.
    Response {
        id: u32,
        outcome: O,
    },
    /// The child exited; every pending request failed with `reason`.
    Closed {
        reason: String,
    },
}

/// Why a call could not be made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallError {
    /// The connection is closed; the reason it closed.
    Closed(String),
    /// Caller-supplied JSON did not parse.
    InvalidJson(String),
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Closed(reason) => f.write_str(reason),
            Self::InvalidJson(error) => write!(f, "invalid JSON: {error}"),
        }
    }
}

impl std::error::Error for CallError {}

type ProtocolEvent<P> = Event<<P as Protocol>::Params, <P as Protocol>::Outcome>;
type Callback<P> = Box<dyn Fn(Vec<ProtocolEvent<P>>) + Send + Sync>;

struct State {
    closed: Option<String>,
    next_id: u32,
    pending: HashSet<u32>,
    writer: Option<Sender<Vec<u8>>>,
    framing: Framing,
}

struct Inner<P: Protocol> {
    state: Mutex<State>,
    callback: Mutex<Option<Callback<P>>>,
    stderr: Mutex<String>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl<P: Protocol> Inner<P> {
    fn emit(&self, events: Vec<ProtocolEvent<P>>) {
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
            match P::classify(&line) {
                Some(Classified::Notification { method, params }) => {
                    events.push(Event::Notification { method, params })
                }
                Some(Classified::Request { id, method, params, refusal }) => {
                    if let Some((code, message)) = refusal {
                        send(&lock(&self.state), P::error_line(&id, code, &message));
                    }
                    events.push(Event::Request { id, method, params })
                }
                Some(Classified::Response { id, outcome }) => {
                    if id.fract() != 0.0 || !(0.0..=f64::from(u32::MAX)).contains(&id) {
                        continue;
                    }
                    let id = id as u32;
                    if lock(&self.state).pending.remove(&id) {
                        events.push(Event::Response { id, outcome });
                    }
                }
                None => {}
            }
        }
        self.emit(events);
    }

    fn on_stderr(&self, text: &str) {
        self.capture_stderr(text);
        if let Some(Classified::Notification { method, params }) = P::stderr_event(text) {
            self.emit(vec![Event::Notification { method, params }]);
        }
    }

    fn capture_stderr(&self, text: &str) {
        let mut held = lock(&self.stderr);
        match P::STDERR {
            StderrCapture::Tail(limit) => append_tail(&mut held, text, limit),
            StderrCapture::Head(limit) => {
                if held.chars().map(char::len_utf16).sum::<usize>() < limit {
                    held.push_str(text);
                }
            }
        }
    }
}

/// A live connection. Dropping it disposes it.
pub struct Connection<P: Protocol> {
    inner: Arc<Inner<P>>,
    child: Supervised,
    protocol: PhantomData<P>,
}

impl<P: Protocol> Connection<P> {
    /// Spawn the child. `Err` is [`Protocol::spawn_failure`]'s close reason.
    pub fn spawn(
        options: &SpawnOptions,
        on_events: impl Fn(Vec<ProtocolEvent<P>>) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let failed = |error: io::Error| P::spawn_failure(&options.command, &error);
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
        let inner = Arc::new(Inner::<P> {
            state: Mutex::new(State {
                closed: None,
                next_id: 1,
                pending: HashSet::new(),
                writer: Some(writer),
                framing: P::FRAMING,
            }),
            callback: Mutex::new(Some(Box::new(on_events))),
            stderr: Mutex::new(String::new()),
        });

        let spawn_thread = |role: &str, body: Box<dyn FnOnce() + Send>| {
            thread::Builder::new().name(format!("{}-{role}", P::NAME)).spawn(body).map_err(failed)
        };
        if let Some(stdin) = stdin {
            spawn_thread("writer", Box::new(move || write_lines(stdin, lines)))?;
        }
        let (done_sender, done_receiver) = mpsc::channel::<()>();
        let mut readers = 0;
        if let Some(mut stdout) = stdout {
            readers += 1;
            let inner = Arc::clone(&inner);
            let done = done_sender.clone();
            spawn_thread(
                "stdout",
                Box::new(move || {
                    let mut chunk = vec![0u8; 64 * 1024];
                    match P::FRAMING {
                        Framing::Trimmed => {
                            let mut splitter = LineSplitter::new();
                            while let Ok(read @ 1..) = stdout.read(&mut chunk) {
                                inner.on_lines(splitter.push(&chunk[..read]));
                            }
                        }
                        Framing::Readline => {
                            let mut splitter = ReadlineSplitter::new();
                            while let Ok(read @ 1..) = stdout.read(&mut chunk) {
                                inner.on_lines(splitter.push(&chunk[..read]));
                            }
                            inner.on_lines(splitter.finish());
                        }
                        Framing::Lsp => {
                            let mut splitter = LspSplitter::new();
                            while let Ok(read @ 1..) = stdout.read(&mut chunk) {
                                inner.on_lines(splitter.push(&chunk[..read]));
                            }
                        }
                        Framing::ContentLength => {
                            let mut splitter = ContentLengthSplitter::new();
                            while let Ok(read @ 1..) = stdout.read(&mut chunk) {
                                inner.on_lines(splitter.push(&chunk[..read]));
                            }
                        }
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
                "stderr",
                Box::new(move || {
                    let mut decoder = Utf8StreamDecoder::new();
                    let mut chunk = vec![0u8; 64 * 1024];
                    while let Ok(read @ 1..) = stderr.read(&mut chunk) {
                        inner.on_stderr(&decoder.decode(&chunk[..read]));
                    }
                    inner.on_stderr(&decoder.finish());
                    let _ = done.send(());
                }),
            )?;
        }
        drop(done_sender);

        let waited = Arc::clone(&inner);
        let child = Supervised::watch(
            child,
            &format!("{}-waiter", P::NAME),
            done_receiver,
            readers,
            DRAIN_GRACE,
            move |status| {
                let (code, signal) = exit_code_and_signal(status);
                let stderr = lock(&waited.stderr).clone();
                let reason = P::exit_reason(code, signal.as_deref(), &stderr);
                if waited.close(&reason) {
                    waited.emit(vec![Event::Closed { reason }]);
                }
                // Nothing follows the close; release the callback.
                lock(&waited.callback).take();
            },
        )
        .map_err(failed)?;
        Ok(Self { inner, child, protocol: PhantomData })
    }

    pub fn pid(&self) -> u32 {
        self.child.pid()
    }

    /// Why the connection closed, once it has.
    pub fn closed_reason(&self) -> Option<String> {
        lock(&self.inner.state).closed.clone()
    }

    /// Send a request; its outcome arrives as [`Event::Response`] with the
    /// returned id, or the [`Event::Closed`] that fails it. `params` is JSON
    /// text, omitted from the message when `None`.
    pub fn request(&self, method: &str, params: Option<&str>) -> Result<u32, CallError> {
        let params = checked(params)?;
        let mut state = lock(&self.inner.state);
        if let Some(reason) = &state.closed {
            return Err(CallError::Closed(reason.clone()));
        }
        let id = state.next_id;
        state.next_id = state.next_id.wrapping_add(1).max(1);
        state.pending.insert(id);
        send(&state, P::request_line(id, method, params));
        Ok(id)
    }

    /// Send a notification; a no-op once closed.
    pub fn notify(&self, method: &str, params: Option<&str>) -> Result<(), CallError> {
        let params = checked(params)?;
        send(&lock(&self.inner.state), P::notification_line(method, params));
        Ok(())
    }

    /// Send a line the caller built, for a protocol that matches requests and
    /// responses itself; a no-op once closed.
    pub fn write_line(&self, line: String) {
        send(&lock(&self.inner.state), line);
    }

    /// Answer a peer→client request with JSON `result`; a no-op once closed.
    pub fn respond(&self, id: &str, result: &str) -> Result<(), CallError> {
        let result = checked(Some(result))?.unwrap_or("{}");
        send(&lock(&self.inner.state), P::result_line(id, result));
        Ok(())
    }

    /// Answer a peer→client request with an error; a no-op once closed.
    pub fn respond_error(&self, id: &str, code: f64, message: &str) {
        send(&lock(&self.inner.state), P::error_line(id, code, message));
    }

    /// What stderr holds so far, as [`Protocol::STDERR`] keeps it.
    pub fn stderr(&self) -> String {
        lock(&self.inner.stderr).clone()
    }

    /// Signal the child's tree without closing the connection: its exit
    /// still arrives as the closed event. A no-op once it exited.
    pub fn kill(&self, signal: i32) {
        self.child.kill(signal);
    }

    /// Close the child's stdin (EOF) without closing the connection: a
    /// runtime that exits on EOF can finish its own cleanup, and its exit
    /// still arrives as the closed event. Later writes are dropped.
    pub fn end_input(&self) {
        lock(&self.inner.state).writer = None;
    }

    /// Close with [`Protocol::DISPOSED_REASON`] (no event; pending requests
    /// are the caller's to fail), stop all events, and `SIGTERM` the child's
    /// process group (`taskkill /T /F` on Windows) if it is still running.
    pub fn dispose(&self) {
        self.inner.close(P::DISPOSED_REASON);
        lock(&self.inner.callback).take();
        self.child.kill(child_process::SIGTERM);
    }
}

impl<P: Protocol> Drop for Connection<P> {
    fn drop(&mut self) {
        self.dispose();
    }
}

fn checked(json: Option<&str>) -> Result<Option<&str>, CallError> {
    json.map(wire::checked_json)
        .transpose()
        .map_err(|error| CallError::InvalidJson(error.to_string()))
}

fn send(state: &State, line: String) {
    if state.closed.is_none() {
        if let Some(writer) = &state.writer {
            let _ = writer.send(state.framing.frame(line));
        }
    }
}

fn write_lines(mut stdin: ChildStdin, lines: mpsc::Receiver<Vec<u8>>) {
    for line in lines {
        if stdin.write_all(&line).and_then(|()| stdin.flush()).is_err() {
            // The child stopped reading; its exit reports why.
            return;
        }
    }
}

/// Append to a stderr tail, keeping its last `limit` UTF-16 units
/// (`.slice(-limit)`).
pub fn append_tail(tail: &mut String, text: &str, limit: usize) {
    tail.push_str(text);
    let mut units: usize = tail.chars().map(char::len_utf16).sum();
    if units <= limit {
        return;
    }
    let mut cut = 0;
    for ch in tail.chars() {
        if units <= limit {
            break;
        }
        units -= ch.len_utf16();
        cut += ch.len_utf8();
    }
    tail.drain(..cut);
}
