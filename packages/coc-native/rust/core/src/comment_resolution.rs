//! "Resolve with AI" prompts for comments (coc's `comments/comment-resolution.ts`
//! renderers). Task, note, diff and work item comments arrive as
//! [`ResolveCommentItem`]s; one renderer writes each item and two prompt shapes
//! cover the two kinds of run: revise one document, or address comments on
//! code changes across files. `comments::items` builds the items and the
//! resolve chat's task input.
//!
//! `rust/core/tests/fixtures/comment_resolution/golden.json` pins the
//! TypeScript this replaced.

use std::cmp::Ordering;

use crate::preferences::js_trim;

/// One reply in a comment's thread.
#[derive(Clone, Debug, Default)]
pub struct ResolveReply {
    pub author: Option<String>,
    pub text: Option<String>,
}

/// A comment ready to be written into a resolve prompt.
#[derive(Clone, Debug, Default)]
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
    pub replies: Vec<ResolveReply>,
    /// Sort key within its file; lower first.
    pub order: f64,
}

/// A JavaScript-truthy string.
fn truthy(v: &Option<String>) -> Option<&str> {
    v.as_deref().filter(|s| !s.is_empty())
}

/// `[...items].sort((a, b) => a.order - b.order)`: stable; `NaN` compares equal.
fn sorted(items: &[ResolveCommentItem]) -> Vec<&ResolveCommentItem> {
    let mut out: Vec<&ResolveCommentItem> = items.iter().collect();
    out.sort_by(|a, b| a.order.partial_cmp(&b.order).unwrap_or(Ordering::Equal));
    out
}

fn render_item(item: &ResolveCommentItem, index: usize, heading: &str, out: &mut String) {
    out.push_str(&format!("{heading} Comment {}", index + 1));
    if let Some(location) = truthy(&item.location) {
        out.push_str(&format!(" ({location})"));
    }
    out.push_str("\n\n");
    out.push_str(&format!("**ID:** `{}`\n\n", item.id));
    if let Some(selected) = truthy(&item.selected_text) {
        out.push_str(&format!("**Selected Text:**\n```\n{selected}\n```\n\n"));
    }
    if let Some(before) = truthy(&item.context_before) {
        out.push_str(&format!("**Context before:** …{before}\n\n"));
    }
    if let Some(after) = truthy(&item.context_after) {
        out.push_str(&format!("**Context after:** {after}…\n\n"));
    }
    // Empty bodies exist in records written before a body was required.
    if !js_trim(&item.comment).is_empty() {
        out.push_str(&format!("**Comment:** {}\n\n", item.comment));
    }
    if let Some(author) = item.author.as_deref().map(js_trim).filter(|s| !s.is_empty()) {
        out.push_str(&format!("**Author:** {author}\n\n"));
    }
    if let Some(category) = item.category.as_deref().map(js_trim).filter(|s| !s.is_empty()) {
        out.push_str(&format!("**Category:** {category}\n\n"));
    }
    let tags: Vec<&str> =
        item.tags.iter().flatten().map(|t| js_trim(t)).filter(|t| !t.is_empty()).collect();
    if !tags.is_empty() {
        out.push_str(&format!("**Tags:** {}\n\n", tags.join(", ")));
    }
    if let Some(previous) = item.previous_ai_response.as_deref() {
        if !js_trim(previous).is_empty() {
            out.push_str(&format!("**Previous AI Response:**\n{previous}\n\n"));
        }
    }
    let replies: Vec<String> = item
        .replies
        .iter()
        .filter_map(|r| {
            let text = r.text.as_deref().filter(|t| !js_trim(t).is_empty())?;
            Some(match truthy(&r.author) {
                Some(author) => format!("> {author}: {text}"),
                None => format!("> {text}"),
            })
        })
        .collect();
    if !replies.is_empty() {
        out.push_str(&format!("**Replies:**\n{}\n\n", replies.join("\n")));
    }
}

fn user_context_section(user_context: Option<&str>, out: &mut String) {
    if let Some(context) = user_context.map(js_trim).filter(|s| !s.is_empty()) {
        out.push_str(&format!("\n## Additional Context from User\n\n{context}\n"));
    }
}

const RESOLVE_TOOL_RULES: &str = "- Call `resolve_comment` with the comment's ID and a brief summary of the change for each comment you address.\n\
- Do NOT call `resolve_comment` for comments you cannot address (ambiguous, need clarification, out of scope).\n";

/// Revise one document; the model outputs the whole revised document.
pub fn build_document_resolve_prompt(
    display_path: &str,
    absolute_path: Option<&str>,
    document_content: Option<&str>,
    items: &[ResolveCommentItem],
    user_context: Option<&str>,
) -> String {
    let mut p = String::from("# Document Revision Request\n\n");
    p.push_str("Please review and address the following comments in the document.\n");
    p.push_str("For each comment, make the necessary changes to the document.\n\n");
    p.push_str("---\n\n");
    p.push_str(&format!("## File: {display_path}\n\n"));
    if let Some(path) = absolute_path.filter(|s| !s.is_empty()) {
        p.push_str(&format!("The document is located at: {path}\n"));
    }
    match document_content.filter(|s| !s.is_empty()) {
        Some(content) => p.push_str(&format!(
            "\n### Current Document Content\n\n```markdown\n{content}\n```\n\n"
        )),
        None => p.push_str("Read it using your tools before making changes.\n\n"),
    }
    for (i, item) in sorted(items).into_iter().enumerate() {
        render_item(item, i, "###", &mut p);
        p.push_str("**Requested Action:** Revise this section to address the comment.\n\n");
    }
    p.push_str("---\n\n# Instructions\n\n");
    p.push_str("- For each comment above, modify the corresponding section in the document.\n");
    p.push_str("- Preserve the overall document structure and formatting.\n");
    p.push_str(
        "- Output the COMPLETE revised document content, with no markdown fencing or explanation.\n",
    );
    p.push_str(RESOLVE_TOOL_RULES);
    user_context_section(user_context, &mut p);
    p
}

/// One file's comments for [`build_diff_resolve_prompt`].
#[derive(Clone, Debug, Default)]
pub struct ResolveFile {
    pub file_path: String,
    pub items: Vec<ResolveCommentItem>,
}

/// Address comments on code changes across files; `""` when no file has a
/// comment.
pub fn build_diff_resolve_prompt(
    files: &[ResolveFile],
    old_ref: &str,
    new_ref: &str,
    user_context: Option<&str>,
) -> String {
    let files: Vec<&ResolveFile> = files.iter().filter(|f| !f.items.is_empty()).collect();
    if files.is_empty() {
        return String::new();
    }
    let mut p = String::from("# Code Review Comment Resolution\n\n");
    p.push_str(&format!(
        "You are addressing review comments on code changes from `{old_ref}` to `{new_ref}`.\n"
    ));
    p.push_str("Use your tools to examine the actual code changes for each file listed below.\n\n");
    p.push_str("## Files with Open Comments\n\n");
    for (file_idx, file) in files.iter().enumerate() {
        p.push_str(&format!("### File {}: `{}`\n\n", file_idx + 1, file.file_path));
        for (i, item) in sorted(&file.items).into_iter().enumerate() {
            render_item(item, i, "####", &mut p);
        }
    }
    p.push_str("## Instructions\n\n");
    p.push_str(&format!(
        "- For each file, examine the diff between `{old_ref}` and `{new_ref}` with your tools.\n"
    ));
    p.push_str(
        "- Address each comment in the context of the actual code changes; comments can span files.\n",
    );
    p.push_str(RESOLVE_TOOL_RULES);
    user_context_section(user_context, &mut p);
    p
}
