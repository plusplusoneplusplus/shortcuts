//! The text of a turn's reply (was coc `server/executors/reply-text.ts`).

use super::{as_str, get, js_trim, truthy};
use serde_json::Value as Json;

/// `getTaskCompleteSummary`: the summary of the turn's last finished
/// top-level `task_complete` call, or `''`.
pub fn task_complete_summary(tool_calls: Option<&Json>) -> String {
    let Some(calls) = tool_calls.and_then(Json::as_array) else {
        return String::new();
    };
    for call in calls.iter().rev() {
        let call = Some(call);
        if as_str(get(call, "name")) != Some("task_complete")
            || truthy(get(call, "parentToolCallId"))
        {
            continue;
        }
        if truthy(get(call, "error")) || as_str(get(call, "status")) != Some("completed") {
            return String::new();
        }
        let from_result = as_str(get(call, "result")).map(js_trim).unwrap_or("");
        if !from_result.is_empty() {
            return from_result.to_owned();
        }
        return as_str(get(get(call, "args"), "summary")).map(js_trim).unwrap_or("").to_owned();
    }
    String::new()
}

/// `resolveReplyText`: the model's text, else the `task_complete` summary.
pub fn resolve_reply_text(response: Option<&Json>, tool_calls: Option<&Json>) -> String {
    match as_str(response) {
        Some(text) if !text.is_empty() => text.to_owned(),
        _ => task_complete_summary(tool_calls),
    }
}
