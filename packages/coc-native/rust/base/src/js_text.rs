//! JavaScript's rules for text, which Rust's own differ from. CoC stores and
//! compares text by them.

/// JavaScript white space: what `\s` matches and `trim` removes. Unlike Rust's
/// `char::is_whitespace` it has U+FEFF and lacks U+0085.
pub fn is_js_space(c: char) -> bool {
    c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{85}')
}

/// `text.trim()`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.trimStart()`.
pub fn js_trim_start(text: &str) -> &str {
    text.trim_start_matches(is_js_space)
}

/// `text.trimEnd()`.
pub fn js_trim_end(text: &str) -> &str {
    text.trim_end_matches(is_js_space)
}

/// `text.length`: UTF-16 units.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn space_is_exactly_javascripts() {
        let space: Vec<u32> =
            (0..=0x10FFFF).filter(|&c| char::from_u32(c).is_some_and(is_js_space)).collect();
        let mut expected = vec![0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680];
        expected.extend(0x2000..=0x200A);
        expected.extend([0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF]);
        assert_eq!(space, expected);
    }

    #[test]
    fn trims_and_counts_like_javascript() {
        let text = "\u{FEFF}\u{A0} a b\u{85}\u{2028}\n";
        assert_eq!(js_trim(text), "a b\u{85}");
        assert_eq!(js_trim_start(text), "a b\u{85}\u{2028}\n");
        assert_eq!(js_trim_end(text), "\u{FEFF}\u{A0} a b\u{85}");
        assert_eq!(js_trim(" \u{3000}"), "");
        assert_eq!(utf16_len("a\u{1F600}é"), 4);
    }
}
