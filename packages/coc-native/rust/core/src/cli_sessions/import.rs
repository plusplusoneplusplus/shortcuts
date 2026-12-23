//! A Copilot CLI session as a chat: its reconstructed history copied into a
//! new, idle `chat` process bound to the same Copilot session id, so
//! follow-ups resume that session through the normal per-turn resume path.

use super::one_line;
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::forge_utils::js_trim;
use crate::llm_tools::items;
use crate::ralph::json::Js;
use crate::repo_groups::values::date_parse;
use crate::schedules::iso_from_ms;

const PREVIEW_MAX: usize = 80;

/// What the caller decides about the chat.
#[derive(Clone, Debug, Default)]
pub struct NewChat {
    pub id: String,
    pub workspace_id: String,
    /// The repo root; the chat runs follow-ups here.
    pub working_directory: Option<String>,
    /// Milliseconds since the epoch.
    pub now: f64,
}

fn preview(text: &str) -> String {
    let line = one_line(text);
    if utf16_len(&line) > PREVIEW_MAX {
        format!("{}...", utf16_prefix(&line, PREVIEW_MAX - 3))
    } else {
        line
    }
}

fn time(value: &Js, fallback: f64) -> f64 {
    match value {
        Js::Str(text) => Some(date_parse(text)).filter(|ms| ms.is_finite()).unwrap_or(fallback),
        _ => fallback,
    }
}

fn iso(ms: f64) -> Js {
    iso_from_ms(ms).map_or(Js::Null, Js::Str)
}

fn tool_call(call: &Js, fallback: f64) -> Js {
    let args = match call.prop("args") {
        args @ Js::Obj(_) => args,
        Js::Undef => Js::Obj(Vec::new()),
        value => Js::obj(vec![("value", value)]),
    };
    let mut out = Js::obj(vec![
        ("id", call.prop("id")),
        ("name", call.prop("toolName")),
        ("status", call.prop("status")),
        ("startTime", iso(time(&call.prop("startTime"), fallback))),
    ]);
    let end = call.prop("endTime");
    if end.truthy() {
        out.set("endTime", iso(time(&end, fallback)));
    }
    out.set("args", args);
    copy(&mut out, call, &["result", "error"]);
    out
}

fn copy(out: &mut Js, from: &Js, keys: &[&str]) {
    for key in keys {
        if let Some(value) = from.get(key).filter(|value| **value != Js::Undef) {
            out.set(key, value.clone());
        }
    }
}

fn timeline_item(item: &Js, fallback: f64) -> Js {
    let mut out = Js::obj(vec![
        ("type", item.prop("type")),
        ("timestamp", iso(time(&item.prop("timestamp"), fallback))),
    ]);
    copy(&mut out, item, &["content"]);
    let call = item.prop("toolCall");
    if call.truthy() {
        out.set("toolCall", tool_call(&call, fallback));
    }
    out
}

/// Reasoning as a Markdown quote: chat turns have no place of their own for it.
fn reasoning(thinking: &str) -> String {
    let quoted: Vec<String> = thinking
        .split('\n')
        .map(|line| if line.is_empty() { ">".to_owned() } else { format!("> {line}") })
        .collect();
    format!("> 🧠 **Reasoning**\n>\n{}\n\n", quoted.join("\n"))
}

/// One chat turn and its time. A turn without a time has the one before it.
fn turn(index: usize, source: &Js, last: f64) -> (Js, f64) {
    let at = time(&source.prop("timestamp"), last);
    let mut timeline: Vec<Js> =
        items(&source.prop("timeline")).iter().map(|item| timeline_item(item, at)).collect();
    let mut content = match source.prop("content") {
        Js::Str(text) => text,
        _ => String::new(),
    };
    let role = source.prop("role");
    if let (true, Js::Str(thinking)) = (role == Js::str("assistant"), source.prop("thinking")) {
        if !thinking.is_empty() {
            let quote = reasoning(&thinking);
            content.insert_str(0, &quote);
            timeline.insert(
                0,
                Js::obj(vec![
                    ("type", Js::str("content")),
                    ("timestamp", iso(at)),
                    ("content", Js::Str(quote)),
                ]),
            );
        }
    }
    let mut out = Js::obj(vec![
        ("role", role),
        ("content", Js::Str(content)),
        ("timestamp", iso(at)),
        ("turnIndex", Js::Num(index as f64)),
        ("timeline", Js::Arr(timeline)),
        ("provider", Js::str("copilot")),
    ]);
    let calls = source.prop("toolCalls");
    if !items(&calls).is_empty() {
        let calls = items(&calls).iter().map(|call| tool_call(call, at)).collect();
        out.set("toolCalls", Js::Arr(calls));
    }
    if !items(&source.prop("images")).is_empty() {
        copy(&mut out, source, &["images"]);
    }
    if source.prop("model").truthy() {
        copy(&mut out, source, &["model"]);
    }
    (out, at)
}

/// The idle, completed `chat` process that stands for CLI session `session_id`.
/// `title` is the CLI's summary or first prompt; dates are ISO text.
pub fn build_chat(session_id: &str, title: Option<&str>, conversation: &Js, chat: &NewChat) -> Js {
    let mut last = chat.now;
    let mut turns = Vec::new();
    for (index, source) in items(conversation).iter().enumerate() {
        let (turn, at) = turn(index, source, last);
        turns.push(turn);
        last = at;
    }
    let first_user = turns
        .iter()
        .find(|turn| turn.prop("role") == Js::str("user"))
        .map_or_else(String::new, |turn| turn.prop("content").js_string());
    let model = turns.iter().rev().map(|turn| turn.prop("model")).find(Js::truthy);
    let title = match title.map(js_trim).filter(|title| !title.is_empty()) {
        Some(title) => title.to_owned(),
        None if !first_user.is_empty() => first_user.clone(),
        None => format!("Copilot session {session_id}"),
    };
    let start = turns.first().map_or_else(|| iso(chat.now), |turn| turn.prop("timestamp"));
    let mut out = Js::obj(vec![
        ("id", Js::str(&chat.id)),
        ("type", Js::str("chat")),
        (
            "promptPreview",
            Js::Str(preview(if first_user.is_empty() { &title } else { &first_user })),
        ),
        ("fullPrompt", Js::Str(first_user)),
        ("status", Js::str("completed")),
        ("startTime", start),
        ("endTime", iso(last)),
        ("title", Js::Str(preview(&title))),
    ]);
    if let Some(folder) = chat.working_directory.as_deref().filter(|folder| !folder.is_empty()) {
        out.set("workingDirectory", Js::str(folder));
    }
    out.set("sdkSessionId", Js::str(session_id));
    out.set(
        "activeProviderSession",
        Js::obj(vec![
            ("provider", Js::str("copilot")),
            ("sessionId", Js::str(session_id)),
            ("segmentId", Js::Str(format!("import-{session_id}"))),
            ("firstTurnIndex", Js::Num(0.0)),
            ("boundAt", iso(chat.now)),
        ]),
    );
    out.set("conversationTurns", Js::Arr(turns));
    let mut metadata = Js::obj(vec![
        ("type", Js::str("chat")),
        ("workspaceId", Js::str(&chat.workspace_id)),
        ("provider", Js::str("copilot")),
    ]);
    if let Some(model) = model {
        metadata.set("model", model);
    }
    metadata.set(
        "importedFrom",
        Js::obj(vec![
            ("provider", Js::str("copilot")),
            ("nativeSessionId", Js::str(session_id)),
            ("importedAt", iso(chat.now)),
        ]),
    );
    out.set("metadata", metadata);
    out
}
