//! Codex thread items as CoC tool calls: shell commands, file changes, MCP
//! and dynamic tool calls, web searches and collab-agent calls become
//! `{ id, toolName, parameters, result | error }`; a `todo_list` item becomes
//! the checklist entries the dashboard's card shows.
//!
//! Ported from `CodexSDKService.normalizeCodexToolItem` and its helpers
//! (`codex-sdk-service.ts`). The caller keeps the per-turn bookkeeping
//! (started/completed sets, tool-call map, todo snapshots) and the file-change
//! diff enrichment, which reads the working tree.
//!
//! Deviations from the TypeScript, all for input it would have thrown on or
//! misread: an item whose `type` or `id` is not a non-empty string is not a
//! tool call (TypeScript accepted a numeric id and threw on a numeric type),
//! and a `null` entry in `changes` or `content` counts as an empty object.

use crate::tool_result::serialize_with_images;
use crate::transcripts::json::{write_js_number, Json};

/// The MCP server CoC's own LLM tools are served from; their calls keep the
/// tool's arguments as the parameters, unwrapped.
pub const COC_LLM_TOOLS_MCP_SERVER_NAME: &str = "coc_llm_tools";

/// One Codex item as a CoC tool call.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolItem {
    pub id: String,
    pub tool_name: String,
    pub parameters: Json,
    pub outcome: Outcome,
    /// A completed, successful file change: the caller replaces
    /// `parameters` with its diff-enriched `changes`.
    pub enrich_changes: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    /// `result` (absent when the call produced no output).
    Result(Option<String>),
    Error(String),
}

/// `type` without `_` / `-`, lower-cased: `command_execution` and
/// `commandExecution` both read `commandexecution`.
pub fn item_kind(item: &Json) -> Option<String> {
    let kind = item.get("type")?.as_str()?;
    if kind.is_empty() {
        return None;
    }
    Some(normalize_type(kind))
}

/// Whether the item is Codex's `todo_list`.
pub fn is_todo_list(item: &Json) -> bool {
    item_kind(item).as_deref() == Some("todolist")
}

/// A `todo_list` item's entries as `[{ text, completed }]`, blank entries
/// dropped. `None` when the item has no id or no entries.
pub fn todo_items(item: &Json) -> Option<Json> {
    non_empty_str(item.get("id"))?;
    let entries: Vec<Json> = item
        .get("items")
        .and_then(Json::as_array)
        .unwrap_or_default()
        .iter()
        .filter_map(|entry| {
            let text = entry.get("text").and_then(Json::as_str).unwrap_or("");
            if js_trim(text).is_empty() {
                return None;
            }
            let completed = entry.get("completed").is_some_and(truthy);
            Some(Json::Obj(vec![
                ("text".into(), Json::Str(text.into())),
                ("completed".into(), Json::Bool(completed)),
            ]))
        })
        .collect();
    (!entries.is_empty()).then_some(Json::Arr(entries))
}

/// An `item/updated` that already carries a final status (or a `success`
/// flag) is treated as the item's completion.
pub fn is_terminal(item: &Json) -> bool {
    let status = item.get("status");
    is_completed_status(status)
        || is_failed_status(status)
        || matches!(item.get("success"), Some(Json::Bool(_)))
}

/// The tool call an item stands for, or `None` for items that are not tool
/// calls (messages, reasoning, todo lists, unknown types). `completed` is the
/// phase after `is_terminal` promotion.
pub fn normalize(item: &Json, completed: bool) -> Option<ToolItem> {
    let kind = item_kind(item)?;
    let id = non_empty_str(item.get("id"))?.to_owned();
    let tool = |tool_name: &str, parameters: Json, outcome: Outcome| ToolItem {
        id: id.clone(),
        tool_name: tool_name.to_owned(),
        parameters,
        outcome,
        enrich_changes: false,
    };
    match kind.as_str() {
        "commandexecution" => {
            let command = item.get("command").and_then(Json::as_str).unwrap_or("");
            let output =
                string_field(item, &["aggregated_output", "aggregatedOutput"]).unwrap_or("");
            let outcome = if is_failed_status(item.get("status")) {
                Outcome::Error(if output.is_empty() {
                    match number_field(item, &["exit_code", "exitCode"]) {
                        Some(code) => {
                            let mut text = String::from("Command failed with exit code ");
                            write_js_number(&mut text, code);
                            text
                        }
                        None => "Command failed".into(),
                    }
                } else {
                    output.into()
                })
            } else {
                Outcome::Result(Some(output.into()))
            };
            Some(tool("shell", obj(vec![("command", Json::Str(command.into()))]), outcome))
        }
        "filechange" => {
            let changes = item.get("changes").and_then(Json::as_array).unwrap_or_default();
            let failed = is_failed_status(item.get("status"));
            let outcome = if failed {
                Outcome::Error("File change failed".into())
            } else {
                Outcome::Result(Some(summarize_file_changes(changes)))
            };
            let mut normalized =
                tool("apply_patch", obj(vec![("changes", Json::Arr(changes.to_vec()))]), outcome);
            normalized.enrich_changes = completed && !failed;
            Some(normalized)
        }
        "mcptoolcall" => {
            let tool_name = non_empty_str(item.get("tool")).unwrap_or("mcp_tool");
            let server = item.get("server").and_then(Json::as_str);
            let error = error_message(item.get("error")).or_else(|| {
                is_failed_status(item.get("status")).then(|| format!("{tool_name} failed"))
            });
            let arguments = match item.get("arguments") {
                Some(args @ Json::Obj(_)) => args.clone(),
                _ => Json::Obj(Vec::new()),
            };
            let parameters = if server == Some(COC_LLM_TOOLS_MCP_SERVER_NAME) {
                arguments
            } else {
                let mut entries = Vec::new();
                if let Some(server) = server.filter(|s| !s.is_empty()) {
                    entries.push(("server".to_owned(), Json::Str(server.into())));
                }
                entries.push(("arguments".to_owned(), arguments));
                Json::Obj(entries)
            };
            let outcome = match error {
                Some(error) => Outcome::Error(error),
                None => Outcome::Result(stringify_result(item.get("result"))),
            };
            Some(tool(tool_name, parameters, outcome))
        }
        "websearch" => {
            let query = item.get("query").and_then(Json::as_str).unwrap_or("");
            let result = if query.is_empty() {
                "Search completed".to_owned()
            } else {
                format!("Searched: {query}")
            };
            Some(tool(
                "web_search",
                obj(vec![("query", Json::Str(query.into()))]),
                Outcome::Result(Some(result)),
            ))
        }
        "dynamictoolcall" => Some(dynamic_tool_call(item, id)),
        "collabagenttoolcall" | "collabtoolcall" => Some(collab_agent_tool_call(item, id)),
        _ => None,
    }
}

fn dynamic_tool_call(item: &Json, id: String) -> ToolItem {
    let raw_tool_name = string_field(item, &["tool"]).unwrap_or("dynamic_tool");
    let tool_key = normalize_type(raw_tool_name);
    let namespace = string_field(item, &["namespace"]);
    let arguments = normalize_arguments(item.get("arguments"));
    let failed = is_failed_status(item.get("status"))
        || matches!(item.get("success"), Some(Json::Bool(false)));
    let content_items = match item.get("contentItems") {
        None | Some(Json::Null) => item.get("content_items"),
        some => some,
    };
    let output =
        dynamic_content_text(content_items).or_else(|| stringify_result(item.get("result")));
    let error = error_message(item.get("error")).or_else(|| {
        failed.then(|| output.clone().unwrap_or_else(|| format!("{raw_tool_name} failed")))
    });
    // `error ? { error } : { result }`: an empty error string counts as none.
    let outcome = |fallback: Option<String>| match &error {
        Some(error) if !error.is_empty() => Outcome::Error(error.clone()),
        _ => Outcome::Result(output.clone().or(fallback)),
    };

    if tool_key == "spawnagent" || tool_key == "task" {
        let parameters = normalize_agent_parameters(arguments);
        let summary = dynamic_agent_summary(true, &parameters);
        let agent_type = match parameters.get("agent_type") {
            Some(Json::Str(agent_type)) => agent_type.clone(),
            _ => "codex".into(),
        };
        return ToolItem {
            id,
            tool_name: "task".into(),
            parameters: set_field(parameters, "agent_type", Json::Str(agent_type)),
            outcome: outcome(Some(summary)),
            enrich_changes: false,
        };
    }
    if tool_key == "waitagent" || tool_key == "readagent" || tool_key == "wait" {
        let parameters = normalize_agent_parameters(arguments);
        let summary = dynamic_agent_summary(false, &parameters);
        let wait = match parameters.get("wait") {
            None | Some(Json::Null) => Json::Bool(true),
            Some(wait) => wait.clone(),
        };
        return ToolItem {
            id,
            tool_name: "read_agent".into(),
            parameters: set_field(parameters, "wait", wait),
            outcome: outcome(Some(summary)),
            enrich_changes: false,
        };
    }
    let parameters = match namespace {
        Some(namespace) => {
            obj(vec![("namespace", Json::Str(namespace.into())), ("arguments", arguments)])
        }
        None => arguments,
    };
    ToolItem {
        id,
        tool_name: raw_tool_name.into(),
        parameters,
        outcome: outcome(None),
        enrich_changes: false,
    }
}

/// One collab agent's `{ status?, message? }` (`message` may be `null`).
struct AgentState {
    status: Option<String>,
    message: Option<Option<String>>,
}

fn collab_agent_tool_call(item: &Json, id: String) -> ToolItem {
    let tool_name = string_field(item, &["tool"]).unwrap_or("collabAgentToolCall");
    let tool_key = normalize_type(tool_name);
    let receivers = receiver_thread_ids(item);
    let states = agent_states(item);
    let prompt = string_field(item, &["prompt"]);
    let base = collab_agent_parameters(item, &receivers, &states);
    let failed = is_failed_status(item.get("status"));
    let summary = collab_agent_result(tool_name, &receivers, &states);
    let error = error_message(item.get("error")).or_else(|| {
        failed.then(|| summary.clone().unwrap_or_else(|| format!("{tool_name} failed")))
    });
    let outcome = |fallback: String| match &error {
        Some(error) if !error.is_empty() => Outcome::Error(error.clone()),
        _ => Outcome::Result(Some(summary.clone().unwrap_or(fallback))),
    };

    if tool_key == "spawnagent" {
        let mut entries = vec![("agent_type".to_owned(), Json::Str("codex".into()))];
        if let Some(prompt) = prompt {
            entries.push(("description".into(), Json::Str(prompt.into())));
            entries.push(("prompt".into(), Json::Str(prompt.into())));
        }
        entries.extend(base);
        return ToolItem {
            id,
            tool_name: "task".into(),
            parameters: Json::Obj(entries),
            outcome: outcome(collab_spawn_summary(&receivers)),
            enrich_changes: false,
        };
    }
    if tool_key == "wait" {
        let mut entries = base;
        entries.push(("wait".into(), Json::Bool(true)));
        return ToolItem {
            id,
            tool_name: "read_agent".into(),
            parameters: Json::Obj(entries),
            outcome: outcome("Agent wait completed".into()),
            enrich_changes: false,
        };
    }
    let mut entries = vec![("operation".to_owned(), Json::Str(tool_name.into()))];
    if let Some(prompt) = prompt {
        entries.push(("prompt".into(), Json::Str(prompt.into())));
    }
    entries.extend(base);
    ToolItem {
        id,
        tool_name: format!("codex_{}", to_snake_case(tool_name)),
        parameters: Json::Obj(entries),
        outcome: outcome(format!("{tool_name} completed")),
        enrich_changes: false,
    }
}

fn receiver_thread_ids(item: &Json) -> Vec<String> {
    let mut ids: Vec<String> = ["receiverThreadIds", "receiver_thread_ids"]
        .iter()
        .find_map(|key| item.get(key).and_then(Json::as_array))
        .unwrap_or_default()
        .iter()
        .filter_map(|id| non_empty_str(Some(id)).map(str::to_owned))
        .collect();
    for key in ["receiverThreadId", "receiver_thread_id", "newThreadId", "new_thread_id"] {
        if let Some(id) = string_field(item, &[key]) {
            if !ids.iter().any(|known| known == id) {
                ids.push(id.to_owned());
            }
        }
    }
    ids
}

/// `agentsStates` (else `agents_states`) in `Object.entries` order.
fn agent_states(item: &Json) -> Vec<(String, AgentState)> {
    let raw = match item.get("agentsStates") {
        Some(states @ Json::Obj(_)) => Some(states),
        _ => item.get("agents_states"),
    };
    let Some(Json::Obj(entries)) = raw else {
        return Vec::new();
    };
    js_key_order(entries)
        .into_iter()
        .filter_map(|(id, state)| {
            if !state.is_object() {
                return None;
            }
            let status = state.get("status").and_then(Json::as_str).map(str::to_owned);
            let message = match state.get("message") {
                Some(Json::Str(message)) => Some(Some(message.clone())),
                Some(Json::Null) => Some(None),
                _ => None,
            };
            Some((id.to_owned(), AgentState { status, message }))
        })
        .collect()
}

fn find_state<'a>(states: &'a [(String, AgentState)], id: &str) -> Option<&'a AgentState> {
    states.iter().find(|(key, _)| key == id).map(|(_, state)| state)
}

fn collab_agent_parameters(
    item: &Json,
    receivers: &[String],
    states: &[(String, AgentState)],
) -> Vec<(String, Json)> {
    let first = receivers.first();
    let first_state = first.and_then(|id| find_state(states, id));
    let mut entries = Vec::new();
    if let Some(first) = first {
        entries.push(("agent_id".to_owned(), Json::Str(first.clone())));
        entries.push((
            "agent_ids".to_owned(),
            Json::Arr(receivers.iter().map(|id| Json::Str(id.clone())).collect()),
        ));
    }
    for (key, names) in [
        ("sender_thread_id", &["senderThreadId", "sender_thread_id"][..]),
        ("model", &["model"][..]),
        ("reasoning_effort", &["reasoningEffort", "reasoning_effort"][..]),
    ] {
        if let Some(value) = string_field(item, names) {
            entries.push((key.to_owned(), Json::Str(value.into())));
        }
    }
    if !states.is_empty() {
        let states = states
            .iter()
            .map(|(id, state)| {
                let mut fields = Vec::new();
                if let Some(status) = &state.status {
                    fields.push(("status".to_owned(), Json::Str(status.clone())));
                }
                if let Some(message) = &state.message {
                    fields.push((
                        "message".to_owned(),
                        message.as_ref().map_or(Json::Null, |m| Json::Str(m.clone())),
                    ));
                }
                (id.clone(), Json::Obj(fields))
            })
            .collect();
        entries.push(("agents_states".to_owned(), Json::Obj(states)));
    }
    if let Some(status) = first_state.and_then(|s| s.status.as_deref()).filter(|s| !s.is_empty()) {
        entries.push(("agent_status".to_owned(), Json::Str(status.into())));
    }
    if let Some(message) =
        first_state.and_then(|s| s.message.clone().flatten()).filter(|m| !m.is_empty())
    {
        entries.push(("agent_message".to_owned(), Json::Str(message)));
    }
    entries
}

fn collab_spawn_summary(receivers: &[String]) -> String {
    if receivers.is_empty() {
        "Agent started".into()
    } else {
        format!("Agent started with agent_id: {}", receivers.join(", "))
    }
}

fn collab_agent_result(
    tool_name: &str,
    receivers: &[String],
    states: &[(String, AgentState)],
) -> Option<String> {
    let ids: Vec<&str> = if receivers.is_empty() {
        states.iter().map(|(id, _)| id.as_str()).collect()
    } else {
        receivers.iter().map(String::as_str).collect()
    };
    let lines: Vec<String> = ids
        .iter()
        .filter_map(|id| {
            let state = find_state(states, id)?;
            let status = state.status.as_deref().unwrap_or("unknown");
            Some(match state.message.clone().flatten().filter(|m| !m.is_empty()) {
                Some(message) => format!("{id} {status}: {message}"),
                None => format!("{id} {status}"),
            })
        })
        .collect();
    if !lines.is_empty() {
        return Some(lines.join("\n"));
    }
    if normalize_type(tool_name) == "spawnagent" {
        return Some(collab_spawn_summary(receivers));
    }
    (!receivers.is_empty()).then(|| format!("{tool_name} completed for {}", receivers.join(", ")))
}

fn dynamic_agent_summary(spawn: bool, parameters: &Json) -> String {
    let agent_id = parameters.get("agent_id").and_then(Json::as_str);
    match (spawn, agent_id) {
        (true, Some(id)) => format!("Agent started with agent_id: {id}"),
        (true, None) => "Agent started".into(),
        (false, Some(id)) => format!("Agent {id} completed"),
        (false, None) => "Agent wait completed".into(),
    }
}

/// `{ ...arguments }` for an object, `{}` when absent, else
/// `{ arguments: value }` (a `null` included).
fn normalize_arguments(value: Option<&Json>) -> Json {
    match value {
        Some(args @ Json::Obj(_)) => args.clone(),
        None => Json::Obj(Vec::new()),
        Some(other) => obj(vec![("arguments", other.clone())]),
    }
}

/// Copies the first string agent id alias into `agent_id` when it is not a
/// string yet.
fn normalize_agent_parameters(parameters: Json) -> Json {
    if matches!(parameters.get("agent_id"), Some(Json::Str(_))) {
        return parameters;
    }
    let alias = ["agentId", "threadId", "thread_id", "receiverThreadId", "receiver_thread_id"]
        .iter()
        .find_map(|key| parameters.get(key).and_then(Json::as_str).map(str::to_owned));
    match alias {
        Some(id) => set_field(parameters, "agent_id", Json::Str(id)),
        None => parameters,
    }
}

/// Non-empty `text` of each content item, one per line.
fn dynamic_content_text(items: Option<&Json>) -> Option<String> {
    let parts: Vec<&str> =
        items?.as_array()?.iter().filter_map(|item| non_empty_str(item.get("text"))).collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

/// A tool result as display text: image results as `{ content: [...] }`
/// JSON, strings as is, MCP `content` text blocks one per line, anything
/// else as JSON. `None` for a missing or `null` result.
pub fn stringify_result(result: Option<&Json>) -> Option<String> {
    let result = result?;
    if let Some(with_images) = serialize_with_images(result) {
        return Some(with_images);
    }
    match result {
        Json::Null => None,
        Json::Str(text) => Some(text.clone()),
        _ => {
            if let Some(blocks) = result.get("content").and_then(Json::as_array) {
                let parts: Vec<&str> =
                    blocks.iter().filter_map(|block| non_empty_str(block.get("text"))).collect();
                if !parts.is_empty() {
                    return Some(parts.join("\n"));
                }
            }
            Some(result.stringify())
        }
    }
}

/// `kind: path, path` lines, one per change kind in first-seen order.
fn summarize_file_changes(changes: &[Json]) -> String {
    if changes.is_empty() {
        return "File changes applied".into();
    }
    let mut by_kind: Vec<(&str, Vec<&str>)> = Vec::new();
    for change in changes {
        let kind = change.get("kind").and_then(Json::as_str).unwrap_or("update");
        let path = change.get("path").and_then(Json::as_str).unwrap_or("(unknown)");
        match by_kind.iter_mut().find(|(k, _)| *k == kind) {
            Some((_, paths)) => paths.push(path),
            None => by_kind.push((kind, vec![path])),
        }
    }
    by_kind
        .iter()
        .map(|(kind, paths)| format!("{kind}: {}", paths.join(", ")))
        .collect::<Vec<_>>()
        .join("\n")
}

fn error_message(error: Option<&Json>) -> Option<String> {
    match error? {
        Json::Str(message) if !message.is_empty() => Some(message.clone()),
        error @ Json::Obj(_) => non_empty_str(error.get("message")).map(str::to_owned),
        _ => None,
    }
}

fn is_completed_status(status: Option<&Json>) -> bool {
    status.and_then(Json::as_str).is_some_and(|s| s.to_lowercase() == "completed")
}

fn is_failed_status(status: Option<&Json>) -> bool {
    status
        .and_then(Json::as_str)
        .is_some_and(|s| matches!(s.to_lowercase().as_str(), "failed" | "errored"))
}

fn normalize_type(kind: &str) -> String {
    kind.chars().filter(|c| *c != '_' && *c != '-').collect::<String>().to_lowercase()
}

/// `value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase()`.
fn to_snake_case(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let mut split = String::with_capacity(value.len() + 4);
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if (ch.is_ascii_lowercase() || ch.is_ascii_digit())
            && chars.get(index + 1).is_some_and(char::is_ascii_uppercase)
        {
            split.push(ch);
            split.push('_');
            split.push(chars[index + 1]);
            index += 2;
        } else {
            split.push(ch);
            index += 1;
        }
    }
    let mut out = String::with_capacity(split.len());
    let mut in_run = false;
    for ch in split.chars() {
        if ch == '-' || is_js_whitespace(ch) {
            if !in_run {
                out.push('_');
            }
            in_run = true;
        } else {
            out.push(ch);
            in_run = false;
        }
    }
    out.to_lowercase()
}

/// The first field (of `keys`) that is a non-empty string.
fn string_field<'a>(value: &'a Json, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| non_empty_str(value.get(key)))
}

fn number_field(value: &Json, keys: &[&str]) -> Option<f64> {
    keys.iter().find_map(|key| match value.get(key) {
        Some(Json::Num(number)) => Some(*number),
        _ => None,
    })
}

fn non_empty_str(value: Option<&Json>) -> Option<&str> {
    value.and_then(Json::as_str).filter(|s| !s.is_empty())
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

/// `obj[key] = value`: replaced in place, else appended.
fn set_field(value: Json, key: &str, field: Json) -> Json {
    let Json::Obj(mut entries) = value else {
        return value;
    };
    match entries.iter_mut().find(|(k, _)| k == key) {
        Some(entry) => entry.1 = field,
        None => entries.push((key.to_owned(), field)),
    }
    Json::Obj(entries)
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

/// Object keys in `Object.keys` order: array-index keys (canonical integers
/// below 2^32 - 1) ascending first, then the rest in insertion order.
fn js_key_order(entries: &[(String, Json)]) -> Vec<(&str, &Json)> {
    let index_of = |key: &str| -> Option<u32> {
        let index: u32 = key.parse().ok()?;
        (index != u32::MAX && index.to_string() == key).then_some(index)
    };
    let mut indexed: Vec<(u32, &str, &Json)> =
        entries.iter().filter_map(|(k, v)| index_of(k).map(|i| (i, k.as_str(), v))).collect();
    indexed.sort_by_key(|(index, _, _)| *index);
    indexed
        .into_iter()
        .map(|(_, k, v)| (k, v))
        .chain(entries.iter().filter(|(k, _)| index_of(k).is_none()).map(|(k, v)| (k.as_str(), v)))
        .collect()
}

/// `\s` in a JavaScript regular expression (and `String.prototype.trim`).
fn is_js_whitespace(ch: char) -> bool {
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

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

#[cfg(test)]
mod tests;
