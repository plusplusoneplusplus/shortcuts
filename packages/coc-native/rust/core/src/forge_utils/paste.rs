//! Heuristics for large pasted prompt content.

use std::sync::LazyLock;

use regress::Regex;
use serde::de::IgnoredAny;

use super::js_trim_start;

/// Minimum length (UTF-16 units) before pasted content moves to a temp file.
pub const PASTE_THRESHOLD: usize = 16_384;
const MAX_QUESTION_PREFIX_LENGTH: usize = 500;
const JSON_SNIFF_LIMIT: usize = 10_000;

static ARRAY_OF_STRUCTURE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^\[\s*["{\[\[]"#).expect("valid pattern"));
static MARKDOWN_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::with_flags(r"^#{1,6}\s", "m").expect("valid pattern"));
static BLANK_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n\s*\n").expect("valid pattern"));

pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `.json`, `.md` or `.txt`.
pub fn sniff_content_extension(content: &str) -> &'static str {
    let trimmed = js_trim_start(content);
    if trimmed.starts_with(['{', '[']) {
        let head: String = if utf16_len(trimmed) > JSON_SNIFF_LIMIT {
            let units: Vec<u16> = trimmed.encode_utf16().take(JSON_SNIFF_LIMIT).collect();
            String::from_utf16_lossy(&units)
        } else {
            trimmed.to_string()
        };
        if serde_json::from_str::<IgnoredAny>(&head).is_ok() {
            return ".json";
        }
        if trimmed.starts_with('{') || ARRAY_OF_STRUCTURE.find(trimmed).is_some() {
            return ".json";
        }
    }
    if MARKDOWN_HEADER.find(trimmed).is_some() || trimmed.contains("```") {
        return ".md";
    }
    ".txt"
}

/// Split a short question that precedes a large pasted block.
pub fn separate_question_from_paste(text: &str) -> (Option<String>, String) {
    let whole = || (None, text.to_string());
    let Some(m) = BLANK_LINE.find(text) else { return whole() };
    if utf16_len(&text[..m.start()]) > MAX_QUESTION_PREFIX_LENGTH {
        return whole();
    }
    let question = super::js_trim(&text[..m.start()]);
    let rest = super::js_trim(&text[m.start()..]);
    let question_len = utf16_len(question);
    if question_len > 0
        && question_len <= MAX_QUESTION_PREFIX_LENGTH
        && utf16_len(rest) > PASTE_THRESHOLD
    {
        return (Some(question.to_string()), rest.to_string());
    }
    whole()
}

pub fn build_paste_file_reference(
    file_path: &str,
    char_count: f64,
    question: Option<&str>,
) -> String {
    let reference = format!(
        "The user provided a large text content (approximately {} characters).\n\
         It has been saved to: {file_path}\n\
         Read the file to examine its contents. Focus on the parts relevant to the user's question.",
        char_count as u64
    );
    match question {
        Some(q) if !q.is_empty() => format!("{q}\n\n{reference}"),
        _ => reference,
    }
}
