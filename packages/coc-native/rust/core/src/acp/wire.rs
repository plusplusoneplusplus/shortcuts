//! ACP's wire format, sans IO: newline-delimited JSON-RPC 2.0. Framing and
//! encoding are [`crate::jsonrpc_stdio::wire`]'s; this is ACP's message
//! classification.
//!
//! Inbound lines are classified the way the TypeScript client's
//! `JSON.parse` + property checks did, and every JSON value the caller sees
//! (`params`, `result`, `error.data`) is the agent's own text, so key order and
//! number spelling survive to `JSON.parse` on the JavaScript side. Outbound
//! lines are byte-identical to `JSON.stringify` of the same message.

pub use crate::jsonrpc_stdio::wire::{
    checked_json, error_line, json_number, json_string, notification_line, request_line,
    result_line, Inbound, LineSplitter, RpcError, INTERNAL_ERROR,
};

const UNKNOWN_ERROR_MESSAGE: &str = "Unknown ACP error";

/// Classify one trimmed line (`error.message` defaults to
/// `'Unknown ACP error'`).
pub fn parse_line(line: &str) -> Option<Inbound> {
    crate::jsonrpc_stdio::wire::parse_message(line, UNKNOWN_ERROR_MESSAGE)
}
