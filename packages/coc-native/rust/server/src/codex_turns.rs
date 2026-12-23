//! Codex chat turns run here for the Node server (`COC_TURN_OWNER_CODEX=server`,
//! `coc_base::turn_owner`).
//!
//! Node's Codex service (coc's `agents/codex-sdk-service.ts`) still decides
//! everything about a turn: the prompt and input, thread options, the tool
//! bridge's `mcp_servers` config, which client (warm, per-turn or shared) runs
//! it, the idle and wall-clock watchdog, the rollout reads, and what happens
//! with the result. With the switch on, the turn itself runs here, on the same
//! core code the addon runs in Node: the `codex app-server` process and its
//! protocol ([`CodexClient`]) and the translation of its events into reply
//! text, tool events, `ToolCall` records and usage ([`ExecTurn`], with file
//! diffs from [`FileDiffTracker`]). Node's side is coc-native's
//! `src/codex-remote-client.ts`. Every input is a plain field, never a queue
//! task, so the Rust queue can make the same calls later.
//!
//! Operations, on the internal channel as `store/codex_turns/<op>`:
//!
//! - `run` (streamed): `{client, idleClose, run, spawn, threadId, options,
//!   inputJson, threadConfig?, skillRoots?, contextWindow?, diffDirectory?}`.
//!   `client` names a [`CodexClient`] here, made on first use (one process,
//!   threads stay loaded: a warm client of Node's warm registry, a per-turn
//!   client, or the shared one, `idleClose` as Node's); `run` names this turn
//!   for `cancel` and `approve`. `threadConfig` (JSON text or `null`) and
//!   `skillRoots`, when present, are set on the client before the turn, as
//!   Node's `setThreadConfig` / `setSkillRoots` calls were. Lines, in order:
//!   `{"kind":"event","activeTools":n}` for each app-server event, then the
//!   turn's outputs as the addon's `CodexExecOutput` (`sessionId`, `inventory`,
//!   `chunk`, `tool`, with `text`); `{"kind":"approval","request":"<json>"}`
//!   when Codex asks to run a command (answer with `approve`); `{"kind":"ping"}`
//!   every [`HEARTBEAT`]; and last, once, `{"kind":"done","response",
//!   "tokenUsage","toolCalls"}` or `{"kind":"error","message"}` with the
//!   message Node's in-process turn would throw (a Codex `turn.failed` /
//!   `error` event, `Request aborted`, the process's exit, a spawn failure).
//!   With `writesTurn: true` and the chat's `processId` (both switches on:
//!   this one and `COC_STORE_OWNER_SQLITE=server`), the turn's reply is also
//!   written here (`turn_writes`): each `chunk` and `tool` output goes into the
//!   chat's live turn, which stores its row and publishes its events, and the
//!   turn ends with the reply's last, empty chunk (a stopped turn fails its
//!   open tool calls instead). A reply that cannot be stored fails the turn.
//! - `cancel` `{run}`: interrupt the turn (`turn/interrupt`, then
//!   [`coc_native_core::codex::client::INTERRUPT_GRACE`]); it ends `Request
//!   aborted`. A client that goes away (its answer stream closes, which the
//!   heartbeat notices on a quiet turn) cancels the turn too.
//! - `approve` `{run, approvalId, allow}`: answer an `approval` line.
//! - `steer` `{client, threadId, inputJson}` → `true` when the running turn
//!   took the input (`turn/steer`).
//! - `connect` `{client, idleClose, spawn}` → `{}` or `{"error": reason}` (the
//!   reason the process did not start, as the addon rejects).
//! - `close` `{client}`: stop that client's process; its running turns end
//!   `Codex app-server closed`.
//!
//! Lifetimes: a client lives until Node closes it, as the addon's did. Node's
//! warm registry bounds the idle life of warm clients; per-turn clients are
//! closed after their turn; `idleClose` clients stop their process whenever
//! no turn runs. All of them stop with this process, which stops with Node.
//! No session is cached here and nothing is resent.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use coc_native_core::codex::client::{CodexClient, ThreadOptions, TurnId, TurnOutput, CLOSED};
use coc_native_core::codex::exec_turn::{ExecAction, ExecTurn};
use coc_native_core::codex::file_diffs::FileDiffTracker;
use coc_native_core::codex::CodexAppServerSpawnOptions;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::turn_writes::{LiveTurn, TurnWrites, SWITCH};

/// The channel area of these operations.
pub const AREA: &str = "codex_turns";
/// How often a running turn's stream gets a `ping` line, so a Node that went
/// away is noticed on a quiet turn.
pub const HEARTBEAT: Duration = Duration::from_secs(10);
/// Lines buffered per turn before the turn waits for Node to read them.
const LINE_QUEUE: usize = 1024;

/// The running turns, by Node's run id: their client, handle there, and
/// whether Node stopped it.
type Runs = Arc<Mutex<HashMap<String, (Arc<CodexClient>, TurnId, Arc<AtomicBool>)>>>;

/// The Codex clients and running turns this process holds for Node.
#[derive(Clone, Default)]
pub struct CodexTurns {
    clients: Arc<Mutex<HashMap<String, Arc<CodexClient>>>>,
    runs: Runs,
    /// The chat database, when this process owns it: turns run with
    /// `writesTurn` are written there.
    chats: Option<ChatDatabase>,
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

fn optional_text(body: &Value, key: &str) -> Option<String> {
    body[key].as_str().map(str::to_owned)
}

fn spawn_options(body: &Value) -> Result<CodexAppServerSpawnOptions, ChannelError> {
    let spawn = &body["spawn"];
    let command = text_field(spawn, "command")?.to_owned();
    let prefix_args = match &spawn["prefixArgs"] {
        Value::Null => Vec::new(),
        Value::Array(args) => args
            .iter()
            .map(|arg| arg.as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| invalid("`spawn.prefixArgs` must be strings"))?,
        _ => return Err(invalid("`spawn.prefixArgs` must be strings")),
    };
    let env = match &spawn["env"] {
        Value::Null => None,
        Value::Object(env) => Some(
            env.iter()
                .map(|(key, value)| value.as_str().map(|value| (key.clone(), value.to_owned())))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| invalid("`spawn.env` values must be strings"))?,
        ),
        _ => return Err(invalid("`spawn.env` must be an object")),
    };
    Ok(CodexAppServerSpawnOptions { command, prefix_args, env })
}

fn thread_options(options: &Value) -> ThreadOptions {
    ThreadOptions {
        model: optional_text(options, "model"),
        working_directory: optional_text(options, "workingDirectory"),
        sandbox_mode: optional_text(options, "sandboxMode"),
        approval_policy: optional_text(options, "approvalPolicy"),
        reasoning_effort: optional_text(options, "modelReasoningEffort"),
        base_instructions: optional_text(options, "baseInstructions"),
        ephemeral: options["ephemeral"].as_bool().unwrap_or(false),
    }
}

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

impl CodexTurns {
    /// Turns that can be written to `chats` (`writesTurn`).
    pub fn writing_to(chats: Option<ChatDatabase>) -> Self {
        Self { chats, ..Self::default() }
    }

    /// Serve the operations on `registry`.
    pub fn register(&self, registry: &mut Registry) {
        let turns = self.clone();
        registry.register_stream(AREA, "run", move |body| {
            let turns = turns.clone();
            async move { turns.run(body).await }
        });
        let turns = self.clone();
        registry.register(AREA, "cancel", move |body| {
            let turns = turns.clone();
            async move {
                if let Some((client, turn, stopped)) = turns.running(text_field(&body, "run")?) {
                    stopped.store(true, Ordering::SeqCst);
                    client.cancel(turn);
                }
                Ok(Value::Null)
            }
        });
        let turns = self.clone();
        registry.register(AREA, "approve", move |body| {
            let turns = turns.clone();
            async move {
                let approval = body["approvalId"]
                    .as_u64()
                    .ok_or_else(|| invalid("`approvalId` must be a number"))?;
                let allow = body["allow"].as_bool().unwrap_or(false);
                if let Some((client, turn, _)) = turns.running(text_field(&body, "run")?) {
                    client.answer_approval(turn, approval, allow);
                }
                Ok(Value::Null)
            }
        });
        let turns = self.clone();
        registry.register(AREA, "steer", move |body| {
            let turns = turns.clone();
            async move {
                let client = turns.existing(text_field(&body, "client")?);
                let thread = text_field(&body, "threadId")?.to_owned();
                let input = text_field(&body, "inputJson")?.to_owned();
                let Some(client) = client else { return Ok(Value::Bool(false)) };
                Ok(Value::Bool(client.steer(thread, input).await.unwrap_or(false)))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "connect", move |body| {
            let turns = turns.clone();
            async move {
                let spawn = spawn_options(&body)?;
                let client = turns.client(&body)?;
                Ok(match client.connect(spawn).await {
                    Ok(Ok(())) => json!({}),
                    Ok(Err(reason)) => json!({ "error": reason }),
                    Err(_) => json!({ "error": coc_native_core::codex::client::CLIENT_CLOSED }),
                })
            }
        });
        let turns = self.clone();
        registry.register(AREA, "close", move |body| {
            let turns = turns.clone();
            async move {
                let id = text_field(&body, "client")?;
                let removed = turns.clients.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
                if let Some(client) = removed {
                    client.close();
                    // Dropping the last handle joins the client's thread.
                    let _ = tokio::task::spawn_blocking(move || drop(client)).await;
                }
                Ok(Value::Null)
            }
        });
    }

    /// How many clients are open (tests).
    pub fn client_count(&self) -> usize {
        self.clients.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    fn existing(&self, id: &str) -> Option<Arc<CodexClient>> {
        self.clients.lock().unwrap_or_else(|e| e.into_inner()).get(id).cloned()
    }

    /// The client `body` names, made on first use.
    fn client(&self, body: &Value) -> Result<Arc<CodexClient>, ChannelError> {
        let id = text_field(body, "client")?;
        let idle_close = body["idleClose"].as_bool().unwrap_or(false);
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        Ok(Arc::clone(
            clients.entry(id.to_owned()).or_insert_with(|| Arc::new(CodexClient::new(idle_close))),
        ))
    }

    fn running(&self, run: &str) -> Option<(Arc<CodexClient>, TurnId, Arc<AtomicBool>)> {
        let runs = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        runs.get(run)
            .map(|(client, turn, stopped)| (Arc::clone(client), *turn, Arc::clone(stopped)))
    }

    /// Where a `writesTurn` run writes its reply; refused before anything
    /// runs when this process cannot write it.
    fn writes(&self, body: &Value) -> Result<Option<Writes>, ChannelError> {
        if !body["writesTurn"].as_bool().unwrap_or(false) {
            return Ok(None);
        }
        let process = text_field(body, "processId")?;
        let refused = |why: &str| {
            ChannelError::new(
                ErrorCode::Unavailable,
                format!("coc-server cannot write this turn ({SWITCH}): {why}"),
            )
        };
        let chats =
            self.chats.as_ref().ok_or_else(|| refused("it does not own the chat database"))?;
        let database =
            TurnWrites::database(chats).map_err(|_| refused("the chat database is not open"))?;
        Ok(Some(Writes { live: chats.live_turns().begin(process), database }))
    }

    async fn run(&self, body: Value) -> Result<mpsc::Receiver<Value>, ChannelError> {
        let run_id = text_field(&body, "run")?.to_owned();
        let spawn = spawn_options(&body)?;
        let input = text_field(&body, "inputJson")?.to_owned();
        let thread_id = optional_text(&body, "threadId").filter(|id| !id.is_empty());
        let options = thread_options(&body["options"]);
        let context_window = body["contextWindow"].as_f64();
        let diff_directory = optional_text(&body, "diffDirectory").filter(|dir| !dir.is_empty());
        let thread_config = match body.get("threadConfig") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(config)) => Some(Some(config.clone())),
            Some(_) => return Err(invalid("`threadConfig` must be JSON text or null")),
        };
        let skill_roots = match body.get("skillRoots") {
            None => None,
            Some(Value::Array(roots)) => Some(
                roots
                    .iter()
                    .map(|root| root.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
                    .ok_or_else(|| invalid("`skillRoots` must be strings"))?,
            ),
            Some(_) => return Err(invalid("`skillRoots` must be strings")),
        };
        if self.running(&run_id).is_some() {
            return Err(invalid(format!("turn `{run_id}` is already running")));
        }
        let writes = self.writes(&body)?;
        let client = self.client(&body)?;

        // The files dirty before the turn, as Node's `fileDiffs.start()`.
        let mut diffs = FileDiffTracker::new(diff_directory.clone());
        if diff_directory.is_some() {
            diffs = tokio::task::spawn_blocking(move || {
                diffs.start();
                diffs
            })
            .await
            .map_err(|error| ChannelError::new(ErrorCode::Internal, error.to_string()))?;
        }

        if let Some(config) = thread_config {
            client.set_thread_config(config);
        }
        if let Some(roots) = skill_roots {
            client.set_skill_roots(roots);
        }
        let (batches_tx, batches) = mpsc::unbounded_channel();
        let sink = Box::new(move |batch: Vec<TurnOutput>| {
            let _ = batches_tx.send(batch);
        });
        let turn = client.run_turn(spawn, thread_id, options, input, sink);
        let stopped = Arc::new(AtomicBool::new(false));
        self.runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(run_id.clone(), (Arc::clone(&client), turn, Arc::clone(&stopped)));

        let (out, lines) = mpsc::channel(LINE_QUEUE);
        let runs = Arc::clone(&self.runs);
        tokio::spawn(async move {
            let exec = ExecTurn::new(context_window);
            let mut run = Run { client, turn, out, exec, diffs, writes };
            run.drive(batches).await;
            if let Some(writes) = &run.writes {
                // coc's `settleStoppedTools`: a stopped turn leaves no call running.
                if stopped.load(Ordering::SeqCst) {
                    writes.live.settle_stopped();
                }
            }
            runs.lock().unwrap_or_else(|e| e.into_inner()).remove(&run_id);
        });
        Ok(lines)
    }
}

/// One running turn and where its lines go.
struct Run {
    client: Arc<CodexClient>,
    turn: TurnId,
    out: mpsc::Sender<Value>,
    exec: ExecTurn,
    diffs: FileDiffTracker,
    writes: Option<Writes>,
}

/// The chat whose reply a run writes, and the database it is stored in.
struct Writes {
    live: Arc<LiveTurn>,
    database: coc_native_core::sqlite::Database,
}

/// Why a turn's stream stopped early.
enum Stop {
    /// Node is gone: the turn was cancelled.
    Gone,
    /// The turn failed with this message (a Codex `turn.failed` or `error`).
    Failed(String),
}

impl Run {
    async fn drive(&mut self, mut batches: mpsc::UnboundedReceiver<Vec<TurnOutput>>) {
        let mut heartbeat =
            tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
        loop {
            tokio::select! {
                batch = batches.recv() => {
                    let Some(batch) = batch else {
                        let _ = self.send(json!({ "kind": "error", "message": CLOSED })).await;
                        return;
                    };
                    for output in batch {
                        match self.output(output).await {
                            Ok(true) => {}
                            Ok(false) => return,
                            Err(Stop::Gone) => {
                                self.client.cancel(self.turn);
                                return;
                            }
                            Err(Stop::Failed(message)) => {
                                // Node's loop threw here, which cancelled the turn.
                                self.client.cancel(self.turn);
                                let _ = self.send(json!({ "kind": "error", "message": message })).await;
                                return;
                            }
                        }
                    }
                }
                _ = self.out.closed() => {
                    self.client.cancel(self.turn);
                    return;
                }
                _ = heartbeat.tick() => {
                    if self.send(json!({ "kind": "ping" })).await.is_err() {
                        self.client.cancel(self.turn);
                        return;
                    }
                }
            }
        }
    }

    /// Reply text into the chat's live turn, its row stored when due.
    async fn write_chunk(&self, text: &str) -> Result<(), Stop> {
        let Some(writes) = &self.writes else { return Ok(()) };
        if writes.live.chunk(text) {
            writes.live.flush(writes.database.clone(), true).await.map_err(Stop::Failed)?;
        }
        Ok(())
    }

    async fn send(&self, line: Value) -> Result<(), Stop> {
        self.out.send(line).await.map_err(|_| Stop::Gone)
    }

    /// One output of the client; `Ok(false)` once the turn ended.
    async fn output(&mut self, output: TurnOutput) -> Result<bool, Stop> {
        match output {
            TurnOutput::Event(text) => {
                let event = Json::parse(&text).unwrap_or(Json::Null);
                let actions = self.exec.push(&event, now_ms());
                let active = self.exec.active_tool_count();
                self.send(json!({ "kind": "event", "activeTools": active })).await?;
                self.apply(actions).await?;
                Ok(true)
            }
            TurnOutput::Approval(request) => {
                self.send(json!({ "kind": "approval", "request": request })).await?;
                Ok(true)
            }
            TurnOutput::Done => {
                let actions = self.exec.finish();
                self.apply(actions).await?;
                // Node's Codex service ends a reply with an empty chunk.
                self.write_chunk("").await?;
                self.send(json!({
                    "kind": "done",
                    "response": self.exec.response(),
                    "tokenUsage": self.exec.token_usage(),
                    "toolCalls": self.exec.tool_calls(),
                }))
                .await?;
                Ok(false)
            }
            TurnOutput::Error(message) => {
                self.send(json!({ "kind": "error", "message": message })).await?;
                Ok(false)
            }
        }
    }

    /// Send the exec actions in order, adding file diffs where one asks.
    async fn apply(&mut self, actions: Vec<ExecAction>) -> Result<(), Stop> {
        let mut queue: VecDeque<ExecAction> = actions.into();
        while let Some(action) = queue.pop_front() {
            let line = match action {
                ExecAction::SessionId(id) => json!({ "kind": "sessionId", "text": id }),
                ExecAction::Inventory => json!({ "kind": "inventory" }),
                ExecAction::Chunk(text) => {
                    self.write_chunk(&text).await?;
                    json!({ "kind": "chunk", "text": text })
                }
                ExecAction::Tool(text) => {
                    if let Some(writes) = &self.writes {
                        // Tool-only replies are stored too, as coc's throttle does.
                        if writes.live.tool(&Js::parse(&text).unwrap_or(Js::Null)) {
                            let stored = writes.live.flush(writes.database.clone(), true).await;
                            stored.map_err(Stop::Failed)?;
                        }
                    }
                    json!({ "kind": "tool", "text": text })
                }
                ExecAction::Fail(message) => return Err(Stop::Failed(message)),
                ExecAction::Enrich(changes) => {
                    let parameters = self.enrich(&changes).await;
                    let more = self.exec.enriched(parameters, now_ms());
                    for (index, action) in more.into_iter().enumerate() {
                        queue.insert(index, action);
                    }
                    continue;
                }
            };
            self.send(line).await?;
        }
        Ok(())
    }

    /// `{changes, diff?}` for a finished file change, as Node built it.
    async fn enrich(&mut self, changes: &str) -> Json {
        let changes = Json::parse(changes).unwrap_or(Json::Arr(Vec::new()));
        let paths: Vec<String> = changes
            .as_array()
            .unwrap_or_default()
            .iter()
            .filter_map(|change| change.get("path").and_then(Json::as_str).map(str::to_owned))
            .collect();
        let mut tracker = std::mem::take(&mut self.diffs);
        let (tracker, diff) = tokio::task::spawn_blocking(move || {
            let diff = tracker.diff(&paths);
            (tracker, diff)
        })
        .await
        .unwrap_or_else(|_| (FileDiffTracker::default(), None));
        self.diffs = tracker;
        let mut fields = vec![("changes".to_owned(), changes)];
        if let Some(diff) = diff {
            fields.push(("diff".to_owned(), Json::Str(diff)));
        }
        Json::Obj(fields)
    }
}
