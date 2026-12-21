//! What an ACP `session/update` means to a CoC turn, sans IO.
//!
//! Ported from coc-agent-sdk's `AcpSDKService` update handling. Reply text
//! arrives as `agent_message_chunk`s (the first chunk after a tool call starts
//! a new block), tool calls as `tool_call` / `tool_call_update` (started once,
//! then progress, completed or failed), and context size and cost as
//! `usage_update`. Thoughts, plans, commands and mode changes are not shown.

use std::collections::{HashMap, HashSet};

use crate::codex::items::COC_LLM_TOOLS_MCP_SERVER_NAME;
use crate::forge_utils::is_js_whitespace;
use crate::transcripts::json::Json;

/// Progress lines are cut to their last this many UTF-16 units.
pub const PROGRESS_MAX_CHARS: usize = 200;
/// A failed tool call that said nothing.
pub const TOOL_FAILED: &str = "Tool execution failed";

/// One thing a turn's updates mean to CoC, in order.
#[derive(Clone, Debug, PartialEq)]
pub enum TurnEvent {
    /// Reply text; `new_block` when it is the first text after a tool call.
    Text {
        text: String,
        new_block: bool,
    },
    /// A tool call started. `parameters` is its `rawInput` object as JSON.
    ToolStart {
        id: String,
        name: String,
        parameters: Option<String>,
    },
    /// A started tool call's input arrived or changed.
    ToolInput {
        id: String,
        parameters: String,
    },
    /// The last line of a running tool's output so far.
    ToolProgress {
        id: String,
        name: String,
        message: String,
    },
    ToolCompleted {
        id: String,
        name: String,
        result: String,
    },
    ToolFailed {
        id: String,
        name: String,
        error: String,
    },
    /// A `usage_update`'s fields, each only when the update had it.
    Usage {
        used: Option<f64>,
        size: Option<f64>,
        cost: Option<f64>,
    },
}

/// One turn's tool calls and text position.
#[derive(Default)]
pub struct AcpTurn {
    after_tool: bool,
    names: HashMap<String, String>,
    running: HashSet<String>,
}

impl AcpTurn {
    pub fn new() -> Self {
        Self::default()
    }

    /// Tool calls started and not yet completed or failed.
    pub fn running_tools(&self) -> usize {
        self.running.len()
    }

    /// What one `update` object (a `session/update`'s `params.update`) means.
    pub fn on_update(&mut self, update: &Json) -> Vec<TurnEvent> {
        let mut events = Vec::new();
        match update.get("sessionUpdate").and_then(Json::as_str) {
            Some("agent_message_chunk") => {
                if let Some(text) = text_of(update.get("content")).filter(|t| !t.is_empty()) {
                    let new_block = std::mem::take(&mut self.after_tool);
                    events.push(TurnEvent::Text { text: text.to_owned(), new_block });
                }
            }
            Some("tool_call" | "tool_call_update") => {
                self.after_tool = true;
                self.on_tool(update, &mut events);
            }
            Some("usage_update") => events.push(TurnEvent::Usage {
                used: number(update.get("used")),
                size: number(update.get("size")),
                cost: update
                    .get("cost")
                    .filter(|c| c.is_object())
                    .and_then(|c| number(c.get("amount"))),
            }),
            _ => {}
        }
        events
    }

    fn on_tool(&mut self, update: &Json, events: &mut Vec<TurnEvent>) {
        let Some(id) = update.get("toolCallId").and_then(Json::as_str).filter(|id| !id.is_empty())
        else {
            return;
        };
        let parameters =
            update.get("rawInput").filter(|input| input.is_object()).map(Json::stringify);
        let name = match self.names.get(id) {
            Some(name) => {
                if let Some(parameters) = parameters {
                    events.push(TurnEvent::ToolInput { id: id.to_owned(), parameters });
                }
                name.clone()
            }
            None => {
                let name = tool_name(update);
                self.names.insert(id.to_owned(), name.clone());
                self.running.insert(id.to_owned());
                events.push(TurnEvent::ToolStart {
                    id: id.to_owned(),
                    name: name.clone(),
                    parameters,
                });
                name
            }
        };
        let output = content_text(update.get("content")).or_else(|| {
            update.get("rawOutput").map(|raw| match raw {
                Json::Str(text) => text.clone(),
                other => other.stringify(),
            })
        });
        let id = id.to_owned();
        match update.get("status").and_then(Json::as_str) {
            Some("completed") => {
                self.running.remove(&id);
                events.push(TurnEvent::ToolCompleted {
                    id,
                    name,
                    result: output.unwrap_or_default(),
                });
            }
            Some("failed") => {
                self.running.remove(&id);
                let error =
                    output.filter(|o| !o.is_empty()).unwrap_or_else(|| TOOL_FAILED.to_owned());
                events.push(TurnEvent::ToolFailed { id, name, error });
            }
            _ => {
                if let Some(output) = output.filter(|o| !o.is_empty()) {
                    events.push(TurnEvent::ToolProgress { id, name, message: last_line(&output) });
                }
            }
        }
    }
}

fn number(value: Option<&Json>) -> Option<f64> {
    match value {
        Some(Json::Num(n)) => Some(*n),
        _ => None,
    }
}

/// A `{ type: 'text', text }` block's text.
pub fn text_of(block: Option<&Json>) -> Option<&str> {
    let block = block.filter(|b| b.is_object())?;
    if block.get("type").and_then(Json::as_str) != Some("text") {
        return None;
    }
    block.get("text").and_then(Json::as_str)
}

/// Text of a tool call's `content` list: content blocks' text and
/// `Edited <path>` for diffs, one per line.
fn content_text(content: Option<&Json>) -> Option<String> {
    let items = content?.as_array()?;
    let mut parts = Vec::new();
    for item in items.iter().filter(|item| item.is_object()) {
        match item.get("type").and_then(Json::as_str) {
            Some("content") => {
                if let Some(text) = text_of(item.get("content")).filter(|t| !t.is_empty()) {
                    parts.push(text.to_owned());
                }
            }
            Some("diff") => {
                if let Some(path) = item.get("path").and_then(Json::as_str) {
                    parts.push(format!("Edited {path}"));
                }
            }
            _ => {}
        }
    }
    (!parts.is_empty()).then(|| parts.join("\n"))
}

/// The last line of `text` without trailing whitespace, at most
/// [`PROGRESS_MAX_CHARS`] UTF-16 units from its end.
fn last_line(text: &str) -> String {
    let trimmed = text.trim_end_matches(is_js_whitespace);
    let line = trimmed.rsplit('\n').next().unwrap_or("");
    let units: Vec<u16> = line.encode_utf16().collect();
    if units.len() > PROGRESS_MAX_CHARS {
        String::from_utf16_lossy(&units[units.len() - PROGRESS_MAX_CHARS..])
    } else {
        line.to_owned()
    }
}

/// The tool's display name: its title, else its kind, else `tool`; CoC's own
/// bridge tools lose their MCP server prefix.
fn tool_name(update: &Json) -> String {
    let title = update.get("title").and_then(Json::as_str).filter(|t| !t.is_empty());
    let kind = update.get("kind").and_then(Json::as_str);
    let name = title.or(kind).unwrap_or("tool");
    let server = COC_LLM_TOOLS_MCP_SERVER_NAME;
    for prefix in [format!("{server}__"), format!("{server}_"), format!("mcp__{server}__")] {
        if let Some(rest) = name.strip_prefix(prefix.as_str()) {
            return rest.to_owned();
        }
    }
    name.to_owned()
}

#[cfg(test)]
mod tests;
