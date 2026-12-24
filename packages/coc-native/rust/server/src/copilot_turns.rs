//! Copilot CLI processes and chat turns run here for the Node server
//! (`COC_TURN_OWNER_COPILOT=server`, `coc_base::turn_owner`).
//!
//! The CLI child is `copilot --headless --no-auto-update --stdio` and its
//! `Content-Length` framed JSON-RPC, on the same core connection the addon's
//! `NativeCopilotCli` runs in Node ([`CopilotConnection`]). Node starts it
//! here (`open`; the token travels in `env`, as Node passes it to a child it
//! starts itself) and decides which one a chat uses (the warm registry). A
//! chat turn on it is one `run`, from opening the session to detaching
//! ([`crate::copilot_run`]). What is not a turn (compact, fork, rewind, the
//! model list, quota) stays in Node, whose client sends its own messages
//! through `request`; the last two are [`crate::agent_catalog`]'s once this
//! process owns them. Node's side is coc-native's `src/copilot-remote-cli.ts`
//! and `src/copilot-remote-run.ts`. Every input is a plain field.
//!
//! Operations, on the internal channel as `store/copilot_turns/<op>`:
//!
//! - `open` (streamed): `{conn, command, args, cwd?, env}`. Start the CLI
//!   (`args`, then [`HEADLESS_ARGS`]) with exactly `env` as its environment
//!   (required: the child never sees this process's own environment, only the
//!   one Node gives it, token included). `conn` names the connection for the
//!   other operations. Lines, in order: `{"kind":"started","pid"}` or, when
//!   the program can't start, `{"kind":"failed","message"}` (the addon's
//!   message, `Failed to start CLI server: ...`) and the end; then what the
//!   CLI does, as the addon's `CopilotCliEvent`s: `notification` (`method`,
//!   `params` JSON text), `request` (`requestId`, `method`, `params`; answer
//!   with `respond` / `respondError`), `response` (`tag` from `request`, then
//!   `result` JSON text or `errorCode`, `errorMessage`, `errorData?`), and
//!   last, once, `closed` (`reason`, e.g. `CLI server exited with code 1
//!   stderr: ...`); `{"kind":"ping"}` every [`HEARTBEAT`]. A client that goes
//!   away (its answer stream closes, which the heartbeat notices when the CLI
//!   is quiet) kills the CLI's process tree.
//! - `request` `{conn, tag, method, params?}` → `{}` once sent, or
//!   `{"error": reason}` when it can't be (closed, or `params` isn't JSON).
//!   Its outcome comes on the stream as a `response` with the same `tag`, in
//!   order with everything else the CLI sends.
//! - `notify` `{conn, method, params?}`, `respond` `{conn, requestId,
//!   result}`, `respondError` `{conn, requestId, code, message}`, `endInput`
//!   `{conn}` (EOF on stdin; the exit still arrives as `closed`).
//! - `dispose` `{conn}`: kill the CLI's process tree now; the stream ends
//!   with no `closed` line, as the addon sends no event.
//!
//! Node sends these one after another per connection, so the CLI reads them
//! in the order Node's client made them.
//!
//! - `run` (streamed): `{conn, run, request}`. One chat turn on an open
//!   connection; `run` names it for the operations below and `request` is JSON
//!   text (it keeps key order): coc's `SendMessageOptions` as plain fields,
//!   with paths and MCP servers already read, `cwd`, `cocHome`, `tempDir`,
//!   `deadline` (epoch ms), `interceptTools`, and which callbacks the caller
//!   has (`wantsChunks`, `wantsUsage`, `wantsUserInput`, `wantsMcpAuth`,
//!   `wantsOauthNotice`, `wantsToolInventory`, `wantsBackgroundTasks`). Lines
//!   (values that carry chat content are JSON text): `started` (the
//!   operations below find the run), `session` (`sessionId`),
//!   `running` (steer and stop reach it from now on), `chunk` (`text`), `tool`
//!   (`event`, and `content` for an intercepted tool), `usage`, `compaction`
//!   (`event`), `backgroundTasks` (`shells` for those that outlive the turn),
//!   `oauth` (`event`), `ask` (`id`, `type`: `permission`, `userInput`,
//!   `mcpAuth` or `inventory`, `payload`; answer with `answer`), `log`,
//!   `ping`, and last `done` (`result`, coc's `SDKInvocationResult` with times
//!   in epoch ms). A client that goes away cancels the turn. With
//!   `writesTurn: true` and the chat's `processId` (both switches on: this one
//!   and `COC_STORE_OWNER_SQLITE=server`), the turn's reply is also written
//!   here (`turn_writes`): each `chunk` and `tool` goes into the chat's live
//!   turn too, and a cancelled turn fails its open tool calls. A reply that
//!   cannot be stored fails the turn.
//! - `answer` `{run, id, result?|error?}`, `steer` `{run, message}` →
//!   `{steered}`, `abort` `{run}` (the turn ends with what it has), `detach`
//!   `{run}` (the turn fails), `cancel` `{run}` (the caller's own signal).
//!
//! Nothing here logs what messages carry; nothing is cached or resent; every
//! CLI stops with this process, which stops with Node.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_native_core::copilot::connection::DISPOSED_REASON;
use coc_native_core::copilot::{
    CopilotConnection, CopilotEvent, CopilotSpawnOptions, HEADLESS_ARGS,
};
use coc_native_core::jsonrpc_stdio::Event;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::{field_str, Json};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::chat_database::ChatDatabase;
use crate::copilot_run::{Run, Shared, Writes};
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::turn_writes::{TurnWrites, SWITCH};
use crate::wsl_agent::WslAgent;

/// The channel area of these operations.
pub const AREA: &str = "copilot_turns";
/// How often an open connection's stream gets a `ping` line, so a Node that
/// went away is noticed while the CLI is quiet.
pub const HEARTBEAT: Duration = Duration::from_secs(10);
/// Lines buffered per connection before the stream waits for Node to read.
const LINE_QUEUE: usize = 1024;

/// Who waits for the CLI's answer to a request.
enum Waiter {
    /// Node, under its tag.
    Node(Value),
    /// A run: the result as JSON text, or the error's message.
    Run(oneshot::Sender<Result<String, String>>),
}

/// Where a connection's messages go: answers by request id, and the sessions
/// that runs follow. Everything else goes to Node.
#[derive(Default)]
struct Routes {
    waiters: Mutex<HashMap<u32, Waiter>>,
    sessions: Mutex<HashMap<String, Arc<Run>>>,
}

impl Routes {
    fn run(&self, session_id: Option<&str>) -> Option<Arc<Run>> {
        lock(&self.sessions).get(session_id?).cloned()
    }

    /// The CLI is gone: runs and their requests fail with `reason`.
    fn close(&self, reason: &str) {
        let waiters = std::mem::take(&mut *lock(&self.waiters));
        for waiter in waiters.into_values() {
            if let Waiter::Run(waiter) = waiter {
                let _ = waiter.send(Err(reason.to_owned()));
            }
        }
        let runs = std::mem::take(&mut *lock(&self.sessions));
        for run in runs.into_values() {
            run.closed(reason);
        }
    }
}

/// One CLI child and where its messages go.
pub(crate) struct Conn {
    connection: CopilotConnection,
    routes: Arc<Routes>,
    /// What runs the CLI in a WSL distribution, when it is not on this computer.
    wsl: Option<Arc<WslAgent>>,
}

impl Conn {
    /// Start the CLI; `lines` gets what no run asked for, as Node's stream lines.
    pub(crate) async fn start(
        options: CopilotSpawnOptions,
        wsl: Option<Arc<WslAgent>>,
        lines: impl Fn(Vec<Value>) + Send + Sync + 'static,
    ) -> Result<Arc<Conn>, String> {
        let routes: Arc<Routes> = Arc::default();
        let callback_routes = Arc::clone(&routes);
        let connection = tokio::task::spawn_blocking(move || {
            CopilotConnection::spawn(&options, move |batch| {
                hand_on(batch, &callback_routes, &lines);
            })
        })
        .await
        .map_err(|error| error.to_string())??;
        Ok(Arc::new(Conn { connection, routes, wsl }))
    }

    pub(crate) fn pid(&self) -> u32 {
        self.connection.pid()
    }

    /// Whether the CLI is gone.
    pub(crate) fn is_closed(&self) -> bool {
        self.connection.closed_reason().is_some()
    }

    /// Send a request and wait for its result, as JSON text.
    pub(crate) async fn call(&self, method: &str, params: &str) -> Result<String, String> {
        let gone = || self.connection.closed_reason().unwrap_or_else(|| DISPOSED_REASON.into());
        let answer = self.request(method, params).ok_or_else(gone)?;
        answer.await.unwrap_or_else(|_| Err(gone()))
    }

    /// Close the CLI's stdin, which lets it finish and exit.
    pub(crate) fn end_input(&self) {
        self.connection.end_input();
    }

    /// Kill the CLI's process tree, also what it started in WSL; runs and
    /// requests on it fail.
    pub(crate) async fn dispose(self: Arc<Self>) {
        self.connection.dispose();
        self.routes.close(DISPOSED_REASON);
        if let Some(wsl) = &self.wsl {
            wsl.stop().await;
        }
        // Dropping the last handle waits for the child's threads.
        let _ = tokio::task::spawn_blocking(move || drop(self)).await;
    }

    /// Send a request for a run; `None` when the CLI is gone.
    pub(crate) fn request(
        &self,
        method: &str,
        params: &str,
    ) -> Option<oneshot::Receiver<Result<String, String>>> {
        let (tx, rx) = oneshot::channel();
        // The waiter is in place before the CLI can answer.
        let mut waiters = lock(&self.routes.waiters);
        let id = self.connection.request(method, Some(params)).ok()?;
        waiters.insert(id, Waiter::Run(tx));
        Some(rx)
    }

    pub(crate) fn respond(&self, id: &str, result: &str) {
        let _ = self.connection.respond(id, result);
    }

    pub(crate) fn respond_error(&self, id: &str, code: f64, message: &str) {
        self.connection.respond_error(id, code, message);
    }

    /// Give `run` the events and questions of session `id`.
    pub(crate) fn follow(&self, id: &str, run: Arc<Run>) {
        lock(&self.routes.sessions).insert(id.to_owned(), run);
    }

    pub(crate) fn unfollow(&self, id: &str, run: &Arc<Run>) {
        let mut sessions = lock(&self.routes.sessions);
        if sessions.get(id).is_some_and(|followed| Arc::ptr_eq(followed, run)) {
            sessions.remove(id);
        }
    }
}

/// The CLI connections this process holds for Node, and the turns on them.
#[derive(Clone, Default)]
pub struct CopilotTurns {
    conns: Arc<Mutex<HashMap<String, Arc<Conn>>>>,
    runs: Arc<Mutex<HashMap<String, Arc<Run>>>>,
    shared: Shared,
    /// The chat database, when this process owns it: turns run with
    /// `writesTurn` are written there.
    chats: Option<ChatDatabase>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn invalid(message: impl Into<String>) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn text_field<'a>(body: &'a Value, key: &str) -> Result<&'a str, ChannelError> {
    body[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid(format!("`{key}` is required")))
}

/// `params` as JSON text, or none.
fn params(body: &Value) -> Result<Option<&str>, ChannelError> {
    match &body["params"] {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text)),
        _ => Err(invalid("`params` must be JSON text")),
    }
}

/// A field that holds JSON as text.
fn json_text(body: &Value, key: &str) -> Result<Js, ChannelError> {
    let json = body[key].as_str().and_then(Js::parse);
    json.ok_or_else(|| invalid(format!("`{key}` must be JSON text")))
}

fn strings(value: &Value, key: &str) -> Result<Vec<String>, ChannelError> {
    match value {
        Value::Null => Ok(Vec::new()),
        Value::Array(items) => items
            .iter()
            .map(|item| item.as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| invalid(format!("`{key}` must be strings"))),
        _ => Err(invalid(format!("`{key}` must be strings"))),
    }
}

fn spawn_options(body: &Value) -> Result<CopilotSpawnOptions, ChannelError> {
    let command = text_field(body, "command")?.to_owned();
    let mut args = strings(&body["args"], "args")?;
    args.extend(HEADLESS_ARGS.iter().map(|arg| (*arg).to_owned()));
    let cwd = match &body["cwd"] {
        Value::Null => None,
        Value::String(cwd) => Some(cwd.clone()),
        _ => return Err(invalid("`cwd` must be a string")),
    };
    // Required: the CLI must never start with this process's environment.
    let Value::Object(env) = &body["env"] else {
        return Err(invalid("`env` is required (the CLI's whole environment)"));
    };
    let env = env
        .iter()
        .map(|(key, value)| value.as_str().map(|value| (key.clone(), value.to_owned())))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| invalid("`env` values must be strings"))?;
    Ok(CopilotSpawnOptions { command, args, cwd, env: Some(env) })
}

/// [`route`] a batch in the CLI's order: `lines` has what came before an
/// answer when that answer's caller goes on.
fn hand_on(batch: Vec<CopilotEvent>, routes: &Routes, lines: &impl Fn(Vec<Value>)) {
    let mut unrouted = Vec::new();
    for event in batch {
        if matches!(event, Event::Response { .. }) && !unrouted.is_empty() {
            lines(std::mem::take(&mut unrouted));
        }
        unrouted.extend(route(event, routes));
    }
    if !unrouted.is_empty() {
        lines(unrouted);
    }
}

/// Hand one CLI event to the run it belongs to, or make it Node's stream line.
fn route(event: CopilotEvent, routes: &Routes) -> Option<Value> {
    Some(match event {
        Event::Notification { method, params } => {
            if method == "session.event" && !lock(&routes.sessions).is_empty() {
                let parsed = Some(params.as_str()).and_then(Json::parse);
                if let Some(run) = routes.run(field_str(parsed.as_ref(), "sessionId")) {
                    if let Some(event) = parsed.as_ref().and_then(|parsed| parsed.get("event")) {
                        run.on_event(event);
                    }
                    return None;
                }
            }
            json!({ "kind": "notification", "method": method, "params": params })
        }
        Event::Request { id, method, params } => {
            if method == "userInput.request" {
                let parsed = Some(params.as_str()).and_then(Json::parse);
                if let Some(run) = routes.run(field_str(parsed.as_ref(), "sessionId")) {
                    let params = Some(params.as_str()).and_then(Js::parse).unwrap_or(Js::Undef);
                    run.on_user_input(id, params);
                    return None;
                }
            }
            json!({ "kind": "request", "requestId": id, "method": method, "params": params })
        }
        Event::Response { id, outcome } => match lock(&routes.waiters).remove(&id) {
            Some(Waiter::Run(waiter)) => {
                let _ = waiter.send(outcome.map_err(|error| error.message));
                return None;
            }
            waiter => {
                let tag = match waiter {
                    Some(Waiter::Node(tag)) => tag,
                    _ => Value::Null,
                };
                match outcome {
                    Ok(result) => json!({ "kind": "response", "tag": tag, "result": result }),
                    Err(error) => json!({
                        "kind": "response",
                        "tag": tag,
                        "errorCode": error.code,
                        "errorMessage": error.message,
                        "errorData": error.data,
                    }),
                }
            }
        },
        Event::Closed { reason } => {
            routes.close(&reason);
            json!({ "kind": "closed", "reason": reason })
        }
    })
}

impl CopilotTurns {
    /// Turns that can be written to `chats` (`writesTurn`).
    pub fn writing_to(chats: Option<ChatDatabase>) -> Self {
        Self { chats, ..Self::default() }
    }

    /// Serve the operations on `registry`.
    pub fn register(&self, registry: &mut Registry) {
        self.register_run(registry);
        let turns = self.clone();
        registry.register_stream(AREA, "open", move |body| {
            let turns = turns.clone();
            async move { turns.open(body).await }
        });
        let turns = self.clone();
        registry.register(AREA, "request", move |body| {
            let turns = turns.clone();
            async move {
                let tag = body.get("tag").cloned().filter(|tag| !tag.is_null());
                let tag = tag.ok_or_else(|| invalid("`tag` is required"))?;
                let method = text_field(&body, "method")?;
                let params = params(&body)?;
                let Some(conn) = turns.conn(text_field(&body, "conn")?) else {
                    return Ok(json!({ "error": DISPOSED_REASON }));
                };
                // The tag is in place before the CLI can answer.
                let mut waiters = lock(&conn.routes.waiters);
                Ok(match conn.connection.request(method, params) {
                    Ok(id) => {
                        waiters.insert(id, Waiter::Node(tag));
                        json!({})
                    }
                    Err(error) => json!({ "error": error.to_string() }),
                })
            }
        });
        let turns = self.clone();
        registry.register(AREA, "notify", move |body| {
            let turns = turns.clone();
            async move {
                let method = text_field(&body, "method")?;
                let params = params(&body)?;
                if let Some(conn) = turns.conn(text_field(&body, "conn")?) {
                    if let Err(error) = conn.connection.notify(method, params) {
                        return Ok(json!({ "error": error.to_string() }));
                    }
                }
                Ok(json!({}))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "respond", move |body| {
            let turns = turns.clone();
            async move {
                let id = text_field(&body, "requestId")?;
                let result =
                    body["result"].as_str().ok_or_else(|| invalid("`result` must be JSON text"))?;
                if let Some(conn) = turns.conn(text_field(&body, "conn")?) {
                    if let Err(error) = conn.connection.respond(id, result) {
                        return Ok(json!({ "error": error.to_string() }));
                    }
                }
                Ok(json!({}))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "respondError", move |body| {
            let turns = turns.clone();
            async move {
                let id = text_field(&body, "requestId")?;
                let code =
                    body["code"].as_f64().ok_or_else(|| invalid("`code` must be a number"))?;
                let message = body["message"].as_str().unwrap_or_default();
                if let Some(conn) = turns.conn(text_field(&body, "conn")?) {
                    conn.connection.respond_error(id, code, message);
                }
                Ok(json!({}))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "endInput", move |body| {
            let turns = turns.clone();
            async move {
                if let Some(conn) = turns.conn(text_field(&body, "conn")?) {
                    conn.connection.end_input();
                }
                Ok(json!({}))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "dispose", move |body| {
            let turns = turns.clone();
            async move {
                let removed = turns.remove(text_field(&body, "conn")?);
                if let Some(conn) = removed {
                    conn.dispose().await;
                }
                Ok(json!({}))
            }
        });
    }

    fn register_run(&self, registry: &mut Registry) {
        let turns = self.clone();
        registry.register_stream(AREA, "run", move |body| {
            let turns = turns.clone();
            async move { turns.run(&body) }
        });
        let turns = self.clone();
        registry.register(AREA, "answer", move |body| {
            let turns = turns.clone();
            async move {
                let id = body["id"].as_u64().ok_or_else(|| invalid("`id` is required"))?;
                if let Some(run) = turns.live_run(&body)? {
                    let answer = match body["error"].as_str() {
                        Some(error) => Err(error.to_owned()),
                        None => Ok(json_text(&body, "result")?),
                    };
                    run.answer(id, answer);
                }
                Ok(json!({}))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "steer", move |body| {
            let turns = turns.clone();
            async move {
                let message = json_text(&body, "message")?;
                Ok(json!({ "steered": match turns.live_run(&body)? {
                    Some(run) => run.steer(&message).await,
                    None => false,
                } }))
            }
        });
        for (op, hard) in [("abort", false), ("detach", true)] {
            let turns = self.clone();
            registry.register(AREA, op, move |body| {
                let turns = turns.clone();
                async move {
                    let Some(run) = turns.live_run(&body)? else { return Ok(json!({})) };
                    let ended = if hard { run.hard_abort().await } else { run.soft_abort().await };
                    Ok(ended.map_or_else(|error| json!({ "error": error }), |()| json!({})))
                }
            });
        }
        let turns = self.clone();
        registry.register(AREA, "cancel", move |body| {
            let turns = turns.clone();
            async move {
                if let Some(run) = turns.live_run(&body)? {
                    run.cancel();
                }
                Ok(json!({}))
            }
        });
    }

    fn live_run(&self, body: &Value) -> Result<Option<Arc<Run>>, ChannelError> {
        Ok(lock(&self.runs).get(text_field(body, "run")?).cloned())
    }

    /// Where a `writesTurn` run writes its reply; refused before anything
    /// runs when this process cannot write it.
    fn writes(&self, body: &Value) -> Result<Option<Writes>, ChannelError> {
        if !body["writesTurn"].as_bool().unwrap_or(false) {
            return Ok(None);
        }
        let process = text_field(body, "processId")?;
        let refused = |why: &str| {
            let message = format!("coc-server cannot write this turn ({SWITCH}): {why}");
            ChannelError::new(ErrorCode::Unavailable, message)
        };
        let chats =
            self.chats.as_ref().ok_or_else(|| refused("it does not own the chat database"))?;
        let database =
            TurnWrites::database(chats).map_err(|_| refused("the chat database is not open"))?;
        Ok(Some(Writes { live: chats.live_turns().begin(process), database }))
    }

    fn run(&self, body: &Value) -> Result<mpsc::Receiver<Value>, ChannelError> {
        let id = text_field(body, "run")?.to_owned();
        let request = json_text(body, "request")?;
        let Some(conn) = self.conn(text_field(body, "conn")?) else {
            return Err(ChannelError::new(ErrorCode::Unavailable, DISPOSED_REASON));
        };
        let writes = self.writes(body)?;
        let (lines, run_lines) = mpsc::unbounded_channel();
        let (out, answer) = mpsc::channel(LINE_QUEUE);
        // Said first: from here on the other operations find the run.
        let _ = lines.send(vec![json!({ "kind": "started" })]);
        let run = Run::new(&conn, self.shared.clone(), request, lines, writes);
        lock(&self.runs).insert(id.clone(), Arc::clone(&run));
        let turns = self.clone();
        let driven = Arc::clone(&run);
        tokio::spawn(async move {
            driven.drive().await;
            lock(&turns.runs).remove(&id);
        });
        tokio::spawn(async move {
            if forward(run_lines, &out).await {
                run.cancel();
            }
        });
        Ok(answer)
    }

    /// How many CLI connections are open (tests).
    pub fn connection_count(&self) -> usize {
        lock(&self.conns).len()
    }

    fn conn(&self, id: &str) -> Option<Arc<Conn>> {
        lock(&self.conns).get(id).cloned()
    }

    fn remove(&self, id: &str) -> Option<Arc<Conn>> {
        lock(&self.conns).remove(id)
    }

    async fn open(&self, body: Value) -> Result<mpsc::Receiver<Value>, ChannelError> {
        let id = text_field(&body, "conn")?.to_owned();
        let options = spawn_options(&body)?;
        if self.conn(&id).is_some() {
            return Err(invalid(format!("connection `{id}` is already open")));
        }
        let (out, lines) = mpsc::channel(LINE_QUEUE);
        let (events_tx, events) = mpsc::unbounded_channel();
        let started = Conn::start(options, None, move |lines| {
            let _ = events_tx.send(lines);
        });
        let conn = match started.await {
            Ok(conn) => conn,
            Err(message) => {
                let _ = out.send(json!({ "kind": "failed", "message": message })).await;
                return Ok(lines);
            }
        };
        let pid = conn.pid();
        lock(&self.conns).insert(id.clone(), Arc::clone(&conn));
        drop(conn);
        let _ = out.send(json!({ "kind": "started", "pid": pid })).await;
        let turns = self.clone();
        tokio::spawn(async move {
            let gone = forward(events, &out).await;
            // Closed, disposed or Node gone: either way this connection ends.
            if let Some(conn) = turns.remove(&id) {
                if gone {
                    conn.dispose().await;
                } else {
                    let _ = tokio::task::spawn_blocking(move || drop(conn)).await;
                }
            }
        });
        Ok(lines)
    }
}

/// Send the lines of a connection or a run to Node until the last one
/// (`false`) or until Node went away (`true`).
async fn forward(
    mut events: mpsc::UnboundedReceiver<Vec<Value>>,
    out: &mpsc::Sender<Value>,
) -> bool {
    let mut heartbeat =
        tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
    loop {
        tokio::select! {
            batch = events.recv() => {
                // No more events: the connection was disposed or closed.
                let Some(batch) = batch else { return false };
                for line in batch {
                    let last = line["kind"] == "closed" || line["kind"] == "done";
                    if out.send(line).await.is_err() {
                        return true;
                    }
                    if last {
                        return false;
                    }
                }
            }
            _ = out.closed() => return true,
            _ = heartbeat.tick() => {
                if out.send(json!({ "kind": "ping" })).await.is_err() {
                    return true;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    #[test]
    fn an_answer_never_overtakes_the_events_before_it() {
        let routes = Routes::default();
        let (tx, answer) = oneshot::channel();
        let answer = RefCell::new(answer);
        lock(&routes.waiters).insert(1, Waiter::Run(tx));
        let event =
            |method: &str| Event::Notification { method: method.into(), params: "{}".into() };
        let batch = vec![
            event("before"),
            Event::Response { id: 1, outcome: Ok("{}".into()) },
            event("after"),
        ];
        let heard = RefCell::new(Vec::new());
        hand_on(batch, &routes, &|lines: Vec<Value>| {
            let answered = answer.borrow_mut().try_recv().is_ok();
            assert_eq!(answered, !heard.borrow().is_empty());
            heard.borrow_mut().extend(lines.iter().map(|line| line["method"].clone()));
        });
        assert_eq!(heard.into_inner(), ["before", "after"]);
    }
}
