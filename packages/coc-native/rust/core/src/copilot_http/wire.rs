//! Request bodies for the two wire protocols and the strict response parser.

use std::collections::BTreeMap;

use serde_json::value::RawValue;
use serde_json::{json, Value};

use super::binding::{Api, Binding};
use super::error::{Code, DirectError};
use super::{field, safe_count, truthy};
use crate::forge_utils::is_js_whitespace;

/// What a request asked for beyond its messages; the catalog must agree.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Options {
    pub json_schema: bool,
    pub reasoning_effort: bool,
}

type Fields<'a> = BTreeMap<String, &'a RawValue>;

const ALLOWED_KEYS: [&str; 8] = [
    "model",
    "api",
    "messages",
    "maxOutputTokens",
    "jsonSchema",
    "reasoningEffort",
    "timeoutMs",
    "signal",
];
pub const MAX_DIRECT_REQUEST_BYTES: usize = 2 * 1024 * 1024;

fn parse<'a, T: serde::Deserialize<'a>>(raw: &'a RawValue) -> Option<T> {
    serde_json::from_str(raw.get()).ok()
}

/// One validated text message; `content` is its raw JSON string literal.
struct Message<'a> {
    system: bool,
    raw: &'a RawValue,
    content: &'a RawValue,
}

fn messages_error() -> DirectError {
    DirectError::not_eligible("Direct completion requires ordered text messages.")
}

fn read_messages<'a>(list: &[&'a RawValue]) -> Result<Vec<Message<'a>>, DirectError> {
    let mut out = Vec::with_capacity(list.len());
    for &raw in list {
        // `null` or a non-object fails here, as `!m` does.
        let fields: Fields<'a> = parse(raw).ok_or_else(messages_error)?;
        if fields.keys().any(|k| k != "role" && k != "content") {
            return Err(messages_error());
        }
        let role: Option<Value> = fields.get("role").and_then(|&r| parse(r));
        let system = match role.as_ref().and_then(Value::as_str) {
            Some("system") => true,
            Some("user" | "assistant") => false,
            _ => return Err(messages_error()),
        };
        let content = *fields.get("content").ok_or_else(messages_error)?;
        if !content.get().starts_with('"') {
            return Err(messages_error());
        }
        out.push(Message { system, raw, content });
    }
    Ok(out)
}

/// A JSON string literal's text without its quotes.
fn string_inner(raw: &RawValue) -> &str {
    let text = raw.get();
    &text[1..text.len() - 1]
}

/// `serializeCompletion`: the request body, or why this input cannot go direct.
///
/// `keys` are `Object.keys(input)` on the caller's side, since JSON drops keys
/// whose value is `undefined`.
pub fn serialize_completion(
    input: &str,
    keys: &[String],
    model: &str,
    binding: &Binding,
) -> Result<(String, Options), DirectError> {
    if keys.iter().any(|k| !ALLOWED_KEYS.contains(&k.as_str())) {
        return Err(DirectError::not_eligible(
            "Direct completion accepts only stateless text options.",
        ));
    }
    let fields: Fields<'_> = serde_json::from_str(input).map_err(|_| messages_error())?;
    let list: Vec<&RawValue> =
        fields.get("messages").and_then(|&m| parse(m)).ok_or_else(messages_error)?;
    let messages = read_messages(&list)?;
    if messages.is_empty() || messages.iter().all(|m| m.system) {
        return Err(messages_error());
    }
    let max_tokens = match fields.get("maxOutputTokens") {
        None => None,
        Some(raw) => {
            let value: Value = parse(raw).ok_or_else(DirectError::unsupported_options)?;
            match safe_count(&value) {
                Some(n) if n > 0 => Some(n),
                _ => return Err(DirectError::unsupported_options()),
            }
        }
    };
    let effort = match fields.get("reasoningEffort") {
        None => None,
        Some(raw) => {
            let value: Option<Value> = parse(raw);
            let effort = value.as_ref().and_then(Value::as_str).map(str::to_string);
            let listed = effort.as_ref().is_some_and(|e| {
                binding.reasoning_efforts.as_ref().is_some_and(|list| list.contains(e))
            });
            if !listed {
                return Err(DirectError::unsupported_options());
            }
            effort.filter(|e| !e.is_empty())
        }
    };
    let schema = match fields.get("jsonSchema") {
        None => None,
        Some(raw) => {
            check_json_schema(raw, binding)?;
            Some(raw.get())
        }
    };

    let model_json = serde_json::to_string(model).expect("string");
    let mut body = format!("{{\"model\":{model_json},\"stream\":false");
    if let Some(n) = max_tokens {
        body.push_str(&format!(",{}:{n}", json!(binding.output_limit_field)));
    }
    match binding.api {
        Api::ChatCompletions => {
            body.push_str(",\"messages\":");
            body.push_str(fields["messages"].get());
            if let Some(schema) = schema {
                body.push_str(",\"response_format\":{\"type\":\"json_schema\",\"json_schema\":");
                body.push_str(schema);
                body.push('}');
            }
            if let Some(effort) = &effort {
                body.push_str(&format!(",\"reasoning_effort\":{}", json!(effort)));
            }
        }
        Api::Responses => {
            let first = messages.iter().position(|m| !m.system).expect("checked above");
            if messages[first..].iter().any(|m| m.system) {
                return Err(DirectError::unsupported_options());
            }
            body.push_str(",\"store\":false");
            if first > 0 {
                let joined: Vec<&str> =
                    messages[..first].iter().map(|m| string_inner(m.content)).collect();
                body.push_str(",\"instructions\":\"");
                body.push_str(&joined.join("\\n\\n"));
                body.push('"');
            }
            let rest: Vec<&str> = messages[first..].iter().map(|m| m.raw.get()).collect();
            body.push_str(",\"input\":[");
            body.push_str(&rest.join(","));
            body.push(']');
            if let Some(schema) = schema {
                body.push_str(",\"text\":{\"format\":{\"type\":\"json_schema\",");
                body.push_str(&schema[1..]);
                body.push('}');
            }
            if let Some(effort) = &effort {
                body.push_str(&format!(",\"reasoning\":{{\"effort\":{}}}", json!(effort)));
            }
        }
    }
    body.push('}');
    if body.len() > MAX_DIRECT_REQUEST_BYTES {
        return Err(DirectError::not_eligible(
            "Copilot completion request exceeds the text limit.",
        ));
    }
    Ok((body, Options { json_schema: schema.is_some(), reasoning_effort: effort.is_some() }))
}

fn check_json_schema(raw: &RawValue, binding: &Binding) -> Result<(), DirectError> {
    let text = super::transport::replace_lone_surrogates(raw.get());
    let value: Value =
        serde_json::from_str(&text).map_err(|_| DirectError::unsupported_options())?;
    let object = value.as_object().ok_or_else(DirectError::unsupported_options)?;
    let name_ok = object.get("name").and_then(Value::as_str).is_some_and(|n| {
        (1..=64).contains(&n.len())
            && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    });
    if object.keys().any(|k| !["name", "schema", "strict"].contains(&k.as_str()))
        || !binding.json_schema
        || !name_ok
        || !object.get("strict").is_some_and(Value::is_boolean)
    {
        return Err(DirectError::unsupported_options());
    }
    validate_schema(object.get("schema"), 0)
}

const SCHEMA_KEYS: [&str; 8] = [
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "enum",
    "description",
    "anyOf",
];
const SCHEMA_TYPES: [&str; 7] =
    ["object", "array", "string", "number", "integer", "boolean", "null"];

/// The deliberately small schema subset; any other keyword is refused rather
/// than silently ignored.
pub fn validate_schema(schema: Option<&Value>, depth: usize) -> Result<(), DirectError> {
    let bad = DirectError::unsupported_options;
    let s = match schema {
        Some(Value::Object(s)) if depth <= 32 => s,
        _ => return Err(bad()),
    };
    if s.keys().any(|k| !SCHEMA_KEYS.contains(&k.as_str())) {
        return Err(bad());
    }
    if let Some(t) = s.get("type") {
        let known = |v: &Value| v.as_str().is_some_and(|t| SCHEMA_TYPES.contains(&t));
        let ok = match t {
            Value::Array(list) => list.iter().all(known),
            other => known(other),
        };
        if !ok {
            return Err(bad());
        }
    }
    if let Some(properties) = s.get("properties") {
        let properties = properties.as_object().ok_or_else(bad)?;
        for item in properties.values() {
            validate_schema(Some(item), depth + 1)?;
        }
    }
    if let Some(required) = s.get("required") {
        let properties = s.get("properties").and_then(Value::as_object);
        let ok = required.as_array().is_some_and(|list| {
            list.iter()
                .all(|k| k.as_str().is_some_and(|k| properties.is_some_and(|p| p.contains_key(k))))
        });
        if !ok {
            return Err(bad());
        }
    }
    if s.get("additionalProperties").is_some_and(|v| v != &Value::Bool(false)) {
        return Err(bad());
    }
    if let Some(items) = s.get("items") {
        validate_schema(Some(items), depth + 1)?;
    }
    if let Some(any_of) = s.get("anyOf") {
        let list = any_of.as_array().filter(|l| !l.is_empty()).ok_or_else(bad)?;
        for item in list {
            validate_schema(Some(item), depth + 1)?;
        }
    }
    if let Some(values) = s.get("enum") {
        let ok = values.as_array().is_some_and(|l| {
            !l.is_empty() && l.iter().all(|v| !matches!(v, Value::Array(_) | Value::Object(_)))
        });
        if !ok {
            return Err(bad());
        }
    }
    if s.get("description").is_some_and(|d| !d.is_string()) {
        return Err(bad());
    }
    Ok(())
}

/// Token usage as the shared `TokenUsage`, or the known counts and why the
/// full shape is unavailable. Missing counts are never synthesized as zero.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Usage {
    pub token_usage: Option<Value>,
    pub unavailable_reason: Option<&'static str>,
    pub token_counts: Option<Value>,
}

fn count(value: Option<&Value>) -> Result<Option<u64>, DirectError> {
    match value {
        None => Ok(None),
        Some(v) => safe_count(v)
            .map(Some)
            .ok_or_else(|| DirectError::invalid("Copilot returned invalid token usage.")),
    }
}

fn usage(data: Option<&Value>, api: Api) -> Result<Usage, DirectError> {
    let data = match data {
        None | Some(Value::Null) => {
            return Ok(Usage {
                unavailable_reason: Some("Upstream omitted token usage."),
                ..Default::default()
            })
        }
        Some(Value::Object(_)) => data,
        Some(_) => return Err(DirectError::invalid("Copilot returned invalid token usage.")),
    };
    let responses = api == Api::Responses;
    let get = |key: &str| field(data, key);
    let input = get(if responses { "input_tokens" } else { "prompt_tokens" });
    let output = get(if responses { "output_tokens" } else { "completion_tokens" });
    let details = get(if responses { "input_tokens_details" } else { "prompt_tokens_details" });
    if details.is_some_and(|d| !d.is_object()) {
        return Err(DirectError::invalid("Copilot returned invalid cache usage."));
    }
    let read_raw = field(details, "cached_tokens");
    let write_raw = field(details, "cache_write_tokens");
    let reasoning_raw = field(
        get(if responses { "output_tokens_details" } else { "completion_tokens_details" }),
        "reasoning_tokens",
    );
    let i = count(input)?;
    let o = count(output)?;
    let total = count(get("total_tokens"))?;
    let read = count(read_raw)?;
    let write = count(write_raw)?;
    let reasoning = count(reasoning_raw)?;
    if let (Some(i), Some(o), Some(t)) = (i, o, total) {
        if (i as f64) + (o as f64) != t as f64 {
            return Err(DirectError::invalid("Copilot returned contradictory token totals."));
        }
    }
    if let Some(i) = i {
        if (read.unwrap_or(0) as f64) + (write.unwrap_or(0) as f64) > i as f64 {
            return Err(DirectError::invalid("Copilot returned contradictory cache usage."));
        }
    }
    if let (Some(o), Some(r)) = (o, reasoning) {
        if r > o {
            return Err(DirectError::invalid("Copilot returned contradictory reasoning usage."));
        }
    }
    let (Some(i), Some(o), Some(total)) = (i, o, total) else {
        return Ok(Usage {
            unavailable_reason: Some("Upstream omitted required token counts."),
            ..Default::default()
        });
    };
    match (read, write) {
        (Some(read), Some(write)) => Ok(Usage {
            token_usage: Some(json!({ "inputTokens": i, "outputTokens": o, "totalTokens": total,
                "cacheReadTokens": read, "cacheWriteTokens": write, "turnCount": 1 })),
            ..Default::default()
        }),
        _ => {
            let mut counts = json!({ "inputTokens": i, "outputTokens": o, "totalTokens": total, "turnCount": 1 });
            if let Some(read) = read {
                counts["cacheReadTokens"] = json!(read);
            }
            if let Some(write) = write {
                counts["cacheWriteTokens"] = json!(write);
            }
            Ok(Usage {
                unavailable_reason: Some(
                    "Upstream omitted cache counts required by shared TokenUsage.",
                ),
                token_counts: Some(counts),
                ..Default::default()
            })
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Parsed {
    pub text: String,
    pub reported_model: String,
    pub usage: Usage,
    pub total_nano_aiu: Option<u64>,
}

/// `parseCompletion`: the text of a completed, assistant-only answer from an
/// accepted model, or an error. Tool calls, refusals and partial output fail.
pub fn parse_completion(data: &Value, api: Api, binding: &Binding) -> Result<Parsed, DirectError> {
    if !data.is_object() {
        return Err(DirectError::invalid_completion());
    }
    let reported = match data.get("model").and_then(Value::as_str) {
        Some(m) if binding.reported_models.iter().any(|r| r == m) => m.to_string(),
        _ => {
            return Err(DirectError::new(
                Code::ModelMismatch,
                "Copilot did not report an explicitly accepted model identity.",
            ))
        }
    };
    let bad = DirectError::invalid_completion;
    let mut text = String::new();
    match api {
        Api::ChatCompletions => {
            let choices = data.get("choices");
            let choice = match choices {
                Some(Value::Array(list)) => list.first(),
                Some(Value::Object(map)) => map.get("0"),
                _ => None,
            };
            let choice = choice.filter(|c| truthy(c)).ok_or_else(bad)?;
            let message = choice.get("message");
            let tool_calls = field(message, "tool_calls");
            let ok = choice.get("finish_reason").and_then(Value::as_str) == Some("stop")
                && field(message, "role").and_then(Value::as_str) == Some("assistant")
                && !field(message, "refusal").is_some_and(truthy)
                && !tool_calls.is_some_and(|t| !t.as_array().is_some_and(Vec::is_empty))
                && !field(message, "function_call").is_some_and(truthy);
            let content = field(message, "content").and_then(Value::as_str);
            match content {
                Some(content) if ok => text.push_str(content),
                _ => return Err(bad()),
            }
        }
        Api::Responses => {
            let ok = data.get("status").and_then(Value::as_str) == Some("completed")
                && !data.get("error").is_some_and(truthy)
                && !data.get("incomplete_details").is_some_and(truthy);
            let output =
                data.get("output").and_then(Value::as_array).filter(|_| ok).ok_or_else(bad)?;
            for item in output {
                // `null.type` throws in the TypeScript, which surfaced as a generic failure.
                if item.is_null() {
                    return Err(DirectError::upstream());
                }
                let kind = item.get("type").and_then(Value::as_str);
                if kind == Some("reasoning") {
                    continue;
                }
                let content = item.get("content").and_then(Value::as_array);
                let message_ok = kind == Some("message")
                    && item.get("role").and_then(Value::as_str) == Some("assistant")
                    && item.get("status").and_then(Value::as_str) == Some("completed");
                let content = content.filter(|_| message_ok).ok_or_else(bad)?;
                for part in content {
                    if part.is_null() {
                        return Err(DirectError::upstream());
                    }
                    match (
                        part.get("type").and_then(Value::as_str),
                        part.get("text").and_then(Value::as_str),
                    ) {
                        (Some("output_text"), Some(t)) => text.push_str(t),
                        _ => return Err(bad()),
                    }
                }
            }
        }
    }
    if text.chars().all(is_js_whitespace) {
        return Err(DirectError::invalid("Copilot returned empty completion text."));
    }
    let total_nano_aiu = count(field(data.get("copilot_usage"), "total_nano_aiu"))?;
    let usage = usage(data.get("usage"), api)?;
    Ok(Parsed { text, reported_model: reported, usage, total_nano_aiu })
}

#[cfg(test)]
mod tests;
