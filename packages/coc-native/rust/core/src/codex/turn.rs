//! One Codex app-server turn as the exec-style event stream CoC's Codex
//! service reads: which notifications belong to the turn, what each becomes,
//! the per-request token usage summed into the turn total, and how the turn
//! ends. Sans IO: the caller feeds notifications in wire order and yields
//! what comes out.
//!
//! The exec vocabulary is `@openai/codex-sdk`'s (`item.started`,
//! `item.updated`, `item.completed`, `turn.completed`, `turn.failed`) plus
//! `agent_message.delta`, the token-by-token reply text exec never reports.
//!
//! Ported from `coc-agent-sdk`'s `CodexAppServerClient.streamTurn`; values
//! use [`Json`] so key order and number printing stay `JSON.stringify`'s.

use crate::transcripts::json::{write_js_number, Json};

/// How a turn ended.
#[derive(Debug, Clone, PartialEq)]
pub enum TurnEnd {
    /// `turn/completed` with any other status: the caller yields
    /// `turn.completed` (with `usage` when any request reported usage),
    /// unless it aborted the turn itself.
    Completed { event: String },
    /// `turn/completed` with status `failed`: yield this `turn.failed` event.
    Failed { event: String },
    /// `turn/completed` with status `interrupted`: the request was aborted.
    Interrupted,
}

/// What one notification produced.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TurnStep {
    /// Exec-style events as JSON text, in order.
    pub events: Vec<String>,
    /// Set once, by this turn's `turn/completed`.
    pub end: Option<TurnEnd>,
}

/// Token counts summed over the turn's model requests.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Usage {
    input: f64,
    cached_input: f64,
    output: f64,
    reasoning_output: f64,
}

/// One running turn of one thread.
#[derive(Debug, Clone)]
pub struct CodexTurn {
    thread_id: String,
    turn_id: String,
    usage: Usage,
    saw_usage: bool,
    ended: bool,
}

impl CodexTurn {
    pub fn new(thread_id: impl Into<String>, turn_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            turn_id: turn_id.into(),
            usage: Usage::default(),
            saw_usage: false,
            ended: false,
        }
    }

    /// Whether this turn's `turn/completed` arrived.
    pub fn ended(&self) -> bool {
        self.ended
    }

    /// Translate one notification. `params` is its JSON text (absent when the
    /// notification had none). Notifications for another thread or turn, and
    /// anything after the end, produce nothing.
    pub fn push(&mut self, method: &str, params: Option<&str>) -> TurnStep {
        let mut step = TurnStep::default();
        if self.ended {
            return step;
        }
        let Some(params) = params.and_then(Json::parse) else {
            return step;
        };
        if params.get("threadId").and_then(Json::as_str) != Some(self.thread_id.as_str()) {
            return step;
        }
        if let Some(turn_id) = params.get("turnId") {
            if turn_id.as_str() != Some(self.turn_id.as_str()) {
                return step;
            }
        }
        match method {
            "item/started" => step.events.push(item_event("item.started", params.get("item"))),
            "item/completed" => step.events.push(item_event("item.completed", params.get("item"))),
            "item/agentMessage/delta" => {
                let delta = params.get("delta").and_then(Json::as_str).filter(|d| !d.is_empty());
                let item_id = params.get("itemId").and_then(Json::as_str);
                if let (Some(delta), Some(item_id)) = (delta, item_id) {
                    step.events.push(
                        Json::Obj(vec![
                            ("type".into(), Json::Str("agent_message.delta".into())),
                            ("item_id".into(), Json::Str(item_id.into())),
                            ("delta".into(), Json::Str(delta.into())),
                        ])
                        .stringify(),
                    );
                }
            }
            "turn/plan/updated" => step.events.push(self.plan_event(params.get("plan"))),
            "thread/tokenUsage/updated" => {
                if let Some(last) = params.get("tokenUsage").and_then(|usage| usage.get("last")) {
                    if truthy(last) {
                        self.saw_usage = true;
                        self.usage.input += count(last.get("inputTokens"));
                        self.usage.cached_input += count(last.get("cachedInputTokens"));
                        self.usage.output += count(last.get("outputTokens"));
                        self.usage.reasoning_output += count(last.get("reasoningOutputTokens"));
                    }
                }
            }
            "turn/completed" => {
                let turn = params.get("turn");
                if turn.and_then(|t| t.get("id")).and_then(Json::as_str)
                    != Some(self.turn_id.as_str())
                {
                    return step;
                }
                self.ended = true;
                let status = turn.and_then(|t| t.get("status")).and_then(Json::as_str);
                step.end = Some(match status {
                    Some("failed") => {
                        let message = turn
                            .and_then(|t| t.get("error"))
                            .and_then(|e| e.get("message"))
                            .filter(|m| !matches!(m, Json::Null))
                            .cloned()
                            .unwrap_or_else(|| Json::Str("Codex turn failed".into()));
                        TurnEnd::Failed {
                            event: Json::Obj(vec![
                                ("type".into(), Json::Str("turn.failed".into())),
                                ("error".into(), Json::Obj(vec![("message".into(), message)])),
                            ])
                            .stringify(),
                        }
                    }
                    Some("interrupted") => TurnEnd::Interrupted,
                    _ => TurnEnd::Completed { event: self.completed_event() },
                });
            }
            _ => {}
        }
        step
    }

    fn plan_event(&self, plan: Option<&Json>) -> String {
        let items = plan
            .and_then(Json::as_array)
            .unwrap_or(&[])
            .iter()
            .map(|step| {
                let text = match step.get("step") {
                    None | Some(Json::Null) => String::new(),
                    Some(value) => js_string(value),
                };
                let completed = step.get("status").and_then(Json::as_str) == Some("completed");
                Json::Obj(vec![
                    ("text".into(), Json::Str(text)),
                    ("completed".into(), Json::Bool(completed)),
                ])
            })
            .collect();
        Json::Obj(vec![
            ("type".into(), Json::Str("item.updated".into())),
            (
                "item".into(),
                Json::Obj(vec![
                    ("id".into(), Json::Str(format!("plan-{}", self.turn_id))),
                    ("type".into(), Json::Str("todo_list".into())),
                    ("items".into(), Json::Arr(items)),
                ]),
            ),
        ])
        .stringify()
    }

    fn completed_event(&self) -> String {
        let mut entries = vec![("type".into(), Json::Str("turn.completed".into()))];
        if self.saw_usage {
            entries.push((
                "usage".into(),
                Json::Obj(vec![
                    ("input_tokens".into(), Json::Num(self.usage.input)),
                    ("cached_input_tokens".into(), Json::Num(self.usage.cached_input)),
                    ("output_tokens".into(), Json::Num(self.usage.output)),
                    ("reasoning_output_tokens".into(), Json::Num(self.usage.reasoning_output)),
                ]),
            ));
        }
        Json::Obj(entries).stringify()
    }
}

/// `{ type, item: toExecItem(item) }`; an absent item is left out, as
/// `JSON.stringify` drops `undefined`.
fn item_event(kind: &str, item: Option<&Json>) -> String {
    let mut entries = vec![("type".into(), Json::Str(kind.into()))];
    if let Some(item) = item {
        entries.push(("item".into(), to_exec_item(item)));
    }
    Json::Obj(entries).stringify()
}

/// App-server file changes carry `kind: { type }`; exec items carry the flat
/// `kind` string (`update` when neither says).
pub fn to_exec_item(item: &Json) -> Json {
    let Json::Obj(entries) = item else {
        return item.clone();
    };
    if item.get("type").and_then(Json::as_str) != Some("fileChange") {
        return item.clone();
    }
    let Some(changes) = item.get("changes").and_then(Json::as_array) else {
        return item.clone();
    };
    let changes = changes.iter().map(flatten_change_kind).collect();
    Json::Obj(entries.clone()).with_field("changes", Json::Arr(changes))
}

/// `{ ...change, kind }` with the flattened kind: a string `kind` as is,
/// else `kind.type` as is (any JSON value), else `"update"`.
fn flatten_change_kind(change: &Json) -> Json {
    let kind = match change.get("kind") {
        Some(Json::Str(kind)) => Json::Str(kind.clone()),
        other => other
            .and_then(|k| k.get("type"))
            .filter(|t| !matches!(t, Json::Null))
            .cloned()
            .unwrap_or_else(|| Json::Str("update".into())),
    };
    spread(change).with_field("kind", kind)
}

/// `{ ...value }`: an object's entries, an array's or a string's indexed
/// elements (strings by UTF-16 unit), nothing for other primitives.
fn spread(value: &Json) -> Json {
    match value {
        Json::Obj(_) => value.clone(),
        Json::Arr(items) => Json::Obj(
            items.iter().enumerate().map(|(i, item)| (i.to_string(), item.clone())).collect(),
        ),
        Json::Str(text) => Json::Obj(
            text.encode_utf16()
                .enumerate()
                .map(|(i, unit)| (i.to_string(), Json::Str(String::from_utf16_lossy(&[unit]))))
                .collect(),
        ),
        _ => Json::Obj(Vec::new()),
    }
}

trait WithField {
    /// `obj[key] = value`: replaced in place, else appended.
    fn with_field(self, key: &str, value: Json) -> Json;
}

impl WithField for Json {
    fn with_field(self, key: &str, value: Json) -> Json {
        let Json::Obj(mut entries) = self else {
            return self;
        };
        match entries.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1 = value,
            None => entries.push((key.to_owned(), value)),
        }
        Json::Obj(entries)
    }
}

/// JavaScript truthiness of a parsed value.
fn truthy(value: &Json) -> bool {
    match value {
        Json::Null => false,
        Json::Bool(value) => *value,
        Json::Num(value) => *value != 0.0 && !value.is_nan(),
        Json::Str(value) => !value.is_empty(),
        Json::Arr(_) | Json::Obj(_) => true,
    }
}

/// `value ?? 0` for a token count. Codex sends integers; anything that is not
/// a number counts 0 (JavaScript would concatenate a string).
fn count(value: Option<&Json>) -> f64 {
    match value {
        Some(Json::Num(value)) => *value,
        _ => 0.0,
    }
}

/// `String(value)` for a parsed JSON value.
fn js_string(value: &Json) -> String {
    match value {
        Json::Null => "null".into(),
        Json::Bool(value) => value.to_string(),
        Json::Num(value) => {
            let mut out = String::new();
            write_js_number(&mut out, *value);
            out
        }
        Json::Str(value) => value.clone(),
        Json::Arr(items) => items
            .iter()
            .map(|item| if matches!(item, Json::Null) { String::new() } else { js_string(item) })
            .collect::<Vec<_>>()
            .join(","),
        Json::Obj(_) => "[object Object]".into(),
    }
}

/// SDK-style input (a string, or `text` / `local_image` parts) as app-server
/// `UserInput` items, as JSON text. `None` when `input` is not a string or an
/// array.
pub fn app_server_input(input: &Json) -> Option<String> {
    let text_item = |text: Json| {
        Json::Obj(vec![
            ("type".into(), Json::Str("text".into())),
            ("text".into(), text),
            ("text_elements".into(), Json::Arr(Vec::new())),
        ])
    };
    let items = match input {
        Json::Str(text) => vec![text_item(Json::Str(text.clone()))],
        Json::Arr(parts) => parts
            .iter()
            .map(|part| {
                if part.get("type").and_then(Json::as_str) == Some("text") {
                    text_item(part.get("text").cloned().unwrap_or(Json::Null))
                } else {
                    let mut entries = vec![("type".into(), Json::Str("localImage".into()))];
                    if let Some(path) = part.get("path") {
                        entries.push(("path".into(), path.clone()));
                    }
                    Json::Obj(entries)
                }
            })
            .collect(),
        _ => return None,
    };
    Some(Json::Arr(items).stringify())
}

#[cfg(test)]
mod tests;
