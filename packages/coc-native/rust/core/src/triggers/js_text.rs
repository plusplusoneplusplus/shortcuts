//! JavaScript string and regex semantics the trigger helpers rely on.
//!
//! The ported patterns are ASCII-only, non-Unicode JavaScript regexes: `\s`
//! is JavaScript's whitespace set, `\d`/`\w` are ASCII and `/i` folds ASCII
//! letters only. [`ascii_view`] maps every non-ASCII character to one ASCII
//! stand-in that matches exactly the classes the original character would
//! (`\x0B` for JavaScript whitespace, `\x01` otherwise), so a byte regex with
//! `(?-u)` over the view answers as the JavaScript regex did over the text.

use regex::bytes::Regex;

/// JavaScript's `\s` (and `String.prototype.trim`) whitespace.
pub fn is_js_space(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// One ASCII byte per character of `text` (see the module docs), so byte
/// offsets in the view are character offsets in `text`.
pub fn ascii_view(text: &str) -> Vec<u8> {
    text.chars()
        .map(|ch| {
            if ch.is_ascii() {
                ch as u8
            } else if is_js_space(ch) {
                0x0B
            } else {
                0x01
            }
        })
        .collect()
}

/// A JavaScript regex made of ASCII literals and classes, compiled for
/// [`ascii_view`] haystacks. `pattern` uses JavaScript's class names; `\s`
/// and `\S` are rewritten to the view's whitespace set.
pub fn js_regex(pattern: &str, ignore_case: bool) -> Regex {
    let pattern =
        pattern.replace(r"\S", r"[^\t\n\x0B\x0C\r ]").replace(r"\s", r"[\t\n\x0B\x0C\r ]");
    let flags = if ignore_case { "(?-u)(?i)" } else { "(?-u)" };
    Regex::new(&format!("{flags}{pattern}")).expect("valid trigger regex")
}

/// `regex.test(text)`.
pub fn test(regex: &Regex, text: &str) -> bool {
    regex.is_match(&ascii_view(text))
}

/// The capture groups of the first match of `regex` in `text`, as slices
/// of `text` (`None` for a group that did not take part).
pub fn captures<'a>(regex: &Regex, text: &'a str) -> Option<Vec<Option<&'a str>>> {
    let view = ascii_view(text);
    let found = regex.captures(&view)?;
    let offsets: Vec<usize> =
        text.char_indices().map(|(index, _)| index).chain(std::iter::once(text.len())).collect();
    Some(
        (0..found.len())
            .map(|group| found.get(group).map(|m| &text[offsets[m.start()]..offsets[m.end()]]))
            .collect(),
    )
}

/// `text.trim()`.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.replace(/\s+$/, '')`.
pub fn trim_end(text: &str) -> &str {
    text.trim_end_matches(is_js_space)
}

/// `text.slice(0, count)` in UTF-16 code units.
pub fn slice_units(text: &str, count: usize) -> String {
    String::from_utf16_lossy(&text.encode_utf16().take(count).collect::<Vec<_>>())
}

/// `Math.max(a, b)`: NaN when either is NaN.
pub fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

/// `Math.min(a, b)`: NaN when either is NaN.
pub fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

/// `String(n)` for the integers and NaN/Infinity the helpers print.
pub fn number_text(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value.is_infinite() {
        if value > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if value == value.trunc() && value.abs() < 1e21 {
        format!("{}", value as i128)
    } else {
        format!("{value}")
    }
}
