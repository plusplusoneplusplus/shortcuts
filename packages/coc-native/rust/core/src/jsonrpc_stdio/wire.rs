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
