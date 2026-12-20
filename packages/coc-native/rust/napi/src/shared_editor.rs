use coc_native_core::shared_editor::{self as core, parsing, text};
use napi::bindgen_prelude::Utf16String;
use napi::{Error, Result, Status};
use napi_derive::napi;

#[napi(object)]
pub struct AnchorMatchConfig {
    pub context_chars_before: f64,
    pub context_chars_after: f64,
    pub min_similarity_threshold: f64,
    pub max_line_search_distance: f64,
}

fn config(value: Option<AnchorMatchConfig>) -> core::AnchorMatchConfig {
    value.map_or_else(core::AnchorMatchConfig::default, |value| core::AnchorMatchConfig {
        context_chars_before: value.context_chars_before,
        context_chars_after: value.context_chars_after,
        min_similarity_threshold: value.min_similarity_threshold,
        max_line_search_distance: value.max_line_search_distance,
    })
}

#[napi(object)]
pub struct BaseAnchorData {
    pub selected_text: Utf16String,
    pub context_before: Utf16String,
    pub context_after: Utf16String,
    pub original_line: f64,
    pub text_hash: String,
}

impl From<BaseAnchorData> for core::Anchor {
    fn from(value: BaseAnchorData) -> Self {
        Self {
            selected_text: value.selected_text.to_vec(),
            context_before: value.context_before.to_vec(),
            context_after: value.context_after.to_vec(),
            original_line: value.original_line,
            text_hash: value.text_hash,
        }
    }
}

impl From<core::Anchor> for BaseAnchorData {
    fn from(value: core::Anchor) -> Self {
        Self {
            selected_text: value.selected_text.into(),
            context_before: value.context_before.into(),
            context_after: value.context_after.into(),
            original_line: value.original_line,
            text_hash: value.text_hash,
        }
    }
}

#[napi(object)]
pub struct AnchorRelocationResult {
    pub found: bool,
    pub start_line: Option<f64>,
    pub end_line: Option<f64>,
    pub start_column: Option<f64>,
    pub end_column: Option<f64>,
    pub confidence: f64,
    #[napi(
        ts_type = "'exact_match' | 'fuzzy_match' | 'context_match' | 'line_fallback' | 'not_found'"
    )]
    pub reason: String,
}

impl From<core::Relocation> for AnchorRelocationResult {
    fn from(value: core::Relocation) -> Self {
        Self {
            found: value.found,
            start_line: value.start_line,
            end_line: value.end_line,
            start_column: value.start_column,
            end_column: value.end_column,
            confidence: value.confidence,
            reason: value.reason.into(),
        }
    }
}

#[napi(object)]
pub struct CommentSelection {
    pub start_line: f64,
    pub start_column: f64,
    pub end_line: f64,
    pub end_column: f64,
}

#[napi(object)]
pub struct MermaidContext {
    pub diagram_id: String,
    pub node_id: Option<String>,
    pub node_label: Option<String>,
    pub edge_id: Option<String>,
    pub edge_label: Option<String>,
    pub edge_source_node: Option<String>,
    pub edge_target_node: Option<String>,
    pub diagram_type: Option<String>,
    #[napi(ts_type = "'node' | 'edge'")]
    pub element_type: Option<String>,
}

#[napi(object)]
pub struct MarkdownComment {
    pub id: String,
    pub file_path: String,
    pub selection: CommentSelection,
    pub selected_text: Utf16String,
    pub comment: String,
    #[napi(ts_type = "'open' | 'resolved' | 'pending'")]
    pub status: String,
    #[napi(
        js_name = "type",
        ts_type = "'user' | 'ai-suggestion' | 'ai-clarification' | 'ai-critique' | 'ai-question'"
    )]
    pub kind: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub author: Option<String>,
    pub tags: Option<Vec<String>>,
    pub mermaid_context: Option<MermaidContext>,
    pub anchor: Option<BaseAnchorData>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct DiffCommentSelection {
    pub diff_line_start: f64,
    pub diff_line_end: f64,
    #[napi(ts_type = "'added' | 'removed' | 'context'")]
    pub side: String,
    pub old_line_start: Option<f64>,
    pub old_line_end: Option<f64>,
    pub new_line_start: Option<f64>,
    pub new_line_end: Option<f64>,
    pub start_column: f64,
    pub end_column: f64,
}

#[napi(object)]
#[allow(dead_code)]
pub struct DiffCommentContext {
    pub repository_id: String,
    pub file_path: String,
    pub old_ref: String,
    pub new_ref: String,
    pub commit_hash: Option<String>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct DiffCommentReply {
    pub id: String,
    pub author: String,
    pub text: String,
    pub created_at: String,
    #[napi(js_name = "isAI")]
    pub is_ai: Option<bool>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct DiffComment {
    pub id: String,
    pub context: DiffCommentContext,
    #[napi(ts_type = "'file'")]
    pub scope: Option<String>,
    pub selection: Option<DiffCommentSelection>,
    pub selected_text: Utf16String,
    pub comment: String,
    #[napi(ts_type = "'open' | 'resolved' | 'pending'")]
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    pub author: Option<String>,
    pub tags: Option<Vec<String>>,
    pub replies: Option<Vec<DiffCommentReply>>,
    pub ai_response: Option<String>,
    pub ephemeral: Option<bool>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct CommentsSettings {
    pub show_resolved: bool,
    pub highlight_color: String,
    pub resolved_highlight_color: String,
    pub ai_suggestion_highlight_color: String,
    pub ai_clarification_highlight_color: String,
    pub ai_critique_highlight_color: String,
    pub ai_question_highlight_color: String,
}

#[napi(object)]
#[allow(dead_code)]
pub struct CommentsConfig {
    pub version: f64,
    pub comments: Vec<MarkdownComment>,
    pub settings: Option<CommentsSettings>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct MarkdownHighlightResult {
    pub html: String,
    pub in_code_block: bool,
    pub code_block_lang: napi::bindgen_prelude::Either<String, napi::bindgen_prelude::Null>,
    pub is_code_fence_start: Option<bool>,
    pub is_code_fence_end: Option<bool>,
}

fn invalid(message: &'static str) -> Error {
    Error::new(Status::InvalidArg, message)
}

/// Extract a 1-based selection. UTF-16, including lone surrogate units.
#[napi]
pub fn extract_text_from_selection(
    content: Utf16String,
    start_line: f64,
    end_line: f64,
    start_column: f64,
    end_column: f64,
) -> Result<Utf16String> {
    core::extract_selection(&content, start_line, end_line, start_column, end_column)
        .map(Into::into)
        .map_err(invalid)
}

#[napi]
pub fn create_anchor_data(
    content: Utf16String,
    start_line: f64,
    end_line: f64,
    start_column: f64,
    end_column: f64,
    options: Option<AnchorMatchConfig>,
) -> Result<BaseAnchorData> {
    core::create_anchor(&content, start_line, end_line, start_column, end_column, &config(options))
        .map(Into::into)
        .map_err(invalid)
}

#[napi]
pub fn relocate_anchor_position(
    content: Utf16String,
    anchor: BaseAnchorData,
    options: Option<AnchorMatchConfig>,
) -> Result<AnchorRelocationResult> {
    core::relocate(&content, &anchor.into(), &config(options)).map(Into::into).map_err(invalid)
}

#[napi]
pub fn batch_relocate_anchor_positions(
    content: Utf16String,
    anchors: Vec<BaseAnchorData>,
    options: Option<AnchorMatchConfig>,
) -> Result<Vec<AnchorRelocationResult>> {
    let config = config(options);
    anchors
        .into_iter()
        .map(|anchor| {
            core::relocate(&content, &anchor.into(), &config).map(Into::into).map_err(invalid)
        })
        .collect()
}

#[napi]
pub fn needs_relocation_check(
    content: Utf16String,
    anchor: BaseAnchorData,
    start_line: f64,
    end_line: f64,
    start_column: f64,
    end_column: f64,
) -> Result<bool> {
    core::needs_relocation(&content, &anchor.into(), start_line, end_line, start_column, end_column)
        .map_err(invalid)
}

#[napi]
pub fn default_anchor_match_config() -> AnchorMatchConfig {
    let config = core::AnchorMatchConfig::default();
    AnchorMatchConfig {
        context_chars_before: config.context_chars_before,
        context_chars_after: config.context_chars_after,
        min_similarity_threshold: config.min_similarity_threshold,
        max_line_search_distance: config.max_line_search_distance,
    }
}

#[napi]
pub fn hash_text(text: Utf16String) -> String {
    text::hash(&text)
}
#[napi]
pub fn levenshtein_distance(a: Utf16String, b: Utf16String) -> u32 {
    text::levenshtein(&a, &b) as u32
}
#[napi]
pub fn calculate_similarity(a: Utf16String, b: Utf16String) -> f64 {
    text::similarity(&a, &b)
}
#[napi]
pub fn normalize_text(text: Utf16String) -> Utf16String {
    text::normalize(&text).into()
}
#[napi]
pub fn split_into_lines(content: Utf16String) -> Vec<Utf16String> {
    text::lines(&content).iter().map(|line| line.to_vec().into()).collect()
}
#[napi]
pub fn get_char_offset(lines: Vec<Utf16String>, line: f64, column: f64) -> f64 {
    text::char_offset(&lines.iter().map(|line| &line[..]).collect::<Vec<_>>(), line, column)
}

#[napi(object)]
pub struct LineColumn {
    pub line: f64,
    pub column: f64,
}
#[napi]
pub fn offset_to_line_column(content: Utf16String, offset: f64) -> LineColumn {
    let (line, column) = text::position(&content, offset);
    LineColumn { line, column }
}
#[napi]
pub fn find_all_occurrences(content: Utf16String, search: Utf16String) -> Vec<u32> {
    text::occurrences(&content, &search).into_iter().map(|offset| offset as u32).collect()
}
#[napi]
pub fn score_match(
    content: Utf16String,
    offset: f64,
    length: f64,
    anchor: BaseAnchorData,
    options: Option<AnchorMatchConfig>,
) -> f64 {
    text::score(&content, offset, length, &anchor.into(), &config(options))
}
#[napi(object)]
pub struct FuzzyMatch {
    pub offset: f64,
    pub similarity: f64,
}
#[napi]
pub fn find_fuzzy_match(
    content: Utf16String,
    search: Utf16String,
    start_line: f64,
    options: Option<AnchorMatchConfig>,
) -> Result<Option<FuzzyMatch>> {
    text::fuzzy(&content, &search, start_line, &config(options))
        .map(|value| value.map(|(offset, similarity)| FuzzyMatch { offset, similarity }))
        .map_err(invalid)
}
#[napi(object)]
pub struct AnchorContext {
    pub context_before: Utf16String,
    pub context_after: Utf16String,
}
#[napi]
pub fn extract_context(
    content: Utf16String,
    start: f64,
    end: f64,
    options: Option<AnchorMatchConfig>,
) -> AnchorContext {
    let (context_before, context_after) = text::context(&content, start, end, &config(options));
    AnchorContext { context_before: context_before.into(), context_after: context_after.into() }
}
#[napi]
pub fn is_user_comment(comment: MarkdownComment) -> bool {
    comment.kind.is_none_or(|kind| kind.is_empty() || kind == "user")
}

#[napi]
pub fn parse_code_blocks(content: String) -> Vec<parsing::CodeBlock> {
    parsing::parse_code_blocks(&content)
}
#[napi]
pub fn has_mermaid_blocks(content: String) -> bool {
    parsing::has_mermaid_blocks(&content)
}
#[napi]
pub fn parse_mermaid_blocks(content: String) -> Vec<parsing::CodeBlock> {
    parsing::parse_code_blocks(&content).into_iter().filter(|block| block.is_mermaid).collect()
}
#[napi]
pub fn detect_heading_level(line: String) -> u32 {
    parsing::heading_level(&line)
}

macro_rules! line_test {
    ($name:ident, $kind:literal) => {
        #[napi]
        pub fn $name(line: String) -> bool {
            parsing::test_line(&line, $kind)
        }
    };
}
line_test!(is_blockquote, "blockquote");
line_test!(is_unordered_list_item, "unordered-list");
line_test!(is_ordered_list_item, "ordered-list");
line_test!(is_horizontal_rule, "horizontal-rule");
line_test!(is_code_fence_end, "code-fence-end");
line_test!(is_table_separator, "table-separator");
line_test!(is_external_image_url, "external-image");
line_test!(is_data_url, "data-url");
#[napi]
pub fn is_task_list_item(line: String) -> parsing::TaskListItem {
    parsing::task_list_item(&line)
}
#[napi]
pub fn is_code_fence_start(line: String) -> parsing::CodeFenceStart {
    parsing::code_fence_start(&line)
}
#[napi(
    ts_return_type = "'heading' | 'blockquote' | 'unordered-list' | 'ordered-list' | 'task-list' | 'horizontal-rule' | 'code-fence-start' | 'code-fence-end' | 'table-row' | 'paragraph' | 'empty'"
)]
pub fn detect_line_type(line: String, in_code_block: bool) -> String {
    parsing::line_type(&line, in_code_block).into()
}
#[napi]
pub fn detect_emphasis(text: String) -> parsing::MarkdownEmphasis {
    parsing::emphasis(&text)
}
#[napi]
pub fn extract_links(text: String) -> Vec<parsing::MarkdownLink> {
    parsing::links(&text)
}
#[napi]
pub fn extract_inline_code(text: String) -> Vec<parsing::InlineCode> {
    parsing::inline_code(&text)
}
#[napi]
pub fn extract_images(text: String) -> Vec<parsing::MarkdownImage> {
    parsing::images(&text)
}
#[napi]
pub fn parse_table_row(line: String) -> Vec<String> {
    parsing::table_row(&line)
}
#[napi(ts_return_type = "Array<'left' | 'center' | 'right'>")]
pub fn parse_table_alignments(line: String) -> Vec<String> {
    parsing::alignments(&line)
}
#[napi]
pub fn is_table_row(line: String) -> bool {
    line.contains('|')
}
#[napi]
pub fn parse_table(lines: Vec<String>, start_index: f64) -> Result<Option<parsing::ParsedTableAt>> {
    if start_index < 0.0
        || start_index.is_nan()
        || start_index.fract() != 0.0 && start_index < lines.len() as f64
    {
        return Err(invalid("Invalid table start index"));
    }
    Ok(parsing::table_at(&lines, start_index as usize))
}
#[napi]
pub fn parse_tables(content: String) -> Vec<parsing::ParsedTable> {
    parsing::tables(&content)
}
#[napi]
pub fn get_language_display_name(language: String) -> String {
    parsing::language_display(&language)
}
