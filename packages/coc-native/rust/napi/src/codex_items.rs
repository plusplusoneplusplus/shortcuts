//! N-API binding for Codex thread items as CoC tool calls
//! (`coc_native_core::codex::items`) and for image-bearing tool results
//! (`coc_native_core::tool_result`). Synchronous; JSON crosses as text.

use coc_native_core::codex::items::{self, Outcome};
use coc_native_core::tool_result;
use coc_native_core::transcripts::json::Json;
use napi_derive::napi;

/// One Codex item as a CoC tool call.
#[napi(object)]
pub struct CodexToolCall {
    pub id: String,
    pub tool_name: String,
    /// Tool parameters as JSON text.
    pub parameters: String,
    /// Set when the call succeeded and produced output.
    pub result: Option<String>,
    /// Set when the call failed.
    pub error: Option<String>,
    /// A completed, successful file change: replace `parameters` with the
    /// diff-enriched `changes`.
    pub enrich_changes: bool,
}

/// What a Codex `item/*` notification's item means to CoC.
#[napi(object)]
pub struct CodexToolItemView {
    /// The item is Codex's `todo_list` (never a tool call).
    pub todo_list: bool,
    /// A todo list's `[{ text, completed }]` entries as JSON text; absent
    /// without an id or entries.
    pub todo_items: Option<String>,
    /// The phase after promotion: an `updated` item with a final status
    /// counts as completed.
    pub completed: bool,
    /// The tool call, absent for items that are not one.
    pub tool: Option<CodexToolCall>,
}

/// Read one Codex item (JSON text) in `phase` (`started`, `updated` or
/// `completed`). Unparseable JSON reads as an item that is nothing.
#[napi]
pub fn read_codex_tool_item(item: String, phase: String) -> CodexToolItemView {
    let Some(item) = Json::parse(&item) else {
        return CodexToolItemView {
            todo_list: false,
            todo_items: None,
            completed: phase == "completed",
            tool: None,
        };
    };
    if items::is_todo_list(&item) {
        return CodexToolItemView {
            todo_list: true,
            todo_items: items::todo_items(&item).map(|entries| entries.stringify()),
            completed: false,
            tool: None,
        };
    }
    let completed = phase == "completed" || (phase == "updated" && items::is_terminal(&item));
    let tool = items::normalize(&item, completed).map(|call| {
        let (result, error) = match call.outcome {
            Outcome::Result(result) => (result, None),
            Outcome::Error(error) => (None, Some(error)),
        };
        CodexToolCall {
            id: call.id,
            tool_name: call.tool_name,
            parameters: call.parameters.stringify(),
            result,
            error,
            enrich_changes: call.enrich_changes,
        }
    });
    CodexToolItemView { todo_list: false, todo_items: None, completed, tool }
}

/// A tool result (JSON text) as `{ content: [...] }` JSON text when it holds
/// an inline image; `null` otherwise (and for unparseable JSON).
#[napi]
pub fn serialize_tool_result_with_images(value: String) -> Option<String> {
    Json::parse(&value).and_then(|value| tool_result::serialize_with_images(&value))
}
