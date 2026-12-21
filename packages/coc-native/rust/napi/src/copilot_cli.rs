//! N-API binding for the Copilot CLI connection
//! (`coc_native_core::copilot::connection`): `copilot --headless
//! --no-auto-update --stdio` as a child process with `Content-Length` framed
//! JSON-RPC. What the messages mean stays with the caller.

use std::collections::HashMap;

use coc_native_core::copilot::{
    CopilotCallError, CopilotConnection, CopilotEvent, CopilotSpawnOptions, HEADLESS_ARGS,
};
use coc_native_core::jsonrpc_stdio::Event;
use napi::bindgen_prelude::Function;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;

const EVENT_QUEUE: usize = 1024;

/// How to start the CLI. `args` come before `--headless --no-auto-update
/// --stdio`; `env` is the whole environment (omitted: this process's).
#[napi(object)]
pub struct CopilotCliLaunch {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
}

/// One thing the CLI did, in order. `kind` names it:
/// - `notification`: `method`, `params` (JSON text).
/// - `request`: `requestId` (the JSON text to answer with), `method`,
///   `params`; answer with `respond` or `respondError`.
/// - `response`: `id` (from `request`), then `result` (JSON text) or
///   `errorCode`, `errorMessage`, `errorData?` (JSON text).
/// - `closed`: `reason`; it comes last, once, and fails every request still
///   waiting.
#[napi(object)]
#[derive(Default)]
pub struct CopilotCliEvent {
    #[napi(ts_type = "'notification' | 'request' | 'response' | 'closed'")]
    pub kind: String,
    pub method: Option<String>,
    pub params: Option<String>,
    pub request_id: Option<String>,
    pub id: Option<u32>,
    pub result: Option<String>,
    pub error_code: Option<f64>,
    pub error_message: Option<String>,
    pub error_data: Option<String>,
    pub reason: Option<String>,
}

fn event(kind: &str) -> CopilotCliEvent {
    CopilotCliEvent { kind: kind.into(), ..CopilotCliEvent::default() }
}

impl From<CopilotEvent> for CopilotCliEvent {
    fn from(value: CopilotEvent) -> Self {
        match value {
            Event::Notification { method, params } => CopilotCliEvent {
                method: Some(method),
                params: Some(params),
                ..event("notification")
            },
            Event::Request { id, method, params } => CopilotCliEvent {
                request_id: Some(id),
                method: Some(method),
                params: Some(params),
                ..event("request")
            },
            Event::Response { id, outcome: Ok(result) } => {
                CopilotCliEvent { id: Some(id), result: Some(result), ..event("response") }
            }
            Event::Response { id, outcome: Err(error) } => CopilotCliEvent {
                id: Some(id),
                error_code: Some(error.code),
                error_message: Some(error.message),
                error_data: error.data,
                ..event("response")
            },
            Event::Closed { reason } => CopilotCliEvent { reason: Some(reason), ..event("closed") },
        }
    }
}

fn call_error(error: CopilotCallError) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}

/// A live CLI child. Dropping it (or `dispose`) kills the whole process tree.
#[napi]
pub struct NativeCopilotCli {
    connection: CopilotConnection,
}

#[napi]
impl NativeCopilotCli {
    /// Start the CLI. Events arrive in batches through `onEvents`, which is
    /// held until `closed`. Throws when the program can't start.
    #[napi(constructor)]
    pub fn new(
        launch: CopilotCliLaunch,
        on_events: Function<'_, Vec<CopilotCliEvent>, ()>,
    ) -> Result<Self> {
        let deliver = on_events
            .build_threadsafe_function::<Vec<CopilotCliEvent>>()
            .callee_handled::<false>()
            .max_queue_size::<EVENT_QUEUE>()
            .build()?;
        let mut args = launch.args;
        args.extend(HEADLESS_ARGS.iter().map(|a| a.to_string()));
        let options = CopilotSpawnOptions {
            command: launch.command,
            args,
            cwd: launch.cwd,
            env: launch.env.map(|env| env.into_iter().collect()),
        };
        let connection = CopilotConnection::spawn(&options, move |batch| {
            let batch = batch.into_iter().map(CopilotCliEvent::from).collect();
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

    /// Send a request (`params` as JSON text); its `response` event carries
    /// the returned id. Throws when closed or `params` isn't JSON.
    #[napi]
    pub fn request(&self, method: String, params: Option<String>) -> Result<u32> {
        self.connection.request(&method, params.as_deref()).map_err(call_error)
    }

    /// Send a notification.
    #[napi]
    pub fn notify(&self, method: String, params: Option<String>) -> Result<()> {
        self.connection.notify(&method, params.as_deref()).map_err(call_error)
    }

    /// Answer a CLI `request` with `result` (JSON text).
    #[napi]
    pub fn respond(&self, request_id: String, result: String) -> Result<()> {
        self.connection.respond(&request_id, &result).map_err(call_error)
    }

    /// Answer a CLI `request` with an error.
    #[napi]
    pub fn respond_error(&self, request_id: String, code: f64, message: String) {
        self.connection.respond_error(&request_id, code, &message);
    }

    /// Close the CLI's stdin (EOF) so it can exit on its own; its exit
    /// arrives as the `closed` event. Requests sent afterwards never reach it.
    #[napi]
    pub fn end_input(&self) {
        self.connection.end_input();
    }

    /// Kill the CLI now. No event follows: the connection is closed with
    /// `Copilot CLI connection closed` and requests still waiting are the
    /// caller's to fail.
    #[napi]
    pub fn dispose(&self) {
        self.connection.dispose();
    }
}
