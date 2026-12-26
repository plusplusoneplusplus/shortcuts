//! OpenAI Codex CLI `~/.codex/sessions/**/rollout-*.jsonl` (port of
//! `codex-rollout-parser.ts` and the Codex list metadata).

use super::json::{as_record, field_str, non_empty, Json};
use super::turns::{
    data_url_from_image_block, extract_text_from_blocks, is_data_image_url, js_trim,
    parse_maybe_json, Conversation, ResultValue, Role,
};

#[derive(Default)]
pub struct CodexParser {
    conversation: Conversation,
    current_assistant: Option<usize>,
    current_model: Option<String>,
}

impl CodexParser {
    pub fn push(&mut self, record: &Json) {
        let rec = Some(record);
        let timestamp = field_str(rec, "timestamp");
        let envelope = field_str(rec, "type");
        let Some(payload) = as_record(record.get("payload")) else { return };
        let p = Some(payload);
        let c = &mut self.conversation;

        if envelope == Some("turn_context") {
            if let Some(model) = field_str(p, "model") {
                self.current_model = Some(model.to_owned());
            }
            return;
        }
        if envelope == Some("event_msg") && field_str(p, "type") == Some("user_message") {
            let message = field_str(p, "message");
            let (images, local_images) = extract_event_images(payload);
            let message = non_empty(message);
            if message.is_none() && images.is_empty() && local_images.is_empty() {
                return;
            }
            let previous = c.turns.len().checked_sub(1);
            let reuse = previous.filter(|&prev| {
                c.turns[prev].role == Role::User
                    && message.is_none_or(|m| c.turns[prev].content == m)
            });
            let turn = match reuse {
                Some(prev) => prev,
                None => {
                    let turn = c.new_turn(Role::User, timestamp);
                    if let Some(message) = message {
                        c.append_text(turn, message, timestamp);
                    }
                    turn
                }
            };
            if !images.is_empty() {
                c.add_images(turn, images);
            }
            if !local_images.is_empty() {
                let note = local_images
                    .iter()
                    .map(|path| format!("Attached local image: `{path}`"))
                    .collect::<Vec<_>>()
                    .join("\n");
                c.append_text(turn, &note, timestamp);
            }
            self.current_assistant = None;
            return;
        }
        if envelope != Some("response_item") {
            return;
        }

        match field_str(p, "type") {
            Some("message") => match field_str(p, "role") {
                Some("user") => {
                    let extracted = extract_text_from_blocks(payload.get("content"));
                    if extracted.text.is_empty() && extracted.images.is_empty() {
                        return;
                    }
                    let turn = c.new_turn(Role::User, timestamp);
                    for text in &extracted.text {
                        c.append_text(turn, text, timestamp);
                    }
                    if !extracted.images.is_empty() {
                        c.turns[turn].images = Some(extracted.images);
                    }
                    self.current_assistant = None;
                }
                Some("assistant") => {
                    let turn = self.start_assistant(timestamp);
                    let c = &mut self.conversation;
                    let extracted = extract_text_from_blocks(payload.get("content"));
                    for text in &extracted.text {
                        c.append_text(turn, text, timestamp);
                    }
                    for thinking in &extracted.thinking {
                        c.append_thinking(turn, thinking);
                    }
                    if !extracted.images.is_empty() {
                        c.turns[turn].images = Some(extracted.images);
                    }
                }
                _ => {}
            },
            Some("reasoning") => {
                let turn = self.ensure_assistant(timestamp);
                let c = &mut self.conversation;
                let summary = extract_text_from_blocks(payload.get("summary"));
                let parts = if summary.text.is_empty() { &summary.thinking } else { &summary.text };
                for thinking in parts {
                    c.append_thinking(turn, thinking);
                }
                let has_thinking = c.turns[turn].thinking.as_deref().is_some_and(|t| !t.is_empty());
                if !has_thinking && non_empty(field_str(p, "encrypted_content")).is_some() {
                    c.append_thinking(turn, "[encrypted reasoning]");
                }
            }
            Some("function_call") => {
                let turn = self.ensure_assistant(timestamp);
                let c = &mut self.conversation;
                let Some(id) = non_empty(call_id(p)) else { return };
                let name = field_str(p, "name").unwrap_or("unknown");
                let args = parse_maybe_json(payload.get("arguments"));
                let tool = c.add_tool_start(turn, id, name, args, timestamp);
                let id = c.tools[tool].id.clone();
                c.tool_owners.insert(id, turn);
            }
            Some("function_call_output") => {
                let id = non_empty(call_id(p));
                let tool = id.and_then(|id| c.tool_ids.get(id).copied());
                let owner =
                    id.and_then(|id| c.tool_owners.get(id).copied()).or(self.current_assistant);
                let is_error = matches!(payload.get("is_error"), Some(Json::Bool(true)))
                    || field_str(p, "status") == Some("failed");
                let result = payload.get("output").map(ResultValue::Raw);
                c.add_tool_result(owner, tool, result, is_error, timestamp);
            }
            _ => {}
        }
    }

    fn start_assistant(&mut self, timestamp: Option<&str>) -> usize {
        let turn = self.conversation.new_turn(Role::Assistant, timestamp);
        if let Some(model) = non_empty(self.current_model.as_deref()) {
            self.conversation.turns[turn].model = Some(model.to_owned());
        }
        self.current_assistant = Some(turn);
        turn
    }

    fn ensure_assistant(&mut self, timestamp: Option<&str>) -> usize {
        match self.current_assistant {
            Some(turn) => turn,
            None => self.start_assistant(timestamp),
        }
    }

    pub fn finish(self) -> Option<Conversation> {
        self.conversation.stamp_visible()
    }
}

fn call_id(payload: Option<&Json>) -> Option<&str> {
    field_str(payload, "call_id").or_else(|| field_str(payload, "id"))
}

/// `extractCodexEventImages`: data-URL images and local image paths.
fn extract_event_images(payload: &Json) -> (Vec<String>, Vec<String>) {
    let mut images = Vec::new();
    for value in payload.get("images").and_then(Json::as_array).unwrap_or_default() {
        match value {
            Json::Str(text) => {
                if is_data_image_url(text) {
                    images.push(text.clone());
                }
            }
            other if other.is_object() => {
                if let Some(image) = data_url_from_image_block(other) {
                    images.push(image);
                }
            }
            _ => {}
        }
    }
    let local_images = payload
        .get("local_images")
        .and_then(Json::as_array)
        .unwrap_or_default()
        .iter()
        .filter_map(Json::as_str)
        .filter(|path| !js_trim(path).is_empty())
        .map(str::to_owned)
        .collect();
    (images, local_images)
}

/// The `session_meta` record Codex list metadata reads, kept while streaming.
#[derive(Default)]
pub struct CodexMetadataCollector {
    pub meta: Option<Json>,
}

impl CodexMetadataCollector {
    pub fn push(&mut self, record: &Json) {
        if self.meta.is_none() && field_str(Some(record), "type") == Some("session_meta") {
            self.meta = Some(record.clone());
        }
    }
}
