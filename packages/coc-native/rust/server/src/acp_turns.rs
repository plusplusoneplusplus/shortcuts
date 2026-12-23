//! ACP (Agent Client Protocol) chat turns, Freehand's, run here for the Node
//! server (`COC_TURN_OWNER_ACP=server`, `coc_base::turn_owner`).
//!
//! Node's ACP service (coc's `agents/acp/acp-sdk-service.ts`) still decides
//! everything about a turn: the prompt, the agent's flags and environment
//! (model, effort), the MCP servers with the tool bridge's URL, the
//! permission callback, the idle and wall-clock timers, `ToolCall` records
//! and what happens with the result. What Freehand tells outside ACP, its
//! model list and usage, is read here too (`freehand.rs`).
//! With the switch on, what the addon did in Node runs here instead, on the
//! same core code ([`AcpTurn`]): the agent process, the handshake, loading or
//! creating the session, the prompt, the translation of updates and the
//! permission answers. Node's side is coc-native's `src/acp-remote-turn.ts`.
//! Every input is a plain field, never a queue task.
//!
//! Operations, on the internal channel as `store/acp_turns/<op>`:
//!
//! - `open` (streamed) `{turn, agent: {command, args, cwd?, env?}, cwd,
//!   sessionId?, strictResume?, systemText?, mcpServers: [{name, configJson}],
//!   bridge?}` (the addon's `AcpTurnOptions`; `env` is the agent's whole
//!   environment) starts the agent and opens the session. Lines:
//!   `{"kind":"started"}` once the other operations may name the turn, then
//!   each output of the turn as the addon's `AcpTurnOutput`, `ended` or
//!   `error` last, once, and `{"kind":"ping"}` every [`HEARTBEAT`].
//! - `prompt` `{turn, text, attachments: [{path, type}]}`, after `opened`.
//! - `answer` `{turn, ask, approved, lasting, cancel}`: answer a `permission`
//!   line.
//! - `cancel` `{turn}`: `session/cancel`, then kill the agent
//!   [`coc_native_core::acp::client::CANCEL_GRACE`] later.
//! - `dispose` `{turn}`: kill the agent now.
//! - `probe` `{agent, timeoutMs}` → `{}` or `{"error": reason}`: whether the
//!   agent starts and completes the handshake.
//!
//! The operations on a turn answer `false` when it is over already, as they
//! do nothing on an ended turn in Node; its last line tells Node how it ended.
//!
//! Lifetimes: a turn lives until its last output, or until Node's `open`
//! stream goes away (the heartbeat notices on a quiet turn), which kills the
//! agent's tree. No session is cached here and nothing is resent.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use coc_native_core::acp::client;
use coc_native_core::acp::session::{Attachment, PermissionVerdict, ToolBridge};
use coc_native_core::acp::turn::TurnEvent;
use coc_native_core::acp::{AcpSpawnOptions, AcpTurn, TurnError, TurnOutput, TurnSpec};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::internal::{ChannelError, ErrorCode, Lines, Registry};

/// The channel area of these operations.
pub const AREA: &str = "acp_turns";
/// How often a running turn's stream gets a `ping` line, so a Node that went
/// away is noticed on a quiet turn.
pub const HEARTBEAT: Duration = Duration::from_secs(10);
/// Output batches, and lines, buffered per turn before the turn waits for
/// Node to read them.
const LINE_QUEUE: usize = 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Launch {
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
}

impl From<Launch> for AcpSpawnOptions {
    fn from(launch: Launch) -> Self {
        AcpSpawnOptions {
            command: launch.command,
            args: launch.args,
            cwd: launch.cwd,
            env: launch.env.map(|env| env.into_iter().collect()),
        }
    }
}

#[derive(Deserialize)]
struct NameValue {
    name: String,
    value: String,
}

fn pairs(values: Vec<NameValue>) -> Vec<(String, String)> {
    values.into_iter().map(|p| (p.name, p.value)).collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bridge {
    http_url: String,
    http_headers: Vec<NameValue>,
    command: String,
    args: Vec<String>,
    env: Vec<NameValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpServer {
    name: String,
    config_json: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Open {
    turn: String,
    agent: Launch,
    cwd: String,
    session_id: Option<String>,
    #[serde(default)]
    strict_resume: bool,
    #[serde(default)]
    system_text: String,
    mcp_servers: Vec<McpServer>,
    bridge: Option<Bridge>,
}

#[derive(Deserialize)]
struct File {
    path: String,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct Prompt {
    turn: String,
    text: String,
    attachments: Vec<File>,
}

#[derive(Deserialize)]
struct Answer {
    turn: String,
    ask: u64,
    approved: bool,
    lasting: bool,
    cancel: bool,
}

#[derive(Deserialize)]
struct Named {
    turn: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Probe {
    agent: Launch,
    timeout_ms: u32,
}

pub(crate) fn read<T: DeserializeOwned>(body: Value) -> Result<T, ChannelError> {
    serde_json::from_value(body)
        .map_err(|error| ChannelError::new(ErrorCode::InvalidArgument, error.to_string()))
}

/// One output as the addon's `AcpTurnOutput`: absent fields are left out.
fn line(output: TurnOutput) -> Value {
    let mut line = match output {
        TurnOutput::SkippedServer(server) => {
            json!({ "kind": "skippedServer", "name": server.name, "transport": server.transport })
        }
        TurnOutput::LoadFailed(message) => json!({ "kind": "loadFailed", "message": message }),
        TurnOutput::Opened { session_id } => json!({ "kind": "opened", "sessionId": session_id }),
        TurnOutput::Activity => json!({ "kind": "activity" }),
        TurnOutput::Event(event) => match event {
            TurnEvent::Text { text, new_block } => {
                json!({ "kind": "text", "text": text, "newBlock": new_block })
            }
            TurnEvent::ToolStart { id, name, parameters } => json!({
                "kind": "toolStart", "toolCallId": id, "toolName": name, "parameters": parameters
            }),
            TurnEvent::ToolInput { id, parameters } => {
                json!({ "kind": "toolInput", "toolCallId": id, "parameters": parameters })
            }
            TurnEvent::ToolProgress { id, name, message } => json!({
                "kind": "toolProgress", "toolCallId": id, "toolName": name, "message": message
            }),
            TurnEvent::ToolCompleted { id, name, result } => json!({
                "kind": "toolCompleted", "toolCallId": id, "toolName": name, "result": result
            }),
            TurnEvent::ToolFailed { id, name, error } => json!({
                "kind": "toolFailed", "toolCallId": id, "toolName": name, "message": error
            }),
            TurnEvent::Usage { used, size, cost } => {
                json!({ "kind": "usage", "used": used, "size": size, "cost": cost })
            }
        },
        TurnOutput::Permission { ask, tool_call_id, request } => json!({
            "kind": "permission", "ask": ask, "toolCallId": tool_call_id, "request": request
        }),
        TurnOutput::Ended { stop_reason } => json!({ "kind": "ended", "stopReason": stop_reason }),
        TurnOutput::Error(TurnError::Failed(message)) => {
            json!({ "kind": "error", "message": message })
        }
        TurnOutput::Error(TurnError::NoLoadSession) => {
            json!({ "kind": "error", "noLoadSession": true })
        }
    };
    if let Value::Object(fields) = &mut line {
        fields.retain(|_, value| !value.is_null());
    }
    line
}

/// The ACP turns this process runs for Node, by Node's turn id. Dropping a
/// turn waits for its thread, so [`AcpTurns::open`] does it off the runtime.
#[derive(Clone, Default)]
pub struct AcpTurns {
    running: Arc<Mutex<HashMap<String, AcpTurn>>>,
}

impl AcpTurns {
    /// Serve the operations on `registry`.
    pub fn register(&self, registry: &mut Registry) {
        let turns = self.clone();
        registry.register_stream(AREA, "open", move |body| {
            let turns = turns.clone();
            async move { turns.open(read(body)?) }
        });
        self.op(registry, "prompt", |body: Prompt| {
            let attachments = body
                .attachments
                .into_iter()
                .map(|file| Attachment { path: file.path, kind: file.kind })
                .collect();
            (body.turn, move |turn: &AcpTurn| turn.prompt(body.text, attachments))
        });
        self.op(registry, "answer", |body: Answer| {
            let verdict = (!body.cancel)
                .then_some(PermissionVerdict { approved: body.approved, lasting: body.lasting });
            (body.turn, move |turn: &AcpTurn| turn.answer(body.ask, verdict))
        });
        self.op(registry, "cancel", |body: Named| (body.turn, AcpTurn::cancel));
        self.op(registry, "dispose", |body: Named| (body.turn, AcpTurn::dispose));
        registry.register(AREA, "probe", |body| async move {
            let Probe { agent, timeout_ms } = read(body)?;
            let spawn = AcpSpawnOptions::from(agent);
            let timeout = Duration::from_millis(u64::from(timeout_ms));
            let outcome = tokio::task::spawn_blocking(move || client::probe(&spawn, timeout))
                .await
                .map_err(|error| ChannelError::new(ErrorCode::Internal, error.to_string()))?;
            Ok(match outcome {
                Ok(()) => json!({}),
                Err(reason) => json!({ "error": reason }),
            })
        });
    }

    /// Serve `op`: `plan` reads the body into the turn it names and what to
    /// do with it. Answers whether that turn is running.
    fn op<T, P, F>(&self, registry: &mut Registry, op: &str, plan: P)
    where
        T: DeserializeOwned,
        P: Fn(T) -> (String, F) + Copy + Send + Sync + 'static,
        F: FnOnce(&AcpTurn),
    {
        let turns = self.clone();
        registry.register(AREA, op, move |body| {
            let turns = turns.clone();
            async move {
                let (id, act) = plan(read(body)?);
                Ok(Value::Bool(turns.lock().get(&id).map(act).is_some()))
            }
        });
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, AcpTurn>> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// How many turns run (tests).
    pub fn count(&self) -> usize {
        self.lock().len()
    }

    fn open(&self, body: Open) -> Result<Lines, ChannelError> {
        let id = body.turn;
        let spec = TurnSpec {
            spawn: body.agent.into(),
            cwd: body.cwd,
            session_id: body.session_id,
            strict_resume: body.strict_resume,
            system_text: body.system_text,
            mcp_servers: body.mcp_servers.into_iter().map(|s| (s.name, s.config_json)).collect(),
            bridge: body.bridge.map(|b| ToolBridge {
                http_url: b.http_url,
                http_headers: pairs(b.http_headers),
                command: b.command,
                args: b.args,
                env: pairs(b.env),
            }),
        };
        let (out, mut outputs) = mpsc::channel::<Vec<TurnOutput>>(LINE_QUEUE);
        {
            let mut running = self.lock();
            if id.is_empty() || running.contains_key(&id) {
                return Err(ChannelError::new(
                    ErrorCode::InvalidArgument,
                    format!("`{id}` is empty or names a running turn"),
                ));
            }
            // The turn's own thread sends, so it may block.
            let sink = Box::new(move |batch| {
                let _ = out.blocking_send(batch);
            });
            running.insert(id.clone(), AcpTurn::start(spec, sink));
        }

        let (lines, answer) = mpsc::channel(LINE_QUEUE);
        let turns = self.clone();
        tokio::spawn(async move {
            // Ends when the turn does (its thread drops the sink), or when
            // Node goes away.
            let _ = forward(&mut outputs, &lines).await;
            let turn = turns.lock().remove(&id);
            // A turn blocked on a full queue must see it close before the join.
            drop(outputs);
            // Dropping kills the agent's tree if it still runs.
            let _ = tokio::task::spawn_blocking(move || drop(turn)).await;
        });
        Ok(answer)
    }
}

/// Send the turn's outputs to Node, with a heartbeat, until the turn is over;
/// fails when Node went away.
async fn forward(
    outputs: &mut mpsc::Receiver<Vec<TurnOutput>>,
    lines: &mpsc::Sender<Value>,
) -> Result<(), mpsc::error::SendError<Value>> {
    lines.send(json!({ "kind": "started" })).await?;
    let mut heartbeat =
        tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
    loop {
        tokio::select! {
            batch = outputs.recv() => {
                let Some(batch) = batch else { return Ok(()) };
                for output in batch {
                    lines.send(line(output)).await?;
                }
            }
            () = lines.closed() => return Err(mpsc::error::SendError(Value::Null)),
            _ = heartbeat.tick() => lines.send(json!({ "kind": "ping" })).await?,
        }
    }
}
