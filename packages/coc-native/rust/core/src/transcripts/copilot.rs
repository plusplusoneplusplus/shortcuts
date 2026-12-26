//! GitHub Copilot CLI `session-state/<id>/events.jsonl` (port of
//! `session-state-parser.ts`).

use super::json::{as_record, field_str, non_empty, Json};
use super::turns::{Conversation, Role, TimelineItem};

#[derive(Default)]
pub struct CopilotParser {
    conversation: Conversation,
    current_assistant: Option<usize>,
    current_turn_id: Option<String>,
    valid_events: usize,
    /// A `null` line: the TypeScript parser threw on `null.type` and the whole
    /// log read as unusable.
    poisoned: bool,
}

impl CopilotParser {
    pub fn push(&mut self, event: &Json) {
        if self.poisoned {
            return;
        }
        if matches!(event, Json::Null) {
            self.poisoned = true;
            return;
        }
        let Some(kind) = non_empty(field_str(Some(event), "type")) else { return };
        let data = as_record(event.get("data"));
        let timestamp = field_str(Some(event), "timestamp");
        self.valid_events += 1;
        let c = &mut self.conversation;
        match kind {
            "user.message" => {
                self.current_assistant = None;
                self.current_turn_id = None;
                let turn = c.new_turn(Role::User, timestamp);
                c.turns[turn].content = field_str(data, "content").unwrap_or("").to_owned();
                let images = collect_images(data.and_then(|d| d.get("attachments")));
                if !images.is_empty() {
                    c.turns[turn].images = Some(images);
                }
            }
            "assistant.message" => {
                let turn_id = field_str(data, "turnId");
                let starts_new = match self.current_assistant {
                    None => true,
                    Some(_) => turn_id.is_some() && turn_id != self.current_turn_id.as_deref(),
                };
                if starts_new {
                    self.current_assistant = Some(c.new_turn(Role::Assistant, timestamp));
                    self.current_turn_id = turn_id.map(str::to_owned);
                }
                let turn = self.current_assistant.expect("set above");
                if let Some(text) = non_empty(field_str(data, "content")) {
                    c.append_text(turn, text, timestamp);
                }
                if let Some(reasoning) = non_empty(field_str(data, "reasoningText")) {
                    c.append_thinking(turn, reasoning);
                }
                if let Some(model) = non_empty(field_str(data, "model")) {
                    c.turns[turn].model.get_or_insert_with(|| model.to_owned());
                }
            }
            "tool.execution_start" => {
                let Some(id) = non_empty(field_str(data, "toolCallId")) else { return };
                let turn = *self
                    .current_assistant
                    .get_or_insert_with(|| c.new_turn(Role::Assistant, timestamp));
                let name = field_str(data, "toolName").unwrap_or("unknown");
                let args = data.and_then(|d| d.get("arguments")).cloned();
                c.add_tool_start(turn, id, name, args, timestamp);
            }
            "tool.execution_complete" => {
                let Some(id) = non_empty(field_str(data, "toolCallId")) else { return };
                let Some(&tool) = c.tool_ids.get(id) else { return };
                let success =
                    !matches!(data.and_then(|d| d.get("success")), Some(Json::Bool(false)));
                let call = &mut c.tools[tool];
                call.status = if success { "completed" } else { "failed" };
                call.end_time = timestamp.map(str::to_owned);
                if success {
                    if let Some(result) = extract_result(data.and_then(|d| d.get("result"))) {
                        call.result = Some(result.to_owned());
                    }
                } else {
                    let error = data.and_then(|d| d.get("error"));
                    call.error = Some(
                        field_str(as_record(error), "message")
                            .or_else(|| error.and_then(Json::as_str))
                            .unwrap_or("Tool call failed")
                            .to_owned(),
                    );
                }
                if let Some(owner) = self.current_assistant {
                    c.turns[owner].timeline.push(TimelineItem {
                        kind: if success { "tool-complete" } else { "tool-failed" },
                        timestamp: timestamp.unwrap_or("").to_owned(),
                        content: None,
                        tool: Some(tool),
                    });
                }
            }
            "skill.invoked" => {
                if let (Some(name), Some(turn)) =
                    (non_empty(field_str(data, "name")), self.current_assistant)
                {
                    c.turns[turn].skill_names.get_or_insert_with(Vec::new).push(name.to_owned());
                }
            }
            _ => {}
        }
    }

    pub fn finish(mut self) -> Option<Conversation> {
        if self.poisoned || self.valid_events == 0 || self.conversation.turns.is_empty() {
            return None;
        }
        self.conversation.stamp_all();
        Some(self.conversation)
    }
}

/// `extractResult`: `detailedContent`, then `content`, or a bare string.
fn extract_result(result: Option<&Json>) -> Option<&str> {
    match as_record(result) {
        Some(record) => field_str(Some(record), "detailedContent")
            .or_else(|| field_str(Some(record), "content")),
        None => result.and_then(Json::as_str),
    }
}

/// `collectImages`: base64 image attachments as data URLs.
fn collect_images(attachments: Option<&Json>) -> Vec<String> {
    let Some(items) = attachments.and_then(Json::as_array) else { return Vec::new() };
    items
        .iter()
        .filter(|item| item.is_object())
        .filter_map(|item| {
            let item = Some(item);
            let data = non_empty(field_str(item, "data"))?;
            let mime =
                non_empty(field_str(item, "mimeType").or_else(|| field_str(item, "mediaType")))?;
            if !mime.starts_with("image/") {
                return None;
            }
            Some(if data.starts_with("data:") {
                data.to_owned()
            } else {
                format!("data:{mime};base64,{data}")
            })
        })
        .collect()
}

/// `isSafeSessionId`: a single path segment.
pub fn is_safe_session_id(id: &str) -> bool {
    !id.is_empty() && !id.contains(['/', '\\', '\0']) && id != "." && id != ".."
}
