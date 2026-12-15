//! JavaScript string rules the ported code depended on.

/// `String.prototype.trim`'s set: ECMAScript WhiteSpace plus LineTerminator.
/// It differs from Rust's `char::is_whitespace` in both directions: U+FEFF is
/// in it and U+0085 is not.
pub(crate) fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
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

/// `s.trim()`.
pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

/// `s.trimStart()`.
pub(crate) fn trim_start(s: &str) -> &str {
    s.trim_start_matches(is_js_whitespace)
}
