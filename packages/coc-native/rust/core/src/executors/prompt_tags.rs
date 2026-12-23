//! Named XML-style tags around prompt sections (was coc
//! `server/executors/prompt-tags.ts`).

/// `tagBlock`: `body` inside `<tag>…</tag>`, each tag on its own line.
pub fn tag_block(tag: &str, body: &str) -> String {
    format!("<{tag}>\n{body}\n</{tag}>")
}

/// `tagGuidanceSuffix`: a [`tag_block`] after the blank line that separates
/// one tool-guidance suffix from the previous one.
pub fn tag_guidance_suffix(tag: &str, body: &str) -> String {
    format!("\n\n{}", tag_block(tag, body))
}
