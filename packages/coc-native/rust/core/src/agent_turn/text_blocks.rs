//! Joining an assistant turn's text blocks.
//!
//! Providers deliver a turn's text as separate blocks: one before a tool
//! call, another after it. Joined as-is they run together ("help.I'm"), both
//! in the saved reply and in previews built from it, so each later block
//! starts a new paragraph instead. Ported from coc-agent-sdk's
//! `separateTextBlock`; whitespace is ECMAScript's (`\s`).

use crate::forge_utils::is_js_whitespace;

/// `next` as it should follow the text so far (`previous` is the last block
/// already emitted): prefixed with the newlines that make it a new paragraph,
/// unless either side is blank or the seam already has whitespace.
pub fn separate_text_block(previous: Option<&str>, next: &str) -> String {
    let Some(previous) = previous else {
        return next.to_owned();
    };
    if is_blank(previous) || is_blank(next) {
        return next.to_owned();
    }
    // Whitespace at the seam means the blocks were split on purpose.
    if next.starts_with(is_js_whitespace) {
        return next.to_owned();
    }
    let without_tabs = previous.trim_end_matches([' ', '\t']);
    if let Some(before_newline) = without_tabs.strip_suffix('\n') {
        // `previous` ends with a newline and spaces or tabs.
        return if before_newline.trim_end_matches([' ', '\t']).ends_with('\n') {
            next.to_owned()
        } else {
            format!("\n{next}")
        };
    }
    if previous.ends_with(is_js_whitespace) {
        return next.to_owned();
    }
    format!("\n\n{next}")
}

/// `!text.trim()` in JavaScript.
pub fn is_blank(text: &str) -> bool {
    text.trim_matches(is_js_whitespace).is_empty()
}

#[cfg(test)]
mod tests {
    use super::separate_text_block as sep;

    #[test]
    fn starts_a_paragraph_between_blocks() {
        assert_eq!(sep(Some("help."), "I'm"), "\n\nI'm");
        assert_eq!(sep(None, "I'm"), "I'm");
        assert_eq!(sep(Some("  "), "I'm"), "I'm");
        assert_eq!(sep(Some("help."), " \n"), " \n");
    }

    #[test]
    fn keeps_existing_whitespace_at_the_seam() {
        assert_eq!(sep(Some("help."), " I'm"), " I'm");
        assert_eq!(sep(Some("help.\n"), "I'm"), "\nI'm");
        assert_eq!(sep(Some("help.\n \t"), "I'm"), "\nI'm");
        assert_eq!(sep(Some("help.\n\n"), "I'm"), "I'm");
        assert_eq!(sep(Some("help.\n \n\t"), "I'm"), "I'm");
        assert_eq!(sep(Some("help. "), "I'm"), "I'm");
        assert_eq!(sep(Some("help.\u{a0}"), "I'm"), "I'm");
        assert_eq!(sep(Some("help."), "\u{feff}I'm"), "\u{feff}I'm");
    }
}
