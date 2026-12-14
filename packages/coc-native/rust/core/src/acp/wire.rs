//! ACP's wire format, sans IO: newline-delimited JSON-RPC 2.0. Framing and
//! encoding are [`crate::jsonrpc_stdio::wire`]'s; this is ACP's message
//! classification.
//!
//! Inbound lines are classified the way the TypeScript client's
//! `JSON.parse` + property checks did, and every JSON value the caller sees
//! (`params`, `result`, `error.data`) is the agent's own text, so key order and
//! number spelling survive to `JSON.parse` on the JavaScript side. Outbound
//! lines are byte-identical to `JSON.stringify` of the same message.

use serde_json::value::RawValue;

use crate::jsonrpc_stdio::wire::{
    as_number, as_string, is_null, is_truthy, parse_object, RawObject,
};
pub use crate::jsonrpc_stdio::wire::{
    checked_json, error_line, json_number, json_string, notification_line, request_line,
    result_line, LineSplitter,
};

/// A JSON-RPC error answered by the agent.
#[derive(Clone, Debug, PartialEq)]
pub struct RpcError {
    pub code: f64,
    pub message: String,
    /// `error.data` as JSON text, when present.
    pub data: Option<String>,
}

/// One message from the agent.
#[derive(Clone, Debug, PartialEq)]
pub enum Inbound {
    Notification {
        method: String,
        params: String,
    },
    /// An agent→client request. `id` is the JSON text to answer with.
    Request {
        id: String,
        method: String,
        params: String,
    },
    /// A response; `id` is whatever number the agent sent.
    Response {
        id: f64,
        outcome: Result<String, RpcError>,
    },
}

/// Code for an error without a numeric `code` (JSON-RPC "internal error").
pub const INTERNAL_ERROR: f64 = -32603.0;
const UNKNOWN_ERROR_MESSAGE: &str = "Unknown ACP error";

/// `params` when it is an object or array (`typeof === 'object'`), else `{}`.
fn params_of(message: &RawObject) -> String {
    match message.get("params") {
        Some(raw) if raw.get().starts_with(['{', '[']) => raw.get().to_owned(),
        _ => "{}".to_owned(),
    }
}

/// `JSON.stringify(JSON.parse(id))` for the ids agents send.
fn normalize_id(raw: &RawValue) -> String {
    if let Some(number) = as_number(raw) {
        if number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0 {
            return format!("{}", number as i64);
        }
    } else if let Some(text) = as_string(raw) {
        return json_string(&text);
    }
    raw.get().to_owned()
}

/// Classify one trimmed line. `None` for anything that is not protocol
/// traffic: invalid JSON, non-objects, or a response without a numeric id.
pub fn parse_line(line: &str) -> Option<Inbound> {
    let message = parse_object(line)?;
    if let Some(method) = message.get("method").and_then(as_string) {
        let params = params_of(&message);
        return Some(match message.get("id").filter(|id| !is_null(id)) {
            Some(id) => Inbound::Request { id: normalize_id(id), method, params },
            None => Inbound::Notification { method, params },
        });
    }
    let id = as_number(message.get("id")?)?;
    let outcome = match message.get("error").filter(|e| is_truthy(e)) {
        Some(error) => Err(rpc_error(error)),
        None => Ok(match message.get("result") {
            Some(result) if !is_null(result) => result.get().to_owned(),
            _ => "{}".to_owned(),
        }),
    };
    Some(Inbound::Response { id, outcome })
}

/// `new AcpRpcError(error.code ?? -32603, error.message ?? 'Unknown ACP error', error.data)`.
fn rpc_error(error: &RawValue) -> RpcError {
    let Some(fields) = parse_object(error.get()) else {
        return RpcError {
            code: INTERNAL_ERROR,
            message: UNKNOWN_ERROR_MESSAGE.into(),
            data: None,
        };
    };
    let code = fields.get("code").and_then(as_number).unwrap_or(INTERNAL_ERROR);
    let message = match fields.get("message").filter(|m| !is_null(m)) {
        None => UNKNOWN_ERROR_MESSAGE.to_owned(),
        Some(raw) => as_string(raw).unwrap_or_else(|| raw.get().to_owned()),
    };
    RpcError { code, message, data: fields.get("data").map(|d| d.get().to_owned()) }
}
