//! The bits of JavaScript string and RegExp behaviour the voice rules rely on.

use regress::{Match, Regex};

/// JavaScript's `\s` (WhiteSpace and LineTerminator), which `String.trim`
/// and `split(/\s+/)` use. Unlike Rust's `char::is_whitespace` it has U+FEFF
/// and lacks U+0085.
pub fn is_js_space(c: char) -> bool {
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

/// `String.prototype.trim`.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.trim().split(/\s+/)`: `[""]` for blank text.
pub fn split_words(text: &str) -> Vec<&str> {
    let trimmed = trim(text);
    if trimmed.is_empty() {
        return vec![""];
    }
    trimmed.split(is_js_space).filter(|w| !w.is_empty()).collect()
}

/// `text.length`.
pub fn len16(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(-max)` for a non-negative `max`, without half a surrogate pair.
pub fn tail16(text: &str, max: usize) -> &str {
    let total = len16(text);
    if total <= max {
        return text;
    }
    let mut skip = total - max;
    for (i, c) in text.char_indices() {
        if skip == 0 {
            return &text[i..];
        }
        let n = c.len_utf16();
        if n > skip {
            // The cut falls inside a pair: its low half alone is dropped.
            return &text[i + c.len_utf8()..];
        }
        skip -= n;
    }
    ""
}

/// Compile a pattern with JavaScript flags (`g` is implied by the callers).
pub fn regex(pattern: &str, flags: &str) -> Regex {
    let flags: String = flags.chars().filter(|f| *f != 'g').collect();
    Regex::with_flags(pattern, flags.as_str()).expect("voice pattern compiles")
}

/// `text.replace(/re/g, fn)`.
pub fn replace_all_with(re: &Regex, text: &str, mut f: impl FnMut(&Match) -> String) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for m in re.find_iter(text) {
        out.push_str(&text[last..m.start()]);
        out.push_str(&f(&m));
        last = m.end();
    }
    out.push_str(&text[last..]);
    out
}

/// `text.replace(/re/, fn)`: the first match only.
pub fn replace_first_with(re: &Regex, text: &str, f: impl FnOnce(&Match) -> String) -> String {
    match re.find(text) {
        Some(m) => format!("{}{}{}", &text[..m.start()], f(&m), &text[m.end()..]),
        None => text.to_owned(),
    }
}

/// A `replace` string's `$` patterns for a pattern without capture groups:
/// `$$`, `$&`, `` $` `` and `$'`; anything else stays as written.
pub fn expand_replacement(template: &str, text: &str, start: usize, end: usize) -> String {
    if !template.contains('$') {
        return template.to_owned();
    }
    let mut out = String::new();
    let mut chars = template.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        match chars.peek() {
            Some('$') => {
                out.push('$');
                chars.next();
            }
            Some('&') => {
                out.push_str(&text[start..end]);
                chars.next();
            }
            Some('`') => {
                out.push_str(&text[..start]);
                chars.next();
            }
            Some('\'') => {
                out.push_str(&text[end..]);
                chars.next();
            }
            _ => out.push('$'),
        }
    }
    out
}

/// `RegExp.prototype.test`.
pub fn test(re: &Regex, text: &str) -> bool {
    re.find(text).is_some()
}

/// The matched text.
pub fn matched<'t>(m: &Match, text: &'t str) -> &'t str {
    &text[m.start()..m.end()]
}

/// A capture group's text, when it took part in the match.
pub fn group<'t>(m: &Match, idx: usize, text: &'t str) -> Option<&'t str> {
    m.group(idx).map(|r| &text[r])
}
