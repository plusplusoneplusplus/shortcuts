//! N-API binding for the "Resolve with AI" prompts (`core::comment_resolution`).

use coc_native_core::comment_resolution::{
    self, ResolveCommentItem as CoreItem, ResolveFile, ResolveReply,
};
use napi_derive::napi;

/// One reply in a comment's thread.
#[napi(object)]
pub struct ResolveCommentReply {
    pub author: Option<String>,
    pub text: Option<String>,
}

/// A comment ready to be written into a resolve prompt.
#[napi(object)]
pub struct ResolveCommentItem {
    /// The id the model passes to `resolve_comment`.
    pub id: String,
    /// Where the comment sits, e.g. `Line 12`, `Diff line 3`, `Whole file`.
    pub location: Option<String>,
    pub selected_text: Option<String>,
    pub context_before: Option<String>,
    pub context_after: Option<String>,
    pub comment: String,
    pub author: Option<String>,
    pub category: Option<String>,
    pub tags: Option<Vec<String>>,
    pub previous_ai_response: Option<String>,
    pub replies: Vec<ResolveCommentReply>,
    /// Sort key within its file; lower first.
    pub order: f64,
}

/// One file's comments for a diff resolve prompt.
#[napi(object)]
pub struct ResolveCommentFile {
    pub file_path: String,
    pub items: Vec<ResolveCommentItem>,
}

fn core_item(item: ResolveCommentItem) -> CoreItem {
    CoreItem {
        id: item.id,
        location: item.location,
        selected_text: item.selected_text,
        context_before: item.context_before,
        context_after: item.context_after,
        comment: item.comment,
        author: item.author,
        category: item.category,
        tags: item.tags,
        previous_ai_response: item.previous_ai_response,
        replies: item
            .replies
            .into_iter()
            .map(|r| ResolveReply { author: r.author, text: r.text })
            .collect(),
        order: item.order,
    }
}

/// A core item as the addon returns it.
pub(crate) fn napi_item(item: CoreItem) -> ResolveCommentItem {
    ResolveCommentItem {
        id: item.id,
        location: item.location,
        selected_text: item.selected_text,
        context_before: item.context_before,
        context_after: item.context_after,
        comment: item.comment,
        author: item.author,
        category: item.category,
        tags: item.tags,
        previous_ai_response: item.previous_ai_response,
        replies: item
            .replies
            .into_iter()
            .map(|r| ResolveCommentReply { author: r.author, text: r.text })
            .collect(),
        order: item.order,
    }
}

/// Revise one document; the model outputs the whole revised document.
#[napi]
pub fn build_document_resolve_prompt(
    display_path: String,
    absolute_path: Option<String>,
    document_content: Option<String>,
    items: Vec<ResolveCommentItem>,
    user_context: Option<String>,
) -> String {
    let items: Vec<CoreItem> = items.into_iter().map(core_item).collect();
    comment_resolution::build_document_resolve_prompt(
        &display_path,
        absolute_path.as_deref(),
        document_content.as_deref(),
        &items,
        user_context.as_deref(),
    )
}

/// Address comments on code changes across files; `""` when none has one.
#[napi]
pub fn build_diff_resolve_prompt(
    files: Vec<ResolveCommentFile>,
    old_ref: String,
    new_ref: String,
    user_context: Option<String>,
) -> String {
    let files: Vec<ResolveFile> = files
        .into_iter()
        .map(|f| ResolveFile {
            file_path: f.file_path,
            items: f.items.into_iter().map(core_item).collect(),
        })
        .collect();
    comment_resolution::build_diff_resolve_prompt(
        &files,
        &old_ref,
        &new_ref,
        user_context.as_deref(),
    )
}
