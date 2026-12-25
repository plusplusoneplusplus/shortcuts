//! The final answer and latest progress note of a chat's newest request,
//! computed from stored conversation turns (JSON records).

use std::sync::LazyLock;

use regress::Regex;
use serde_json::Value;

use super::js_trim;

/// Tools a reply ends with that never replace its text.
pub(crate) const EPILOGUE_TOOLS: [&str; 3] = ["suggest_follow_ups", "react", "update_checklist"];

static PARAGRAPH_BREAK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n\s*\n").expect("valid pattern"));
static WHITESPACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("valid pattern"));
static TRAILING_PUNCTUATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[.;:!]+$").expect("valid pattern"));

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn text(value: Option<&Value>) -> &str {
    value.and_then(Value::as_str).unwrap_or("")
}

fn role(turn: &Value) -> &str {
    text(turn.get("role"))
}

fn normalize_tool_name(name: &str) -> &str {
    let name = name.strip_prefix("mcp__coc_llm_tools__").unwrap_or(name);
    name.strip_prefix("coc_llm_tools-").unwrap_or(name)
}

fn timeline(turn: &Value) -> &[Value] {
    turn.get("timeline").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn is_tool_item(kind: &str) -> bool {
    matches!(kind, "tool-start" | "tool-complete" | "tool-failed")
}

/// Final text of the latest request: `None` when `turns` has no response to it,
/// `""` when the last response has no final text.
pub fn final_reply_text(turns: &[Value]) -> Option<String> {
    for turn in turns.iter().rev() {
        match role(turn) {
            "user" => {
                if truthy(turn.get("steered")) {
                    continue;
                }
                break;
            }
            "assistant" => {}
            _ => continue,
        }
        if truthy(turn.get("displayOnly")) || truthy(turn.get("historical")) {
            continue;
        }
        if truthy(turn.get("streaming")) || truthy(turn.get("interrupted")) {
            return Some(String::new());
        }
        let items = timeline(turn);
        if items.is_empty() {
            return Some(js_trim(text(turn.get("content"))).to_string());
        }
        let (mut body, mut completion) = (String::new(), String::new());
        for item in items {
            let kind = text(item.get("type"));
            if kind == "content" {
                body.push_str(text(item.get("content")));
            } else if is_tool_item(kind) {
                let call = item.get("toolCall");
                let name = normalize_tool_name(text(call.and_then(|c| c.get("name"))));
                if EPILOGUE_TOOLS.contains(&name) {
                    continue;
                }
                body.clear();
                completion.clear();
                let call = call.filter(|c| c.is_object());
                if let Some(call) = call.filter(|c| {
                    name == "task_complete"
                        && kind == "tool-complete"
                        && text(c.get("status")) == "completed"
                        && !truthy(c.get("error"))
                        && !truthy(c.get("parentToolCallId"))
                }) {
                    let result = js_trim(text(call.get("result")));
                    let summary =
                        call.get("args").and_then(|a| a.get("summary")).and_then(Value::as_str);
                    completion = if !result.is_empty() {
                        result.to_string()
                    } else {
                        summary.map(|s| js_trim(s).to_string()).unwrap_or_default()
                    };
                }
            } else if kind == "steering" {
                body.clear();
                completion.clear();
            }
        }
        let body = js_trim(&body);
        return Some(if body.is_empty() { completion } else { body.to_string() });
    }
    None
}

fn comparable(text: &str) -> String {
    let collapsed = WHITESPACE.replace_all(text, " ");
    let stripped = TRAILING_PUNCTUATION.replace(&collapsed, "");
    js_trim(&stripped).to_lowercase()
}

fn tool_blurb(item: &Value) -> String {
    let args = item.get("toolCall").and_then(|c| c.get("args"));
    let value = args
        .and_then(|a| a.get("description").filter(|v| !v.is_null()).or_else(|| a.get("intent")))
        .and_then(Value::as_str);
    value.map(comparable).unwrap_or_default()
}

/// Newest finished progress note of the latest response; falls back to the
/// previous request's reply. `""` when there is none.
pub fn latest_note_text(turns: &[Value]) -> String {
    for (i, turn) in turns.iter().enumerate().rev() {
        match role(turn) {
            "user" => {
                if truthy(turn.get("steered")) {
                    continue;
                }
                return previous_reply(&turns[..i]);
            }
            "assistant" => {}
            _ => continue,
        }
        if truthy(turn.get("displayOnly")) || truthy(turn.get("historical")) {
            continue;
        }
        let streaming = truthy(turn.get("streaming"));
        let items = timeline(turn);
        let mut latest: Option<String> = None;
        if items.is_empty() {
            let content = text(turn.get("content"));
            let mut paragraphs: Vec<&str> = Vec::new();
            let mut at = 0;
            for m in PARAGRAPH_BREAK.find_iter(content) {
                paragraphs.push(&content[at..m.start()]);
                at = m.end();
            }
            paragraphs.push(&content[at..]);
            let paragraphs: Vec<&str> =
                paragraphs.into_iter().map(js_trim).filter(|p| !p.is_empty()).collect();
            // While streaming, the last paragraph may still be growing.
            latest = paragraphs
                .len()
                .checked_sub(if streaming { 2 } else { 1 })
                .map(|n| paragraphs[n].to_string());
        } else {
            let mut note = String::new();
            let mut close = |note: &mut String, blurb: Option<&str>| {
                let finished = js_trim(note).to_string();
                note.clear();
                if !finished.is_empty()
                    && blurb.is_none_or(|b| b.is_empty() || comparable(&finished) != b)
                {
                    latest = Some(finished);
                }
            };
            for item in items {
                let kind = text(item.get("type"));
                if kind == "content" {
                    note.push_str(text(item.get("content")));
                } else if is_tool_item(kind) || kind == "steering" {
                    close(&mut note, Some(&tool_blurb(item)));
                }
            }
            if !streaming {
                close(&mut note, None);
            }
        }
        return latest.unwrap_or_else(|| previous_reply(&turns[..i]));
    }
    String::new()
}

fn previous_reply(turns: &[Value]) -> String {
    for i in (0..turns.len()).rev() {
        if role(&turns[i]) == "user" {
            continue;
        }
        let before = &turns[..=i];
        return final_reply_text(before)
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| latest_note_text(before));
    }
    String::new()
}
