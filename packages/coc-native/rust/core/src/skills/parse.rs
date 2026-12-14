//! `SKILL.md` parsing, ported from `parseSkillMd` in
//! `packages/coc/src/server/skills/skill-handler.ts`.
//!
//! CoC never used a YAML parser here: the TypeScript read four frontmatter
//! fields with regular expressions and a hand-rolled block-scalar reader. The
//! same patterns run here through `regress` over UTF-16 code units, which is
//! JavaScript `RegExp` in non-unicode mode, so `\s`, `.`, `^`/`$` line
//! terminators and every capture offset mean what they meant in Node. Text is
//! UTF-16 throughout because the TypeScript cut the description fallback at
//! 97 code units, which can leave half a surrogate pair.

use std::sync::LazyLock;

use regress::{Flags, Range, Regex};

/// A JavaScript string: UTF-16 code units, possibly with lone surrogates.
pub type JsText = Vec<u16>;

/// The fields `parseSkillMd` returned, each `None` where it was `undefined`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedSkillMd {
    pub description: Option<JsText>,
    pub version: Option<JsText>,
    pub variables: Option<Vec<JsText>>,
    pub output: Option<Vec<JsText>>,
    pub prompt_body: Option<JsText>,
}

fn js_regex(pattern: &str, multiline: bool) -> Regex {
    let flags = Flags { multiline, ..Flags::default() };
    Regex::from_unicode(pattern.encode_utf16().map(u32::from), flags)
        .expect("skill frontmatter patterns are valid JavaScript regexes")
}

static FRONTMATTER: LazyLock<Regex> =
    LazyLock::new(|| js_regex(r"^---\r?\n([\s\S]*?)\r?\n---", false));
static DESCRIPTION: LazyLock<Regex> =
    LazyLock::new(|| js_regex(r#"^description:\s*["']?(.+?)["']?\s*$"#, true));
static DESCRIPTION_BLOCK: LazyLock<Regex> =
    LazyLock::new(|| js_regex(r"^description:\s*([|>])[-+]?\s*$", true));
static VERSION: LazyLock<Regex> =
    LazyLock::new(|| js_regex(r#"^version:\s*["']?(.+?)["']?\s*$"#, true));
static VARIABLES: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^variables:\s*\[([^\]]+)\]", true));
static OUTPUT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^output:\s*\[([^\]]+)\]", true));

/// `String.prototype.match` without `g`: the first match's whole range and
/// group 1.
fn first_match(regex: &Regex, text: &[u16]) -> Option<(Range, Option<Range>)> {
    let found = regex.find_from_ucs2(text, 0).next()?;
    Some((found.range(), found.group(1)))
}

fn group1(regex: &Regex, text: &[u16]) -> Option<JsText> {
    first_match(regex, text).and_then(|(_, group)| group).map(|range| text[range].to_vec())
}

/// ECMAScript `WhiteSpace` and `LineTerminator`: the set `\s` and `trim()` use.
pub fn is_js_whitespace(unit: u16) -> bool {
    matches!(
        unit,
        0x09..=0x0D
            | 0x20
            | 0xA0
            | 0x1680
            | 0x2000..=0x200A
            | 0x2028
            | 0x2029
            | 0x202F
            | 0x205F
            | 0x3000
            | 0xFEFF
    )
}

fn trim_start(text: &[u16]) -> &[u16] {
    let start = text.iter().position(|&u| !is_js_whitespace(u)).unwrap_or(text.len());
    &text[start..]
}

/// `String.prototype.trim()`.
pub fn js_trim(text: &[u16]) -> &[u16] {
    let text = trim_start(text);
    let end = text.iter().rposition(|&u| !is_js_whitespace(u)).map_or(0, |i| i + 1);
    &text[..end]
}

fn starts_with(text: &[u16], prefix: &str) -> bool {
    let mut units = text.iter();
    prefix.encode_utf16().all(|p| units.next() == Some(&p))
}

const NEWLINE: u16 = b'\n' as u16;
const CR: u16 = b'\r' as u16;

/// `text.split(/\r?\n/)`.
fn split_crlf(text: &[u16]) -> Vec<&[u16]> {
    let mut lines: Vec<&[u16]> = text.split(|&u| u == NEWLINE).collect();
    let last = lines.len() - 1;
    for line in &mut lines[..last] {
        if let Some((&CR, head)) = line.split_last() {
            *line = head;
        }
    }
    lines
}

fn join(parts: &[&[u16]], separator: u16) -> JsText {
    let mut out = JsText::new();
    for (i, part) in parts.iter().enumerate() {
        if i > 0 {
            out.push(separator);
        }
        out.extend_from_slice(part);
    }
    out
}

/// `parseYamlDescription`: a `|`/`>` block scalar, else the single-line
/// `description:` value.
pub fn parse_yaml_description(frontmatter: &[u16]) -> Option<JsText> {
    let Some((block, style)) = first_match(&DESCRIPTION_BLOCK, frontmatter) else {
        return group1(&DESCRIPTION, frontmatter);
    };
    let folded = style.map(|range| frontmatter[range.start]) == Some(u16::from(b'>'));
    let mut rest = &frontmatter[block.end..];
    // `.replace(/^\r?\n/, '')`
    if starts_with(rest, "\r\n") {
        rest = &rest[2..];
    } else if starts_with(rest, "\n") {
        rest = &rest[1..];
    }
    let mut lines: Vec<&[u16]> = Vec::new();
    for line in split_crlf(rest) {
        let body = trim_start(line);
        // `/^\s+\S/.test(line)`: indented and not blank.
        if body.len() < line.len() && !body.is_empty() {
            lines.push(body);
        } else if js_trim(line).is_empty() && !lines.is_empty() {
            lines.push(&[]);
        } else {
            break;
        }
    }
    while lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    if lines.is_empty() {
        return None;
    }
    Some(join(&lines, if folded { u16::from(b' ') } else { NEWLINE }))
}

/// `extractDescriptionFromMarkdown` (the CoC copy): frontmatter first, then the
/// first plain line, cut to 97 UTF-16 code units plus `...` past 100.
pub fn extract_description_from_markdown(content: &[u16]) -> Option<JsText> {
    if let Some((_, Some(frontmatter))) = first_match(&FRONTMATTER, content) {
        if let Some(description) = parse_yaml_description(&content[frontmatter]) {
            if !description.is_empty() {
                return Some(description);
            }
        }
    }
    let lines: Vec<&[u16]> =
        content.split(|&u| u == NEWLINE).map(js_trim).filter(|line| !line.is_empty()).collect();
    let first = *lines.first()?;
    let start = usize::from(starts_with(first, "#"));
    let line = lines[start..].iter().find(|line| {
        !starts_with(line, "#") && !starts_with(line, "---") && !starts_with(line, "```")
    })?;
    if line.len() > 100 {
        let mut cut = line[..97].to_vec();
        cut.extend("...".encode_utf16());
        return Some(cut);
    }
    Some(line.to_vec())
}

/// `[a, "b", 'c']` → `a`, `b`, `c`, as the TypeScript split them.
fn parse_list(text: &[u16]) -> Vec<JsText> {
    text.split(|&u| u == u16::from(b','))
        .map(|item| {
            js_trim(item)
                .iter()
                .copied()
                .filter(|&u| u != u16::from(b'"') && u != u16::from(b'\''))
                .collect::<JsText>()
        })
        .filter(|item| !item.is_empty())
        .collect()
}

fn non_empty(text: &[u16]) -> Option<JsText> {
    (!text.is_empty()).then(|| text.to_vec())
}

/// `parseSkillMd`: frontmatter fields and the prompt body.
pub fn parse_skill_md(content: &[u16]) -> ParsedSkillMd {
    let Some((whole, Some(group))) = first_match(&FRONTMATTER, content) else {
        return ParsedSkillMd {
            description: extract_description_from_markdown(content),
            prompt_body: non_empty(js_trim(content)),
            ..ParsedSkillMd::default()
        };
    };
    let frontmatter = &content[group];
    ParsedSkillMd {
        description: parse_yaml_description(frontmatter),
        version: group1(&VERSION, frontmatter),
        variables: group1(&VARIABLES, frontmatter).map(|list| parse_list(&list)),
        output: group1(&OUTPUT, frontmatter).map(|list| parse_list(&list)),
        prompt_body: non_empty(js_trim(&content[whole.end..])),
    }
}

/// `Buffer.toString('utf-8')` as UTF-16: invalid sequences become U+FFFD and a
/// byte-order mark is kept.
pub fn decode_utf8(bytes: &[u8]) -> JsText {
    String::from_utf8_lossy(bytes).encode_utf16().collect()
}
