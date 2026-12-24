//! Fields of stored JSON as JavaScript reads them. A value that can't be read
//! is an error that names its field ([`unreadable`]); Node could not answer
//! with it either.

use std::borrow::Cow;

use coc_native_core::ralph::json::Js;
use coc_native_core::repos::pr_review_state::date_parse;
use prost_types::Timestamp;

use crate::services::{failed, Answer};

pub type Read<T> = Result<T, Answer>;

/// The answer when the stored `field` holds something of the wrong type.
pub fn unreadable(field: &str) -> Answer {
    failed("reading the chat", format!("its stored `{field}` has a value that can't be read"))
}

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
        Some(_) => Err(unreadable(key)),
    }
}

/// `value[key]` that must be a string.
pub fn text_of<'a>(value: &'a Js, key: &str) -> Read<&'a str> {
    string(value, key).ok_or_else(|| unreadable(key))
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
        Some(_) => Err(unreadable(key)),
    }
}

/// `value[key]` when it is an object and not an array.
pub fn object<'a>(value: &'a Js, key: &str) -> Option<&'a Js> {
    value.get(key).filter(|value| matches!(value, Js::Obj(_)))
}

/// The number of `field` as an `int32`; protobuf-es refuses any other.
pub fn int32(field: &str, n: f64) -> Read<i32> {
    match n.fract() == 0.0 && (f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&n) {
        true => Ok(n as i32),
        false => Err(unreadable(field)),
    }
}

/// `BigInt(Math.round(n))`.
pub fn rounded(n: f64) -> i64 {
    (n + 0.5).floor() as i64
}

/// Milliseconds since the epoch.
pub type Millis = f64;

/// `new Date(value[key])` of a stored date; `None` for a missing or invalid
/// one. Of the spellings JavaScript reads, only the one the store writes.
pub fn date(value: &Js, key: &str) -> Read<Option<Millis>> {
    match value.get(key) {
        None | Some(Js::Undef) => Ok(None),
        Some(Js::Null) => Ok(Some(0.0)),
        Some(Js::Num(ms)) if ms.is_finite() => Ok(Some(ms.trunc())),
        // No date in any spelling.
        Some(Js::Str(text)) if !text.contains(|c: char| c.is_ascii_digit()) => Ok(None),
        Some(Js::Str(text)) => match date_parse(text) {
            ms if ms.is_nan() => Err(unreadable(key)),
            ms => Ok(Some(ms)),
        },
        Some(_) => Err(unreadable(key)),
    }
}

/// A date of a tool call or timeline item: the epoch when it is missing.
pub fn date_or_epoch(value: &Js, key: &str) -> Read<Millis> {
    Ok(date_if_set(value, key)?.unwrap_or(0.0))
}

/// A date that may be left out or empty.
pub fn date_if_set(value: &Js, key: &str) -> Read<Option<Millis>> {
    match value.get(key) {
        Some(set) if set.truthy() => date(value, key),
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

/// `text.slice(0, end)` in UTF-16 units; half of a character that is cut in two
/// shows as U+FFFD.
pub fn slice(text: &str, end: usize) -> Cow<'_, str> {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        if units == end {
            return Cow::Borrowed(&text[..at]);
        }
        units += c.len_utf16();
        if units > end {
            return Cow::Owned(format!("{}\u{fffd}", &text[..at]));
        }
    }
    Cow::Borrowed(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_text_in_utf16_units() {
        assert_eq!(slice("a😀b", 9), "a😀b");
        assert_eq!(slice("a😀b", 3), "a😀");
        assert_eq!(slice("a😀b", 2), "a\u{fffd}");
    }

    #[test]
    fn reads_the_dates_the_store_writes_and_names_the_others() {
        let stored = Js::parse(
            r#"{"set":"2026-01-02T03:04:05.006Z","none":null,"ms":5,"empty":"","word":"yesterday","odd":"2 Jan 2026","list":[]}"#,
        )
        .unwrap();
        assert_eq!(date(&stored, "set").unwrap(), Some(1_767_323_045_006.0));
        assert_eq!(date(&stored, "none").unwrap(), Some(0.0));
        assert_eq!(date(&stored, "ms").unwrap(), Some(5.0));
        assert_eq!(date(&stored, "empty").unwrap(), None);
        assert_eq!(date(&stored, "word").unwrap(), None);
        assert_eq!(date_if_set(&stored, "none").unwrap(), None);
        for odd in ["odd", "list"] {
            let Err(Answer::Error(error)) = date(&stored, odd) else { panic!("{odd} was read") };
            assert!(error.message.contains(&format!("`{odd}`")), "{error:?}");
        }
    }
}
