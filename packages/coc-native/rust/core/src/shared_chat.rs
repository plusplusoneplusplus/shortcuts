use std::collections::HashMap;
use std::sync::LazyLock;

use regress::Regex;

pub const PAGE_TURNS: u32 = 30;
pub const PROMPT_PREVIEW_MAX_LENGTH: usize = 80;
pub const ASK_USER_RESUME_BLOCK_TAG: &str = "coc-ask-user-resume";
pub const RALPH_INSTRUCTIONS_BLOCK_TAG: &str = "coc-ralph-instructions";
pub const INJECTED_PROMPT_BLOCK_TAGS: [&str; 5] = [
    "chat-style",
    "coc-chat-mode",
    "selected_skills",
    ASK_USER_RESUME_BLOCK_TAG,
    RALPH_INSTRUCTIONS_BLOCK_TAG,
];

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid shared chat pattern")
}

static ATTACHED_FILE: LazyLock<Regex> = LazyLock::new(|| {
    regex(r#"<attached_file((?:\s+[a-z]+="[^"]*")*)>\n([\s\S]*?)\n</attached_file>"#)
});
static TRAILING_FILES: LazyLock<Regex> = LazyLock::new(|| {
    regex(r#"(?:\s*<attached_file(?:\s+[a-z]+="[^"]*")*>\n[\s\S]*?\n</attached_file>)+\s*$"#)
});
static FIRST_FILE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?:^|\n\n)<attached_file\s"));
static FILE_AT: LazyLock<Regex> = LazyLock::new(|| {
    regex(r#"\s*<attached_file(?:\s+[a-z]+="[^"]*")*>\n[\s\S]*?\n</attached_file>"#)
});
static ATTRIBUTE: LazyLock<Regex> = LazyLock::new(|| regex(r#"([a-z]+)="([^"]*)""#));
static LINE_BREAK: LazyLock<Regex> = LazyLock::new(|| regex(r"\r?\n"));
static FRAME_BREAK: LazyLock<Regex> = LazyLock::new(|| regex(r"\r?\n\r?\n"));

// ECMAScript whitespace differs from Rust's Unicode whitespace (notably BOM and NEL).
fn whitespace(unit: &u16) -> bool {
    matches!(*unit, 0x09..=0x0d | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a |
        0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

fn trim_start(text: &[u16]) -> &[u16] {
    &text[text.iter().position(|u| !whitespace(u)).unwrap_or(text.len())..]
}

fn trim(text: &[u16]) -> &[u16] {
    let text = trim_start(text);
    &text[..text.iter().rposition(|u| !whitespace(u)).map_or(0, |at| at + 1)]
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn starts(text: &[u16], prefix: &str) -> bool {
    text.starts_with(&units(prefix))
}

fn find(text: &[u16], pattern: &str) -> Option<usize> {
    let pattern = units(pattern);
    text.windows(pattern.len()).position(|window| window == pattern)
}

pub fn strip_attached_file_blocks(text: &[u16]) -> Vec<u16> {
    if let Some(tail) = TRAILING_FILES.find_from_ucs2(text, 0).next() {
        return text[..tail.start()].to_vec();
    }
    let Some(first) = FIRST_FILE.find_from_ucs2(text, 0).next() else {
        return text.to_vec();
    };
    let mut at = first.start();
    while let Some(block) = FILE_AT.find_from_ucs2(text, at).next() {
        if block.start() != at {
            break;
        }
        at = block.end();
    }
    let rest = trim_start(&text[at..]);
    if starts(rest, "<attached_file") && find(rest, "</attached_file>").is_none() {
        text[..first.start()].to_vec()
    } else {
        text.to_vec()
    }
}

fn without_injected_prompt_blocks(text: &[u16]) -> &[u16] {
    let mut remaining = trim_start(text);
    while let Some(tag) =
        INJECTED_PROMPT_BLOCK_TAGS.iter().find(|tag| starts(remaining, &format!("<{tag}>")))
    {
        let closing = format!("</{tag}>");
        let after_open = tag.len() + 2;
        let Some(at) = find(&remaining[after_open..], &closing) else {
            return &[];
        };
        remaining = trim_start(&remaining[after_open + at + closing.len()..]);
    }
    remaining
}

pub fn visible_prompt_text(text: &[u16]) -> Vec<u16> {
    trim(&strip_attached_file_blocks(without_injected_prompt_blocks(text))).to_vec()
}

/// Visible text when a turn records exactly which file context was appended.
pub fn visible_prompt_text_with_context(text: &[u16], context: &[u16]) -> Vec<u16> {
    let before = if !context.is_empty() && !attached_file_blocks(context).is_empty() {
        text.strip_suffix(context).unwrap_or(text)
    } else {
        text
    };
    trim(without_injected_prompt_blocks(before)).to_vec()
}

#[derive(Debug, PartialEq)]
pub struct AttachedFileBlock {
    pub name: Vec<u16>,
    pub path: Vec<u16>,
    pub file_type: Vec<u16>,
    pub size: f64,
    pub content: Vec<u16>,
}

fn unescape_attribute(mut value: Vec<u16>) -> Vec<u16> {
    for (entity, replacement) in [("&quot;", "\""), ("&lt;", "<"), ("&gt;", ">"), ("&amp;", "&")] {
        let mut at = 0;
        while let Some(offset) = find(&value[at..], entity) {
            at += offset;
            value.splice(at..at + entity.len(), units(replacement));
            at += replacement.len();
        }
    }
    value
}

pub fn attached_file_blocks(text: &[u16]) -> Vec<AttachedFileBlock> {
    let Some(tail) = TRAILING_FILES.find_from_ucs2(text, 0).next() else {
        return Vec::new();
    };
    let tail = &text[tail.range()];
    ATTACHED_FILE
        .find_from_ucs2(tail, 0)
        .map(|block| {
            let attributes = &tail[block.captures[0].clone().expect("attribute capture")];
            let mut attrs = HashMap::new();
            for attr in ATTRIBUTE.find_from_ucs2(attributes, 0) {
                let key = String::from_utf16_lossy(
                    &attributes[attr.captures[0].clone().expect("attribute key")],
                );
                let value = unescape_attribute(
                    attributes[attr.captures[1].clone().expect("attribute value")].to_vec(),
                );
                attrs.insert(key, value);
            }
            let path = attrs.remove("path").unwrap_or_default();
            let size = attrs
                .get("size")
                .filter(|s| !s.is_empty() && s.iter().all(|u| (48..=57).contains(u)))
                .map_or(-1.0, |s| {
                    String::from_utf16_lossy(s).parse::<f64>().expect("decimal file size")
                });
            let content = if path.is_empty() {
                tail[block.captures[1].clone().expect("file content")].to_vec()
            } else {
                Vec::new()
            };
            AttachedFileBlock {
                name: attrs.remove("name").unwrap_or_default(),
                path,
                file_type: attrs.remove("type").unwrap_or_default(),
                size,
                content,
            }
        })
        .collect()
}

pub fn chat_display_title(custom_title: &[u16], title: &[u16], prompt_preview: &[u16]) -> Vec<u16> {
    for candidate in
        [trim(custom_title).to_vec(), trim(title).to_vec(), visible_prompt_text(prompt_preview)]
    {
        if !candidate.is_empty() {
            return candidate;
        }
    }
    attached_file_blocks(prompt_preview).into_iter().next().map_or_else(Vec::new, |f| f.name)
}

pub fn build_prompt_preview(text: &[u16]) -> Vec<u16> {
    let mut text = visible_prompt_text(text);
    if text.len() > PROMPT_PREVIEW_MAX_LENGTH {
        // JS substring counts UTF-16 units and may end on an unpaired surrogate.
        text.truncate(PROMPT_PREVIEW_MAX_LENGTH - 3);
        text.extend(units("..."));
    }
    text
}

#[derive(Debug, PartialEq, Eq)]
pub struct SseFrame {
    pub event: Option<Vec<u16>>,
    pub data: Vec<u16>,
    pub id: Option<Vec<u16>>,
}

fn split<'a>(text: &'a [u16], delimiter: &Regex) -> Vec<&'a [u16]> {
    let mut parts = Vec::new();
    let mut at = 0;
    for separator in delimiter.find_from_ucs2(text, 0) {
        parts.push(&text[at..separator.start()]);
        at = separator.end();
    }
    parts.push(&text[at..]);
    parts
}

pub fn parse_sse_block(block: &[u16]) -> Option<SseFrame> {
    let mut event = None;
    let mut id = None;
    let mut data = Vec::new();
    let mut has_data = false;
    for line in split(block, &LINE_BREAK) {
        if starts(line, "event:") {
            event = Some(trim(&line[6..]).to_vec());
        } else if starts(line, "id:") {
            id = Some(trim(&line[3..]).to_vec());
        } else if starts(line, "data:") {
            if has_data {
                data.push(10);
            }
            has_data = true;
            data.extend(trim_start(&line[5..]));
        }
    }
    has_data.then_some(SseFrame { event, data, id })
}

pub fn parse_sse_buffer(buffer: &[u16]) -> (Vec<SseFrame>, Vec<u16>) {
    let mut blocks = split(buffer, &FRAME_BREAK);
    let rest = blocks.pop().expect("split has a tail").to_vec();
    (blocks.into_iter().filter_map(parse_sse_block).collect(), rest)
}
