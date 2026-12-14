//! ACP's wire format, sans IO: newline-delimited JSON-RPC 2.0.
//!
//! Inbound lines are classified the way the TypeScript client's
//! `JSON.parse` + property checks did, and every JSON value the caller sees
//! (`params`, `result`, `error.data`) is the agent's own text, so key order and
//! number spelling survive to `JSON.parse` on the JavaScript side. Outbound
//! lines are byte-identical to `JSON.stringify` of the same message.

use std::fmt;

use serde::de::{Deserializer, MapAccess, Visitor};
use serde_json::value::RawValue;

use crate::transcripts::turns::js_trim;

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

/// Splits a byte stream into trimmed, non-empty lines. A trailing partial
/// line waits for its newline; one never completed is dropped, as before.
#[derive(Debug, Default)]
pub struct LineSplitter {
    pending: Vec<u8>,
}

impl LineSplitter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed `bytes`; returns the lines they complete. Each line is decoded as
    /// UTF-8 lossily and trimmed with JavaScript's whitespace set.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(bytes);
        let Some(last) = self.pending.iter().rposition(|&b| b == b'\n') else {
            return Vec::new();
        };
        let rest = self.pending.split_off(last + 1);
        let complete = std::mem::replace(&mut self.pending, rest);
        complete
            .split(|&b| b == b'\n')
            .filter_map(|line| {
                let text = String::from_utf8_lossy(line);
                let trimmed = js_trim(&text);
                (!trimmed.is_empty()).then(|| trimmed.to_owned())
            })
            .collect()
    }
}

/// A JSON object as its members' raw text, duplicates kept (the last wins on
/// lookup, as in `JSON.parse`).
struct RawObject(Vec<(String, Box<RawValue>)>);

impl RawObject {
    fn get(&self, key: &str) -> Option<&RawValue> {
        self.0.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v.as_ref())
    }
}

impl<'de> serde::Deserialize<'de> for RawObject {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor;
        impl<'de> Visitor<'de> for ObjectVisitor {
            type Value = RawObject;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<RawObject, A::Error> {
                let mut members = Vec::new();
                while let Some(key) = map.next_key::<String>()? {
                    members.push((key, map.next_value::<Box<RawValue>>()?));
                }
                Ok(RawObject(members))
            }
        }
        deserializer.deserialize_map(ObjectVisitor)
    }
}

fn parse_object(text: &str) -> Option<RawObject> {
    serde_json::from_str(text).ok()
}

fn is_null(raw: &RawValue) -> bool {
    raw.get() == "null"
}

/// JavaScript truthiness of a JSON value.
fn is_truthy(raw: &RawValue) -> bool {
    match raw.get() {
        "null" | "false" | "\"\"" => false,
        text => serde_json::from_str::<f64>(text).map_or(true, |n| n != 0.0),
    }
}

fn as_string(raw: &RawValue) -> Option<String> {
    serde_json::from_str(raw.get()).ok()
}

fn as_number(raw: &RawValue) -> Option<f64> {
    let text = raw.get();
    if !text.starts_with(|c: char| c == '-' || c.is_ascii_digit()) {
        return None;
    }
    serde_json::from_str(text).ok()
}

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

/// `JSON.stringify(text)`.
pub fn json_string(text: &str) -> String {
    serde_json::to_string(text).expect("a string always serializes")
}

/// `JSON.stringify(n)` for an error code.
pub fn json_number(n: f64) -> String {
    if n.is_finite() && n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i64)
    } else if n.is_finite() {
        serde_json::to_string(&n).expect("a finite number serializes")
    } else {
        "null".to_owned()
    }
}

/// The caller's JSON text, checked and stripped of surrounding whitespace.
pub fn checked_json(text: &str) -> Result<&str, serde_json::Error> {
    serde_json::from_str::<&RawValue>(text).map(RawValue::get)
}

/// `{"jsonrpc":"2.0","id":<id>,"method":…,"params":…}` plus `\n`; without
/// `params` when there are none (`JSON.stringify` drops `undefined`).
pub fn request_line(id: u32, method: &str, params: Option<&str>) -> String {
    let id = id.to_string();
    message_line(&[("id", &id), ("method", &json_string(method))], params)
}

/// A notification line: no `id`.
pub fn notification_line(method: &str, params: Option<&str>) -> String {
    message_line(&[("method", &json_string(method))], params)
}

/// A success reply to an agent→client request.
pub fn result_line(id: &str, result: &str) -> String {
    message_line(&[("id", id), ("result", result)], None)
}

/// An error reply to an agent→client request.
pub fn error_line(id: &str, code: f64, message: &str) -> String {
    let error = format!("{{\"code\":{},\"message\":{}}}", json_number(code), json_string(message));
    message_line(&[("id", id), ("error", &error)], None)
}

fn message_line(members: &[(&str, &str)], params: Option<&str>) -> String {
    let mut line = String::from("{\"jsonrpc\":\"2.0\"");
    for (key, value) in members.iter().copied().chain(params.map(|p| ("params", p))) {
        line.push_str(",\"");
        line.push_str(key);
        line.push_str("\":");
        line.push_str(value);
    }
    line.push_str("}\n");
    line
}
