//! The reconstructed conversation model and the helpers every provider shares
//! (ports of `transcript-parser-core.ts`).
//!
//! Tool calls live in one arena: a turn's `toolCalls` and its timeline items
//! hold indexes, so a later result updates the call everywhere it appears, as
//! the shared object reference does in JavaScript.

use std::collections::HashMap;

use super::json::{as_record, field_str, truthy, write_js_string, Json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
}

#[derive(Debug)]
pub struct ToolCall {
    pub id: String,
    pub tool_name: String,
    /// `None` is `undefined` (omitted); `Some(Json::Null)` is a recorded `null`.
    pub args: Option<Json>,
    pub result: Option<String>,
    pub error: Option<String>,
    pub status: &'static str,
    pub start_time: Option<String>,
    pub end_time: Option<String>,
}

#[derive(Debug)]
pub struct TimelineItem {
    pub kind: &'static str,
    pub timestamp: String,
    pub content: Option<String>,
    pub tool: Option<usize>,
}

#[derive(Debug)]
pub struct Turn {
    pub role: Role,
    pub content: String,
    pub timestamp: Option<String>,
    pub turn_index: Option<usize>,
    pub tool_calls: Option<Vec<usize>>,
    pub timeline: Vec<TimelineItem>,
    pub images: Option<Vec<String>>,
    pub thinking: Option<String>,
    pub skill_names: Option<Vec<String>>,
    pub model: Option<String>,
}

/// Turns plus the tool-call arena they index into.
#[derive(Debug, Default)]
pub struct Conversation {
    pub turns: Vec<Turn>,
    pub tools: Vec<ToolCall>,
    pub tool_ids: HashMap<String, usize>,
    pub tool_owners: HashMap<String, usize>,
}

impl Conversation {
    pub fn new_turn(&mut self, role: Role, timestamp: Option<&str>) -> usize {
        self.turns.push(Turn {
            role,
            content: String::new(),
            timestamp: timestamp.map(str::to_owned),
            turn_index: None,
            tool_calls: None,
            timeline: Vec::new(),
            images: None,
            thinking: None,
            skill_names: None,
            model: None,
        });
        self.turns.len() - 1
    }

    /// `appendText`: join with a blank line; assistant text is also a timeline item.
    pub fn append_text(&mut self, turn: usize, text: &str, timestamp: Option<&str>) {
        if text.is_empty() {
            return;
        }
        let turn = &mut self.turns[turn];
        join_paragraph(&mut turn.content, text);
        if turn.role == Role::Assistant {
            turn.timeline.push(TimelineItem {
                kind: "content",
                timestamp: timestamp.unwrap_or("").to_owned(),
                content: Some(text.to_owned()),
                tool: None,
            });
        }
    }

    pub fn append_thinking(&mut self, turn: usize, text: &str) {
        if text.is_empty() {
            return;
        }
        let thinking = self.turns[turn].thinking.get_or_insert_with(String::new);
        join_paragraph(thinking, text);
    }

    pub fn add_images(&mut self, turn: usize, images: Vec<String>) {
        self.turns[turn].images.get_or_insert_with(Vec::new).extend(images);
    }

    /// `addToolStart`: register the call by id and record it on the turn.
    pub fn add_tool_start(
        &mut self,
        turn: usize,
        id: &str,
        tool_name: &str,
        args: Option<Json>,
        timestamp: Option<&str>,
    ) -> usize {
        self.tools.push(ToolCall {
            id: id.to_owned(),
            tool_name: tool_name.to_owned(),
            args,
            result: None,
            error: None,
            status: "running",
            start_time: timestamp.map(str::to_owned),
            end_time: None,
        });
        let tool = self.tools.len() - 1;
        self.tool_ids.insert(id.to_owned(), tool);
        let owner = &mut self.turns[turn];
        owner.tool_calls.get_or_insert_with(Vec::new).push(tool);
        owner.timeline.push(TimelineItem {
            kind: "tool-start",
            timestamp: timestamp.unwrap_or("").to_owned(),
            content: None,
            tool: Some(tool),
        });
        tool
    }

    /// `addToolResult`: settle a known call and log it on the owning turn.
    pub fn add_tool_result(
        &mut self,
        owner: Option<usize>,
        tool: Option<usize>,
        result: Option<ResultValue<'_>>,
        is_error: bool,
        timestamp: Option<&str>,
    ) {
        let Some(tool) = tool else { return };
        let text = result.and_then(ResultValue::into_text);
        let call = &mut self.tools[tool];
        call.status = if is_error { "failed" } else { "completed" };
        call.end_time = timestamp.map(str::to_owned);
        if is_error {
            call.error = Some(text.unwrap_or_else(|| "Tool call failed".to_owned()));
        } else if let Some(text) = text {
            call.result = Some(text);
        }
        if let Some(owner) = owner {
            self.turns[owner].timeline.push(TimelineItem {
                kind: if is_error { "tool-failed" } else { "tool-complete" },
                timestamp: timestamp.unwrap_or("").to_owned(),
                content: None,
                tool: Some(tool),
            });
        }
    }

    /// `stampTurnIndexes`: keep visible turns, number them, `None` when none remain.
    pub fn stamp_visible(mut self) -> Option<Conversation> {
        self.turns.retain(|turn| {
            !turn.content.is_empty()
                || turn.thinking.as_deref().is_some_and(|t| !t.is_empty())
                || turn.tool_calls.as_ref().is_some_and(|c| !c.is_empty())
                || turn.images.as_ref().is_some_and(|i| !i.is_empty())
        });
        if self.turns.is_empty() {
            return None;
        }
        self.stamp_all();
        Some(self)
    }

    pub fn stamp_all(&mut self) {
        for (index, turn) in self.turns.iter_mut().enumerate() {
            turn.turn_index = Some(index);
        }
    }

    /// The first turn with non-blank content, trimmed (`firstTextSummary`).
    pub fn summary(&self) -> String {
        self.turns
            .iter()
            .map(|turn| js_trim(&turn.content))
            .find(|text| !text.is_empty())
            .unwrap_or("")
            .to_owned()
    }

    /// The turns as a JSON array matching `ReconstructedConversationTurn[]`.
    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(1024);
        out.push('[');
        for (index, turn) in self.turns.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            self.write_turn(&mut out, turn);
        }
        out.push(']');
        out
    }

    fn write_turn(&self, out: &mut String, turn: &Turn) {
        out.push_str("{\"role\":");
        out.push_str(match turn.role {
            Role::User => "\"user\"",
            Role::Assistant => "\"assistant\"",
        });
        out.push_str(",\"content\":");
        write_js_string(out, &turn.content);
        if let Some(timestamp) = &turn.timestamp {
            out.push_str(",\"timestamp\":");
            write_js_string(out, timestamp);
        }
        if let Some(index) = turn.turn_index {
            out.push_str(&format!(",\"turnIndex\":{index}"));
        }
        if let Some(tools) = &turn.tool_calls {
            out.push_str(",\"toolCalls\":[");
            for (i, tool) in tools.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                self.write_tool(out, *tool);
            }
            out.push(']');
        }
        out.push_str(",\"timeline\":[");
        for (i, item) in turn.timeline.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"type\":\"");
            out.push_str(item.kind);
            out.push_str("\",\"timestamp\":");
            write_js_string(out, &item.timestamp);
            if let Some(content) = &item.content {
                out.push_str(",\"content\":");
                write_js_string(out, content);
            }
            if let Some(tool) = item.tool {
                out.push_str(",\"toolCall\":");
                self.write_tool(out, tool);
            }
            out.push('}');
        }
        out.push(']');
        write_string_list(out, "images", turn.images.as_deref());
        if let Some(thinking) = &turn.thinking {
            out.push_str(",\"thinking\":");
            write_js_string(out, thinking);
        }
        write_string_list(out, "skillNames", turn.skill_names.as_deref());
        if let Some(model) = &turn.model {
            out.push_str(",\"model\":");
            write_js_string(out, model);
        }
        out.push('}');
    }

    fn write_tool(&self, out: &mut String, tool: usize) {
        let call = &self.tools[tool];
        out.push_str("{\"id\":");
        write_js_string(out, &call.id);
        out.push_str(",\"toolName\":");
        write_js_string(out, &call.tool_name);
        if let Some(args) = &call.args {
            out.push_str(",\"args\":");
            args.write(out);
        }
        out.push_str(",\"status\":\"");
        out.push_str(call.status);
        out.push('"');
        for (key, value) in [
            ("startTime", &call.start_time),
            ("endTime", &call.end_time),
            ("result", &call.result),
            ("error", &call.error),
        ] {
            if let Some(value) = value {
                out.push_str(",\"");
                out.push_str(key);
                out.push_str("\":");
                write_js_string(out, value);
            }
        }
        out.push('}');
    }
}

fn write_string_list(out: &mut String, key: &str, values: Option<&[String]>) {
    let Some(values) = values else { return };
    out.push_str(",\"");
    out.push_str(key);
    out.push_str("\":[");
    for (i, value) in values.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_js_string(out, value);
    }
    out.push(']');
}

fn join_paragraph(target: &mut String, text: &str) {
    if !target.is_empty() {
        target.push_str("\n\n");
    }
    target.push_str(text);
}

/// A tool result before `stringFromUnknown`: borrowed raw JSON or joined text.
pub enum ResultValue<'a> {
    Raw(&'a Json),
    Text(String),
}

impl ResultValue<'_> {
    /// `stringFromUnknown`: strings as is, `null` as absent, the rest stringified.
    fn into_text(self) -> Option<String> {
        match self {
            ResultValue::Text(text) => Some(text),
            ResultValue::Raw(Json::Str(text)) => Some(text.clone()),
            ResultValue::Raw(Json::Null) => None,
            ResultValue::Raw(value) => Some(value.stringify()),
        }
    }
}

/// JavaScript `WhiteSpace` and `LineTerminator`, the set `trim()` and `\s` use.
pub fn is_js_space(ch: char) -> bool {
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

/// `String.prototype.trim`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// Text, thinking and images pulled from a content-block list (`extractTextFromBlocks`).
#[derive(Default)]
pub struct Extracted {
    pub text: Vec<String>,
    pub thinking: Vec<String>,
    pub images: Vec<String>,
}

pub fn extract_text_from_blocks(blocks: Option<&Json>) -> Extracted {
    let mut extracted = Extracted::default();
    let Some(items) = blocks.and_then(Json::as_array) else {
        if let Some(text) = truthy(blocks.and_then(Json::as_str)) {
            extracted.text.push(text.to_owned());
        }
        return extracted;
    };
    for block in items {
        extract_block(block, &mut extracted);
    }
    extracted
}

/// One block of [`extract_text_from_blocks`]; providers that walk blocks
/// themselves use it for `extractTextFromBlocks([block])`.
pub fn extract_block(block: &Json, extracted: &mut Extracted) {
    if !block.is_object() {
        return;
    }
    let block_ref = Some(block);
    let kind = field_str(block_ref, "type");
    let maybe_text = field_str(block_ref, "text")
        .or_else(|| field_str(block_ref, "input_text"))
        .or_else(|| field_str(block_ref, "output_text"));
    let typeless = kind.is_none_or(str::is_empty);
    if let Some(text) = truthy(maybe_text) {
        if typeless || matches!(kind, Some("text" | "input_text" | "output_text")) {
            extracted.text.push(text.to_owned());
            return;
        }
    }
    let maybe_thinking =
        field_str(block_ref, "thinking").or_else(|| field_str(block_ref, "summary"));
    if let Some(text) = truthy(maybe_text) {
        if kind == Some("summary_text") {
            extracted.thinking.push(text.to_owned());
            return;
        }
    }
    if let Some(thinking) = truthy(maybe_thinking) {
        if matches!(kind, Some("thinking" | "reasoning" | "summary_text")) {
            extracted.thinking.push(thinking.to_owned());
            return;
        }
    }
    if matches!(kind, Some("image" | "input_image" | "local_image")) {
        if let Some(image) = data_url_from_image_block(block) {
            extracted.images.push(image);
        }
    }
}

/// `dataUrlFromImageBlock`.
pub fn data_url_from_image_block(block: &Json) -> Option<String> {
    let block = Some(block);
    let source = as_record(block.and_then(|b| b.get("source")));
    let data = field_str(source, "data").or_else(|| field_str(block, "data"));
    let media_type = field_str(source, "media_type")
        .or_else(|| field_str(source, "mime_type"))
        .or_else(|| field_str(block, "mime_type"));
    let data = truthy(data)?;
    let media_type = truthy(media_type).filter(|m| m.starts_with("image/"))?;
    Some(if data.starts_with("data:") {
        data.to_owned()
    } else {
        format!("data:{media_type};base64,{data}")
    })
}

/// `isDataImageUrl`: `/^data:image\/[^;]+;base64,/i` on the trimmed value.
pub fn is_data_image_url(value: &str) -> bool {
    let value = js_trim(value);
    let lower_prefix = |text: &str, prefix: &str| {
        text.len() >= prefix.len()
            && text.is_char_boundary(prefix.len())
            && text[..prefix.len()].eq_ignore_ascii_case(prefix)
    };
    if !lower_prefix(value, "data:image/") {
        return false;
    }
    let rest = &value["data:image/".len()..];
    let Some(semicolon) = rest.find(';') else { return false };
    semicolon > 0 && lower_prefix(&rest[semicolon..], ";base64,")
}

/// `parseMaybeJson`: a string that parses as JSON becomes the value.
pub fn parse_maybe_json(value: Option<&Json>) -> Option<Json> {
    match value {
        Some(Json::Str(text)) => Some(Json::parse(text).unwrap_or_else(|| Json::Str(text.clone()))),
        other => other.cloned(),
    }
}
