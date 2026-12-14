//! The bits of JavaScript semantics the ported parsers lean on: `RegExp`
//! (through `regress`), `Number(value)`, `Math.round`, `String.prototype.trim`
//! and UTF-16 string lengths.

use regress::Regex;

use crate::transcripts::json::{write_js_number, Json};

pub use crate::transcripts::js_trim;

/// Compile a pattern that is a literal in the TypeScript source; a typo is a
/// programming error caught by the first test that touches it.
pub fn regex(pattern: &str, flags: &str) -> Regex {
    Regex::with_flags(pattern, flags).expect("devtunnel patterns are valid JavaScript regexes")
}

/// `re.test(text)`.
pub fn test(re: &Regex, text: &str) -> bool {
    re.find(text).is_some()
}

/// `text.split(re)` for a pattern without capture groups.
pub fn split<'t>(re: &Regex, text: &'t str) -> Vec<&'t str> {
    let mut parts = Vec::new();
    let mut start = 0;
    for hit in re.find_iter(text) {
        let range = hit.range();
        // JavaScript skips an empty match at the very start or end of the input.
        if range.is_empty() && (range.start == 0 || range.start >= text.len()) {
            continue;
        }
        parts.push(&text[start..range.start]);
        start = range.end;
    }
    parts.push(&text[start..]);
    parts
}

/// `Number.prototype.toString()`.
pub fn number_string(value: f64) -> String {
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

/// `Math.round`: the nearest integer, ties toward +∞.
pub fn round(value: f64) -> f64 {
    if value.fract() == -0.5 {
        value.ceil()
    } else {
        value.round()
    }
}

/// `Number.isInteger`.
pub fn is_integer(value: f64) -> bool {
    value.is_finite() && value.trunc() == value
}

/// `Number(text)` (ECMAScript `StringToNumber`).
pub fn string_to_number(text: &str) -> f64 {
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return 0.0;
    }
    let radix = |digits: &str, radix: u32| -> f64 {
        if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
            return f64::NAN;
        }
        digits
            .chars()
            .fold(0.0, |acc, c| acc * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0)))
    };
    let lower = trimmed.get(..2).map(str::to_ascii_lowercase);
    match lower.as_deref() {
        Some("0x") => return radix(&trimmed[2..], 16),
        Some("0o") => return radix(&trimmed[2..], 8),
        Some("0b") => return radix(&trimmed[2..], 2),
        _ => {}
    }
    let (sign, unsigned) = match trimmed.as_bytes()[0] {
        b'-' => (-1.0, &trimmed[1..]),
        b'+' => (1.0, &trimmed[1..]),
        _ => (1.0, trimmed),
    };
    if unsigned == "Infinity" {
        return sign * f64::INFINITY;
    }
    // StrUnsignedDecimalLiteral; Rust's parser would also take `inf`/`nan`.
    let decimal = regex(r"^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$", "");
    if !test(&decimal, unsigned) {
        return f64::NAN;
    }
    unsigned.parse::<f64>().map_or(f64::NAN, |value| sign * value)
}

/// `String(value)` for a parsed JSON value (`Array.prototype.join` rules
/// inside arrays: `null` becomes the empty string).
pub fn to_js_string(value: &Json) -> String {
    match value {
        Json::Null => "null".into(),
        Json::Bool(flag) => flag.to_string(),
        Json::Num(number) => number_string(*number),
        Json::Str(text) => text.clone(),
        Json::Arr(items) => join(items),
        Json::Obj(_) => "[object Object]".into(),
    }
}

/// `array.join(',')`.
pub fn join(items: &[Json]) -> String {
    items
        .iter()
        .map(|item| match item {
            Json::Null => String::new(),
            other => to_js_string(other),
        })
        .collect::<Vec<_>>()
        .join(",")
}

/// `Number(value)` for a parsed JSON value.
pub fn to_number(value: &Json) -> f64 {
    match value {
        Json::Null => 0.0,
        Json::Bool(flag) => f64::from(u8::from(*flag)),
        Json::Num(number) => *number,
        Json::Str(text) => string_to_number(text),
        Json::Arr(_) | Json::Obj(_) => string_to_number(&to_js_string(value)),
    }
}

/// The length of `text` in UTF-16 code units, as JavaScript counts it.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The first `count` UTF-16 code units of `text`. A surrogate pair cut in
/// half (which JavaScript would leave as a lone surrogate) becomes U+FFFD.
pub fn utf16_prefix(text: &str, count: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(count).collect();
    String::from_utf16_lossy(&units)
}

/// Trim, then cap at `max` UTF-16 code units plus an ellipsis: the
/// `boundedDetail` both TypeScript modules used for user-facing detail.
pub fn bounded_detail(text: &str, max: usize) -> String {
    let trimmed = js_trim(text);
    if utf16_len(trimmed) > max {
        format!("{}…", utf16_prefix(trimmed, max))
    } else {
        trimmed.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn string_to_number_follows_ecmascript() {
        assert_eq!(string_to_number(" 4000 "), 4000.0);
        assert_eq!(string_to_number(""), 0.0);
        assert_eq!(string_to_number("0x10"), 16.0);
        assert_eq!(string_to_number("1e3"), 1000.0);
        assert_eq!(string_to_number("-Infinity"), f64::NEG_INFINITY);
        assert!(string_to_number("inf").is_nan());
        assert!(string_to_number("-0x10").is_nan());
        assert!(string_to_number("12px").is_nan());
        assert_eq!(string_to_number(".5"), 0.5);
        assert_eq!(string_to_number("5."), 5.0);
    }

    #[test]
    fn round_ties_go_up() {
        assert_eq!(round(2.5), 3.0);
        assert_eq!(round(-2.5), -2.0);
        assert_eq!(round(2.4), 2.0);
    }

    #[test]
    fn split_matches_javascript() {
        let ws = regex(r"\s+", "");
        assert_eq!(split(&ws, "a  b"), vec!["a", "b"]);
        assert_eq!(split(&ws, ""), vec![""]);
        assert_eq!(split(&ws, " a"), vec!["", "a"]);
    }
}
