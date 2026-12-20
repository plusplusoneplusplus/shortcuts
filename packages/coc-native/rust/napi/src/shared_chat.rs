use coc_native_core::shared_chat as core;
use napi::bindgen_prelude::{Either, Null, Utf16String};
use napi_derive::napi;

#[napi(object)]
pub struct SharedChatConstants {
    pub page_turns: u32,
    pub prompt_preview_max_length: u32,
    pub ask_user_resume_block_tag: String,
    pub ralph_instructions_block_tag: String,
    pub injected_prompt_block_tags: Vec<String>,
}

#[napi]
pub fn shared_chat_constants() -> SharedChatConstants {
    SharedChatConstants {
        page_turns: core::PAGE_TURNS,
        prompt_preview_max_length: core::PROMPT_PREVIEW_MAX_LENGTH as u32,
        ask_user_resume_block_tag: core::ASK_USER_RESUME_BLOCK_TAG.into(),
        ralph_instructions_block_tag: core::RALPH_INSTRUCTIONS_BLOCK_TAG.into(),
        injected_prompt_block_tags: core::INJECTED_PROMPT_BLOCK_TAGS.map(String::from).to_vec(),
    }
}

#[napi(object)]
/// One file appended to a stored user prompt.
pub struct AttachedFileBlock {
    pub name: Utf16String,
    /// Empty for an inlined text file.
    pub path: Utf16String,
    /// Empty when the stored block has no MIME type.
    pub r#type: Utf16String,
    /// Bytes, or -1 when the stored block has no valid size.
    pub size: f64,
    /// Empty when the block names a saved path.
    pub content: Utf16String,
}

#[napi(object)]
/// Fields a chat title can come from, most explicit first.
pub struct ChatTitleSource {
    pub custom_title: Option<Either<Utf16String, Null>>,
    pub title: Option<Either<Utf16String, Null>>,
    pub prompt_preview: Option<Either<Utf16String, Null>>,
}

fn title_field(field: &Option<Either<Utf16String, Null>>) -> &[u16] {
    match field {
        Some(Either::A(text)) => text,
        _ => &[],
    }
}

#[napi(object)]
/// Parsed SSE metadata and payload; metadata alone never dispatches a frame.
pub struct SseFrame {
    pub event: Option<Utf16String>,
    pub data: Utf16String,
    pub id: Option<Utf16String>,
}

impl From<core::SseFrame> for SseFrame {
    fn from(frame: core::SseFrame) -> Self {
        Self {
            event: frame.event.map(Into::into),
            data: frame.data.into(),
            id: frame.id.map(Into::into),
        }
    }
}

#[napi(object)]
pub struct SseBuffer {
    pub frames: Vec<SseFrame>,
    pub rest: Utf16String,
}

#[napi]
pub fn visible_prompt_text(text: Option<Utf16String>) -> Utf16String {
    core::visible_prompt_text(text.as_deref().unwrap_or_default()).into()
}

#[napi]
pub fn build_prompt_preview(text: Option<Utf16String>) -> Utf16String {
    core::build_prompt_preview(text.as_deref().unwrap_or_default()).into()
}

#[napi]
pub fn strip_attached_file_blocks(text: Utf16String) -> Utf16String {
    core::strip_attached_file_blocks(&text).into()
}

#[napi]
pub fn attached_file_blocks(text: Option<Utf16String>) -> Vec<AttachedFileBlock> {
    core::attached_file_blocks(text.as_deref().unwrap_or_default())
        .into_iter()
        .map(|block| AttachedFileBlock {
            name: block.name.into(),
            path: block.path.into(),
            r#type: block.file_type.into(),
            size: block.size,
            content: block.content.into(),
        })
        .collect()
}

#[napi]
pub fn chat_display_title(source: Option<ChatTitleSource>) -> Utf16String {
    let Some(source) = source else {
        return Vec::new().into();
    };
    core::chat_display_title(
        title_field(&source.custom_title),
        title_field(&source.title),
        title_field(&source.prompt_preview),
    )
    .into()
}

#[napi]
pub fn parse_sse_block(block: Utf16String) -> Option<SseFrame> {
    core::parse_sse_block(&block).map(Into::into)
}

#[napi]
pub fn parse_sse_buffer(buffer: Utf16String) -> SseBuffer {
    let (frames, rest) = core::parse_sse_buffer(&buffer);
    SseBuffer { frames: frames.into_iter().map(Into::into).collect(), rest: rest.into() }
}
