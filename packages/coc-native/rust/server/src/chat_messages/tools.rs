//! Tool calls of a message: what CoC's own tools mean in the chat (coc-api's
//! `tool-meaning.ts`) and the caps a reader asks for (`tool-output.ts`).

use std::collections::HashSet;

use coc_api::v1::part::Kind;
use coc_api::v1::turn_timeline_entry::Kind as TimelineKind;
use coc_api::v1::{
    ChatRelay, Message, Part, ThreadResult, ThreadResultPullRequest, ToolCall, ToolCallMeaning,
    ToolCallStatus, Turn, TurnToolCall,
};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::ralph::json::Js;

use super::file_edits::file_edits;
use super::values::{is_true, object, string, text};

/// The keys a call or its answer names another chat by.
const CHAT_KEYS: [&str; 6] = ["thread", "thread_id", "threadId", "chat_id", "chatId", "processId"];
/// What besides its text makes two messages the same.
const DELIVERY_KEYS: [&str; 5] = ["workspaceId", "mode", "model", "effortTier", "deliveryMode"];

fn trimmed(value: &Js, key: &str) -> String {
    js_trim(text(value, key)).to_owned()
}

fn or(first: String, second: impl FnOnce() -> String) -> String {
    if first.is_empty() {
        second()
    } else {
        first
    }
}

/// The object a JSON text holds; an empty one for anything else.
fn parse(json: &str) -> Option<Js> {
    Js::parse(json).filter(|value| matches!(value, Js::Obj(_)))
}

fn add_once(out: &mut Vec<String>, value: String) {
    if !value.is_empty() && !out.contains(&value) {
        out.push(value);
    }
}

fn status(call: &ToolCall) -> ToolCallStatus {
    call.status()
}

fn relay(name: &str, call: &ToolCall, input: &Js, output: Option<&Js>) -> ChatRelay {
    let stopped = name == "cancel_thread" || string(input, "action") == Some("cancel");
    let mut error = output.map_or(String::new(), |output| trimmed(output, "error"));
    // A call that failed outright answers with the error alone.
    if error.is_empty() && status(call) == ToolCallStatus::Failed {
        let said = if output.is_some() { "" } else { js_trim(&call.output) };
        error = or(said.to_owned(), || if stopped { "Not stopped" } else { "Not sent" }.to_owned());
    }
    ChatRelay {
        stopped,
        to_project_chat: output.is_some_and(|output| is_true(output, "orchestrator")),
        text: match stopped {
            true => String::new(),
            false => or(trimmed(input, "content"), || trimmed(input, "message")),
        },
        error,
        ..Default::default()
    }
}

/// `/"decision_id"\s*:\s*"(dec_\w+)"/`.
fn decision_id(output: &str) -> Option<String> {
    output.match_indices("\"decision_id\"").find_map(|(at, key)| {
        let trim = |text| -> &str { coc_native_core::forge_utils::js_trim_start(text) };
        let rest = trim(trim(&output[at + key.len()..]).strip_prefix(':')?).strip_prefix('"')?;
        let (id, _) = rest.split_once('"')?;
        let name = id.strip_prefix("dec_")?;
        let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
        (!name.is_empty() && name.bytes().all(word)).then(|| id.to_owned())
    })
}

fn meaning(call: &ToolCall) -> Option<ToolCallMeaning> {
    let name = &call.name;
    let name = name.strip_prefix("mcp__coc_llm_tools__").unwrap_or(name);
    let name = match name.len() == call.name.len() {
        true => name.strip_prefix("coc_llm_tools-").unwrap_or(name),
        false => name,
    };
    let done = status(call) == ToolCallStatus::Succeeded;
    let input_text = |key| parse(&call.input_json).map_or(String::new(), |v| trimmed(&v, key));
    let set = |text: String| Some(text).filter(|text| done && !text.is_empty());
    match name {
        "react" => set(input_text("emoji"))
            .map(|reaction| ToolCallMeaning { reaction, ..Default::default() }),
        "task_complete" => set(or(js_trim(&call.output).to_owned(), || input_text("summary")))
            .map(|summary| ToolCallMeaning { summary, ..Default::default() }),
        "request_decision" | "propose_linked_pull_requests" => set(decision_id(&call.output)?)
            .map(|decision_id| ToolCallMeaning { decision_id, ..Default::default() }),
        "start_thread" | "cancel_thread" | "send_message" | "send_to_conversation" => {
            let input = parse(&call.input_json).unwrap_or(Js::Obj(Vec::new()));
            let output = parse(&call.output);
            let mut chat_ids = Vec::new();
            for source in output.iter().chain([&input]) {
                CHAT_KEYS.iter().for_each(|key| add_once(&mut chat_ids, trimmed(source, key)));
            }
            let title = output.as_ref().map_or(String::new(), |output| trimmed(output, "title"));
            Some(ToolCallMeaning {
                chat_ids,
                chat_title: or(title, || trimmed(&input, "title")),
                relay: (name != "start_thread").then(|| relay(name, call, &input, output.as_ref())),
                ..Default::default()
            })
        }
        _ => None,
    }
}

struct Sent {
    ids: Vec<String>,
    payload: String,
    key: String,
    confirmed: bool,
}

/// Fills `meaning` on a reply's tool calls. `denied`: part ids of calls the
/// user refused; those were never sent, so they stay plain tool calls.
pub fn add_meanings(parts: &mut [Part], denied: &HashSet<String>) {
    let mut delivered: Vec<Sent> = Vec::new();
    // Newest first: a send that never started is settled by the same message
    // going through later.
    for part in parts.iter_mut().rev().filter(|part| !denied.contains(&part.id)) {
        let Some(Kind::ToolCall(call)) = &mut part.kind else { continue };
        call.meaning = meaning(call);
        let succeeded = status(call) == ToolCallStatus::Succeeded;
        let Some(meaning) = &mut call.meaning else { continue };
        let Some(relay) = meaning.relay.as_mut().filter(|relay| !relay.stopped) else { continue };
        let input = parse(&call.input_json).unwrap_or(Js::Obj(Vec::new()));
        let output = parse(&call.output);
        let set = |key: &str| input.get(key).filter(|value| !value.is_nullish()).cloned();
        let content = set("content").unwrap_or_else(|| input.prop("message"));
        let mut payload = vec![content, set("attachments").unwrap_or(Js::Arr(Vec::new()))];
        payload.extend(DELIVERY_KEYS.iter().map(|key| input.prop(key)));
        let payload = Js::Arr(payload).to_json();
        if !relay.error.is_empty() {
            let not_started = output
                .as_ref()
                .is_some_and(|output| string(output, "dispatchState") == Some("not-started"));
            relay.retried = not_started
                && delivered.iter().any(|sent| {
                    sent.confirmed
                        && sent.payload == payload
                        && sent.ids.iter().any(|id| meaning.chat_ids.contains(id))
                });
        } else if succeeded && !meaning.chat_ids.is_empty() {
            let same = delivered.iter().find(|sent| sent.payload == payload);
            let key = same.map_or(&part.id, |sent| &sent.key).clone();
            if !relay.text.is_empty() && !relay.to_project_chat {
                relay.delivery_key = key.clone();
            }
            // Only a message that reached a chat already there names its turn:
            // that settles a retry.
            let confirmed = output.is_some_and(|o| matches!(o.get("turnIndex"), Some(Js::Num(_))));
            delivered.push(Sent { ids: meaning.chat_ids.clone(), payload, key, confirmed });
        }
    }
}

/// One thread's result from the JSON the server posts it as; an unreadable
/// one is empty rather than shown raw.
pub fn thread_result(entry: &Js) -> ThreadResult {
    let outcome = or(trimmed(entry, "outcome"), || "completed".to_owned());
    let (reason, summary) = (trimmed(entry, "reason"), trimmed(entry, "summary"));
    let waiting = outcome == "waiting";
    let mut chat_ids = Vec::new();
    if let Some(thread) = object(entry, "thread") {
        ["processId", "threadId"]
            .iter()
            .for_each(|key| add_once(&mut chat_ids, trimmed(thread, key)));
    }
    let pull_requests = match entry.get("pullRequests") {
        Some(Js::Arr(items)) => items.as_slice(),
        _ => &[],
    };
    ThreadResult {
        title: trimmed(entry, "title"),
        // A waiting thread's latest reply is its question; otherwise why it
        // stopped wins.
        text: if waiting { or(summary, || reason) } else { or(reason, || summary) },
        problem: match outcome.as_str() {
            "completed" | "waiting" | "running" => "",
            "failed" => "Failed",
            "cancelled" => "Cancelled",
            "capped" => "Stopped at its limit",
            other => other,
        }
        .to_owned(),
        outcome,
        chat_ids,
        ask_batch_id: if waiting { trimmed(entry, "askBatchId") } else { String::new() },
        pull_requests: pull_requests
            .iter()
            .map(|pr| ThreadResultPullRequest {
                name: trimmed(pr, "name"),
                url: trimmed(pr, "url"),
                state: trimmed(pr, "state"),
            })
            .filter(|pr| !pr.name.is_empty())
            .collect(),
    }
}

/// A tool's name without the MCP server prefix it may carry.
fn bare_name(name: &str) -> &str {
    let name = match name.starts_with("mcp__") {
        true => name.rsplit_once("__").map_or(name, |(_, name)| name),
        false => name,
    };
    name.rsplit_once('-').map_or(name, |(_, name)| name)
}

/// `text` cut to `max` UTF-8 bytes, as a `TextDecoder` reads the rest.
fn cut(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let end = (0..=max).rev().find(|&at| text.is_char_boundary(at)).unwrap_or(0);
    let kept = &text[..end];
    let kept = if end == max { kept.strip_suffix('\u{fffd}').unwrap_or(kept) } else { kept };
    kept.strip_prefix('\u{feff}').unwrap_or(kept)
}

fn cut_strings(value: &mut Js, max: usize) {
    match value {
        Js::Str(text) => {
            let kept = cut(text, max);
            if kept.len() < text.len() {
                *text = kept.to_owned();
            }
        }
        Js::Arr(items) => items.iter_mut().for_each(|item| cut_strings(item, max)),
        Js::Obj(fields) => fields.iter_mut().for_each(|(_, value)| cut_strings(value, max)),
        _ => {}
    }
}

/// Tool input that stays valid JSON: each string in it is cut. Input that is
/// still more than four times the cap after that, or isn't JSON, is dropped.
fn limit_input(input: &str, max: usize) -> Option<String> {
    if input.len() <= max {
        return None;
    }
    let Some(mut value) = Js::parse(input) else { return Some(String::new()) };
    cut_strings(&mut value, max);
    let cut = value.to_json();
    Some(if cut.len() <= max.saturating_mul(4) { cut } else { String::new() })
}

fn keeps(keep: &[String], name: &str) -> bool {
    keep.iter().any(|kept| bare_name(kept) == bare_name(name))
}

fn limit_call(call: &mut TurnToolCall, max: usize, keep: &[String]) {
    if keeps(keep, &call.name) {
        return;
    }
    for text in [&mut call.result, &mut call.error].into_iter().flatten() {
        let kept = cut(text, max);
        if kept.len() < text.len() {
            *text = kept.to_owned();
        }
    }
}

/// A turn's tool results and errors capped, in `tool_calls` and in the timeline
/// events (`limit_turn_outputs` in coc-api's `tool-output.ts`). Args stay whole.
pub fn limit_turn_outputs(turn: &mut Turn, max: Option<i32>, keep: &[String]) {
    let Some(max) = max else { return };
    // A reply still streaming keeps its whole outputs: the live updates carry them whole too.
    if turn.streaming {
        return;
    }
    let max = usize::try_from(max).unwrap_or(0);
    for call in &mut turn.tool_calls {
        limit_call(call, max, keep);
    }
    for entry in &mut turn.timeline {
        if let Some(TimelineKind::Tool(event)) = &mut entry.kind {
            if let Some(call) = &mut event.call {
                limit_call(call, max, keep);
            }
        }
    }
}

/// Every tool call's output capped, as `tool_output_max_bytes` asks (unset =
/// unchanged, 0 = no output).
pub fn limit_outputs(message: &mut Message, max: Option<i32>, keep: &[String]) {
    let Some(max) = max else { return };
    let max = usize::try_from(max).unwrap_or(0);
    for part in &mut message.parts {
        let Some(Kind::ToolCall(call)) = &mut part.kind else { continue };
        if keeps(keep, &call.name) {
            continue;
        }
        call.output = cut(&call.output, max).to_owned();
        if let Some(input) = limit_input(&call.input_json, max) {
            call.input_json = input;
        }
    }
}

/// What each file edit changed, read before its input is cut, when the caller
/// asks for tool details.
pub fn add_file_edits(message: &mut Message, max: Option<i32>) {
    let Some(max) = max.and_then(|max| usize::try_from(max).ok()).filter(|max| *max > 0) else {
        return;
    };
    for part in &mut message.parts {
        if let Some(Kind::ToolCall(call)) = &mut part.kind {
            call.file_edits = file_edits(&call.input_json, max);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_a_turns_results_in_both_places_and_keeps_named_tools() {
        let call = |name: &str| TurnToolCall {
            name: name.to_owned(),
            result: Some("é".repeat(100)),
            ..Default::default()
        };
        let event = coc_api::v1::TurnTimelineEntry {
            timestamp: None,
            kind: Some(TimelineKind::Tool(coc_api::v1::ToolEvent {
                kind: 0,
                call: Some(call("bash")),
            })),
        };
        let mut turn = Turn {
            tool_calls: vec![call("bash"), call("coc_llm_tools-task_complete")],
            timeline: vec![event],
            ..Default::default()
        };
        limit_turn_outputs(&mut turn, Some(11), &["task_complete".to_owned()]);
        assert_eq!(turn.tool_calls[0].result.as_deref(), Some("é".repeat(5).as_str()));
        assert_eq!(turn.tool_calls[1].result.as_deref(), Some("é".repeat(100).as_str()));
        let Some(TimelineKind::Tool(event)) = &turn.timeline[0].kind else { panic!() };
        assert_eq!(event.call.as_ref().unwrap().result.as_deref(), Some("é".repeat(5).as_str()));
        limit_turn_outputs(&mut turn, None, &[]);
        assert_eq!(turn.tool_calls[0].result.as_deref(), Some("é".repeat(5).as_str()));
    }

    #[test]
    fn cuts_text_like_a_text_decoder() {
        assert_eq!(cut("abc", 3), "abc");
        assert_eq!(cut("abc", 2), "ab");
        assert_eq!(cut("a😀b", 4), "a");
        assert_eq!(cut("a😀b", 5), "a😀");
        assert_eq!(cut("a\u{fffd}b", 4), "a");
        assert_eq!(cut("\u{feff}abc", 4), "a");
        assert_eq!(cut("é", 0), "");
    }

    #[test]
    fn finds_the_decision_a_call_posted() {
        let id = |text: &str| decision_id(text);
        assert_eq!(id(r#"{"decision_id" : "dec_a1"}"#).as_deref(), Some("dec_a1"));
        assert_eq!(id(r#"{"decision_id":"dec_"}"#), None);
        assert_eq!(id(r#"{"decision_id":"x","decision_id":"dec_b"}"#).as_deref(), Some("dec_b"));
    }

    #[test]
    fn bare_names() {
        assert_eq!(bare_name("mcp__coc_llm_tools__start_thread"), "start_thread");
        assert_eq!(bare_name("coc_llm_tools-start_thread"), "start_thread");
        assert_eq!(bare_name("Edit"), "Edit");
    }
}
