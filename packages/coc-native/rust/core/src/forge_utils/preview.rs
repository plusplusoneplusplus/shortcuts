//! Single-line, markdown-stripped previews of chat messages (UTF-16, like the
//! JS strings they replace, so truncation and unpaired surrogates match).

use std::sync::LazyLock;

use regress::{Match, Regex};

use crate::shared_chat::{visible_prompt_text, visible_prompt_text_with_context};

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid preview pattern")
}

fn regex_with(pattern: &str, flags: &str) -> Regex {
    Regex::with_flags(pattern, flags).expect("valid preview pattern")
}

static FENCED: LazyLock<Regex> = LazyLock::new(|| regex(r"```[\s\S]*?```"));
static INLINE_CODE: LazyLock<Regex> = LazyLock::new(|| regex(r"`[^`\n]*`"));
static INLINE_CODE_TEXT: LazyLock<Regex> = LazyLock::new(|| regex(r"`([^`\n]+)`"));
static IMAGE: LazyLock<Regex> = LazyLock::new(|| regex(r"!\[[^\]]*\]\([^)]*\)"));
static LINK: LazyLock<Regex> = LazyLock::new(|| regex(r"\[([^\]]+)\]\([^)]*\)"));
static HTML_TAG: LazyLock<Regex> = LazyLock::new(|| regex(r"<[^>]+>"));
static WHITESPACE: LazyLock<Regex> = LazyLock::new(|| regex(r"\s+"));

static REPLY_LABEL: LazyLock<Regex> = LazyLock::new(|| {
    regex_with(
        r"^(?:\*\*|__)?(?:outcome|summary|result|results|findings|finding|answer|status|tl;dr)(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*",
        "i",
    )
});
static LABEL_LINE: LazyLock<Regex> = LazyLock::new(|| {
    regex_with(r"^(?:\*\*|__)?[\p{L}][\p{L}\p{N} ()/&'-]{0,40}:(?:\*\*|__)?$", "u")
});
static HEADING: LazyLock<Regex> = LazyLock::new(|| regex(r"^#{1,6}(\s|$)"));
static RULE: LazyLock<Regex> = LazyLock::new(|| regex(r"^([-*_]\s*){3,}$"));
static TABLE_RULE: LazyLock<Regex> = LazyLock::new(|| regex(r"^\|?[\s:|-]+\|[\s:|-]*$"));
static QUOTE: LazyLock<Regex> = LazyLock::new(|| regex(r"^(?:>\s*)+"));
static LIST_MARK: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?"));
static BARE_URL: LazyLock<Regex> = LazyLock::new(|| regex(r"<?\bhttps?://[^\s<>()]+>?"));
static EMPTY_PARENS: LazyLock<Regex> = LazyLock::new(|| regex(r"\(\s*\)"));
static EMPHASIS: LazyLock<Regex> = LazyLock::new(|| regex(r"(\*\*|__|~~)"));
static SINGLE_EMPHASIS: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)"));
static SPACE_BEFORE_PUNCTUATION: LazyLock<Regex> =
    LazyLock::new(|| regex(r"\s+([.,;:!?])(?=\s|$)"));

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

// ECMAScript whitespace differs from Rust's Unicode whitespace (BOM, NEL).
fn whitespace(unit: &u16) -> bool {
    matches!(*unit, 0x09..=0x0d | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a |
        0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

fn trim_end(text: &[u16]) -> &[u16] {
    &text[..text.iter().rposition(|u| !whitespace(u)).map_or(0, |at| at + 1)]
}

fn trim(text: &[u16]) -> &[u16] {
    let text = &text[text.iter().position(|u| !whitespace(u)).unwrap_or(text.len())..];
    trim_end(text)
}

fn group<'a>(m: &Match, text: &'a [u16], n: usize) -> &'a [u16] {
    m.group(n).map_or(&[][..], |r| &text[r])
}

/// `text.replace(re, f)` with the global flag.
fn replace_all(text: &[u16], re: &Regex, f: impl Fn(&Match, &[u16]) -> Vec<u16>) -> Vec<u16> {
    let (mut out, mut last) = (Vec::with_capacity(text.len()), 0);
    for m in re.find_from_ucs2(text, 0) {
        out.extend_from_slice(&text[last..m.start()]);
        out.extend(f(&m, text));
        last = m.end();
    }
    out.extend_from_slice(&text[last..]);
    out
}

/// `text.replace(re, '')` without the global flag.
fn remove_first(text: &[u16], re: &Regex) -> Vec<u16> {
    match re.find_from_ucs2(text, 0).next() {
        Some(m) => [&text[..m.start()], &text[m.end()..]].concat(),
        None => text.to_vec(),
    }
}

fn matches(text: &[u16], re: &Regex) -> bool {
    re.find_from_ucs2(text, 0).next().is_some()
}

fn literal(with: &'static str) -> impl Fn(&Match, &[u16]) -> Vec<u16> {
    move |_, _| units(with)
}

fn first_group(m: &Match, text: &[u16]) -> Vec<u16> {
    group(m, text, 1).to_vec()
}

/// A single-line preview of `content` of at most `max_length` UTF-16 units,
/// `None` when nothing visible is left.
pub fn compute_message_preview(content: &[u16], max_length: usize) -> Option<Vec<u16>> {
    format_message_preview(visible_prompt_text(content), max_length, true)
}

/// A user-turn preview with an explicitly recorded attachment suffix.
pub fn compute_message_preview_with_context(
    content: &[u16],
    context: &[u16],
    max_length: usize,
) -> Option<Vec<u16>> {
    format_message_preview(visible_prompt_text_with_context(content, context), max_length, false)
}

fn format_message_preview(
    mut text: Vec<u16>,
    max_length: usize,
    strip_html: bool,
) -> Option<Vec<u16>> {
    for (re, with) in [(&*FENCED, " "), (&*INLINE_CODE, " "), (&*IMAGE, " ")] {
        text = replace_all(&text, re, literal(with));
    }
    text = replace_all(&text, &LINK, first_group);
    if strip_html {
        text = replace_all(&text, &HTML_TAG, literal(" "));
    }
    text = replace_all(&text, &WHITESPACE, literal(" "));
    let text = trim(&text);
    if text.is_empty() {
        return None;
    }
    if text.len() <= max_length {
        return Some(text.to_vec());
    }
    Some(trim_end(&text[..max_length]).to_vec())
}

fn reply_words(content: &[u16]) -> Vec<u16> {
    let mut text = replace_all(content, &FENCED, literal("\n"));
    text = replace_all(&text, &IMAGE, literal(" "));
    text = replace_all(&text, &LINK, first_group);
    let mut lines: Vec<Vec<u16>> = Vec::new();
    for raw in text.split(|u| *u == 10) {
        let line = trim(raw);
        if line.is_empty() || matches(line, &HEADING) || matches(line, &LABEL_LINE) {
            continue;
        }
        if matches(line, &RULE) || matches(line, &TABLE_RULE) {
            continue;
        }
        let mut line = remove_first(line, &QUOTE);
        line = remove_first(&line, &LIST_MARK);
        line = remove_first(&line, &REPLY_LABEL);
        line = line.iter().map(|u| if *u == b'|' as u16 { 32 } else { *u }).collect();
        if !line.is_empty() {
            lines.push(line);
        }
    }
    let mut out = lines.join(&10u16);
    out = replace_all(&out, &BARE_URL, literal(" "));
    out = replace_all(&out, &EMPTY_PARENS, literal(" "));
    out = replace_all(&out, &EMPHASIS, literal(""));
    out = replace_all(&out, &SINGLE_EMPHASIS, |m, t| [group(m, t, 1), group(m, t, 2)].concat());
    replace_all(&out, &SPACE_BEFORE_PUNCTUATION, first_group)
}

/// A chat row's reply preview: code spans keep their text, markdown marks,
/// headings, report labels and bare URLs drop, then a 200-unit preview.
pub fn compute_reply_preview(content: &[u16]) -> Option<Vec<u16>> {
    let code = replace_all(content, &INLINE_CODE_TEXT, first_group);
    if code.is_empty() {
        return None;
    }
    compute_message_preview(&reply_words(&visible_prompt_text(&code)), 200)
        .or_else(|| compute_message_preview(&code, 200))
}
