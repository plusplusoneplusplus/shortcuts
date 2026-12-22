//! The `RALPH_NEEDS_INPUT` question batch (was `portable/needs-input-parser.ts`).

use serde_json::Value;

use super::json::Js;
use super::text::{
    advance_utf16, extract_json_object_string, is_identifier_byte, js_trim, normalize_newlines,
    parse_json, try_parse_json, utf16_len, FENCED_JSON,
};
use super::JsonErrorText;

pub const RALPH_NEEDS_INPUT_TOKEN: &str = "RALPH_NEEDS_INPUT";
/// Upper bound on questions in the one batch an iteration may raise.
pub const RALPH_NEEDS_INPUT_MAX_QUESTIONS: usize = 5;
/// Upper bound on the raw JSON block size, in UTF-16 units.
pub const RALPH_NEEDS_INPUT_MAX_BLOCK_CHARS: usize = 20_000;

const QUESTION_TYPES: [&str; 5] = ["select", "multi-select", "yes-no", "confirm", "text"];

#[derive(Clone, Debug, PartialEq)]
pub enum NeedsInput {
    Absent,
    /// The normalized `{ context, questions }` request.
    Ok(Js),
    Invalid(String),
}

impl NeedsInput {
    /// `{ status, request? , error? }` as the TypeScript returned it.
    pub fn to_js(&self) -> Js {
        match self {
            NeedsInput::Absent => Js::obj(vec![("status", Js::str("absent"))]),
            NeedsInput::Ok(request) => {
                Js::obj(vec![("status", Js::str("ok")), ("request", request.clone())])
            }
            NeedsInput::Invalid(error) => {
                Js::obj(vec![("status", Js::str("invalid")), ("error", Js::str(error.clone()))])
            }
        }
    }
}

/// `absent` without the token; `invalid` when the block is missing,
/// malformed, oversized or repeated; `ok` with the normalized request.
pub fn parse_ralph_needs_input(response: &str, json_error: JsonErrorText<'_>) -> NeedsInput {
    let text = normalize_newlines(response);
    let Some(marker) = find_token_index(&text) else {
        return NeedsInput::Absent;
    };
    let after = &text[marker + RALPH_NEEDS_INPUT_TOKEN.len()..];
    let Some(raw) = extract_json_object_string(after) else {
        return NeedsInput::Invalid(format!("No JSON block found after {RALPH_NEEDS_INPUT_TOKEN}"));
    };
    if utf16_len(&raw) > RALPH_NEEDS_INPUT_MAX_BLOCK_CHARS {
        return NeedsInput::Invalid(format!(
            "Question block exceeds {RALPH_NEEDS_INPUT_MAX_BLOCK_CHARS} characters"
        ));
    }
    if count_question_batches(after) > 1 {
        return NeedsInput::Invalid("Only one question batch is allowed per iteration".into());
    }
    match parse_json(&raw, json_error) {
        Ok(parsed) => validate_request(&parsed),
        Err(message) => NeedsInput::Invalid(format!("Malformed JSON: {message}")),
    }
}

fn validate_request(parsed: &Value) -> NeedsInput {
    let Some(obj) = parsed.as_object() else {
        return NeedsInput::Invalid("JSON root must be an object".into());
    };
    let context = obj.get("context").and_then(Value::as_str).map(js_trim).unwrap_or("");
    if context.is_empty() {
        return NeedsInput::Invalid(r#""context" must be a non-empty string"#.into());
    }
    let raw_questions = match obj.get("questions").and_then(Value::as_array) {
        Some(items) if !items.is_empty() => items,
        _ => return NeedsInput::Invalid(r#""questions" must be a non-empty array"#.into()),
    };
    if raw_questions.len() > RALPH_NEEDS_INPUT_MAX_QUESTIONS {
        return NeedsInput::Invalid(format!(
            "At most {RALPH_NEEDS_INPUT_MAX_QUESTIONS} questions are allowed"
        ));
    }
    let mut questions = Vec::new();
    for (index, raw) in raw_questions.iter().enumerate() {
        match validate_question(raw) {
            Ok(question) => questions.push(question),
            Err(error) => return NeedsInput::Invalid(format!("questions[{index}]: {error}")),
        }
    }
    NeedsInput::Ok(Js::obj(vec![("context", Js::str(context)), ("questions", Js::Arr(questions))]))
}

fn validate_question(raw: &Value) -> Result<Js, String> {
    let Some(obj) = raw.as_object() else {
        return Err("must be an object".into());
    };
    let question = obj.get("question").and_then(Value::as_str).map(js_trim).unwrap_or("");
    if question.is_empty() {
        return Err(r#""question" must be a non-empty string"#.into());
    }
    let Some(kind) = obj.get("type").and_then(Value::as_str).filter(|t| QUESTION_TYPES.contains(t))
    else {
        return Err(format!(r#""type" must be one of {}"#, QUESTION_TYPES.join(", ")));
    };

    let mut options = None;
    if let Some(raw_options) = obj.get("options") {
        let Some(items) = raw_options.as_array() else {
            return Err(r#""options" must be an array"#.into());
        };
        let mut normalized = Vec::new();
        for item in items {
            let Some(option) = normalize_option(item) else {
                return Err(r#"each option needs a string "value" and "label""#.into());
            };
            normalized.push(option);
        }
        options = Some(normalized);
    }
    if (kind == "select" || kind == "multi-select") && options.as_ref().is_none_or(Vec::is_empty) {
        return Err(format!(r#""{kind}" questions need at least one option"#));
    }

    let default_value = obj.get("defaultValue");
    if default_value.is_some_and(|v| !is_answer_value(v)) {
        return Err(r#""defaultValue" must be a string or string array"#.into());
    }
    let recommendation = obj.get("recommendation");
    let recommendation_ok = recommendation.is_some_and(|v| {
        is_answer_value(v)
            && match v {
                Value::Array(items) => !items.is_empty(),
                Value::String(s) => !js_trim(s).is_empty(),
                _ => false,
            }
    });
    if !recommendation_ok {
        return Err(r#""recommendation" must be a non-empty string or string array"#.into());
    }

    let mut entries = vec![("question", Js::str(question)), ("type", Js::str(kind))];
    if let Some(options) = options {
        entries.push(("options", Js::Arr(options)));
    }
    if let Some(value) = default_value {
        entries.push(("defaultValue", Js::from_value(value)));
    }
    entries.push(("recommendation", Js::from_value(recommendation.unwrap_or(&Value::Null))));
    Ok(Js::obj(entries))
}

fn normalize_option(raw: &Value) -> Option<Js> {
    let obj = raw.as_object()?;
    let value = obj.get("value")?.as_str()?;
    let label = obj.get("label")?.as_str()?;
    let mut entries = vec![("value", Js::str(value)), ("label", Js::str(label))];
    if let Some(description) = obj.get("description").and_then(Value::as_str) {
        entries.push(("description", Js::str(description)));
    }
    Some(Js::obj(entries))
}

fn is_answer_value(value: &Value) -> bool {
    match value {
        Value::String(_) => true,
        Value::Array(items) => items.iter().all(Value::is_string),
        _ => false,
    }
}

fn is_batch(value: &Value) -> bool {
    value.as_object().is_some_and(|obj| obj.get("questions").is_some_and(Value::is_array))
}

/// Fenced and bare question batches after the first marker.
fn count_question_batches(text: &str) -> usize {
    let mut count = 0;
    let mut without_fences = String::new();
    let mut last = 0;
    for m in FENCED_JSON.find_iter(text) {
        let body = m.group(1).map_or("", |r| &text[r]);
        if try_parse_json(js_trim(body)).is_some_and(|v| is_batch(&v)) {
            count += 1;
        }
        without_fences.push_str(&text[last..m.start()]);
        last = m.end();
    }
    without_fences.push_str(&text[last..]);

    let mut remaining: &str = &without_fences;
    while let Some(start) = remaining.find('{') {
        let Some(raw) = extract_json_object_string(&remaining[start..]) else {
            remaining = &remaining[start + 1..];
            continue;
        };
        match try_parse_json(&raw) {
            Some(parsed) => {
                if is_batch(&parsed) {
                    count += 1;
                }
                remaining = &remaining[advance_utf16(remaining, start, utf16_len(&raw))..];
            }
            None => remaining = &remaining[start + 1..],
        }
    }
    count
}

fn find_token_index(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(found) = text[from..].find(RALPH_NEEDS_INPUT_TOKEN) {
        let index = from + found;
        let before = index.checked_sub(1).map(|i| bytes[i]);
        let after = bytes.get(index + RALPH_NEEDS_INPUT_TOKEN.len()).copied();
        if !is_identifier_byte(before) && !is_identifier_byte(after) {
            return Some(index);
        }
        from = index + 1;
    }
    None
}
