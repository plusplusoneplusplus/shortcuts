//! Dreams: the non-AI half of the server's "dream" runs, which read finished
//! chats while the workspace is idle and suggest improvements as cards.
//!
//! - [`store`]: the `dreams` documents collection (each workspace's `cards`
//!   and `runs` lists in the shared `documents` table), with every card and
//!   run transition, its validation and its error texts.
//! - [`candidate`]: the deterministic candidate prefilter and the dedup
//!   fingerprint.
//! - [`analysis`]: the analyzer and critic prompts, and the parsing of their
//!   JSON answers into accepted and rejected candidates.
//! - [`selection`]: which conversation turns a run may read.
//! - [`run`]: a whole run over these pieces.
//! - [`idle`]: whether a workspace is idle enough for an idle run, and the
//!   scheduling limits.
//!
//! The chats, the AI steps and the queue stay in TypeScript. Ported from
//! `packages/coc/src/server/dreams/*.ts`; `tests/fixtures/dreams/golden.json`
//! pins the TypeScript it replaced. Records are [`Json`] values so key order,
//! number spelling and unknown fields survive as `JSON.parse` /
//! `JSON.stringify` kept them.

pub mod analysis;
pub mod candidate;
pub mod idle;
pub mod run;
pub mod selection;
pub mod store;

use crate::transcripts::json::{write_js_number, Json};

pub use crate::schedules::js_trim;

/// `value.length`: UTF-16 code units.
pub(crate) fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// `value.slice(0, end)` in UTF-16 code units. A surrogate pair cut in half
/// keeps its first half as U+FFFD, the character Node writes for it when the
/// string leaves JavaScript.
pub(crate) fn utf16_prefix(value: &str, end: usize) -> String {
    let units: Vec<u16> = value.encode_utf16().take(end).collect();
    String::from_utf16_lossy(&units)
}

/// A JSON object from `(key, value)` pairs in order.
pub(crate) fn object(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

pub(crate) fn string(value: &str) -> Json {
    Json::Str(value.to_owned())
}

/// `obj[key] = value` on an object: replaced in place, or appended.
pub(crate) fn set(target: &mut Json, key: &str, value: Json) {
    if let Json::Obj(entries) = target {
        match entries.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1 = value,
            None => entries.push((key.to_owned(), value)),
        }
    }
}

/// `delete obj[key]`.
pub(crate) fn remove(target: &mut Json, key: &str) {
    if let Json::Obj(entries) = target {
        entries.retain(|(k, _)| k != key);
    }
}

/// `obj?.[key]`.
pub(crate) fn field<'a>(value: Option<&'a Json>, key: &str) -> Option<&'a Json> {
    value.and_then(|v| v.get(key))
}

/// `typeof obj?.[key] === 'string' ? obj[key] : undefined`.
pub(crate) fn field_str<'a>(value: Option<&'a Json>, key: &str) -> Option<&'a str> {
    field(value, key).and_then(Json::as_str)
}

/// JavaScript truthiness of a JSON value (`undefined` when absent).
pub(crate) fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(Json::Str(s)) => !s.is_empty(),
        Some(Json::Arr(_) | Json::Obj(_)) => true,
    }
}

/// `Number.isInteger(value)`.
pub(crate) fn integer(value: Option<&Json>) -> Option<f64> {
    match value {
        Some(Json::Num(n)) if n.is_finite() && n.trunc() == *n => Some(*n),
        _ => None,
    }
}

/// `typeof value === 'number' ? value : undefined`.
pub(crate) fn number(value: Option<&Json>) -> Option<f64> {
    match value {
        Some(Json::Num(n)) => Some(*n),
        _ => None,
    }
}

/// `String(value)`, as a template literal prints it.
pub(crate) fn js_string(value: Option<&Json>) -> String {
    match value {
        None => "undefined".into(),
        Some(value) => js_string_of(value),
    }
}

fn js_string_of(value: &Json) -> String {
    match value {
        Json::Null => "null".into(),
        Json::Bool(b) => b.to_string(),
        Json::Num(n) => js_number(*n),
        Json::Str(s) => s.clone(),
        Json::Arr(items) => items
            .iter()
            .map(|item| match item {
                Json::Null => String::new(),
                other => js_string_of(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Json::Obj(_) => "[object Object]".into(),
    }
}

/// `String(n)` for a number.
pub(crate) fn js_number(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    let mut out = String::new();
    write_js_number(&mut out, value);
    out
}

/// `a === b` for two JSON values (`undefined` when absent). Objects and
/// arrays are never the same value.
pub(crate) fn strict_equal(a: Option<&Json>, b: Option<&Json>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Json::Null), Some(Json::Null)) => true,
        (Some(Json::Bool(x)), Some(Json::Bool(y))) => x == y,
        (Some(Json::Num(x)), Some(Json::Num(y))) => x == y,
        (Some(Json::Str(x)), Some(Json::Str(y))) => x == y,
        _ => false,
    }
}

/// `new Date(ms).toISOString()`.
pub fn iso_from_millis(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms)
        .map(|t| t.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

/// `Date.now()`.
pub fn now_millis() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}
