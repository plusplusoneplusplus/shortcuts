//! Fields of stored JSON as JavaScript reads them. A value of a type the
//! store never writes gives [`Answer::Decline`]: what Node makes of it (a
//! failed encode, `String(...)`) is left to Node.

use coc_native_core::ralph::json::Js;
use coc_native_core::repos::pr_review_state::date_parse;
use prost_types::Timestamp;

use crate::services::Answer;

pub type Read<T> = Result<T, Answer>;

/// `typeof value[key] === 'string' ? value[key] : undefined`.
pub fn string<'a>(value: &'a Js, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Js::Str(text)) => Some(text),
        _ => None,
    }
}

/// [`string`], or `''`.
pub fn text<'a>(value: &'a Js, key: &str) -> &'a str {
    string(value, key).unwrap_or_default()
}

/// `value[key] ?? ''` where a string is expected.
pub fn text_or_empty<'a>(value: &'a Js, key: &str) -> Read<&'a str> {
    match value.get(key) {
        None | Some(Js::Undef | Js::Null) => Ok(""),
        Some(Js::Str(text)) => Ok(text),
        Some(_) => Err(Answer::Decline),
    }
}

/// `value[key]` that must be a string.
pub fn text_of<'a>(value: &'a Js, key: &str) -> Read<&'a str> {
    string(value, key).ok_or(Answer::Decline)
}

/// `value[key] === true`.
pub fn is_true(value: &Js, key: &str) -> bool {
    value.get(key) == Some(&Js::Bool(true))
}

/// `typeof value[key] === 'number' && Number.isFinite(...)`.
pub fn number(value: &Js, key: &str) -> Option<f64> {
    match value.get(key) {
        Some(Js::Num(n)) if n.is_finite() => Some(*n),
        _ => None,
    }
}

/// `value[key] ?? []` where an array is expected.
pub fn items<'a>(value: &'a Js, key: &str) -> Read<&'a [Js]> {
    match value.get(key) {
        None | Some(Js::Undef | Js::Null) => Ok(&[]),
        Some(Js::Arr(items)) => Ok(items),
        Some(_) => Err(Answer::Decline),
    }
}

/// `value[key]` when it is an object and not an array.
pub fn object<'a>(value: &'a Js, key: &str) -> Option<&'a Js> {
    value.get(key).filter(|value| matches!(value, Js::Obj(_)))
}

/// A number an `int32` field takes; protobuf-es refuses any other.
pub fn int32(n: f64) -> Read<i32> {
    match n.fract() == 0.0 && (f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&n) {
        true => Ok(n as i32),
        false => Err(Answer::Decline),
    }
}

/// `BigInt(Math.round(n))`.
pub fn rounded(n: f64) -> i64 {
    (n + 0.5).floor() as i64
}

/// Milliseconds since the epoch.
pub type Millis = f64;

fn parsed(text: &str) -> Read<Millis> {
    let ms = date_parse(text);
    // Node reads more spellings than the one the store writes.
    if ms.is_nan() {
        return Err(Answer::Decline);
    }
    Ok(ms)
}

/// `new Date(value[key])` of a stored date; `None` for an invalid one.
pub fn date(value: &Js, key: &str) -> Read<Option<Millis>> {
    match value.get(key) {
        None | Some(Js::Undef) => Ok(None),
        Some(Js::Str(text)) => parsed(text).map(Some),
        Some(_) => Err(Answer::Decline),
    }
}

/// A date of a tool call or timeline item: the epoch when it is missing.
pub fn date_or_epoch(value: &Js, key: &str) -> Read<Millis> {
    Ok(date_if_set(value, key)?.unwrap_or(0.0))
}

/// A date that may be left out or empty.
pub fn date_if_set(value: &Js, key: &str) -> Read<Option<Millis>> {
    match value.get(key) {
        Some(value) if value.truthy() => match value {
            Js::Str(text) => parsed(text).map(Some),
            _ => Err(Answer::Decline),
        },
        _ => Ok(None),
    }
}

pub fn timestamp(ms: Millis) -> Timestamp {
    let ms = ms as i64;
    Timestamp { seconds: ms.div_euclid(1000), nanos: (ms.rem_euclid(1000) * 1_000_000) as i32 }
}

/// A part's `created_at`; unset for a missing time, stored as the epoch.
pub fn produced_at(ms: Millis) -> Option<Timestamp> {
    Some(timestamp(ms)).filter(|at| at.seconds > 0)
}

/// `text.slice(0, end)` in UTF-16 units. Declines a cut through a surrogate
/// pair, whose half JSON can carry and Rust cannot.
pub fn slice(text: &str, end: usize) -> Read<&str> {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        if units == end {
            return Ok(&text[..at]);
        }
        units += c.len_utf16();
        if units > end {
            return Err(Answer::Decline);
        }
    }
    Ok(text)
}
