//! Codex app-server's inbound classification, sans IO.
//!
//! Lines come from [`crate::jsonrpc_stdio::Framing::Readline`] and are
//! classified the way the TypeScript client's `JSON.parse` + property checks
//! did:
//!
//! - a truthy `method` with any `id` (even `null`) is a server→client request,
//!   refused with `-32601 CoC does not handle <String(method)>`; its event
//!   carries `method` as JSON text (it need not be a string);
//! - a string `method` without `id` is a notification, `params` as sent
//!   (absent stays absent);
//! - otherwise a numeric `id` is a response: a truthy `error` rejects with
//!   `error.message ?? 'Codex app-server error'` and `error.code` as sent,
//!   else `result` as sent (absent stays absent).
//!
//! Everything else is ignored, including top-level `null`, which made the
//! TypeScript throw from its `readline` handler.

use serde_json::value::RawValue;

use crate::jsonrpc_stdio::wire::{as_number, is_null, is_truthy, parse_object};
use crate::jsonrpc_stdio::Classified;
use crate::transcripts::json::{write_js_number, Json};

/// Method-not-found, the code server→client requests are refused with.
pub const METHOD_NOT_FOUND: f64 = -32601.0;
const DEFAULT_ERROR_MESSAGE: &str = "Codex app-server error";

/// A JSON-RPC error answered by the app-server.
#[derive(Clone, Debug, PartialEq)]
pub struct CodexRpcError {
    /// `error.code` as JSON text, when present (any JSON value).
    pub code: Option<String>,
    /// `String(error.message ?? 'Codex app-server error')`.
    pub message: String,
}

/// `params` or `result` as the server's JSON text; `None` when absent.
pub type Params = Option<String>;
/// A response: the `result` text (`None` when absent) or the error.
pub type Outcome = Result<Option<String>, CodexRpcError>;

/// Classify one line.
pub fn classify(line: &str) -> Option<Classified<Params, Outcome>> {
    let message = parse_object(line)?;
    let raw = |key: &str| message.get(key).map(|value| value.get().to_owned());
    if let Some(method) = message.get("method").filter(|m| is_truthy(m)) {
        if let Some(id) = message.get("id") {
            let refusal = format!("CoC does not handle {}", js_string_of(method));
            return Some(Classified::Request {
                id: restringify(id),
                method: method.get().to_owned(),
                params: raw("params"),
                refusal: Some((METHOD_NOT_FOUND, refusal)),
            });
        }
        // A non-string method matched none of the client's cases.
        let method: String = serde_json::from_str(method.get()).ok()?;
        return Some(Classified::Notification { method, params: raw("params") });
    }
    let id = as_number(message.get("id")?)?;
    let outcome = match message.get("error").filter(|e| is_truthy(e)) {
        Some(error) => Err(rpc_error(error)),
        None => Ok(raw("result")),
    };
    Some(Classified::Response { id, outcome })
}

/// The server→client requests [`classify_for_client`] leaves for the client
/// to answer (`mcpServer/elicitation/request` only when it asks to run an
/// MCP tool).
pub const COMMAND_APPROVAL: &str = "item/commandExecution/requestApproval";
pub const FILE_CHANGE_APPROVAL: &str = "item/fileChange/requestApproval";
pub const MCP_ELICITATION: &str = "mcpServer/elicitation/request";

/// [`classify`] for a client that answers approval requests itself, which
/// Codex sends when a thread runs with an approval policy: the command,
/// file-change and MCP-elicitation requests are not refused on the wire.
pub fn classify_for_client(line: &str) -> Option<Classified<Params, Outcome>> {
    let mut classified = classify(line)?;
    if let Classified::Request { method, refusal, .. } = &mut classified {
        let is_approval = serde_json::from_str::<String>(method).is_ok_and(|method| {
            matches!(method.as_str(), COMMAND_APPROVAL | FILE_CHANGE_APPROVAL | MCP_ELICITATION)
        });
        if is_approval {
            *refusal = None;
        }
    }
    Some(classified)
}

/// The refusal for a request the client does not answer: `method` is the
/// request's method.
pub fn refusal_for(method: &str) -> String {
    format!("CoC does not handle {method}")
}

fn rpc_error(error: &RawValue) -> CodexRpcError {
    let Some(fields) = parse_object(error.get()) else {
        return CodexRpcError { code: None, message: DEFAULT_ERROR_MESSAGE.into() };
    };
    let message = match fields.get("message").filter(|m| !is_null(m)) {
        None => DEFAULT_ERROR_MESSAGE.to_owned(),
        Some(raw) => js_string_of(raw),
    };
    CodexRpcError { code: fields.get("code").map(|c| c.get().to_owned()), message }
}

/// `JSON.stringify(JSON.parse(raw))`.
fn restringify(raw: &RawValue) -> String {
    Json::parse(raw.get()).map_or_else(|| raw.get().to_owned(), |value| value.stringify())
}

/// `String(JSON.parse(raw))`.
fn js_string_of(raw: &RawValue) -> String {
    Json::parse(raw.get()).map_or_else(|| raw.get().to_owned(), |value| js_string(&value))
}

/// `String(value)` for a parsed JSON value.
pub fn js_string(value: &Json) -> String {
    match value {
        Json::Null => "null".into(),
        Json::Bool(value) => value.to_string(),
        Json::Num(value) => {
            let mut out = String::new();
            write_js_number(&mut out, *value);
            out
        }
        Json::Str(value) => value.clone(),
        Json::Obj(_) => "[object Object]".into(),
        // `Array.prototype.join`: `null` elements are empty.
        Json::Arr(items) => items
            .iter()
            .map(|item| if matches!(item, Json::Null) { String::new() } else { js_string(item) })
            .collect::<Vec<_>>()
            .join(","),
    }
}
