//! N-API binding for the Claude Code CLI connection
//! (`coc_native_core::claude::connection`): `claude --output-format
//! stream-json --verbose --input-format stream-json` as a child process
//! speaking newline-delimited JSON. What the messages mean stays with the
//! caller.

use std::collections::HashMap;

use coc_native_core::claude::{
    Ceiling, ClaudeCallError, ClaudeConnection, ClaudeEvent, ClaudeRun, ClaudeSpawnOptions,
    STREAM_JSON_ARGS,
};
use coc_native_core::jsonrpc_stdio::Event;
use napi::bindgen_prelude::Function;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;

const EVENT_QUEUE: usize = 1024;

/// How to start the CLI. `args` come before `--output-format stream-json
/// --verbose --input-format stream-json` (the CLI reads its flags in any
/// order); `env` is the whole environment (omitted: this process's).
#[napi(object)]
pub struct ClaudeCliLaunch {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
}

/// One thing the CLI did, in order. `kind` names it:
/// - `message`: `method` (the message `type`: `system`, `assistant`, `user`,
///   `result`, `stream_event`, `control_cancel_request`, …), `params` (the
///   whole line).
/// - `request`: a CLI `control_request`: `requestId` (the JSON text to answer
///   with), `method` (its `subtype`: `can_use_tool`, `hook_callback`,
///   `mcp_message`, …), `params` (the `request` object); answer with
///   `respond` or `respondError`.
/// - `response`: `id` (from `request`), then `result` (the `response`
///   object) or `errorMessage`.
/// - `closed`: `reason`; it comes last, once, and fails every request still
///   waiting.
#[napi(object)]
#[derive(Default)]
pub struct ClaudeCliEvent {
    #[napi(ts_type = "'message' | 'request' | 'response' | 'closed'")]
    pub kind: String,
    pub method: Option<String>,
    pub params: Option<String>,
    pub request_id: Option<String>,
    pub id: Option<u32>,
    pub result: Option<String>,
    pub error_message: Option<String>,
    pub reason: Option<String>,
}

fn event(kind: &str) -> ClaudeCliEvent {
    ClaudeCliEvent { kind: kind.into(), ..ClaudeCliEvent::default() }
}

impl From<ClaudeEvent> for ClaudeCliEvent {
    fn from(value: ClaudeEvent) -> Self {
        match value {
            Event::Notification { method, params } => {
                ClaudeCliEvent { method: Some(method), params: Some(params), ..event("message") }
            }
            Event::Request { id, method, params } => ClaudeCliEvent {
                request_id: Some(id),
                method: Some(method),
                params: Some(params),
                ..event("request")
            },
            Event::Response { id, outcome: Ok(result) } => {
                ClaudeCliEvent { id: Some(id), result: Some(result), ..event("response") }
            }
            Event::Response { id, outcome: Err(message) } => {
                ClaudeCliEvent { id: Some(id), error_message: Some(message), ..event("response") }
            }
            Event::Closed { reason } => ClaudeCliEvent { reason: Some(reason), ..event("closed") },
        }
    }
}

fn call_error(error: ClaudeCallError) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}

/// A live CLI child. Dropping it (or `dispose`) kills the whole process tree.
#[napi]
pub struct NativeClaudeCli {
    connection: ClaudeConnection,
}

#[napi]
impl NativeClaudeCli {
    /// Start the CLI. Events arrive in batches through `onEvents`, which is
    /// held until `closed`. Throws when the program can't start.
    #[napi(constructor)]
    pub fn new(
        launch: ClaudeCliLaunch,
        on_events: Function<'_, Vec<ClaudeCliEvent>, ()>,
    ) -> Result<Self> {
        let deliver = on_events
            .build_threadsafe_function::<Vec<ClaudeCliEvent>>()
            .callee_handled::<false>()
            .max_queue_size::<EVENT_QUEUE>()
            .build()?;
        let mut args = launch.args;
        args.extend(STREAM_JSON_ARGS.iter().map(|a| a.to_string()));
        let options = ClaudeSpawnOptions {
            command: launch.command,
            args,
            cwd: launch.cwd,
            env: launch.env.map(|env| env.into_iter().collect()),
        };
        let connection = ClaudeConnection::spawn(&options, move |batch| {
            let batch = batch.into_iter().map(ClaudeCliEvent::from).collect();
            deliver.call(batch, ThreadsafeFunctionCallMode::Blocking);
        })
        .map_err(|reason| Error::new(Status::GenericFailure, reason))?;
        Ok(Self { connection })
    }

    /// The child's process id.
    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.connection.pid()
    }

    /// Why the connection closed, once it has.
    #[napi(getter)]
    pub fn closed_reason(&self) -> Option<String> {
        self.connection.closed_reason()
    }

    /// Send a `control_request` with `subtype` and the fields of `params`
    /// (a JSON object's text); its `response` event carries the returned id.
    /// Throws when closed or `params` isn't JSON.
    #[napi]
    pub fn request(&self, subtype: String, params: Option<String>) -> Result<u32> {
        self.connection.request(&subtype, params.as_deref()).map_err(call_error)
    }

    /// Write one message (JSON text, a `user` message for one) as a line.
    #[napi]
    pub fn send(&self, message: String) -> Result<()> {
        self.connection.notify("", Some(&message)).map_err(call_error)
    }

    /// Answer a CLI `request` with `result` (a JSON object's text).
    #[napi]
    pub fn respond(&self, request_id: String, result: String) -> Result<()> {
        self.connection.respond(&request_id, &result).map_err(call_error)
    }

    /// Answer a CLI `request` with an error.
    #[napi]
    pub fn respond_error(&self, request_id: String, message: String) {
        self.connection.respond_error(&request_id, 0.0, &message);
    }

    /// Close the CLI's stdin (EOF) so it can finish and exit on its own; its
    /// exit arrives as the `closed` event.
    #[napi]
    pub fn end_input(&self) {
        self.connection.end_input();
    }

    /// Kill the CLI now. No event follows: the connection is closed with
    /// `Claude Code process closed` and requests still waiting are the
    /// caller's to fail.
    #[napi]
    pub fn dispose(&self) {
        self.connection.dispose();
    }
}

/// What a message means for the query's caller.
#[napi(object)]
pub struct ClaudeRunStep {
    /// Whether the caller gets the message.
    pub deliver: bool,
    /// Start (over) or clear the busy-session timer; omitted: leave it.
    #[napi(ts_type = "'arm' | 'clear'")]
    pub ceiling: Option<String>,
}

/// When a query's run ends: a `result` with the session idle
/// (`coc_native_core::claude::run`). The caller runs the one timer.
#[napi]
pub struct NativeClaudeRun {
    run: ClaudeRun,
}

#[napi]
impl NativeClaudeRun {
    /// `bidirectional`: the CLI may call back (permission prompts, hooks).
    #[napi(constructor)]
    pub fn new(bidirectional: bool) -> Self {
        Self { run: ClaudeRun::new(bidirectional) }
    }

    #[napi(getter)]
    pub fn ended(&self) -> bool {
        self.run.ended()
    }

    /// A user message was written; the caller clears the timer.
    #[napi]
    pub fn input(&mut self) {
        self.run.input();
    }

    /// The timer fired.
    #[napi]
    pub fn expire(&mut self) {
        self.run.expire();
    }

    /// One message line the CLI wrote.
    #[napi]
    pub fn message(&mut self, line: String) -> ClaudeRunStep {
        let step = self.run.message(&line);
        ClaudeRunStep {
            deliver: step.deliver,
            ceiling: match step.ceiling {
                Ceiling::Keep => None,
                Ceiling::Arm => Some("arm".into()),
                Ceiling::Clear => Some("clear".into()),
            },
        }
    }

    /// The error the query ends with when the CLI exits for `reason`;
    /// `null` for a clean exit.
    #[napi]
    pub fn exit_error(&self, reason: String) -> Option<String> {
        self.run.exit_error(&reason)
    }
}
