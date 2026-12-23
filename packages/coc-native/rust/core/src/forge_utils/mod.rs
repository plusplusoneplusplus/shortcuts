//! Text helpers: version comparison, `{{variable}}` templates, message
//! previews, final-reply text and moving large pastes to files.

pub mod final_reply;
pub mod paste;
pub mod preview;
pub mod template;
pub mod version;

// ECMAScript whitespace differs from Rust's Unicode whitespace (BOM, NEL).
pub(crate) fn is_js_whitespace(c: char) -> bool {
    matches!(c, '\u{09}'..='\u{0d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

pub(crate) fn js_trim_start(text: &str) -> &str {
    text.trim_start_matches(is_js_whitespace)
}
