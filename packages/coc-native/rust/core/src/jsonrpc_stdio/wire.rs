//! The wire parts every newline-delimited JSON-RPC 2.0 protocol here shares,
//! sans IO: line framing, raw JSON member access with `JSON.parse`'s
//! semantics, and outbound lines byte-identical to `JSON.stringify` of the
//! same message.
//!
//! JSON the caller sees (`params`, `result`, error fields) is the peer's own
//! text, so key order and number spelling survive to `JSON.parse` on the
//! JavaScript side.

use std::fmt;

use serde::de::{Deserializer, MapAccess, Visitor};
use serde_json::value::RawValue;

use crate::transcripts::turns::js_trim;

/// How a protocol's stdout is cut into lines.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Framing {
    /// `\n`-terminated, trimmed with JavaScript's whitespace set, empty lines
    /// dropped; a trailing line never completed is dropped ([`LineSplitter`]).
    Trimmed,
    /// Node `readline`: `\n`, `\r\n` or a lone `\r` ends a line, nothing is
    /// trimmed, and the last line is delivered at end of stream even without
    /// a terminator ([`ReadlineSplitter`]). Empty lines are dropped, as
    /// `JSON.parse('')` throws.
    Readline,
    /// LSP-style `Content-Length: <n>\r\n\r\n<body>` frames, both ways
    /// (`vscode-jsonrpc`'s stream reader and writer): header names are
    /// case-insensitive, other headers are ignored, a frame without a valid
    /// length is skipped up to its blank line ([`ContentLengthSplitter`]).
    ContentLength,
    /// `Content-Length` frames read the way coc's language-server host read
    /// them ([`LspSplitter`]): only the first `Content-Length` header counts,
    /// an empty body is a message, a frame over [`LSP_MAX_MESSAGE_BYTES`]
    /// drops everything buffered, and every framing problem comes out as a
    /// [`LSP_REPORT`]-prefixed line instead of being skipped silently.
    Lsp,
}

/// Starts a line [`LspSplitter`] emits for a framing problem rather than a
/// message body; the rest of the line is the problem's message.
pub const LSP_REPORT: char = '\0';

/// The largest body [`LspSplitter`] buffers, in bytes.
pub const LSP_MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;

impl Framing {
    /// Frame one outbound message (`text` as [`request_line`] and friends
    /// build it, newline-terminated).
    pub fn frame(self, text: String) -> Vec<u8> {
        match self {
            Framing::Trimmed | Framing::Readline => text.into_bytes(),
            Framing::ContentLength | Framing::Lsp => {
                let body = text.strip_suffix('\n').unwrap_or(&text);
                let mut frame = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
                frame.extend_from_slice(body.as_bytes());
                frame
            }
        }
    }
}

/// Splits a byte stream into trimmed, non-empty lines. A trailing partial
/// line waits for its newline; one never completed is dropped.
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

/// Splits a byte stream the way Node's `readline` does (see
/// [`Framing::Readline`]), minus the empty lines.
#[derive(Debug, Default)]
pub struct ReadlineSplitter {
    pending: Vec<u8>,
}

impl ReadlineSplitter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed `bytes`; returns the non-empty lines they complete, decoded as
    /// UTF-8 lossily (a character split across reads survives).
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(bytes);
        let Some(last) = self.pending.iter().rposition(|&b| b == b'\n' || b == b'\r') else {
            return Vec::new();
        };
        let rest = self.pending.split_off(last + 1);
        let complete = std::mem::replace(&mut self.pending, rest);
        decode_lines(&complete)
    }

    /// End of stream: the unterminated last line, if any.
    pub fn finish(&mut self) -> Vec<String> {
        decode_lines(&std::mem::take(&mut self.pending))
    }
}

/// Splits a byte stream into `Content-Length` framed bodies (see
/// [`Framing::ContentLength`]). Bodies are decoded as UTF-8 lossily; a
/// partial frame waits for more bytes.
#[derive(Debug, Default)]
pub struct ContentLengthSplitter {
    pending: Vec<u8>,
}

impl ContentLengthSplitter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed `bytes`; returns the bodies they complete.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(bytes);
        let mut bodies = Vec::new();
        let mut start = 0;
        loop {
            let rest = &self.pending[start..];
            let Some(end) = rest.windows(4).position(|w| w == b"\r\n\r\n") else {
                break;
            };
            let length = content_length(&rest[..end]);
            let body_start = end + 4;
            match length {
                None => start += body_start,
                Some(length) if rest.len() - body_start >= length => {
                    let body = &rest[body_start..body_start + length];
                    if !body.is_empty() {
                        bodies.push(String::from_utf8_lossy(body).into_owned());
                    }
                    start += body_start + length;
                }
                Some(_) => break,
            }
        }
        self.pending.drain(..start);
        bodies
    }
}

/// Splits a byte stream into LSP bodies (see [`Framing::Lsp`]), as coc's
/// TypeScript `LspMessageReader` did.
#[derive(Debug, Default)]
pub struct LspSplitter {
    pending: Vec<u8>,
}

impl LspSplitter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed `bytes`; returns the bodies they complete (decoded as UTF-8
    /// lossily) and [`LSP_REPORT`] lines for unusable frames, in order.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(bytes);
        let mut out = Vec::new();
        let mut start = 0;
        loop {
            let rest = &self.pending[start..];
            let Some(separator) = rest.windows(4).position(|w| w == b"\r\n\r\n") else {
                break;
            };
            // Buffer's `ascii` decoding keeps the low seven bits.
            let header: String = rest[..separator].iter().map(|&b| char::from(b & 0x7f)).collect();
            let body_start = separator + 4;
            let Some(length) = lsp_content_length(&header) else {
                start += body_start;
                out.push(format!("{LSP_REPORT}Unusable message header: {}", json_string(&header)));
                continue;
            };
            if length > LSP_MAX_MESSAGE_BYTES as f64 {
                self.pending.clear();
                out.push(format!(
                    "{LSP_REPORT}Message of {} bytes exceeds the {LSP_MAX_MESSAGE_BYTES} byte limit",
                    crate::sandbox_manager::js_number(length)
                ));
                return out;
            }
            let length = length as usize;
            if rest.len() - body_start < length {
                break;
            }
            out.push(String::from_utf8_lossy(&rest[body_start..body_start + length]).into_owned());
            start += body_start + length;
        }
        self.pending.drain(..start);
        out
    }
}

/// The first `Content-Length` header's value when it is all digits
/// (`/^\d+$/` after `trim`), else `None`.
fn lsp_content_length(header: &str) -> Option<f64> {
    for line in header.split("\r\n") {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if js_trim(name).to_lowercase() != "content-length" {
            continue;
        }
        let raw = js_trim(value);
        if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        return raw.parse::<f64>().ok();
    }
    None
}

/// The `Content-Length` of one header block, when it is a valid number.
fn content_length(headers: &[u8]) -> Option<usize> {
    String::from_utf8_lossy(headers).split("\r\n").find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim().eq_ignore_ascii_case("content-length").then(|| value.trim().parse().ok())?
    })
}

fn decode_lines(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|&b| b == b'\n' || b == b'\r')
        .filter(|line| !line.is_empty())
        .map(|line| String::from_utf8_lossy(line).into_owned())
        .collect()
}

/// A JSON object as its members' raw text, duplicates kept (the last wins on
/// lookup, as in `JSON.parse`).
pub struct RawObject(Vec<(String, Box<RawValue>)>);

impl RawObject {
    pub fn get(&self, key: &str) -> Option<&RawValue> {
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

/// `text` as an object, or `None` when it is not valid JSON or not an object.
pub fn parse_object(text: &str) -> Option<RawObject> {
    serde_json::from_str(text).ok()
}

pub fn is_null(raw: &RawValue) -> bool {
    raw.get() == "null"
}

/// JavaScript truthiness of a JSON value.
pub fn is_truthy(raw: &RawValue) -> bool {
    match raw.get() {
        "null" | "false" | "\"\"" => false,
        text => serde_json::from_str::<f64>(text).map_or(true, |n| n != 0.0),
    }
}

/// The value when it is a JSON string.
pub fn as_string(raw: &RawValue) -> Option<String> {
    serde_json::from_str(raw.get()).ok()
}

/// The value when it is a JSON number (`typeof === 'number'`).
pub fn as_number(raw: &RawValue) -> Option<f64> {
    let text = raw.get();
    if !text.starts_with(|c: char| c == '-' || c.is_ascii_digit()) {
        return None;
    }
    serde_json::from_str(text).ok()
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

/// A success reply to a peer→client request.
pub fn result_line(id: &str, result: &str) -> String {
    message_line(&[("id", id), ("result", result)], None)
}

/// An error reply to a peer→client request.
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

/// A JSON-RPC error answered by the peer.
#[derive(Clone, Debug, PartialEq)]
pub struct RpcError {
    pub code: f64,
    pub message: String,
    /// `error.data` as JSON text, when present.
    pub data: Option<String>,
}

/// One classified message from the peer.
#[derive(Clone, Debug, PartialEq)]
pub enum Inbound {
    Notification {
        method: String,
        params: String,
    },
    /// A peer→client request. `id` is the JSON text to answer with.
    Request {
        id: String,
        method: String,
        params: String,
    },
    /// A response; `id` is whatever number the peer sent.
    Response {
        id: f64,
        outcome: Result<String, RpcError>,
    },
}

/// Code for an error without a numeric `code` (JSON-RPC "internal error").
pub const INTERNAL_ERROR: f64 = -32603.0;

/// `params` when it is an object or array (`typeof === 'object'`), else `{}`.
fn params_of(message: &RawObject) -> String {
    match message.get("params") {
        Some(raw) if raw.get().starts_with(['{', '[']) => raw.get().to_owned(),
        _ => "{}".to_owned(),
    }
}

/// `JSON.stringify(JSON.parse(id))` for the ids peers send.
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

/// Classify one message. `None` for anything that is not protocol traffic:
/// invalid JSON, non-objects, or a response without a numeric id. An error
/// without a `message` reads `unknown_error`.
pub fn parse_message(line: &str, unknown_error: &str) -> Option<Inbound> {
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
        Some(error) => Err(rpc_error(error, unknown_error)),
        None => Ok(match message.get("result") {
            Some(result) if !is_null(result) => result.get().to_owned(),
            _ => "{}".to_owned(),
        }),
    };
    Some(Inbound::Response { id, outcome })
}

/// `new RpcError(error.code ?? -32603, error.message ?? unknown_error, error.data)`.
fn rpc_error(error: &RawValue, unknown_error: &str) -> RpcError {
    let Some(fields) = parse_object(error.get()) else {
        return RpcError { code: INTERNAL_ERROR, message: unknown_error.into(), data: None };
    };
    let code = fields.get("code").and_then(as_number).unwrap_or(INTERNAL_ERROR);
    let message = match fields.get("message").filter(|m| !is_null(m)) {
        None => unknown_error.to_owned(),
        Some(raw) => as_string(raw).unwrap_or_else(|| raw.get().to_owned()),
    };
    RpcError { code, message, data: fields.get("data").map(|d| d.get().to_owned()) }
}
