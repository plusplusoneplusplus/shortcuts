//! N-API binding for the ACP wire layer (`coc_native_core::acp`).
//!
//! JSON crosses as text both ways: `params`, `result` and `error.data` are the
//! agent's own bytes, and the caller's are `JSON.stringify` output, so key
//! order survives in both directions.

use std::collections::HashMap;

use coc_native_core::acp::{AcpConnection, AcpError, AcpEvent, AcpSpawnOptions};
use napi::bindgen_prelude::Function;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;

const EVENT_QUEUE: usize = 1024;

/// How to start the agent. `env` is the whole environment; omitted, the
/// agent inherits this process's.
#[napi(object)]
pub struct AcpConnectionOptions {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
}

/// A JSON-RPC error the agent answered with.
#[napi(object)]
pub struct AcpWireError {
    pub code: f64,
    pub message: String,
    /// `error.data` as JSON text, when present.
    pub data: Option<String>,
}

/// One thing the agent did, in wire order.
///
/// - `notification`: `method`, `params` (JSON text).
/// - `request`: `id` (JSON text to answer with), `method`, `params`.
/// - `response`: `requestId` (from `request()`), then `result` (JSON text)
///   or `error`.
/// - `closed`: `reason`; the agent exited and every pending request failed.
///   Last and once; never sent after `dispose()`.
#[napi(object)]
pub struct AcpWireEvent {
    pub kind: String,
    pub method: Option<String>,
    pub params: Option<String>,
    pub id: Option<String>,
    pub request_id: Option<u32>,
    pub result: Option<String>,
    pub error: Option<AcpWireError>,
    pub reason: Option<String>,
}

impl AcpWireEvent {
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

impl From<AcpEvent> for AcpWireEvent {
    fn from(event: AcpEvent) -> Self {
        match event {
            AcpEvent::Notification { method, params } => {
                Self { method: Some(method), params: Some(params), ..Self::new("notification") }
            }
            AcpEvent::Request { id, method, params } => Self {
                id: Some(id),
                method: Some(method),
                params: Some(params),
                ..Self::new("request")
            },
            AcpEvent::Response { id, outcome } => {
                let mut event = Self { request_id: Some(id), ..Self::new("response") };
                match outcome {
                    Ok(result) => event.result = Some(result),
                    Err(error) => {
                        event.error = Some(AcpWireError {
                            code: error.code,
                            message: error.message,
                            data: error.data,
                        })
                    }
                }
                event
            }
            AcpEvent::Closed { reason } => Self { reason: Some(reason), ..Self::new("closed") },
        }
    }
}

fn invalid(error: AcpError) -> Error {
    Error::new(Status::InvalidArg, error.to_string())
}

/// An agent child speaking ACP on stdio.
#[napi]
pub struct NativeAcpConnection {
    connection: AcpConnection,
}

#[napi]
impl NativeAcpConnection {
    /// Spawn the agent. Events arrive in batches (one per stdout read)
    /// through `onEvents`, which is held until the `closed` event or
    /// `dispose()`. Throws the close reason when the program cannot start
    /// (`failed to start '<command>': spawn <command> ENOENT`).
    #[napi(constructor)]
    pub fn new(
        options: AcpConnectionOptions,
        on_events: Function<'_, Vec<AcpWireEvent>, ()>,
    ) -> Result<Self> {
        let deliver = on_events
            .build_threadsafe_function::<Vec<AcpWireEvent>>()
            .callee_handled::<false>()
            .max_queue_size::<EVENT_QUEUE>()
            .build()?;
        let options = AcpSpawnOptions {
            command: options.command,
            args: options.args,
            cwd: options.cwd,
            env: options.env.map(|env| env.into_iter().collect()),
        };
        let connection = AcpConnection::spawn(&options, move |events| {
            let events = events.into_iter().map(AcpWireEvent::from).collect();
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
            Err(AcpError::Closed(_)) => Ok(None),
            Err(error) => Err(invalid(error)),
        }
    }

    /// Send a notification; a no-op once closed.
    #[napi]
    pub fn notify(&self, method: String, params_json: Option<String>) -> Result<()> {
        self.connection.notify(&method, params_json.as_deref()).map_err(invalid)
    }

    /// Answer the agent request `id` (from its `request` event) with JSON
    /// text; a no-op once closed.
    #[napi]
    pub fn respond(&self, id: String, result_json: String) -> Result<()> {
        self.connection.respond(&id, &result_json).map_err(invalid)
    }

    /// Answer the agent request `id` with a JSON-RPC error; a no-op once closed.
    #[napi]
    pub fn respond_error(&self, id: String, code: f64, message: String) {
        self.connection.respond_error(&id, code, &message);
    }

    /// Close (no `closed` event follows), release the callback and kill the
    /// agent's process tree if it is still running.
    #[napi]
    pub fn dispose(&self) {
        self.connection.dispose();
    }
}
