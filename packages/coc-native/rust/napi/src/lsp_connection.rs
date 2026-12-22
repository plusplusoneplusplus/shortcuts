//! N-API binding for the language-server connection
//! (`coc_native_core::language_servers::connection`): one language-server
//! process, its LSP framing, request ids, deadlines and cancellation.
//! `src/language-server-connection.ts` wraps it with promises and handlers.

use std::collections::HashMap;

use coc_native_core::child_process::{SIGKILL, SIGTERM};
use coc_native_core::jsonrpc_stdio::CallError;
use coc_native_core::language_servers::connection::{LspClient, LspEvent, LspSpawnOptions};
use napi::bindgen_prelude::Function;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;

const EVENT_QUEUE: usize = 1024;

/// How to start the server. `env` is the whole environment; omitted, the
/// server inherits this process's.
#[napi(object)]
pub struct LanguageServerLaunch {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
    /// Deadline for requests that name none; none when `<= 0`.
    pub request_timeout_ms: f64,
}

/// One thing that happened, in wire order:
///
/// - `notification`: `method`, `params` (JSON text, absent when none).
/// - `request`: `requestId` (JSON text), `method`, `params`; answer with
///   `respond` or `respondError`.
/// - `result`: `id`, `result` (JSON text, absent when none).
/// - `failure`: `id`, `failure` (`server-error` or `timeout`), `message`,
///   `code` and `data` (JSON text, when the server sent them).
/// - `report`: `message`, a framing problem for the log.
/// - `exit`: `how` (`signal SIGTERM`, `exit code 1`); last, once.
#[napi(object)]
#[derive(Default)]
pub struct LanguageServerEvent {
    pub kind: String,
    pub id: Option<u32>,
    pub request_id: Option<String>,
    pub method: Option<String>,
    pub params: Option<String>,
    pub result: Option<String>,
    pub failure: Option<String>,
    pub message: Option<String>,
    pub code: Option<String>,
    pub data: Option<String>,
    pub how: Option<String>,
}

fn event(kind: &str) -> LanguageServerEvent {
    LanguageServerEvent { kind: kind.into(), ..LanguageServerEvent::default() }
}

impl From<LspEvent> for LanguageServerEvent {
    fn from(value: LspEvent) -> Self {
        match value {
            LspEvent::Notification { method, params } => {
                LanguageServerEvent { method: Some(method), params, ..event("notification") }
            }
            LspEvent::Request { id, method, params } => LanguageServerEvent {
                request_id: Some(id),
                method: Some(method),
                params,
                ..event("request")
            },
            LspEvent::Result { id, result } => {
                LanguageServerEvent { id: Some(id), result, ..event("result") }
            }
            LspEvent::Failure { id, failure, error } => LanguageServerEvent {
                id: Some(id),
                failure: Some(failure.into()),
                message: Some(error.message),
                code: error.code,
                data: error.data,
                ..event("failure")
            },
            LspEvent::Report { message } => {
                LanguageServerEvent { message: Some(message), ..event("report") }
            }
            LspEvent::Exit { how } => LanguageServerEvent { how: Some(how), ..event("exit") },
        }
    }
}

fn call_error(error: CallError) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}

/// A running language server. Dropping it kills the process tree.
#[napi]
pub struct NativeLanguageServerConnection {
    client: LspClient,
}

#[napi]
impl NativeLanguageServerConnection {
    /// Start the server. Events arrive in batches through `onEvents`, held
    /// until `exit`. Throws `<code>\n<message>` (Node's spawn error code,
    /// possibly empty, and message) when the program can't start.
    #[napi(constructor)]
    pub fn new(
        launch: LanguageServerLaunch,
        on_events: Function<'_, Vec<LanguageServerEvent>, ()>,
    ) -> Result<Self> {
        let deliver = on_events
            .build_threadsafe_function::<Vec<LanguageServerEvent>>()
            .callee_handled::<false>()
            .max_queue_size::<EVENT_QUEUE>()
            .build()?;
        let options = LspSpawnOptions {
            command: launch.command,
            args: launch.args,
            cwd: launch.cwd,
            env: launch.env.map(|env| env.into_iter().collect()),
        };
        let client = LspClient::spawn(&options, launch.request_timeout_ms, move |batch| {
            let batch = batch.into_iter().map(LanguageServerEvent::from).collect();
            deliver.call(batch, ThreadsafeFunctionCallMode::Blocking);
        })
        .map_err(|failure| {
            Error::new(
                Status::GenericFailure,
                format!("{}\n{}", failure.code.unwrap_or_default(), failure.message),
            )
        })?;
        Ok(Self { client })
    }

    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.client.pid()
    }

    /// Send a request (`params` as JSON text). Returns its id, or 0 when the
    /// connection is closed. `timeoutMs` overrides the default deadline.
    #[napi]
    pub fn request(
        &self,
        method: String,
        params: Option<String>,
        timeout_ms: Option<f64>,
        suspendable: bool,
    ) -> Result<u32> {
        match self.client.request(&method, params.as_deref(), timeout_ms, suspendable) {
            Ok(id) => Ok(id),
            Err(CallError::Closed(_)) => Ok(0),
            Err(error) => Err(call_error(error)),
        }
    }

    /// Send a notification; false once closed.
    #[napi]
    pub fn notify(&self, method: String, params: Option<String>) -> Result<bool> {
        self.client.notify(&method, params.as_deref()).map_err(call_error)
    }

    /// Abandon a pending request; true (and `$/cancelRequest` sent) when it
    /// was still pending.
    #[napi]
    pub fn cancel(&self, id: u32) -> bool {
        self.client.cancel(id)
    }

    /// Answer a server `request` with `result` (JSON text).
    #[napi]
    pub fn respond(&self, request_id: String, result: String) -> Result<()> {
        self.client.respond(&request_id, &result).map_err(call_error)
    }

    /// Answer a server `request` with an error.
    #[napi]
    pub fn respond_error(&self, request_id: String, code: f64, message: String) {
        self.client.respond_error(&request_id, code, &message);
    }

    /// Pause or resume the deadlines of suspendable requests.
    #[napi]
    pub fn set_request_timeouts_suspended(&self, suspended: bool) {
        self.client.set_timeouts_suspended(suspended);
    }

    #[napi(getter)]
    pub fn pending_request_count(&self) -> u32 {
        u32::try_from(self.client.pending_count()).unwrap_or(u32::MAX)
    }

    /// Stop delivering messages; the `exit` event still follows.
    #[napi]
    pub fn close(&self) {
        self.client.close();
    }

    /// Signal the process tree with `SIGTERM`, or `SIGKILL` when `force`.
    #[napi]
    pub fn kill(&self, force: bool) {
        self.client.kill(if force { SIGKILL } else { SIGTERM });
    }

    /// The last 4000 characters of stderr so far.
    #[napi]
    pub fn stderr_tail(&self) -> String {
        self.client.stderr()
    }
}
