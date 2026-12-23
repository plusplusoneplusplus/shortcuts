//! N-API binding for ACP turns (`coc_native_core::acp`): one cold turn on a
//! fresh agent process ([`NativeAcpTurn`]) and the availability probe.

use std::collections::HashMap;
use std::time::Duration;

use coc_native_core::acp::client::{self, TurnError, TurnOutput, TurnSpec};
use coc_native_core::acp::session::{Attachment, PermissionVerdict, ToolBridge};
use coc_native_core::acp::turn::TurnEvent;
use coc_native_core::acp::{AcpSpawnOptions, AcpTurn};
use napi::bindgen_prelude::Function;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;

const OUTPUT_QUEUE: usize = 1024;

/// How to start the agent. `env` is the whole environment; omitted, the
/// agent inherits this process's.
#[napi(object)]
pub struct AcpAgentLaunch {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
}

pub(crate) fn spawn_options(launch: AcpAgentLaunch) -> AcpSpawnOptions {
    AcpSpawnOptions {
        command: launch.command,
        args: launch.args,
        cwd: launch.cwd,
        env: launch.env.map(|env| env.into_iter().collect()),
    }
}

/// A name and a value (headers, environment variables).
#[napi(object)]
pub struct AcpNameValue {
    pub name: String,
    pub value: String,
}

fn pairs(values: Vec<AcpNameValue>) -> Vec<(String, String)> {
    values.into_iter().map(|p| (p.name, p.value)).collect()
}

/// CoC's own tools as an MCP server: the HTTP endpoint and the stdio bridge
/// child; the agent's capabilities pick one.
#[napi(object)]
pub struct AcpToolBridge {
    pub http_url: String,
    pub http_headers: Vec<AcpNameValue>,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<AcpNameValue>,
}

/// One of CoC's MCP servers: its name and config as JSON text.
#[napi(object)]
pub struct AcpMcpServerConfig {
    pub name: String,
    pub config_json: String,
}

/// What a turn needs before its prompt.
#[napi(object)]
pub struct AcpTurnOptions {
    pub agent: AcpAgentLaunch,
    /// The session's working directory.
    pub cwd: String,
    /// The agent session to continue.
    pub session_id: Option<String>,
    /// Fail instead of starting a new session when it can't be continued.
    pub strict_resume: Option<bool>,
    /// The chat's system message, trimmed; omitted or empty for none.
    pub system_text: Option<String>,
    pub mcp_servers: Vec<AcpMcpServerConfig>,
    pub bridge: Option<AcpToolBridge>,
}

/// A file the user attached.
#[napi(object)]
pub struct AcpAttachment {
    pub path: String,
    /// `file` or `directory`.
    #[napi(js_name = "type")]
    pub kind: String,
}

/// One thing a turn did, in order; `ended` or `error` comes last, once.
///
/// - `skippedServer`: `name`, `transport` (an MCP server the agent can't use).
/// - `loadFailed`: `message`; continuing the session failed, a new one follows.
/// - `opened`: `sessionId`; send the prompt.
/// - `activity`: the agent sent an update for this session.
/// - `text`: `text`, `newBlock` (first text after a tool call).
/// - `toolStart`: `toolCallId`, `toolName`, `parameters` (JSON text, absent
///   without an input object).
/// - `toolInput`: `toolCallId`, `parameters`.
/// - `toolProgress`: `toolCallId`, `toolName`, `message`.
/// - `toolCompleted`: `toolCallId`, `toolName`, `result`.
/// - `toolFailed`: `toolCallId`, `toolName`, `message`.
/// - `usage`: `used`, `size`, `cost`, each when the update had it.
/// - `permission`: `ask`, `request` (CoC's permission request as JSON
///   text), `toolCallId`; answer with `answer(ask, ...)`.
/// - `ended`: `stopReason`.
/// - `error`: `message`, or `noLoadSession` for a strict resume on an
///   agent that can't load sessions.
#[napi(object)]
#[derive(Default)]
pub struct AcpTurnOutput {
    pub kind: String,
    pub session_id: Option<String>,
    pub message: Option<String>,
    pub name: Option<String>,
    pub transport: Option<String>,
    pub text: Option<String>,
    pub new_block: Option<bool>,
    pub tool_call_id: Option<String>,
    pub tool_name: Option<String>,
    pub parameters: Option<String>,
    pub result: Option<String>,
    pub used: Option<f64>,
    pub size: Option<f64>,
    pub cost: Option<f64>,
    pub ask: Option<u32>,
    pub request: Option<String>,
    pub stop_reason: Option<String>,
    pub no_load_session: Option<bool>,
}

fn output(kind: &str) -> AcpTurnOutput {
    AcpTurnOutput { kind: kind.into(), ..AcpTurnOutput::default() }
}

fn tool(kind: &str, id: String, name: String) -> AcpTurnOutput {
    AcpTurnOutput { tool_call_id: Some(id), tool_name: Some(name), ..output(kind) }
}

impl From<TurnOutput> for AcpTurnOutput {
    fn from(value: TurnOutput) -> Self {
        match value {
            TurnOutput::SkippedServer(server) => AcpTurnOutput {
                name: Some(server.name),
                transport: Some(server.transport),
                ..output("skippedServer")
            },
            TurnOutput::LoadFailed(message) => {
                AcpTurnOutput { message: Some(message), ..output("loadFailed") }
            }
            TurnOutput::Opened { session_id } => {
                AcpTurnOutput { session_id: Some(session_id), ..output("opened") }
            }
            TurnOutput::Activity => output("activity"),
            TurnOutput::Event(event) => match event {
                TurnEvent::Text { text, new_block } => {
                    AcpTurnOutput { text: Some(text), new_block: Some(new_block), ..output("text") }
                }
                TurnEvent::ToolStart { id, name, parameters } => {
                    AcpTurnOutput { parameters, ..tool("toolStart", id, name) }
                }
                TurnEvent::ToolInput { id, parameters } => AcpTurnOutput {
                    tool_call_id: Some(id),
                    parameters: Some(parameters),
                    ..output("toolInput")
                },
                TurnEvent::ToolProgress { id, name, message } => {
                    AcpTurnOutput { message: Some(message), ..tool("toolProgress", id, name) }
                }
                TurnEvent::ToolCompleted { id, name, result } => {
                    AcpTurnOutput { result: Some(result), ..tool("toolCompleted", id, name) }
                }
                TurnEvent::ToolFailed { id, name, error } => {
                    AcpTurnOutput { message: Some(error), ..tool("toolFailed", id, name) }
                }
                TurnEvent::Usage { used, size, cost } => {
                    AcpTurnOutput { used, size, cost, ..output("usage") }
                }
            },
            TurnOutput::Permission { ask, tool_call_id, request } => AcpTurnOutput {
                ask: Some(u32::try_from(ask).unwrap_or(u32::MAX)),
                tool_call_id,
                request: Some(request),
                ..output("permission")
            },
            TurnOutput::Ended { stop_reason } => AcpTurnOutput { stop_reason, ..output("ended") },
            TurnOutput::Error(TurnError::Failed(message)) => {
                AcpTurnOutput { message: Some(message), ..output("error") }
            }
            TurnOutput::Error(TurnError::NoLoadSession) => {
                AcpTurnOutput { no_load_session: Some(true), ..output("error") }
            }
        }
    }
}

/// One turn on a fresh agent process: started by the constructor, which
/// opens the session; the agent is killed when the turn ends.
#[napi]
pub struct NativeAcpTurn {
    turn: AcpTurn,
}

#[napi]
impl NativeAcpTurn {
    /// Start the agent and open the session. Outputs arrive in batches
    /// through `onOutput`, which is held until the turn's last output.
    #[napi(constructor)]
    pub fn new(
        options: AcpTurnOptions,
        on_output: Function<'_, Vec<AcpTurnOutput>, ()>,
    ) -> Result<Self> {
        let deliver = on_output
            .build_threadsafe_function::<Vec<AcpTurnOutput>>()
            .callee_handled::<false>()
            .max_queue_size::<OUTPUT_QUEUE>()
            .build()?;
        let spec = TurnSpec {
            spawn: spawn_options(options.agent),
            cwd: options.cwd,
            session_id: options.session_id,
            strict_resume: options.strict_resume.unwrap_or(false),
            system_text: options.system_text.unwrap_or_default(),
            mcp_servers: options.mcp_servers.into_iter().map(|s| (s.name, s.config_json)).collect(),
            bridge: options.bridge.map(|b| ToolBridge {
                http_url: b.http_url,
                http_headers: pairs(b.http_headers),
                command: b.command,
                args: b.args,
                env: pairs(b.env),
            }),
        };
        let turn = AcpTurn::start(
            spec,
            Box::new(move |batch| {
                let batch = batch.into_iter().map(AcpTurnOutput::from).collect();
                deliver.call(batch, ThreadsafeFunctionCallMode::Blocking);
            }),
        );
        Ok(Self { turn })
    }

    /// Send the prompt, after `opened`.
    #[napi]
    pub fn prompt(&self, text: String, attachments: Vec<AcpAttachment>) {
        let attachments =
            attachments.into_iter().map(|a| Attachment { path: a.path, kind: a.kind }).collect();
        self.turn.prompt(text, attachments);
    }

    /// Answer permission request `ask`: allowed or rejected, `lasting` for
    /// the session or location; `cancel` answers it cancelled.
    #[napi]
    pub fn answer(&self, ask: u32, approved: bool, lasting: bool, cancel: bool) {
        let verdict = (!cancel).then_some(PermissionVerdict { approved, lasting });
        self.turn.answer(u64::from(ask), verdict);
    }

    /// Ask the agent to stop (`session/cancel`) and kill it 5 s later.
    #[napi]
    pub fn cancel(&self) {
        self.turn.cancel();
    }

    /// Kill the agent now; the turn ends `connection disposed` unless it
    /// already ended.
    #[napi]
    pub fn dispose(&self) {
        self.turn.dispose();
    }
}

/// Start the agent, complete the `initialize` handshake within `timeoutMs`
/// and stop it. Rejects with why the agent can't be used.
#[napi]
pub async fn acp_probe(agent: AcpAgentLaunch, timeout_ms: u32) -> Result<()> {
    let spawn = spawn_options(agent);
    let timeout = Duration::from_millis(u64::from(timeout_ms));
    napi::tokio::task::spawn_blocking(move || client::probe(&spawn, timeout))
        .await
        .map_err(|e| Error::new(Status::GenericFailure, e.to_string()))?
        .map_err(|reason| Error::new(Status::GenericFailure, reason))
}
