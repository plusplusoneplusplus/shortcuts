//! The `RALPH_SUBMIT_RESULT` parser (was `portable/submit-result-parser.ts`).

use serde_json::Value;

use super::json::Js;
use super::text::{extract_json_object_string, js_trim, normalize_newlines, parse_json};
use super::JsonErrorText;

const MARKER: &str = "RALPH_SUBMIT_RESULT";

fn unparseable(error: impl Into<String>) -> Js {
    Js::obj(vec![("status", Js::str("unparseable")), ("error", Js::str(error))])
}

/// `{ status: submitted|failed|unparseable, prUrl?, prNumber?, commitShas?, error? }`.
pub fn parse_ralph_submit_result(response: &str, json_error: JsonErrorText<'_>) -> Js {
    let text = normalize_newlines(response);
    let Some(marker) = text.find(MARKER) else {
        return unparseable("Response does not contain RALPH_SUBMIT_RESULT marker");
    };
    let Some(raw) = extract_json_object_string(&text[marker + MARKER.len()..]) else {
        return unparseable("No JSON block found after RALPH_SUBMIT_RESULT marker");
    };
    let parsed = match parse_json(&raw, json_error) {
        Ok(parsed) => parsed,
        Err(message) => return unparseable(format!("Malformed JSON: {message}")),
    };
    let Some(obj) = parsed.as_object() else {
        return unparseable("JSON root must be an object");
    };
    let status = match obj.get("status").and_then(Value::as_str) {
        Some(s @ ("submitted" | "failed")) => s,
        _ => return unparseable(r#""status" field must be "submitted" or "failed""#),
    };
    let trimmed = |key: &str| {
        obj.get(key)
            .and_then(Value::as_str)
            .map(js_trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let mut entries = vec![("status", Js::str(status))];
    if let Some(url) = trimmed("prUrl") {
        entries.push(("prUrl", Js::str(url)));
    }
    if let Some(n) = obj.get("prNumber").and_then(Value::as_f64).filter(|n| n.is_finite()) {
        entries.push(("prNumber", Js::Num(n)));
    }
    let shas: Vec<Js> = obj
        .get("commitShas")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|sha| !js_trim(sha).is_empty())
                .map(Js::str)
                .collect()
        })
        .unwrap_or_default();
    if !shas.is_empty() {
        entries.push(("commitShas", Js::Arr(shas)));
    }
    if let Some(error) = trimmed("error") {
        entries.push(("error", Js::str(error)));
    }
    Js::obj(entries)
}
