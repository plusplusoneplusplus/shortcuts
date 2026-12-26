//! Claude Code `~/.claude/projects/**/*.jsonl` (port of
//! `claude-transcript-parser.ts` and the Claude list metadata).

use super::json::{as_record, field_str, non_empty, Json};
use super::turns::{
    extract_block, extract_text_from_blocks, Conversation, Extracted, ResultValue, Role,
};

#[derive(Default)]
pub struct ClaudeParser {
    conversation: Conversation,
    current_assistant: Option<usize>,
}

impl ClaudeParser {
    pub fn push(&mut self, record: &Json) {
        let rec = Some(record);
        let kind = field_str(rec, "type");
        if !matches!(kind, Some("user" | "assistant")) {
            return;
        }
        let timestamp = field_str(rec, "timestamp");
        let message = as_record(record.get("message"));
        let role = field_str(message, "role").or(kind);
        let content = message.and_then(|m| m.get("content"));
        let c = &mut self.conversation;

        if role == Some("user") {
            let extracted = extract_text_from_blocks(content);
            let blocks = content.and_then(Json::as_array);
            let has_tool_results = blocks.is_some_and(|blocks| {
                blocks.iter().any(|b| field_str(as_record(Some(b)), "type") == Some("tool_result"))
            });
            if !extracted.text.is_empty() || !extracted.images.is_empty() {
                let turn = c.new_turn(Role::User, timestamp);
                for text in &extracted.text {
                    c.append_text(turn, text, timestamp);
                }
                if !extracted.images.is_empty() {
                    c.turns[turn].images = Some(extracted.images);
                }
                self.current_assistant = None;
            } else if !has_tool_results {
                if let Some(text) = content.and_then(Json::as_str) {
                    let turn = c.new_turn(Role::User, timestamp);
                    c.append_text(turn, text, timestamp);
                    self.current_assistant = None;
                }
            }
            for block in blocks.unwrap_or_default() {
                if !block.is_object() || field_str(Some(block), "type") != Some("tool_result") {
                    continue;
                }
                let tool_use_id = non_empty(field_str(Some(block), "tool_use_id"));
                let tool = tool_use_id.and_then(|id| c.tool_ids.get(id).copied());
                let owner = tool_use_id
                    .and_then(|id| c.tool_owners.get(id).copied())
                    .or(self.current_assistant);
                let block_content = block.get("content");
                let result_text = extract_text_from_blocks(block_content).text;
                let result = if !result_text.is_empty() {
                    Some(ResultValue::Text(result_text.join("\n\n")))
                } else {
                    block_content.map(ResultValue::Raw)
                };
                let is_error = matches!(block.get("is_error"), Some(Json::Bool(true)));
                c.add_tool_result(owner, tool, result, is_error, timestamp);
            }
            return;
        }
        if role != Some("assistant") {
            return;
        }

        let turn = c.new_turn(Role::Assistant, timestamp);
        self.current_assistant = Some(turn);
        if let Some(model) = non_empty(field_str(message, "model")) {
            c.turns[turn].model = Some(model.to_owned());
        }
        match content.and_then(Json::as_array) {
            Some(blocks) => {
                for block in blocks.iter().filter(|b| b.is_object()) {
                    if field_str(Some(block), "type") == Some("tool_use") {
                        let Some(id) = non_empty(field_str(Some(block), "id")) else { continue };
                        let name = field_str(Some(block), "name").unwrap_or("unknown");
                        let tool = c.add_tool_start(
                            turn,
                            id,
                            name,
                            block.get("input").cloned(),
                            timestamp,
                        );
                        let id = c.tools[tool].id.clone();
                        c.tool_owners.insert(id, turn);
                        continue;
                    }
                    let mut extracted = Extracted::default();
                    extract_block(block, &mut extracted);
                    for text in &extracted.text {
                        c.append_text(turn, text, timestamp);
                    }
                    for thinking in &extracted.thinking {
                        c.append_thinking(turn, thinking);
                    }
                    if !extracted.images.is_empty() {
                        c.add_images(turn, extracted.images);
                    }
                }
            }
            None => {
                if let Some(text) = non_empty(content.and_then(Json::as_str)) {
                    c.append_text(turn, text, timestamp);
                }
            }
        }
    }

    pub fn finish(self) -> Option<Conversation> {
        self.conversation.stamp_visible()
    }
}

/// The record fields Claude list metadata reads, gathered while streaming.
#[derive(Default)]
pub struct ClaudeMetadataCollector {
    pub session_id: Option<String>,
    pub recorded_cwds: Vec<String>,
    pub first_timestamp: Option<String>,
    pub last_timestamp: Option<String>,
    pub branch: Option<String>,
}

impl ClaudeMetadataCollector {
    pub fn push(&mut self, record: &Json) {
        let rec = Some(record);
        if self.session_id.is_none() {
            self.session_id = non_empty(field_str(rec, "sessionId")).map(str::to_owned);
        }
        if let Some(cwd) = non_empty(field_str(rec, "cwd")) {
            if !self.recorded_cwds.iter().any(|c| c == cwd) {
                self.recorded_cwds.push(cwd.to_owned());
            }
        }
        if let Some(timestamp) = non_empty(field_str(rec, "timestamp")) {
            if self.first_timestamp.is_none() {
                self.first_timestamp = Some(timestamp.to_owned());
            }
            self.last_timestamp = Some(timestamp.to_owned());
        }
        if self.branch.is_none() {
            self.branch = non_empty(field_str(rec, "gitBranch")).map(str::to_owned);
        }
    }
}
