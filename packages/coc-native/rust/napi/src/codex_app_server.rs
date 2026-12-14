//! N-API binding for the Codex app-server wire layer
//! (`coc_native_core::codex`).
//!
//! JSON crosses as text both ways: `params`, `result` and `error.code` are the
//! server's own bytes, and the caller's are `JSON.stringify` output, so key
//! order survives in both directions.

use std::collections::HashMap;

use coc_native_core::codex::{
    CodexAppServerConnection, CodexAppServerEvent, CodexAppServerSpawnOptions,
};
use coc_native_core::jsonrpc_stdio::CallError;
use napi::bindgen_prelude::Function;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;

const EVENT_QUEUE: usize = 1024;

/// How to launch `codex`: `command [...prefixArgs, 'app-server', '--listen',
/// 'stdio://']`. `env` is the whole environment; omitted, the server
/// inherits this process's.
#[napi(object)]
pub struct CodexAppServerConnectionOptions {
    pub command: String,
    pub prefix_args: Vec<String>,
    pub env: Option<HashMap<String, String>>,
}

/// A JSON-RPC error the app-server answered with.
#[napi(object)]
pub struct CodexAppServerWireError {
    /// `error.code` as JSON text, when present (any JSON value).
    pub code: Option<String>,
    /// `String(error.message ?? 'Codex app-server error')`.
    pub message: String,
}

/// One thing the app-server did, in wire order.
///
/// - `notification`: `method`, `params` (JSON text; absent when the server
///   sent none).
/// - `request`: `id` and `method` (both JSON text), `params`; already refused
///   on the wire with `-32601`, reported for logging.
/// - `response`: `requestId` (from `request()`), then `result` (JSON text;
///   absent when the server sent none) or `error`.
/// - `closed`: `reason`; the server exited and every pending request failed.
///   Last and once; never sent after `dispose()`.
#[napi(object)]
pub struct CodexAppServerWireEvent {
    pub kind: String,
    pub method: Option<String>,
    pub params: Option<String>,
    pub id: Option<String>,
    pub request_id: Option<u32>,
    pub result: Option<String>,
    pub error: Option<CodexAppServerWireError>,
    pub reason: Option<String>,
}

impl CodexAppServerWireEvent {
    fn new(kind: &str) -> Self {
        Self {
            kind: kind.into(),
            method: None,
            params: None,
            id: None,
            request_id: None,
            result: None,
            error: None,
            reason: None,
        }
    }
}

impl From<CodexAppServerEvent> for CodexAppServerWireEvent {
    fn from(event: CodexAppServerEvent) -> Self {
        match event {
            CodexAppServerEvent::Notification { method, params } => {
                Self { method: Some(method), params, ..Self::new("notification") }
            }
            CodexAppServerEvent::Request { id, method, params } => {
                Self { id: Some(id), method: Some(method), params, ..Self::new("request") }
            }
            CodexAppServerEvent::Response { id, outcome } => {
                let mut event = Self { request_id: Some(id), ..Self::new("response") };
                match outcome {
                    Ok(result) => event.result = result,
                    Err(error) => {
                        event.error = Some(CodexAppServerWireError {
                            code: error.code,
                            message: error.message,
                        })
                    }
                }
                event
            }
            CodexAppServerEvent::Closed { reason } => {
                Self { reason: Some(reason), ..Self::new("closed") }
            }
        }
    }
}

fn invalid(error: CallError) -> Error {
    Error::new(Status::InvalidArg, error.to_string())
}

/// A `codex app-server --listen stdio://` child speaking JSON-RPC on stdio.
#[napi]
pub struct NativeCodexAppServerConnection {
    connection: CodexAppServerConnection,
}

#[napi]
impl NativeCodexAppServerConnection {
    /// Spawn the app-server. Events arrive in batches (one per stdout read)
    /// through `onEvents`, which is held until the `closed` event or
    /// `dispose()`. Throws Node's spawn message when the program cannot start
    /// (`spawn <command> ENOENT`).
    #[napi(constructor)]
    pub fn new(
        options: CodexAppServerConnectionOptions,
        on_events: Function<'_, Vec<CodexAppServerWireEvent>, ()>,
    ) -> Result<Self> {
        let deliver = on_events
            .build_threadsafe_function::<Vec<CodexAppServerWireEvent>>()
            .callee_handled::<false>()
            .max_queue_size::<EVENT_QUEUE>()
            .build()?;
        let options = CodexAppServerSpawnOptions {
            command: options.command,
            prefix_args: options.prefix_args,
            env: options.env.map(|env| env.into_iter().collect()),
        };
        let connection =
            CodexAppServerConnection::spawn(&options.to_spawn_options(), move |events| {
                let events = events.into_iter().map(CodexAppServerWireEvent::from).collect();
                deliver.call(events, ThreadsafeFunctionCallMode::Blocking);
            })
            .map_err(|reason| Error::new(Status::GenericFailure, reason))?;
        Ok(Self { connection })
    }

    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.connection.pid()
    }

    /// Why the connection closed, once it has (natively; the `closed` event
    /// may still be on its way).
    #[napi(getter)]
    pub fn closed_reason(&self) -> Option<String> {
        self.connection.closed_reason()
    }

    /// Send a request and return its id, whose outcome is a `response` event
    /// (or the `closed` event). `null` when already closed.
    #[napi]
    pub fn request(&self, method: String, params_json: Option<String>) -> Result<Option<u32>> {
        match self.connection.request(&method, params_json.as_deref()) {
            Ok(id) => Ok(Some(id)),
            Err(CallError::Closed(_)) => Ok(None),
            Err(error) => Err(invalid(error)),
        }
    }

    /// Send a notification; a no-op once closed.
    #[napi]
    pub fn notify(&self, method: String, params_json: Option<String>) -> Result<()> {
        self.connection.notify(&method, params_json.as_deref()).map_err(invalid)
    }

    /// Close (no `closed` event follows), release the callback and kill the
    /// server's process tree if it is still running.
    #[napi]
    pub fn dispose(&self) {
        self.connection.dispose();
    }
}
