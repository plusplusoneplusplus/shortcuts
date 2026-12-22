//! Text helpers shared by the Ralph parsers (was `portable/text.ts`).

use std::sync::LazyLock;

use regress::Regex;

use crate::forge_utils::is_js_whitespace;
pub(crate) use crate::forge_utils::js_trim;

/// A fenced ```` ```json ```` block; group 1 is its body.
pub(crate) static FENCED_JSON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"```json\s*\n([\s\S]*?)\n```", "m").expect("valid fence pattern")
});

/// Normalize line endings to LF.
pub fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// `String.prototype.trimEnd`.
pub fn js_trim_end(text: &str) -> &str {
    text.trim_end_matches(is_js_whitespace)
}

/// The JSON object text in `text`: the first fenced ```` ```json ```` block
/// (trimmed), else the first brace-balanced `{…}` span. An empty fenced
/// block is `None`: every caller tested the result with `!raw`.
pub fn extract_json_object_string(text: &str) -> Option<String> {
    if let Some(m) = FENCED_JSON.find(text) {
        let body = js_trim(m.group(1).map_or("", |r| &text[r]));
        return (!body.is_empty()).then(|| body.to_owned());
    }
    let start = text.find('{')?;
    let mut depth = 0i64;
    for (offset, byte) in text.as_bytes()[start..].iter().enumerate() {
        match byte {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(text[start..start + offset + 1].to_owned());
                }
            }
            _ => {}
        }
    }
    None
}

/// `JSON.parse(raw)`: the value, or the engine's message for malformed text.
pub(crate) fn parse_json(
    raw: &str,
    json_error: super::JsonErrorText<'_>,
) -> Result<serde_json::Value, String> {
    serde_json::from_str(raw).map_err(|_| json_error(raw))
}

/// `JSON.parse(raw)` where only success matters.
pub(crate) fn try_parse_json(raw: &str) -> Option<serde_json::Value> {
    serde_json::from_str(raw).ok()
}

/// `[A-Za-z0-9_]` for the UTF-16 unit / byte next to a token.
pub(crate) fn is_identifier_byte(byte: Option<u8>) -> bool {
    byte.is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// `text.length` in UTF-16 units.
pub(crate) fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The byte index `units` UTF-16 units after `from`, rounded up to a char boundary.
pub(crate) fn advance_utf16(text: &str, from: usize, units: usize) -> usize {
    let mut seen = 0usize;
    for (offset, ch) in text[from..].char_indices() {
        if seen >= units {
            return from + offset;
        }
        seen += ch.len_utf16();
    }
    text.len()
}
