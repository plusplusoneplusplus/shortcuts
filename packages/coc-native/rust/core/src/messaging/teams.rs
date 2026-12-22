//! Outbound Teams message HTML.

use std::sync::LazyLock;

use unicode_segmentation::UnicodeSegmentation;

use super::js::{group, string, trim, units, Re, Units, NL};
use super::markdown::{self, escape_html, Align, Cell, Kind, Table, Token};

/// Assistant attribution for delegated sends; it does not change the sender.
pub const CHANNEL_PREFIX: &str = "CoC \u{b7} ";
/// The largest answer part, in UTF-8 bytes.
pub const ANSWER_MAX_BYTES: usize = 20_000;
const QUESTION_MAX_UNITS: usize = 3000;
const CONTEXT_MAX_UNITS: usize = 140;
const EMPTY_ANSWER: &str = "(No answer provided.)";

macro_rules! re {
    ($name:ident, $source:expr, $flags:expr) => {
        static $name: LazyLock<Re> = LazyLock::new(|| Re::new($source, $flags));
    };
}

re!(LEADING_BLANK, r"^(?:\s|<br\s*\/?>|<p>\s*(?:<br\s*\/?>\s*)*<\/p>)*", "i");
re!(
    FIRST_TEXT_BLOCK,
    r"^(?:(?:<(?:div|blockquote|ul|ol)\b[^>]*>)\s*)*<(?:p|h[1-6]|li)\b[^>]*>(?:\s*<p\b[^>]*>)?",
    "i"
);
re!(INLINE_START, r"^<(?:a|strong|em|b|i|span|code)\b", "i");
re!(ANSWER_INLINE, r"\[([^\]\n]+)\]\(([^)\n]+)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*", "");
re!(FENCE, r"^\s*```", "");
re!(TABLE_RULE, r"^\s*\|?\s*:?-+", "");
re!(LIST_LINE, r"^\s*((?:[-*+]|\d+[.)]))\s+(.*)$", "");
re!(HEADING_LINE, r"^\s{0,3}#{1,6}\s+(.+)$", "");

/// Escape Teams Markdown's special characters.
pub fn escape_markdown(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '\\' | '`' | '*' | '_' | '[' | ']' | '~') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// `text` as inline code, fenced past its longest run of backticks.
pub fn code_span(text: &str) -> String {
    let longest = text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(longest + 1);
    let padding = if text.starts_with('`') || text.ends_with('`') { " " } else { "" };
    format!("{fence}{padding}{text}{padding}{fence}")
}

/// Escape every HTML special character.
pub fn escape(text: &str) -> String {
    string(&escape_html(&units(text)))
}

/// `href` escaped for an attribute, or `None` when Teams should not link it.
fn safe_href(href: &[u16]) -> Option<Units> {
    let url = url::Url::parse(&string(href)).ok()?;
    matches!(url.scheme(), "https" | "http" | "mailto").then(|| escape_html(href))
}

/// Appends text, as `+=` did.
trait Push {
    fn put(&mut self, text: &str);
}

impl Push for Units {
    fn put(&mut self, text: &str) {
        self.extend(text.encode_utf16());
    }
}

fn inline_html(tokens: &[Token], out: &mut Units) {
    for token in tokens {
        match token.kind {
            Kind::Text if token.has_tokens() => inline_html(&token.tokens, out),
            Kind::Text | Kind::Escape => out.extend_from_slice(&token.text),
            Kind::Strong => wrapped("strong", token, out),
            Kind::Em => wrapped("em", token, out),
            Kind::Del => inline_html(&token.tokens, out),
            Kind::Codespan => {
                out.put("<code>");
                out.extend_from_slice(&token.text);
                out.put("</code>");
            }
            Kind::Br => out.put("<br>"),
            Kind::Link => match safe_href(&token.href) {
                Some(href) => {
                    out.put("<a href=\"");
                    out.extend(href);
                    out.put("\">");
                    inline_html(&token.tokens, out);
                    out.put("</a>");
                }
                None => inline_html(&token.tokens, out),
            },
            Kind::Image => out.extend(escape_html(&token.text)),
            _ => out.extend(escape_html(&token.raw)),
        }
    }
}

fn wrapped(tag: &str, token: &Token, out: &mut Units) {
    out.put(&format!("<{tag}>"));
    inline_html(&token.tokens, out);
    out.put(&format!("</{tag}>"));
}

struct Row {
    html: Units,
    /// `<header>: <cell>` lines, for a row too large to stay a table row.
    source: Units,
}

struct TableHtml {
    open: Units,
    rows: Vec<Row>,
}

const TABLE_CLOSE: &str = "</tbody></table>";

impl TableHtml {
    fn whole(&self) -> Units {
        let mut out = self.open.clone();
        for row in &self.rows {
            out.extend_from_slice(&row.html);
        }
        out.put(TABLE_CLOSE);
        out
    }
}

fn table_html(table: &Table) -> TableHtml {
    let cells = |row: &[Cell], tag: &str, scope: &str, out: &mut Units| {
        for (cell, align) in row.iter().zip(&table.align) {
            out.put(&format!("<{tag}{scope}"));
            out.put(match align {
                Some(Align::Left) => " align=\"left\">",
                Some(Align::Center) => " align=\"center\">",
                Some(Align::Right) => " align=\"right\">",
                None => ">",
            });
            inline_html(&cell.tokens, out);
            out.put(&format!("</{tag}>"));
        }
    };
    let mut open = units("<table border=\"1\" cellpadding=\"6\" cellspacing=\"0\"><thead><tr>");
    cells(&table.header, "th", " scope=\"col\"", &mut open);
    open.put("</tr></thead><tbody>");
    let rows = table
        .rows
        .iter()
        .map(|row| {
            let mut html = units("<tr>");
            cells(row, "td", "", &mut html);
            html.put("</tr>");
            let lines: Vec<Units> = row
                .iter()
                .zip(&table.header)
                .map(|(cell, header)| {
                    let mut line = header.text.clone();
                    line.put(": ");
                    line.extend_from_slice(&cell.text);
                    line
                })
                .collect();
            Row { html, source: lines.join(&NL) }
        })
        .collect();
    TableHtml { open, rows }
}

fn block_html(tokens: &[Token], out: &mut Units) {
    for token in tokens {
        match token.kind {
            Kind::Paragraph => {
                out.put("<p>");
                inline_html(&token.tokens, out);
                out.put("</p>");
            }
            Kind::Text => inline_html(&token.tokens, out),
            Kind::Heading => {
                out.put("<p><strong>");
                inline_html(&token.tokens, out);
                out.put("</strong></p>");
            }
            Kind::Code => {
                out.put("<pre><code>");
                out.extend(escape_html(&token.text));
                out.put("</code></pre>");
            }
            Kind::Space => out.put("<br>"),
            Kind::Blockquote => block_html(&token.tokens, out),
            _ => {
                if let Some(list) = &token.list {
                    let tag = if list.start.is_some() { "ol" } else { "ul" };
                    out.put(&format!("<{tag}"));
                    if let Some(start) = list.start.filter(|&n| n != 1) {
                        out.put(&format!(" start=\"{start}\""));
                    }
                    out.put(">");
                    for item in &list.items {
                        out.put("<li>");
                        block_html(item, out);
                        out.put("</li>");
                    }
                    out.put(&format!("</{tag}>"));
                } else if let Some(table) = &token.table {
                    out.extend(table_html(table).whole());
                } else {
                    out.put("<p>");
                    out.extend(escape_html(&token.raw));
                    out.put("</p>");
                }
            }
        }
    }
}

/// A message's Teams HTML with CoC's attribution in its first text block.
/// `html` text is sent as it is; anything else is Markdown.
pub fn format_outbound(text: &str, html: bool) -> String {
    let body = if html {
        units(text)
    } else {
        let mut out = Units::new();
        block_html(&markdown::lex(&units(text), true), &mut out);
        out
    };
    let blank = LEADING_BLANK.exec(&body).map_or(0, |found| found.end());
    let body = &body[blank..];
    if body.is_empty() {
        return format!("<p>{CHANNEL_PREFIX}{EMPTY_ANSWER}</p>");
    }
    // Descend through block containers, keeping attribution outside emphasis
    // and code.
    if let Some(found) = FIRST_TEXT_BLOCK.exec(body) {
        let (open, rest) = body.split_at(found.end());
        return format!("{}{CHANNEL_PREFIX}{}", string(open), string(rest));
    }
    if body[0] != u16::from(b'<') || INLINE_START.test(body) {
        return format!("<p>{CHANNEL_PREFIX}{}</p>", string(body));
    }
    format!("<p>{CHANNEL_PREFIX}AI-generated response</p>{}", string(body))
}

/// A relayed `ask_user` question.
#[derive(Clone, Debug, Default)]
pub struct Question {
    pub progress: Option<String>,
    pub question: String,
    pub options: Vec<String>,
    pub draft: Option<String>,
    pub hint: String,
}

impl Question {
    fn progress(&self) -> Option<&str> {
        self.progress.as_deref().filter(|p| !p.is_empty())
    }
}

/// A question as one Teams HTML post.
pub fn format_question(q: &Question) -> String {
    let mut out = String::new();
    if let Some(progress) = q.progress() {
        out += &format!("<p><em>{}</em></p>", escape(progress));
    }
    out += &format!("<p><strong>{}</strong></p>", escape(&q.question).replace('\n', "<br>"));
    if let Some(draft) = &q.draft {
        out += &format!("<blockquote><pre>{}</pre></blockquote>", escape(draft));
    }
    if !q.options.is_empty() {
        let options: Vec<String> = q.options.iter().map(|option| escape(option)).collect();
        out += &format!("<p>{}</p>", options.join("<br>"));
    }
    out + &format!("<p>{}</p>", escape(&q.hint))
}

/// A question as bounded posts; the reply hint is always in the last one.
pub fn format_question_chunks(q: &Question) -> Vec<String> {
    let html = format_question(q);
    if html.encode_utf16().count() <= QUESTION_MAX_UNITS {
        return vec![html];
    }
    const DRAFT: (&str, &str) = ("<blockquote><pre>", "</pre></blockquote>");
    const PLAIN: (&str, &str) = ("<p>", "</p>");
    let mut sections: Vec<(&str, (&str, &str))> = Vec::new();
    sections.extend(q.progress().map(|text| (text, ("<p><em>", "</em></p>"))));
    sections.push((&q.question, ("<p><strong>", "</strong></p>")));
    sections.extend(q.draft.as_deref().map(|text| (text, DRAFT)));
    sections.extend(q.options.iter().map(|text| (text.as_str(), PLAIN)));
    sections.push((&q.hint, PLAIN));
    let mut parts = Vec::new();
    for (text, tags) in sections {
        let (open, close) = tags;
        let budget = QUESTION_MAX_UNITS - open.len() - close.len();
        let mut body = String::new();
        let mut length = 0;
        for c in text.chars() {
            let escaped = if c == '\n' && tags != DRAFT {
                "<br>".to_owned()
            } else {
                escape(c.encode_utf8(&mut [0; 4]))
            };
            let size = escaped.encode_utf16().count();
            if length + size > budget {
                parts.push(format!("{open}{body}{close}"));
                body.clear();
                length = 0;
            }
            body += &escaped;
            length += size;
        }
        if !body.is_empty() {
            parts.push(format!("{open}{body}{close}"));
        }
    }
    parts
}

/// Why an answer could not be formatted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnswerError {
    /// A JavaScript `RangeError`.
    Range(&'static str),
    /// A JavaScript `TypeError`.
    Type(&'static str),
}

/// What an answer's parts are labeled and bounded with.
#[derive(Clone, Copy, Debug)]
pub struct AnswerLabels<'a> {
    /// An opaque identifier, never a prompt or an excerpt of one.
    pub request: &'a str,
    pub context: Option<&'a str>,
    /// Space kept for a context line that is added later.
    pub reserved_context: Option<&'a str>,
    /// Size parts for the old `AI: ` prefix.
    pub legacy_attribution: bool,
    pub max_bytes: f64,
}

enum BlockKind {
    Text,
    Code,
    Table(TableHtml),
}

struct Block {
    html: String,
    source: String,
    kind: BlockKind,
}

/// Inline Markdown of one line; only complete, single-line marks count.
fn answer_inline(text: &[u16]) -> Units {
    let mut out = Units::new();
    let mut copied = 0;
    let wrap = |out: &mut Units, tag: &str, body: &[u16]| {
        out.put(&format!("<{tag}>"));
        out.extend(escape_html(body));
        out.put(&format!("</{tag}>"));
    };
    while let Some(found) = ANSWER_INLINE.exec_from(text, copied) {
        out.extend(escape_html(&text[copied..found.start()]));
        copied = found.end();
        if found.group(1).is_some() {
            match safe_href(group(text, &found, 2)) {
                None => out.extend(escape_html(&text[found.range()])),
                Some(href) => {
                    out.put("<a href=\"");
                    out.extend(href);
                    out.put("\">");
                    out.extend(escape_html(group(text, &found, 1)));
                    out.put("</a>");
                }
            }
        } else if found.group(3).is_some() {
            wrap(&mut out, "code", group(text, &found, 3));
        } else if found.group(4).is_some() {
            wrap(&mut out, "strong", group(text, &found, 4));
        } else {
            wrap(&mut out, "em", group(text, &found, 5));
        }
    }
    out.extend(escape_html(&text[copied..]));
    out
}

fn code_block(source: String) -> Block {
    let html = format!("<pre><code>{}</code></pre>", escape(&source));
    Block { html, source, kind: BlockKind::Code }
}

fn answer_blocks(answer: &str) -> Vec<Block> {
    let answer = units(answer);
    let answer = if trim(&answer).is_empty() {
        units(EMPTY_ANSWER)
    } else {
        markdown::normalize_newlines(&answer)
    };
    let lines: Vec<&[u16]> = answer.split(|&u| u == NL).collect();
    let mut blocks = Vec::new();
    // The opening fence's line while a code block is open.
    let mut fence: Option<usize> = None;
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        index += 1;
        if FENCE.test(line) {
            match fence.take() {
                None => fence = Some(index - 1),
                Some(open) => {
                    blocks.push(code_block(string(&lines[open + 1..index - 1].join(&NL))));
                }
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        if trim(line).is_empty() {
            blocks.push(Block {
                html: "<br>".into(),
                source: String::new(),
                kind: BlockKind::Text,
            });
            continue;
        }
        let ruled = lines.get(index).is_some_and(|next| TABLE_RULE.test(next));
        if ruled && line.contains(&u16::from(b'|')) {
            let first = markdown::lex(&lines[index - 1..].join(&NL), false).into_iter().next();
            if let Some(Token { raw, table: Some(table), .. }) = first {
                let table = table_html(&table);
                let end = raw.iter().rposition(|&u| u != NL).map_or(0, |i| i + 1);
                index += raw[..end].iter().filter(|&&u| u == NL).count();
                blocks.push(Block {
                    html: string(&table.whole()),
                    source: string(&raw),
                    kind: BlockKind::Table(table),
                });
                continue;
            }
        }
        let html = if let Some(found) = LIST_LINE.exec(line) {
            let mut out = units("<p>");
            out.extend(escape_html(group(line, &found, 1)));
            out.put(" ");
            out.extend(answer_inline(group(line, &found, 2)));
            out.put("</p>");
            out
        } else if let Some(found) = HEADING_LINE.exec(line) {
            let mut out = units("<p><strong>");
            out.extend(answer_inline(group(line, &found, 1)));
            out.put("</strong></p>");
            out
        } else {
            let mut out = units("<p>");
            out.extend(answer_inline(line));
            out.put("</p>");
            out
        };
        blocks.push(Block { html: string(&html), source: string(line), kind: BlockKind::Text });
    }
    if let Some(open) = fence {
        // An unmatched fence is content, not a reason to discard the remainder.
        blocks.push(code_block(string(&lines[open..].join(&NL))));
    }
    blocks
}

/// Escaped `source` in as many `open…close` parts as `limit` bytes need,
/// split between graphemes and preferably after white space.
fn split_text(
    source: &str,
    (open, close): (&str, &str),
    limit: usize,
) -> Result<Vec<String>, AnswerError> {
    let available = limit.saturating_sub(open.len() + close.len());
    if available < 16 {
        return Err(AnswerError::Range("Teams answer header leaves no room for content"));
    }
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut flush = |current: &mut String| {
        parts.push(format!("{open}{current}{close}"));
        current.clear();
    };
    let mut any = false;
    for segment in source.graphemes(true) {
        let escaped = escape(segment);
        if escaped.len() > available {
            return Err(AnswerError::Range("A single grapheme exceeds the Teams message limit"));
        }
        if current.len() + escaped.len() > available {
            flush(&mut current);
            any = true;
        }
        current += &escaped;
        if segment.contains(crate::connector::js::is_js_whitespace)
            && current.len() as f64 >= available as f64 * 0.85
        {
            flush(&mut current);
            any = true;
        }
    }
    if !current.is_empty() || !any {
        flush(&mut current);
    }
    Ok(parts)
}

const TEXT_TAGS: (&str, &str) = ("<p>", "</p>");

fn split_block(block: &Block, limit: usize) -> Result<Vec<String>, AnswerError> {
    let table = match &block.kind {
        BlockKind::Text => return split_text(&block.source, TEXT_TAGS, limit),
        BlockKind::Code => {
            return split_text(&block.source, ("<pre><code>", "</code></pre>"), limit)
        }
        BlockKind::Table(table) => table,
    };
    let open = string(&table.open);
    let overhead = open.len() + TABLE_CLOSE.len();
    if overhead + 16 > limit {
        return split_text(&block.source, TEXT_TAGS, limit);
    }
    let mut parts = Vec::new();
    let mut body = String::new();
    for row in &table.rows {
        let html = string(&row.html);
        if overhead + body.len() + html.len() > limit && !body.is_empty() {
            parts.push(format!("{open}{body}{TABLE_CLOSE}"));
            body.clear();
        }
        if overhead + html.len() > limit {
            // An oversized row stays visible as text; ordinary parts repeat
            // the table header.
            parts.extend(split_text(&string(&row.source), TEXT_TAGS, limit)?);
        } else {
            body += &html;
        }
    }
    if !body.is_empty() || parts.is_empty() {
        parts.push(format!("{open}{body}{TABLE_CLOSE}"));
    }
    Ok(parts)
}

/// A complete answer as ordered, independently valid Teams HTML replies, each
/// headed `Request <label> · Part n/m`.
pub fn format_answer_chunks(
    answer: &str,
    labels: &AnswerLabels<'_>,
) -> Result<Vec<String>, AnswerError> {
    let max = labels.max_bytes;
    if max.fract() != 0.0 || !(512.0..=ANSWER_MAX_BYTES as f64).contains(&max) {
        return Err(AnswerError::Range("Teams answer byte limit must be between 512 and 20000"));
    }
    let max = max as usize;
    if labels.request.is_empty()
        || labels.request.len() > 64
        || !labels.request.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(AnswerError::Type("Teams request label must be a compact opaque identifier"));
    }
    let blocks = answer_blocks(answer);
    let header = |part: usize, total: usize, context: Option<&str>| {
        let mut out =
            format!("<p><strong>Request {} · Part {part}/{total}</strong></p>", labels.request);
        if let Some(context) = context.filter(|c| !c.is_empty()) {
            let context = units(context);
            let context = super::js::slice_to(&context, CONTEXT_MAX_UNITS);
            out += &format!("<p>{}</p>", string(&escape_html(context)));
        }
        out
    };
    let prefix = if labels.legacy_attribution { "AI: " } else { CHANNEL_PREFIX };
    let mut expected = 1;
    loop {
        let reserved = labels.context.or(labels.reserved_context);
        let budget = max.saturating_sub(prefix.len() + header(expected, expected, reserved).len());
        let mut bodies = Vec::new();
        let mut body = String::new();
        for block in &blocks {
            let fragments = if block.html.len() <= budget {
                vec![block.html.clone()]
            } else {
                split_block(block, budget)?
            };
            for html in fragments {
                if body.len() + html.len() > budget && !body.is_empty() {
                    bodies.push(std::mem::take(&mut body));
                }
                body += &html;
            }
        }
        bodies.push(body);
        if bodies.len() > expected {
            expected = bodies.len();
            continue;
        }
        let total = bodies.len();
        let parts: Vec<String> = bodies
            .iter()
            .enumerate()
            .map(|(index, body)| header(index + 1, total, labels.context) + body)
            .collect();
        let fits = |part: &String| {
            let length = if labels.legacy_attribution {
                prefix.len() + part.len()
            } else {
                format_outbound(part, true).len()
            };
            length <= max
        };
        if parts.iter().all(fits) {
            return Ok(parts);
        }
        expected = total + 1;
    }
}
