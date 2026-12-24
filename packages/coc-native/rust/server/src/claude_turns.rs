//! Claude Code CLI processes run here for the Node server
//! (`COC_TURN_OWNER_CLAUDE=server`, `coc_base::turn_owner`).
//!
//! A [`Query`] is one CLI process with its stream-json protocol
//! ([`ClaudeConnection`]) and the Agent SDK's end-of-run rule ([`ClaudeRun`],
//! with its busy-session ceiling and the input that stays open until the run
//! ends). Two things use one:
//!
//! - a whole chat turn, run here from its prompt to its result
//!   ([`crate::claude_run`], ops `run`, `answer`, `steer`, `stopTasks`,
//!   `stop` and `closeLive`);
//! - a plain query for Node (model discovery, `/compact`), whose messages and
//!   requests Node handles itself (coc-native's `src/claude-remote-query.ts`).
//!
//! The plain query's operations, on the internal channel as
//! `store/claude_turns/<op>`:
//!
//! - `open` (streamed) `{query, launch: {command, args, cwd?, env?},
//!   initialize, bidirectional}` starts the CLI (`args` before the
//!   stream-json flags, `env` the whole environment) and sends `initialize`
//!   with the JSON text `initialize` as its fields. Lines: `{"kind":"spawned",
//!   "pid"}` or, when the program can't start, `{"kind":"spawnFailed",
//!   "message"}` and the end; `{"kind":"initialized","response"}` or
//!   `{"kind":"initializeFailed","message"}`; `{"kind":"request","requestId",
//!   "subtype","request"}` for a CLI control request (`can_use_tool`,
//!   `hook_callback`, …; answer with `respond`) and `{"kind":"cancel",
//!   "requestId"}` when the CLI takes one back; `{"kind":"frame","line"}` for
//!   each message the caller gets (the run rule decides), as the CLI wrote
//!   it; `{"kind":"ping"}` every [`HEARTBEAT`]; and last, once,
//!   `{"kind":"closed","reason","exitError"}` (the error the query ends with
//!   unless Node was closing it).
//! - `input` `{query, message}`: write a user message (JSON text) → `false`
//!   once the query is closing.
//! - `endInput` `{query}`: the caller's input ended; the CLI's stdin closes
//!   once the run ends (at once without callbacks or messages).
//! - `control` `{query, subtype}` → `{"response"}` or `{"error"}`: a control
//!   request to the CLI (`get_context_usage`, `interrupt`).
//! - `respond` `{query, requestId, result?|error?}`: answer a `request` line.
//! - `close` `{query}`: close stdin, give the CLI [`CLOSE_GRACE`] to exit,
//!   then kill its tree. `kill` `{query}`: kill it now (an abort).
//!
//! Lifetimes: a plain query lives until its CLI exits, Node closes or kills
//! it, or Node's `open` stream goes away (the heartbeat notices on a quiet
//! query), which kills the CLI's tree. All of them stop with this process,
//! which stops with Node.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use coc_native_core::claude::connection::DISPOSED_REASON;
use coc_native_core::claude::{
    Ceiling, ClaudeConnection, ClaudeEvent, ClaudeRun, ClaudeSpawnOptions, STREAM_JSON_ARGS,
};
use coc_native_core::jsonrpc_stdio::Event;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};

use crate::chat_database::ChatDatabase;
use crate::claude_run::{ClaudeProvider, Runs};
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::Upstream;
use crate::wsl_agent::{WslAgent, WslAgents};

/// The channel area of these operations.
pub const AREA: &str = "claude_turns";
/// How often an open query's stream gets a `ping` line, so a Node that went
/// away is noticed on a quiet query.
pub const HEARTBEAT: Duration = Duration::from_secs(10);
/// How long a closed query waits for the CLI to exit before killing it (the SDK's).
pub const CLOSE_GRACE: Duration = Duration::from_millis(2_000);
/// How long after a `result` the run may stay busy before it counts as ended (the SDK's).
pub const RUN_END_CEILING: Duration = Duration::from_millis(600_000);
/// Lines buffered per query before it waits for Node to read them.
pub(crate) const LINE_QUEUE: usize = 1024;

pub(crate) fn invalid(message: impl Into<String>) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

pub(crate) fn text_field<'a>(body: &'a Value, key: &str) -> Result<&'a str, ChannelError> {
    body[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid(format!("`{key}` is required")))
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn launch(body: &Value) -> Result<ClaudeSpawnOptions, ChannelError> {
    let launch = &body["launch"];
    let command = text_field(launch, "command")?.to_owned();
    let mut args = match &launch["args"] {
        Value::Null => Vec::new(),
        Value::Array(args) => args
            .iter()
            .map(|arg| arg.as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| invalid("`launch.args` must be strings"))?,
        _ => return Err(invalid("`launch.args` must be strings")),
    };
    args.extend(STREAM_JSON_ARGS.iter().map(|a| (*a).to_owned()));
    let env = match &launch["env"] {
        Value::Null => None,
        Value::Object(env) => Some(
            env.iter()
                .map(|(key, value)| value.as_str().map(|value| (key.clone(), value.to_owned())))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| invalid("`launch.env` values must be strings"))?,
        ),
        _ => return Err(invalid("`launch.env` must be an object")),
    };
    let cwd = launch["cwd"].as_str().filter(|cwd| !cwd.is_empty()).map(str::to_owned);
    Ok(ClaudeSpawnOptions { command, args, cwd, env })
}

/// The `initialize` request's fields, JSON text.
pub(crate) fn initialize(body: &Value) -> Result<Option<&str>, ChannelError> {
    match &body["initialize"] {
        Value::Null => Ok(None),
        Value::String(text) if serde_json::from_str::<Value>(text).is_ok() => Ok(Some(text)),
        _ => Err(invalid("`initialize` must be JSON text")),
    }
}

/// The line for the CLI's answer to `initialize`.
fn initialized(outcome: Result<String, String>) -> Value {
    match outcome {
        Ok(response) => json!({
            "kind": "initialized",
            "response": serde_json::from_str::<Value>(&response).unwrap_or(json!({})),
        }),
        Err(message) => json!({ "kind": "initializeFailed", "message": message }),
    }
}

/// One query's state.
struct QueryState {
    run: ClaudeRun,
    bidirectional: bool,
    closing: bool,
    closed: bool,
    inputs: usize,
    /// Bumped to clear (or re-arm) the busy-session ceiling.
    ceiling: u64,
    /// The query's lines; `None` once the `closed` line went out.
    out: Option<mpsc::UnboundedSender<Value>>,
    /// The `initialize` request, until it is answered. Its line keeps its
    /// place among the frames.
    initialize: Option<u32>,
    waiting: HashMap<u32, oneshot::Sender<Result<String, String>>>,
}

/// One CLI process and its run.
pub(crate) struct Query {
    connection: ClaudeConnection,
    state: Mutex<QueryState>,
    /// Bumped whenever the run may have ended (or the query closes).
    run_changed: watch::Sender<u64>,
    /// Bumped once the CLI exited.
    exited: watch::Sender<bool>,
    /// What runs the CLI in a WSL distribution, when it is not on this computer.
    wsl: Option<Arc<WslAgent>>,
}

impl Query {
    fn send(state: &QueryState, line: Value) {
        if let Some(out) = &state.out {
            let _ = out.send(line);
        }
    }

    fn bump_run(&self) {
        self.run_changed.send_modify(|n| *n += 1);
    }

    fn arm_ceiling(self: &Arc<Self>, state: &mut QueryState) {
        state.ceiling += 1;
        let generation = state.ceiling;
        let query = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(RUN_END_CEILING).await;
            let mut state = lock(&query.state);
            if state.ceiling == generation && !state.closed {
                state.run.expire();
                drop(state);
                query.bump_run();
            }
        });
    }

    fn on_event(self: &Arc<Self>, event: ClaudeEvent) {
        match event {
            Event::Notification { method, params: line } => {
                let mut state = lock(&self.state);
                if method == "control_cancel_request" {
                    if let Some(id) = serde_json::from_str::<Value>(&line)
                        .ok()
                        .and_then(|message| message.get("request_id").cloned())
                        .filter(|id| id.is_string() || id.is_number())
                    {
                        Self::send(
                            &state,
                            json!({ "kind": "cancel", "requestId": id.to_string() }),
                        );
                    }
                }
                let step = state.run.message(&line);
                if step.ceiling != Ceiling::Keep {
                    state.ceiling += 1;
                }
                if step.ceiling == Ceiling::Arm && !state.closing {
                    self.arm_ceiling(&mut state);
                }
                let ended = state.run.ended();
                if step.deliver {
                    Self::send(&state, json!({ "kind": "frame", "line": line }));
                }
                drop(state);
                if ended {
                    self.bump_run();
                }
            }
            Event::Request { id, method, params } => {
                let request = serde_json::from_str::<Value>(&params).unwrap_or(Value::Null);
                let state = lock(&self.state);
                Self::send(
                    &state,
                    json!({ "kind": "request", "requestId": id, "subtype": method, "request": request }),
                );
            }
            Event::Response { id, outcome } => {
                let mut state = lock(&self.state);
                if state.initialize == Some(id) {
                    state.initialize = None;
                    Self::send(&state, initialized(outcome));
                } else if let Some(waiter) = state.waiting.remove(&id) {
                    let _ = waiter.send(outcome);
                }
            }
            Event::Closed { reason } => self.closed(reason),
        }
    }

    /// The CLI exited (or was killed): fail what waits, send `closed`.
    fn closed(&self, reason: String) {
        let mut state = lock(&self.state);
        if state.closed {
            return;
        }
        state.closed = true;
        state.ceiling += 1;
        if state.initialize.take().is_some() {
            Self::send(&state, initialized(Err(reason.clone())));
        }
        for (_, waiter) in state.waiting.drain() {
            let _ = waiter.send(Err(reason.clone()));
        }
        let exit_error = state.run.exit_error(&reason);
        Self::send(&state, json!({ "kind": "closed", "reason": reason, "exitError": exit_error }));
        state.out = None;
        drop(state);
        self.exited.send_replace(true);
        self.bump_run();
    }

    /// Start a CLI and send `initialize` (JSON text), as the SDK does. Its
    /// lines (see `open` in the module docs) come on the receiver.
    pub(crate) fn start(
        options: &ClaudeSpawnOptions,
        initialize: Option<&str>,
        bidirectional: bool,
        wsl: Option<Arc<WslAgent>>,
    ) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<Value>), String> {
        let (out, lines) = mpsc::unbounded_channel::<Value>();
        let (events_tx, mut events) = mpsc::unbounded_channel::<ClaudeEvent>();
        let connection = ClaudeConnection::spawn(options, move |batch| {
            for event in batch {
                let _ = events_tx.send(event);
            }
        })?;
        let _ = out.send(json!({ "kind": "spawned", "pid": connection.pid() }));
        let query = Arc::new(Self {
            connection,
            state: Mutex::new(QueryState {
                run: ClaudeRun::new(bidirectional),
                bidirectional,
                closing: false,
                closed: false,
                inputs: 0,
                ceiling: 0,
                out: Some(out),
                initialize: None,
                waiting: HashMap::new(),
            }),
            run_changed: watch::channel(0).0,
            exited: watch::channel(false).0,
            wsl,
        });
        {
            // Under the lock, so the answer finds it.
            let mut state = lock(&query.state);
            match query.connection.request("initialize", initialize) {
                Ok(id) => state.initialize = Some(id),
                Err(error) => Self::send(&state, initialized(Err(error.to_string()))),
            }
        }
        // The CLI's events, in order.
        let driver = Arc::clone(&query);
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                driver.on_event(event);
            }
        });
        Ok((query, lines))
    }

    pub(crate) fn pid(&self) -> u32 {
        self.connection.pid()
    }

    /// End what a CLI in WSL started there.
    pub(crate) async fn stop_in_wsl(&self) {
        if let Some(wsl) = &self.wsl {
            wsl.stop().await;
        }
    }

    pub(crate) fn is_closed(&self) -> bool {
        lock(&self.state).closed
    }

    fn request(&self, subtype: &str) -> Result<oneshot::Receiver<Result<String, String>>, String> {
        let (tx, rx) = oneshot::channel();
        // Under the lock, so the answer finds its waiter.
        let mut state = lock(&self.state);
        let id = self.connection.request(subtype, None).map_err(|error| error.to_string())?;
        state.waiting.insert(id, tx);
        Ok(rx)
    }

    /// Write a user message (JSON text); `false` once the query is closing.
    pub(crate) fn input(&self, message: &str) -> Result<bool, String> {
        {
            let mut state = lock(&self.state);
            if state.closing || state.closed {
                return Ok(false);
            }
            state.inputs += 1;
            state.run.input();
            state.ceiling += 1;
            self.connection.notify("", Some(message)).map_err(|error| error.to_string())?;
        }
        self.bump_run();
        Ok(true)
    }

    /// The input ended: close the CLI's stdin once the run ends.
    pub(crate) fn end_input(self: &Arc<Self>) {
        let query = Arc::clone(self);
        tokio::spawn(async move {
            let mut changes = query.run_changed.subscribe();
            loop {
                {
                    let state = lock(&query.state);
                    if state.closing || state.closed {
                        return;
                    }
                    if state.inputs == 0 || !state.bidirectional || state.run.ended() {
                        break;
                    }
                }
                if changes.changed().await.is_err() {
                    return;
                }
            }
            query.connection.end_input();
        });
    }

    /// A control request to the CLI, with its response (JSON text).
    pub(crate) async fn control(&self, subtype: &str) -> Result<String, String> {
        self.request(subtype)?.await.unwrap_or_else(|_| Err(DISPOSED_REASON.to_owned()))
    }

    /// Answer a CLI request; `Ok` is JSON text.
    pub(crate) fn respond(&self, id: &str, answer: Result<&str, &str>) -> Result<(), String> {
        match answer {
            Ok(result) => self.connection.respond(id, result).map_err(|error| error.to_string()),
            Err(error) => {
                self.connection.respond_error(id, 0.0, error);
                Ok(())
            }
        }
    }

    /// Close stdin, give the CLI [`CLOSE_GRACE`] to exit, then kill its tree.
    pub(crate) async fn close(&self) {
        {
            let mut state = lock(&self.state);
            if state.closed {
                return;
            }
            state.closing = true;
            state.ceiling += 1;
        }
        self.bump_run();
        self.connection.end_input();
        let mut exited = self.exited.subscribe();
        let _ = tokio::time::timeout(CLOSE_GRACE, exited.wait_for(|exited| *exited)).await;
        self.kill();
    }

    /// Kill the CLI's tree now.
    pub(crate) fn kill(&self) {
        {
            let mut state = lock(&self.state);
            if let Some(wsl) = self.wsl.clone().filter(|_| !state.closed) {
                tokio::spawn(async move { wsl.stop().await });
            }
            state.closing = true;
            state.ceiling += 1;
        }
        self.connection.dispose();
        let reason = self.connection.closed_reason().unwrap_or_else(|| DISPOSED_REASON.to_owned());
        self.closed(reason);
    }
}

/// Pass `lines` on to Node, with a heartbeat, until they end (`false`) or
/// Node went away (`true`).
pub(crate) async fn forward(
    mut lines: mpsc::UnboundedReceiver<Value>,
    node: mpsc::Sender<Value>,
) -> bool {
    let mut heartbeat =
        tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
    loop {
        tokio::select! {
            line = lines.recv() => match line {
                Some(line) => if node.send(line).await.is_err() { return true },
                None => return false,
            },
            _ = node.closed() => return true,
            _ = heartbeat.tick() => {
                if node.send(json!({ "kind": "ping" })).await.is_err() { return true }
            }
        }
    }
}

/// The Claude queries and turns this process runs for Node.
#[derive(Clone, Default)]
pub struct ClaudeTurns {
    queries: Arc<Mutex<HashMap<String, Arc<Query>>>>,
    runs: Runs,
}

impl ClaudeTurns {
    /// Turns that can be written to `chats` (`writesTurn`).
    pub fn writing_to(chats: Option<ChatDatabase>) -> Self {
        Self { runs: Runs::writing_to(chats), ..Self::default() }
    }

    /// Serve the operations on `registry`.
    pub fn register(&self, registry: &mut Registry) {
        self.runs.register(registry);
        let turns = self.clone();
        registry.register_stream(AREA, "open", move |body| {
            let turns = turns.clone();
            async move { turns.open(&body) }
        });
        self.op(registry, "input", |turns, body| async move {
            let sent = turns.query(&body)?.input(text_field(&body, "message")?).map_err(invalid)?;
            Ok(Value::Bool(sent))
        });
        self.op(registry, "endInput", |turns, body| async move {
            turns.query(&body)?.end_input();
            Ok(Value::Null)
        });
        self.op(registry, "control", |turns, body| async move {
            let query = turns.query(&body)?;
            Ok(match query.control(text_field(&body, "subtype")?).await {
                Ok(response) => json!({
                    "response": serde_json::from_str::<Value>(&response).unwrap_or(json!({}))
                }),
                Err(message) => json!({ "error": message }),
            })
        });
        self.op(registry, "respond", |turns, body| async move {
            let query = turns.query(&body)?;
            let id = text_field(&body, "requestId")?;
            let answer = match (body["result"].as_str(), body["error"].as_str()) {
                (Some(result), _) => Ok(result),
                (None, Some(error)) => Err(error),
                (None, None) => return Err(invalid("`result` or `error` is required")),
            };
            query.respond(id, answer).map_err(invalid)?;
            Ok(Value::Null)
        });
        self.op(registry, "close", |turns, body| async move {
            if let Some(query) = turns.existing(&body)? {
                query.close().await;
            }
            Ok(Value::Null)
        });
        self.op(registry, "kill", |turns, body| async move {
            if let Some(query) = turns.existing(&body)? {
                query.kill();
            }
            Ok(Value::Null)
        });
    }

    fn op<F, Fut>(&self, registry: &mut Registry, op: &str, handler: F)
    where
        F: Fn(ClaudeTurns, Value) -> Fut + Send + Sync + Clone + 'static,
        Fut: std::future::Future<Output = Result<Value, ChannelError>> + Send + 'static,
    {
        let turns = self.clone();
        registry.register(AREA, op, move |body| handler.clone()(turns.clone(), body));
    }

    /// How many plain queries are open (tests).
    pub fn query_count(&self) -> usize {
        lock(&self.queries).len()
    }

    /// The queue's way to run whole turns here, on the same live sessions.
    pub fn provider(&self, node: Upstream, wsl: WslAgents) -> ClaudeProvider {
        ClaudeProvider::new(self.runs.clone(), node, wsl)
    }

    /// The whole turns, and the sessions kept open between them.
    pub fn runs(&self) -> &Runs {
        &self.runs
    }

    fn existing(&self, body: &Value) -> Result<Option<Arc<Query>>, ChannelError> {
        let id = text_field(body, "query")?;
        Ok(lock(&self.queries).get(id).cloned())
    }

    fn query(&self, body: &Value) -> Result<Arc<Query>, ChannelError> {
        let id = text_field(body, "query")?;
        self.existing(body)?
            .ok_or_else(|| ChannelError::new(ErrorCode::NotFound, format!("no query `{id}`")))
    }

    fn open(&self, body: &Value) -> Result<mpsc::Receiver<Value>, ChannelError> {
        let id = text_field(body, "query")?.to_owned();
        let options = launch(body)?;
        let initialize = initialize(body)?;
        let bidirectional = body["bidirectional"].as_bool().unwrap_or(false);
        if lock(&self.queries).contains_key(&id) {
            return Err(invalid(format!("query `{id}` is already open")));
        }
        let (node, answer) = mpsc::channel(LINE_QUEUE);
        let (query, lines) = match Query::start(&options, initialize, bidirectional, None) {
            Ok(started) => started,
            Err(message) => {
                let _ = node.try_send(json!({ "kind": "spawnFailed", "message": message }));
                return Ok(answer);
            }
        };
        lock(&self.queries).insert(id.clone(), Arc::clone(&query));
        let queries = Arc::clone(&self.queries);
        tokio::spawn(async move {
            if forward(lines, node).await {
                query.kill();
            }
            lock(&queries).remove(&id);
        });
        Ok(answer)
    }
}
