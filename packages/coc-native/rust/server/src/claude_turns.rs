//! Claude chat turns run here for the Node server (`COC_TURN_OWNER_CLAUDE=server`,
//! `coc_base::turn_owner`).
//!
//! Node's Claude service (coc's `agents/claude-sdk-service.ts`) still decides
//! everything about a turn: the prompt and its messages, the CLI's flags and
//! environment (model, permissions, MCP servers with the tool bridge's URL,
//! plugins, resume and fork options), the permission and hook callbacks, the
//! live session of a pinned chat, the idle watchdog and the background-task
//! timers, Stop's process-tree kill (by the pid sent here), `ToolCall` records,
//! logging and what happens with the result. With the switch on, what Node's
//! `claude-cli/query.ts` and the addon did in Node runs here instead, on the
//! same core code: the Claude Code CLI process and its stream-json protocol
//! ([`ClaudeConnection`]), the Agent SDK's end-of-run rule ([`ClaudeRun`],
//! with its busy-session ceiling and the input that stays open until the run
//! ends), and the translation of each frame into the turn's actions
//! ([`ClaudeTurn`]). Node's side is coc-native's `src/claude-remote-query.ts`.
//! Every input is a plain field, never a queue task.
//!
//! Operations, on the internal channel as `store/claude_turns/<op>`:
//!
//! - `open` (streamed) `{query, launch: {command, args, cwd?, env?},
//!   initialize, bidirectional, translate}` starts the CLI (`args` before the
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
//!   unless Node was closing it). With `translate`, frames belong to a turn
//!   (`turn`): each frame line also carries `turn`, the actions of its two
//!   halves (`first`, `second`, as the addon's `ClaudeTurnOutput`) and the
//!   turn's state after each (`states`); frames that come while no turn is
//!   current (before the first, or after a live turn settled) wait, with a
//!   `closed` behind them, for the next `turn`, as they waited in Node's
//!   queue for the next turn to read them.
//! - `input` `{query, message}`: write a user message (JSON text) → `false`
//!   once the query is closing.
//! - `endInput` `{query}`: the caller's input ended; the CLI's stdin closes
//!   once the run ends (at once without callbacks or messages).
//! - `control` `{query, subtype}` → `{"response"}` or `{"error"}`: a control
//!   request to the CLI (`get_context_usage`, `interrupt`).
//! - `respond` `{query, requestId, result?|error?}`: answer a `request` line.
//! - `close` `{query}`: close stdin, give the CLI [`CLOSE_GRACE`] to exit,
//!   then kill its tree. `kill` `{query}`: kill it now (an abort).
//! - `turn` `{query, turn, promptUuid, sessionId, live}`: a new turn, current
//!   from now on.
//! - `turnOp` `{turn, op, context?}` → `{"outputs","state"}`: `steerPushed`,
//!   `postDrainFired`, `stopBackgroundTasks` (`outputs` null when nothing to
//!   stop), `addContextUsage` (`context`, JSON text), `teardown` (the turn is
//!   over and forgotten).
//!
//! A turn's state is `{seq, activeToolCount, backgroundTaskCount,
//! startedToolCount, steerAllowed, accepted, userMessageEventId, sessionId,
//! tokenUsage}`; `seq` orders snapshots. Its reply is the text of the `chunk`
//! actions Node ran, so it is not repeated here.
//!
//! Lifetimes: a query lives until its CLI exits, Node closes or kills it, or
//! Node's `open` stream goes away (the heartbeat notices on a quiet query),
//! which kills the CLI's tree. All of them stop with this process, which
//! stops with Node. No session is cached here and nothing is resent.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use coc_native_core::claude::connection::DISPOSED_REASON;
use coc_native_core::claude::{
    Ceiling, ClaudeConnection, ClaudeEvent, ClaudeRun, ClaudeSpawnOptions, ClaudeTurn,
    ClaudeTurnAction, STREAM_JSON_ARGS,
};
use coc_native_core::jsonrpc_stdio::Event;
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};

use crate::internal::{ChannelError, ErrorCode, Registry};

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
const LINE_QUEUE: usize = 1024;

fn invalid(message: impl Into<String>) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn text_field<'a>(body: &'a Value, key: &str) -> Result<&'a str, ChannelError> {
    body[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid(format!("`{key}` is required")))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn launch(body: &Value) -> Result<ClaudeSpawnOptions, ChannelError> {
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

/// The addon's `ClaudeTurnOutput` for each action.
fn outputs(actions: &[ClaudeTurnAction]) -> Value {
    Value::Array(
        actions
            .iter()
            .map(|action| match action {
                ClaudeTurnAction::Chunk(text) => json!({ "kind": "chunk", "text": text }),
                ClaudeTurnAction::SessionId(id) => json!({ "kind": "sessionId", "text": id }),
                ClaudeTurnAction::Inventory(Some(frame)) => {
                    json!({ "kind": "inventory", "json": frame })
                }
                ClaudeTurnAction::Inventory(None) => json!({ "kind": "inventory" }),
                ClaudeTurnAction::Tool { event, args } => {
                    json!({ "kind": "tool", "json": event, "args": args })
                }
                ClaudeTurnAction::BackgroundTasks(summary) => {
                    json!({ "kind": "backgroundTasks", "json": summary })
                }
                ClaudeTurnAction::RetireLive => json!({ "kind": "retireLive" }),
                ClaudeTurnAction::ArmDrainCap => json!({ "kind": "armDrainCap" }),
                ClaudeTurnAction::ArmPostDrain => json!({ "kind": "armPostDrain" }),
                ClaudeTurnAction::Settle => json!({ "kind": "settle" }),
                ClaudeTurnAction::Fail(error) => json!({ "kind": "fail", "text": error }),
                ClaudeTurnAction::Compaction(event) => {
                    json!({ "kind": "compaction", "json": event })
                }
                ClaudeTurnAction::RateLimit(info) => json!({ "kind": "rateLimit", "json": info }),
                ClaudeTurnAction::PermissionDenied(frame) => {
                    json!({ "kind": "permissionDenied", "json": frame })
                }
            })
            .collect(),
    )
}

/// One turn and what Node's live-session rule needs to know about it.
struct TurnSlot {
    turn: ClaudeTurn,
    live: bool,
    retired: bool,
    seq: u64,
}

impl TurnSlot {
    fn state(&mut self) -> Value {
        self.seq += 1;
        let turn = &self.turn;
        json!({
            "seq": self.seq,
            "activeToolCount": turn.active_tool_count(),
            "backgroundTaskCount": turn.background_task_count(),
            "startedToolCount": turn.started_tool_count(),
            "steerAllowed": turn.steer_allowed(),
            "accepted": turn.accepted(),
            "userMessageEventId": turn.user_message_event_id(),
            "sessionId": turn.session_id(),
            "tokenUsage": turn.token_usage().map(|usage| usage.stringify()),
        })
    }

    fn saw(&mut self, actions: &[ClaudeTurnAction]) {
        if actions.contains(&ClaudeTurnAction::RetireLive) {
            self.retired = true;
        }
    }
}

type Turns = Arc<Mutex<HashMap<String, TurnSlot>>>;

/// A line that waits for a turn.
enum Held {
    Frame(String),
    Closed(Value),
}

/// One query's state.
struct QueryState {
    run: ClaudeRun,
    bidirectional: bool,
    translate: bool,
    closing: bool,
    closed: bool,
    inputs: usize,
    /// Bumped to clear (or re-arm) the busy-session ceiling.
    ceiling: u64,
    /// The lines to Node; `None` once the `closed` line went out.
    out: Option<mpsc::UnboundedSender<Value>>,
    waiting: HashMap<u32, oneshot::Sender<Result<String, String>>>,
    current: Option<String>,
    held: VecDeque<Held>,
}

/// One CLI process and its run.
struct Query {
    connection: ClaudeConnection,
    state: Mutex<QueryState>,
    /// Bumped whenever the run may have ended (or the query closes).
    run_changed: watch::Sender<u64>,
    /// Bumped once the CLI exited.
    exited: watch::Sender<bool>,
    turns: Turns,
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

    /// A frame the caller gets: straight out, translated by the current
    /// turn, or held for the next one.
    fn frame(&self, state: &mut QueryState, line: String) {
        if !state.translate {
            Self::send(state, json!({ "kind": "frame", "line": line }));
            return;
        }
        if state.current.is_none() || !state.held.is_empty() {
            state.held.push_back(Held::Frame(line));
            return;
        }
        self.translate(state, line);
    }

    fn translate(&self, state: &mut QueryState, line: String) {
        let Some(id) = state.current.clone() else {
            state.held.push_back(Held::Frame(line));
            return;
        };
        let mut turns = lock(&self.turns);
        let Some(slot) = turns.get_mut(&id) else {
            // Node tore the turn down: nothing reads its frames any more.
            state.current = None;
            drop(turns);
            state.held.push_back(Held::Frame(line));
            return;
        };
        let frame = Json::parse(&line).unwrap_or(Json::Null);
        let first = slot.turn.push(frame);
        slot.saw(&first);
        let state_first = slot.state();
        let second = slot.turn.process();
        slot.saw(&second);
        let state_second = slot.state();
        let settled =
            first.contains(&ClaudeTurnAction::Settle) || second.contains(&ClaudeTurnAction::Settle);
        // A live turn that settled stops reading: what follows is the next turn's.
        if settled && slot.live && !slot.retired {
            state.current = None;
        }
        drop(turns);
        Self::send(
            state,
            json!({
                "kind": "frame",
                "line": line,
                "turn": id,
                "first": outputs(&first),
                "second": outputs(&second),
                "states": [state_first, state_second],
            }),
        );
    }

    /// Lines that waited, while a turn is current.
    fn release(&self, state: &mut QueryState) {
        while state.current.is_some() {
            match state.held.pop_front() {
                Some(Held::Frame(line)) => self.translate(state, line),
                Some(Held::Closed(line)) => {
                    Self::send(state, line);
                    state.out = None;
                }
                None => return,
            }
        }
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
                    self.frame(&mut state, line);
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
                if let Some(waiter) = lock(&self.state).waiting.remove(&id) {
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
        for (_, waiter) in state.waiting.drain() {
            let _ = waiter.send(Err(reason.clone()));
        }
        let line = json!({
            "kind": "closed",
            "reason": reason,
            "exitError": state.run.exit_error(&reason),
        });
        if state.translate && (state.current.is_none() || !state.held.is_empty()) {
            state.held.push_back(Held::Closed(line));
        } else {
            Self::send(&state, line);
            state.out = None;
        }
        drop(state);
        self.exited.send_replace(true);
        self.bump_run();
    }

    /// Kill the CLI's tree now.
    fn dispose(&self) {
        {
            let mut state = lock(&self.state);
            state.closing = true;
            state.ceiling += 1;
        }
        self.connection.dispose();
        let reason = self.connection.closed_reason().unwrap_or_else(|| DISPOSED_REASON.to_owned());
        self.closed(reason);
    }
}

/// The Claude queries and turns this process runs for Node.
#[derive(Clone, Default)]
pub struct ClaudeTurns {
    queries: Arc<Mutex<HashMap<String, Arc<Query>>>>,
    turns: Turns,
}

impl ClaudeTurns {
    /// Serve the operations on `registry`.
    pub fn register(&self, registry: &mut Registry) {
        let turns = self.clone();
        registry.register_stream(AREA, "open", move |body| {
            let turns = turns.clone();
            async move { turns.open(body).await }
        });
        self.op(registry, "input", |turns, body| async move {
            let query = turns.query(&body)?;
            let message = text_field(&body, "message")?;
            let mut state = lock(&query.state);
            if state.closing || state.closed {
                return Ok(Value::Bool(false));
            }
            state.inputs += 1;
            state.run.input();
            state.ceiling += 1;
            query
                .connection
                .notify("", Some(message))
                .map_err(|error| invalid(error.to_string()))?;
            drop(state);
            query.bump_run();
            Ok(Value::Bool(true))
        });
        self.op(registry, "endInput", |turns, body| async move {
            let query = turns.query(&body)?;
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
            Ok(Value::Null)
        });
        self.op(registry, "control", |turns, body| async move {
            let query = turns.query(&body)?;
            let subtype = text_field(&body, "subtype")?;
            let (tx, rx) = oneshot::channel();
            {
                let mut state = lock(&query.state);
                match query.connection.request(subtype, None) {
                    Ok(id) => {
                        state.waiting.insert(id, tx);
                    }
                    Err(error) => return Ok(json!({ "error": error.to_string() })),
                }
            }
            Ok(match rx.await {
                Ok(Ok(response)) => json!({
                    "response": serde_json::from_str::<Value>(&response).unwrap_or(json!({}))
                }),
                Ok(Err(message)) => json!({ "error": message }),
                Err(_) => json!({ "error": DISPOSED_REASON }),
            })
        });
        self.op(registry, "respond", |turns, body| async move {
            let query = turns.query(&body)?;
            let id = text_field(&body, "requestId")?;
            match (body["result"].as_str(), body["error"].as_str()) {
                (Some(result), _) => {
                    query.connection.respond(id, result).map_err(|e| invalid(e.to_string()))?
                }
                (None, Some(error)) => query.connection.respond_error(id, 0.0, error),
                (None, None) => return Err(invalid("`result` or `error` is required")),
            }
            Ok(Value::Null)
        });
        self.op(registry, "close", |turns, body| async move {
            let Some(query) = turns.existing(&body)? else { return Ok(Value::Null) };
            {
                let mut state = lock(&query.state);
                if state.closed {
                    return Ok(Value::Null);
                }
                state.closing = true;
                state.ceiling += 1;
            }
            query.bump_run();
            query.connection.end_input();
            let mut exited = query.exited.subscribe();
            let _ = tokio::time::timeout(CLOSE_GRACE, exited.wait_for(|exited| *exited)).await;
            query.dispose();
            Ok(Value::Null)
        });
        self.op(registry, "kill", |turns, body| async move {
            if let Some(query) = turns.existing(&body)? {
                query.dispose();
            }
            Ok(Value::Null)
        });
        self.op(registry, "turn", |turns, body| async move {
            let query = turns.query(&body)?;
            let id = text_field(&body, "turn")?.to_owned();
            let prompt = text_field(&body, "promptUuid")?.to_owned();
            let session = body["sessionId"].as_str().unwrap_or_default().to_owned();
            let live = body["live"].as_bool().unwrap_or(false);
            let mut state = lock(&query.state);
            lock(&turns.turns).insert(
                id.clone(),
                TurnSlot {
                    turn: ClaudeTurn::new(prompt, session, live),
                    live,
                    retired: false,
                    seq: 0,
                },
            );
            state.current = Some(id);
            query.release(&mut state);
            Ok(Value::Null)
        });
        self.op(registry, "turnOp", |turns, body| async move {
            let id = text_field(&body, "turn")?.to_owned();
            let op = text_field(&body, "op")?.to_owned();
            let context = match op.as_str() {
                "addContextUsage" => Some(
                    Json::parse(text_field(&body, "context")?)
                        .ok_or_else(|| invalid("`context` is not JSON"))?,
                ),
                "steerPushed" | "postDrainFired" | "stopBackgroundTasks" | "teardown" => None,
                other => return Err(invalid(format!("unknown turn operation `{other}`"))),
            };
            let mut all = lock(&turns.turns);
            let Some(slot) = all.get_mut(&id) else {
                return Err(ChannelError::new(ErrorCode::NotFound, format!("no turn `{id}`")));
            };
            let actions = match op.as_str() {
                "steerPushed" => Some(slot.turn.steer_pushed()),
                "postDrainFired" => Some(slot.turn.post_drain_fired()),
                "stopBackgroundTasks" => slot.turn.stop_background_tasks(),
                "teardown" => Some(slot.turn.teardown()),
                _ => {
                    slot.turn.add_context_usage(context.as_ref().expect("parsed above"));
                    Some(Vec::new())
                }
            };
            if let Some(actions) = &actions {
                slot.saw(actions);
            }
            let state = slot.state();
            if op == "teardown" {
                all.remove(&id);
            }
            Ok(json!({ "outputs": actions.as_deref().map(outputs), "state": state }))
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

    /// How many queries are open (tests).
    pub fn query_count(&self) -> usize {
        lock(&self.queries).len()
    }

    /// How many turns Node has not torn down (tests).
    pub fn turn_count(&self) -> usize {
        lock(&self.turns).len()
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

    async fn open(&self, body: Value) -> Result<mpsc::Receiver<Value>, ChannelError> {
        let id = text_field(&body, "query")?.to_owned();
        let options = launch(&body)?;
        let initialize = match &body["initialize"] {
            Value::Null => None,
            Value::String(text) => Some(text.clone()),
            _ => return Err(invalid("`initialize` must be JSON text")),
        };
        if initialize.as_deref().is_some_and(|text| serde_json::from_str::<Value>(text).is_err()) {
            return Err(invalid("`initialize` is not JSON"));
        }
        let bidirectional = body["bidirectional"].as_bool().unwrap_or(false);
        let translate = body["translate"].as_bool().unwrap_or(false);
        if lock(&self.queries).contains_key(&id) {
            return Err(invalid(format!("query `{id}` is already open")));
        }

        let (lines_tx, lines) = mpsc::channel(LINE_QUEUE);
        let (out, mut out_rx) = mpsc::unbounded_channel::<Value>();
        let (events_tx, mut events) = mpsc::unbounded_channel::<ClaudeEvent>();
        let spawned = ClaudeConnection::spawn(&options, move |batch| {
            for event in batch {
                let _ = events_tx.send(event);
            }
        });
        let connection = match spawned {
            Ok(connection) => connection,
            Err(message) => {
                let _ = lines_tx.try_send(json!({ "kind": "spawnFailed", "message": message }));
                return Ok(lines);
            }
        };
        let pid = connection.pid();
        let query = Arc::new(Query {
            connection,
            state: Mutex::new(QueryState {
                run: ClaudeRun::new(bidirectional),
                bidirectional,
                translate,
                closing: false,
                closed: false,
                inputs: 0,
                ceiling: 0,
                out: Some(out.clone()),
                waiting: HashMap::new(),
                current: None,
                held: VecDeque::new(),
            }),
            run_changed: watch::channel(0).0,
            exited: watch::channel(false).0,
            turns: Arc::clone(&self.turns),
        });
        lock(&self.queries).insert(id.clone(), Arc::clone(&query));
        let _ = out.send(json!({ "kind": "spawned", "pid": pid }));

        // `initialize` first, as the SDK does.
        let (init_tx, init_rx) = oneshot::channel();
        match query.connection.request("initialize", initialize.as_deref()) {
            Ok(request) => {
                lock(&query.state).waiting.insert(request, init_tx);
                let out = out.clone();
                tokio::spawn(async move {
                    let line = match init_rx.await {
                        Ok(Ok(response)) => json!({
                            "kind": "initialized",
                            "response": serde_json::from_str::<Value>(&response).unwrap_or(json!({})),
                        }),
                        Ok(Err(message)) => {
                            json!({ "kind": "initializeFailed", "message": message })
                        }
                        Err(_) => json!({ "kind": "initializeFailed", "message": DISPOSED_REASON }),
                    };
                    let _ = out.send(line);
                });
            }
            Err(error) => {
                let _ =
                    out.send(json!({ "kind": "initializeFailed", "message": error.to_string() }));
            }
        }
        drop(out);

        // The CLI's events, in order.
        let driver = Arc::clone(&query);
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                driver.on_event(event);
            }
        });

        // Lines to Node, with a heartbeat; a Node that went away kills the CLI.
        let queries = Arc::clone(&self.queries);
        tokio::spawn(async move {
            let mut heartbeat =
                tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
            let gone = loop {
                tokio::select! {
                    line = out_rx.recv() => match line {
                        Some(line) => if lines_tx.send(line).await.is_err() { break true },
                        None => break false,
                    },
                    _ = lines_tx.closed() => break true,
                    _ = heartbeat.tick() => {
                        if lines_tx.send(json!({ "kind": "ping" })).await.is_err() { break true }
                    }
                }
            };
            if gone {
                query.dispose();
            }
            lock(&queries).remove(&id);
        });
        Ok(lines)
    }
}
