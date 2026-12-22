//! marked 12.0.2's lexer, for the token fields the connectors render.
//!
//! A port rather than another Markdown crate: replies are split, escaped and
//! matched against their own echo by token, so the token boundaries (and the
//! library's quirks) have to stay what they were. Fields no renderer reads
//! (`loose`, `lang`, `title`, …) are left out.

use std::sync::LazyLock;

use super::grammar as g;
use super::js::{
    code_points, first_line, group, slice_from, string, trim, trim_end, units, Re, Units, NL,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    Space,
    Code,
    Heading,
    Hr,
    Blockquote,
    List,
    Html,
    Table,
    Paragraph,
    Text,
    Escape,
    Link,
    Image,
    Strong,
    Em,
    Codespan,
    Br,
    Del,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Align {
    Left,
    Center,
    Right,
}

pub(super) struct Cell {
    pub(super) text: Units,
    pub(super) tokens: Vec<Token>,
}

pub(super) struct Table {
    pub(super) header: Vec<Cell>,
    pub(super) align: Vec<Option<Align>>,
    pub(super) rows: Vec<Vec<Cell>>,
}

pub(super) struct List {
    /// The first number of an ordered list.
    pub(super) start: Option<u32>,
    /// Each item's child tokens.
    pub(super) items: Vec<Vec<Token>>,
}

pub(super) struct Token {
    pub(super) kind: Kind,
    pub(super) raw: Units,
    pub(super) text: Units,
    pub(super) href: Units,
    pub(super) tokens: Vec<Token>,
    pub(super) list: Option<List>,
    pub(super) table: Option<Table>,
    /// Block text whose inline tokens are lexed once every link definition is
    /// known (marked's inline queue).
    inline_pending: bool,
}

impl Token {
    fn new(kind: Kind, raw: &[u16], text: Units) -> Token {
        Token {
            kind,
            raw: raw.to_vec(),
            text,
            href: Units::new(),
            tokens: Vec::new(),
            list: None,
            table: None,
            inline_pending: false,
        }
    }

    fn with_inline(kind: Kind, raw: &[u16], text: Units) -> Token {
        Token { inline_pending: true, ..Token::new(kind, raw, text) }
    }

    /// Whether marked gave the token a `tokens` array.
    pub(super) fn has_tokens(&self) -> bool {
        self.inline_pending
    }

    fn append_line(&mut self, raw: &[u16], text: &[u16]) {
        self.raw.push(NL);
        self.raw.extend_from_slice(raw);
        self.text.push(NL);
        self.text.extend_from_slice(text);
    }
}

/// `marked.lexer(text, { gfm: true, breaks })`.
pub(super) fn lex(text: &[u16], breaks: bool) -> Vec<Token> {
    let mut lexer =
        Lexer { breaks, links: Vec::new(), in_link: false, in_raw_block: false, top: true };
    let mut tokens = lexer.block_tokens(&normalize_newlines(text));
    lexer.inline_pass(&mut tokens);
    tokens
}

/// `text.replace(/\r\n|\r/g, '\n')`.
pub(super) fn normalize_newlines(text: &[u16]) -> Units {
    const CR: u16 = b'\r' as u16;
    let mut out = Units::with_capacity(text.len());
    for (i, &unit) in text.iter().enumerate() {
        if unit == CR {
            out.push(NL);
        } else if unit != NL || i == 0 || text[i - 1] != CR {
            out.push(unit);
        }
    }
    out
}

macro_rules! re {
    ($name:ident, $source:expr) => {
        re!($name, $source, "");
    };
    ($name:ident, $source:expr, $flags:expr) => {
        static $name: LazyLock<Re> = LazyLock::new(|| Re::new($source, $flags));
    };
}

re!(ESCAPE_NO_ENCODE, r##"[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)"##);
re!(LEADING_TABS, r"^( *)(\t+)", "m");
re!(CODE_INDENT, r"^ {1,4}", "m");
re!(FENCE_INDENT, r"^(\s+)(?:```)");
re!(LEADING_SPACE, r"^\s+");
re!(SETEXT_IN_QUOTE, r"\n {0,3}((?:=+|-+) *)(?=\n|$)");
re!(QUOTE_MARK, r"^ *>[ \t]?", "m");
re!(TASK, r"^\[[ xX]\] ");
re!(TASK_MARK, r"^\[[ xX]\] +");
re!(SPACES, r"\s+");
re!(DEF_HREF_BRACKETS, r"^<(.*)>$");
re!(TABLE_EDGES, r"^\||\| *$");
re!(TABLE_TAIL, r"\n[ \t]*$");
re!(ALIGN_RIGHT, r"^ *-+: *$");
re!(ALIGN_CENTER, r"^ *:-+: *$");
re!(ALIGN_LEFT, r"^ *:-+ *$");
re!(ESCAPED_PIPE, r"\\\|");
re!(OPEN_ANCHOR, r"^<a ", "i");
re!(CLOSE_ANCHOR, r"^<\/a>", "i");
re!(OPEN_RAW, r"^<(pre|code|kbd|script)(\s|>)", "i");
re!(CLOSE_RAW, r"^<\/(pre|code|kbd|script)(\s|>)", "i");
re!(LINK_TEXT_ESCAPE, r"\\([\[\]])");
re!(ALPHANUMERIC, r"[\p{L}\p{N}]", "u");

/// The next-item rules of a list whose text is indented by `indent` columns.
struct ItemRules {
    bullet: Re,
    hr: Re,
    fences: Re,
    heading: Re,
}

static ITEM_RULES: LazyLock<[ItemRules; 4]> = LazyLock::new(|| {
    [0, 1, 2, 3].map(|n| ItemRules {
        bullet: Re::new(
            &format!(r"^ {{0,{n}}}(?:[*+-]|\d{{1,9}}[.)])((?:[ \t][^\n]*)?(?:\n|$))"),
            "",
        ),
        hr: Re::new(
            &format!(r"^ {{0,{n}}}((?:- *){{3,}}|(?:_ *){{3,}}|(?:\* *){{3,}})(?:\n+|$)"),
            "",
        ),
        fences: Re::new(&format!(r"^ {{0,{n}}}(?:```|~~~)"), ""),
        heading: Re::new(&format!(r"^ {{0,{n}}}#"), ""),
    })
});

/// The item rule of each bullet: `-`, `*`, `+`, `1.` and `1)`.
static ITEM_STARTS: LazyLock<[(u8, Re); 5]> = LazyLock::new(|| {
    [(b'-', r"\-"), (b'*', r"\*"), (b'+', r"\+"), (b'.', r"\d{1,9}\."), (b')', r"\d{1,9}\)")].map(
        |(mark, bullet)| {
            (mark, Re::new(&format!(r"^( {{0,3}}{bullet})((?:[\t ][^\n]*)?(?:\n|$))"), ""))
        },
    )
});

const SPACE: u16 = b' ' as u16;
const BACKSLASH: u16 = b'\\' as u16;

fn push_escaped(unit: u16, out: &mut Units) {
    let entity = match u8::try_from(unit) {
        Ok(b'&') => "&amp;",
        Ok(b'<') => "&lt;",
        Ok(b'>') => "&gt;",
        Ok(b'"') => "&quot;",
        Ok(b'\'') => "&#39;",
        _ => return out.push(unit),
    };
    out.extend(entity.encode_utf16());
}

/// Escape every HTML special character.
pub(super) fn escape_html(text: &[u16]) -> Units {
    let mut out = Units::with_capacity(text.len());
    for &unit in text {
        push_escaped(unit, &mut out);
    }
    out
}

/// Escape HTML special characters, keeping entities that are already there.
fn escape_keeping_entities(text: &[u16]) -> Units {
    ESCAPE_NO_ENCODE.replace_all(text, |found, out| push_escaped(text[found.start()], out))
}

fn rtrim(text: &[u16], unit: u16) -> &[u16] {
    let end = text.iter().rposition(|&u| u != unit).map_or(0, |i| i + 1);
    &text[..end]
}

/// The index of the first unit that is not a space, or -1.
fn first_non_space(text: &[u16]) -> i64 {
    text.iter().position(|&u| u != SPACE).map_or(-1, |i| i as i64)
}

fn is_blank(text: &[u16]) -> bool {
    trim(text).is_empty()
}

fn split(text: &[u16], unit: u16) -> Vec<&[u16]> {
    text.split(|&u| u == unit).collect()
}

/// Split a table row at its unescaped pipes. `count` pads or cuts the row.
fn split_cells(row: &[u16], count: Option<usize>) -> Vec<Units> {
    const PIPE: u16 = b'|' as u16;
    // A space goes before every unescaped pipe, then the row splits at " |";
    // an escaped pipe that already follows a space splits too, as in marked.
    let mut spaced = Units::with_capacity(row.len() + 8);
    for (i, &unit) in row.iter().enumerate() {
        if unit == PIPE {
            let slashes = row[..i].iter().rev().take_while(|&&u| u == BACKSLASH).count();
            if slashes % 2 == 0 {
                spaced.push(SPACE);
            }
        }
        spaced.push(unit);
    }
    let mut cells: Vec<&[u16]> = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i + 1 < spaced.len() {
        if spaced[i] == SPACE && spaced[i + 1] == PIPE {
            cells.push(&spaced[start..i]);
            i += 2;
            start = i;
        } else {
            i += 1;
        }
    }
    cells.push(&spaced[start..]);
    if is_blank(cells[0]) {
        cells.remove(0);
    }
    if cells.last().is_some_and(|cell| is_blank(cell)) {
        cells.pop();
    }
    if let Some(count) = count.filter(|&n| n > 0) {
        cells.resize(count, &[]);
    }
    cells
        .into_iter()
        .map(|cell| ESCAPED_PIPE.replace_all(trim(cell), |_, out| out.push(PIPE)))
        .collect()
}

/// The index of the bracket that closes one opened before `text`.
fn find_closing_paren(text: &[u16]) -> Option<usize> {
    let mut level = 0;
    let mut i = 0;
    while i < text.len() {
        match u8::try_from(text[i]) {
            Ok(b'\\') => i += 1,
            Ok(b'(') => level += 1,
            Ok(b')') => {
                level -= 1;
                if level < 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Remove a fence's own indentation from the lines inside it.
fn dedent_fence(raw: &[u16], text: &[u16]) -> Units {
    let Some(found) = FENCE_INDENT.exec(raw) else { return text.to_vec() };
    let indent = group(raw, &found, 1).len();
    let lines: Vec<&[u16]> = split(text, NL)
        .into_iter()
        .map(|line| match LEADING_SPACE.exec(line) {
            Some(space) if space.end() >= indent => &line[indent..],
            _ => line,
        })
        .collect();
    lines.join(&NL)
}

struct Lexer {
    breaks: bool,
    /// Link definitions: lower-case label and destination, first one wins.
    links: Vec<(String, Units)>,
    in_link: bool,
    in_raw_block: bool,
    top: bool,
}

impl Lexer {
    fn block_tokens(&mut self, text: &[u16]) -> Vec<Token> {
        let source = LEADING_TABS.replace_all(text, |found, out| {
            out.extend_from_slice(group(text, found, 1));
            out.extend(std::iter::repeat_n(SPACE, 4 * group(text, found, 2).len()));
        });
        let mut src: &[u16] = &source;
        let mut tokens: Vec<Token> = Vec::new();
        while !src.is_empty() {
            if let Some(found) = g::BLOCK_NEWLINE.exec(src).filter(|m| m.end() > 0) {
                let raw = &src[..found.end()];
                src = &src[found.end()..];
                match tokens.last_mut() {
                    // A single newline only ends the line before it.
                    Some(last) if raw.len() == 1 => last.raw.push(NL),
                    _ => tokens.push(Token::new(Kind::Space, raw, Units::new())),
                }
                continue;
            }
            if let Some(found) = g::BLOCK_CODE.exec(src) {
                let raw = &src[..found.end()];
                src = &src[found.end()..];
                let dedented = CODE_INDENT.replace_all(raw, |_, _| {});
                let text = rtrim(&dedented, NL);
                match tokens.last_mut() {
                    // Indented code cannot interrupt a paragraph.
                    Some(last) if matches!(last.kind, Kind::Paragraph | Kind::Text) => {
                        last.append_line(raw, text);
                    }
                    _ => tokens.push(Token::new(Kind::Code, raw, text.to_vec())),
                }
                continue;
            }
            if let Some(token) = self.simple_block(src) {
                src = &src[token.raw.len()..];
                tokens.push(token);
                continue;
            }
            if let Some(found) = g::BLOCK_DEF.exec(src) {
                let raw = &src[..found.end()];
                let label = SPACES.replace_all(
                    &units(&string(group(src, &found, 1)).to_lowercase()),
                    |_, out| {
                        out.push(SPACE);
                    },
                );
                let href = DEF_HREF_BRACKETS.replace_with_first_group(group(src, &found, 2));
                src = &src[found.end()..];
                match tokens.last_mut() {
                    Some(last) if matches!(last.kind, Kind::Paragraph | Kind::Text) => {
                        last.append_line(raw, raw);
                    }
                    _ => {
                        let label = string(&label);
                        if !self.links.iter().any(|(known, _)| *known == label) {
                            let href = g::INLINE_ANY_PUNCTUATION.replace_with_first_group(&href);
                            self.links.push((label, href));
                        }
                    }
                }
                continue;
            }
            if let Some(token) = table(src) {
                src = &src[token.raw.len()..];
                tokens.push(token);
                continue;
            }
            if let Some(found) = g::BLOCK_LHEADING.exec(src) {
                let text = group(src, &found, 1).to_vec();
                tokens.push(Token::with_inline(Kind::Heading, &src[..found.end()], text));
                src = &src[found.end()..];
                continue;
            }
            if self.top {
                if let Some(found) = g::BLOCK_PARAGRAPH.exec(src) {
                    let text = group(src, &found, 1);
                    let text = text.strip_suffix(&[NL]).unwrap_or(text).to_vec();
                    tokens.push(Token::with_inline(Kind::Paragraph, &src[..found.end()], text));
                    src = &src[found.end()..];
                    continue;
                }
            }
            let line = first_line(src);
            src = &src[line.len()..];
            match tokens.last_mut() {
                Some(last) if last.kind == Kind::Text => last.append_line(line, line),
                _ => tokens.push(Token::with_inline(Kind::Text, line, line.to_vec())),
            }
        }
        self.top = true;
        tokens
    }

    /// The blocks tried between indented code and link definitions.
    fn simple_block(&mut self, src: &[u16]) -> Option<Token> {
        if let Some(found) = g::BLOCK_FENCES.exec(src) {
            let raw = &src[..found.end()];
            return Some(Token::new(Kind::Code, raw, dedent_fence(raw, group(src, &found, 3))));
        }
        if let Some(found) = g::BLOCK_HEADING.exec(src) {
            const HASH: u16 = b'#' as u16;
            let mut text = trim(group(src, &found, 2));
            if text.last() == Some(&HASH) {
                let trimmed = rtrim(text, HASH);
                if trimmed.is_empty() || trimmed.last() == Some(&SPACE) {
                    text = trim(trimmed);
                }
            }
            return Some(Token::with_inline(Kind::Heading, &src[..found.end()], text.to_vec()));
        }
        if let Some(found) = g::BLOCK_HR.exec(src) {
            return Some(Token::new(Kind::Hr, &src[..found.end()], Units::new()));
        }
        if let Some(found) = g::BLOCK_BLOCKQUOTE.exec(src) {
            let raw = &src[..found.end()];
            // Four spaces keep a continuation line from becoming a setext rule.
            let text = SETEXT_IN_QUOTE.replace_all(raw, |found, out| {
                out.extend("\n    ".encode_utf16());
                out.extend_from_slice(group(raw, found, 1));
            });
            let text = QUOTE_MARK.replace_all(&text, |_, _| {});
            let text = rtrim(&text, NL).to_vec();
            let top = std::mem::replace(&mut self.top, true);
            let tokens = self.block_tokens(&text);
            self.top = top;
            return Some(Token { tokens, ..Token::new(Kind::Blockquote, raw, text) });
        }
        if let Some(token) = self.list(src) {
            return Some(token);
        }
        let found = g::BLOCK_HTML.exec(src)?;
        let raw = &src[..found.end()];
        Some(Token::new(Kind::Html, raw, raw.to_vec()))
    }

    fn list(&mut self, source: &[u16]) -> Option<Token> {
        let found = g::BLOCK_LIST.exec(source)?;
        let bullet = trim(group(source, &found, 1));
        let start = (bullet.len() > 1)
            .then(|| string(&bullet[..bullet.len() - 1]).parse().unwrap_or_default());
        let mark = *bullet.last()?;
        let item_start =
            &ITEM_STARTS.iter().find(|(candidate, _)| u16::from(*candidate) == mark)?.1;

        let mut src = source;
        let mut items: Vec<Units> = Vec::new();
        while !src.is_empty() {
            let Some(found) = item_start.exec(src) else { break };
            if g::BLOCK_HR.test(src) {
                break;
            }
            let rest = group(src, &found, 2);
            let marker_width = group(src, &found, 1).len() as i64;
            src = &src[found.end()..];
            let first = first_line(rest);
            let tabs = first.iter().take_while(|&&u| u == u16::from(b'\t')).count();
            let mut line: Units = std::iter::repeat_n(SPACE, 3 * tabs).collect();
            line.extend_from_slice(&first[tabs..]);

            // More than four spaces is indented code: only one belongs to the marker.
            let indent = first_non_space(rest);
            let indent = if indent > 4 { 1 } else { indent };
            let mut contents = slice_from(&line, indent).to_vec();
            let indent = indent + marker_width;

            let next = first_line(src);
            if line.is_empty() && next.iter().all(|&u| u == SPACE) {
                // An item begins with at most one blank line.
                src = slice_from(src, next.len() as i64 + 1);
            } else {
                let rules = &ITEM_RULES[(indent - 1).clamp(0, 3) as usize];
                let mut blank_line = false;
                while !src.is_empty() {
                    let next = first_line(src);
                    if rules.fences.test(next)
                        || rules.heading.test(next)
                        || rules.bullet.test(next)
                        || rules.hr.test(src)
                    {
                        break;
                    }
                    let next_blank = is_blank(next);
                    if first_non_space(next) >= indent || next_blank {
                        contents.push(NL);
                        contents.extend_from_slice(slice_from(next, indent));
                    } else {
                        if blank_line
                            || first_non_space(&line) >= 4
                            || rules.fences.test(&line)
                            || rules.heading.test(&line)
                            || rules.hr.test(&line)
                        {
                            break;
                        }
                        contents.push(NL);
                        contents.extend_from_slice(next);
                    }
                    blank_line = blank_line || next_blank;
                    src = slice_from(src, next.len() as i64 + 1);
                    line = slice_from(next, indent).to_vec();
                }
            }
            if TASK.test(&contents) {
                contents = TASK_MARK.strip(&contents);
            }
            items.push(contents);
        }
        let last = items.last_mut()?;
        *last = trim_end(last).to_vec();
        let raw = trim_end(&source[..source.len() - src.len()]);

        let items = items
            .iter()
            .map(|item| {
                self.top = false;
                self.block_tokens(item)
            })
            .collect();
        let list = Some(List { start, items });
        Some(Token { list, ..Token::new(Kind::List, raw, Units::new()) })
    }

    /// Lex the inline text of every block, in document order.
    fn inline_pass(&mut self, tokens: &mut [Token]) {
        for token in tokens {
            if token.inline_pending {
                token.tokens = self.inline_tokens(&token.text);
                continue;
            }
            self.inline_pass(&mut token.tokens);
            if let Some(list) = &mut token.list {
                for item in &mut list.items {
                    self.inline_pass(item);
                }
            }
            if let Some(table) = &mut token.table {
                for cell in table.header.iter_mut().chain(table.rows.iter_mut().flatten()) {
                    cell.tokens = self.inline_tokens(&cell.text);
                }
            }
        }
    }

    /// `text` with links, code, HTML and escapes replaced by filler, so that
    /// emphasis is not closed inside them.
    fn mask(&self, text: &[u16]) -> Units {
        const OPEN: u16 = b'[' as u16;
        fn fill(masked: &mut [u16]) {
            let last = masked.len() - 1;
            masked.fill(u16::from(b'a'));
            masked[0] = OPEN;
            masked[last] = u16::from(b']');
        }
        let mut masked = text.to_vec();
        if !self.links.is_empty() {
            let mut from = 0;
            while let Some(found) = g::INLINE_REFLINK_SEARCH.exec_from(&masked, from) {
                let whole = &masked[found.range()];
                let label = whole.iter().rposition(|&u| u == OPEN).map_or(0, |i| i + 1);
                let label = string(whole.get(label..whole.len() - 1).unwrap_or_default());
                if self.links.iter().any(|(known, _)| *known == label) {
                    fill(&mut masked[found.range()]);
                }
                from = found.end();
            }
        }
        let mut from = 0;
        while let Some(found) = g::INLINE_BLOCK_SKIP.exec_from(&masked, from) {
            fill(&mut masked[found.range()]);
            from = found.end();
        }
        let mut from = 0;
        while let Some(found) = g::INLINE_ANY_PUNCTUATION.exec_from(&masked, from) {
            masked.splice(found.range(), [u16::from(b'+'); 2]);
            from = found.end();
        }
        masked
    }

    fn inline_tokens(&mut self, text: &[u16]) -> Vec<Token> {
        let masked = self.mask(text);
        let mut src = text;
        let mut tokens: Vec<Token> = Vec::new();
        let mut previous: Option<u16> = None;
        while !src.is_empty() {
            let before = previous.take();
            if let Some(token) = self.inline_token(src, &masked, before) {
                src = &src[token.raw.len()..];
                match tokens.last_mut() {
                    Some(last) if token.kind == Kind::Text && last.kind == Kind::Text => {
                        last.raw.extend(token.raw);
                        last.text.extend(token.text);
                    }
                    _ => tokens.push(token),
                }
                continue;
            }
            let rule = if self.breaks { &g::BREAKS_TEXT } else { &g::INLINE_TEXT };
            // The rule matches any non-empty text.
            let end = rule.exec(src).map_or(src.len(), |found| found.end()).max(1);
            let raw = &src[..end];
            src = &src[end..];
            previous = match raw.last() {
                Some(&unit) if unit != u16::from(b'_') => Some(unit),
                _ => before,
            };
            let text = if self.in_raw_block { raw.to_vec() } else { escape_keeping_entities(raw) };
            match tokens.last_mut() {
                Some(last) if last.kind == Kind::Text => {
                    last.raw.extend_from_slice(raw);
                    last.text.extend(text);
                }
                _ => tokens.push(Token::new(Kind::Text, raw, text)),
            }
        }
        tokens
    }

    /// Every inline rule except plain text, in marked's order.
    fn inline_token(
        &mut self,
        src: &[u16],
        masked: &[u16],
        previous: Option<u16>,
    ) -> Option<Token> {
        if let Some(found) = g::INLINE_ESCAPE.exec(src) {
            let text = escape_keeping_entities(group(src, &found, 1));
            return Some(Token::new(Kind::Escape, &src[..found.end()], text));
        }
        if let Some(found) = g::INLINE_TAG.exec(src) {
            let raw = &src[..found.end()];
            if !self.in_link && OPEN_ANCHOR.test(raw) {
                self.in_link = true;
            } else if self.in_link && CLOSE_ANCHOR.test(raw) {
                self.in_link = false;
            }
            if !self.in_raw_block && OPEN_RAW.test(raw) {
                self.in_raw_block = true;
            } else if self.in_raw_block && CLOSE_RAW.test(raw) {
                self.in_raw_block = false;
            }
            return Some(Token::new(Kind::Html, raw, raw.to_vec()));
        }
        if let Some(token) = self.link(src) {
            return Some(token);
        }
        if let Some(found) = g::INLINE_REFLINK.exec(src).or_else(|| g::INLINE_NOLINK.exec(src)) {
            let first = group(src, &found, 1);
            let label = Some(group(src, &found, 2)).filter(|l| !l.is_empty()).unwrap_or(first);
            let label = SPACES.replace_all(label, |_, out| out.push(SPACE));
            let label = string(&label).to_lowercase();
            let Some((_, href)) = self.links.iter().find(|(known, _)| *known == label) else {
                return Some(Token::new(Kind::Text, &src[..1], src[..1].to_vec()));
            };
            let href = href.clone();
            return Some(self.output_link(&src[..found.end()], first, href));
        }
        if let Some(token) = self.emphasis(src, masked, previous) {
            return Some(token);
        }
        if let Some(found) = g::INLINE_CODE.exec(src) {
            let mut text: Units =
                group(src, &found, 2).iter().map(|&u| if u == NL { SPACE } else { u }).collect();
            if text.first() == Some(&SPACE)
                && text.last() == Some(&SPACE)
                && text.iter().any(|&u| u != SPACE)
            {
                text = text[1..text.len() - 1].to_vec();
            }
            return Some(Token::new(Kind::Codespan, &src[..found.end()], escape_html(&text)));
        }
        let br = if self.breaks { &g::BREAKS_BR } else { &g::INLINE_BR };
        if let Some(found) = br.exec(src) {
            return Some(Token::new(Kind::Br, &src[..found.end()], Units::new()));
        }
        if let Some(found) = g::INLINE_DEL.exec(src) {
            let text = group(src, &found, 2).to_vec();
            let tokens = self.inline_tokens(&text);
            return Some(Token { tokens, ..Token::new(Kind::Del, &src[..found.end()], text) });
        }
        if let Some(found) = g::INLINE_AUTOLINK.exec(src) {
            let text = escape_keeping_entities(group(src, &found, 1));
            let email = group(src, &found, 2) == [u16::from(b'@')];
            let href = if email { mailto(&text) } else { text.clone() };
            return Some(plain_link(&src[..found.end()], text, href));
        }
        if self.in_link {
            return None;
        }
        let found = g::INLINE_URL.exec(src)?;
        let mut raw = &src[..found.end()];
        if group(src, &found, 2) == [u16::from(b'@')] {
            let text = escape_keeping_entities(raw);
            let href = mailto(&text);
            return Some(plain_link(raw, text, href));
        }
        // Trailing punctuation is not part of the address.
        loop {
            let kept = g::INLINE_BACKPEDAL.exec(raw).map_or(&raw[..0], |m| &raw[m.range()]);
            if kept.len() == raw.len() {
                break;
            }
            raw = kept;
        }
        let mut href = Units::new();
        if string(group(src, &found, 1)) == "www." {
            href.extend("http://".encode_utf16());
        }
        href.extend_from_slice(raw);
        Some(plain_link(raw, escape_keeping_entities(raw), href))
    }

    fn link(&mut self, src: &[u16]) -> Option<Token> {
        const LT: u16 = b'<' as u16;
        let found = g::INLINE_LINK.exec(src)?;
        let label = group(src, &found, 1);
        let mut raw = &src[..found.end()];
        let mut href = group(src, &found, 2);
        let trimmed = trim(href);
        if trimmed.first() == Some(&LT) {
            if trimmed.last() != Some(&u16::from(b'>')) {
                return None;
            }
            // The closing angle bracket cannot be escaped.
            let inner = &trimmed[..trimmed.len() - 1];
            if (trimmed.len() - rtrim(inner, BACKSLASH).len()).is_multiple_of(2) {
                return None;
            }
        } else if let Some(close) = find_closing_paren(href) {
            let lead = if raw[0] == u16::from(b'!') { 5 } else { 4 };
            raw = trim(super::js::slice_to(raw, lead + label.len() + close));
            href = &href[..close];
        }
        let mut href = trim(href);
        if href.first() == Some(&LT) {
            href = href.get(1..href.len() - 1).unwrap_or_default();
        }
        let href = g::INLINE_ANY_PUNCTUATION.replace_with_first_group(href);
        Some(self.output_link(raw, label, href))
    }

    fn output_link(&mut self, raw: &[u16], label: &[u16], href: Units) -> Token {
        let text = LINK_TEXT_ESCAPE.replace_with_first_group(label);
        if raw.first() == Some(&u16::from(b'!')) {
            let text = escape_keeping_entities(&text);
            return Token { href, ..Token::new(Kind::Image, raw, text) };
        }
        self.in_link = true;
        let tokens = self.inline_tokens(&text);
        self.in_link = false;
        Token { href, tokens, ..Token::new(Kind::Link, raw, text) }
    }

    fn emphasis(&mut self, src: &[u16], masked: &[u16], previous: Option<u16>) -> Option<Token> {
        let opening = g::INLINE_EM_STRONG_L_DELIM.exec(src)?;
        let previous = previous.map(|unit| [unit]);
        // `_` cannot open between two alphanumerics.
        if opening.group(3).is_some() && previous.is_some_and(|p| ALPHANUMERIC.test(&p)) {
            return None;
        }
        let next_is_punctuation = opening.group(1).or_else(|| opening.group(2)).is_some();
        if next_is_punctuation && previous.is_some_and(|p| !g::INLINE_PUNCTUATION.test(&p)) {
            return None;
        }
        let open = code_points(&src[..opening.end()]) as i64 - 1;
        let mut total = open;
        let mut middle = 0;
        let closing = if src[0] == u16::from(b'*') {
            &g::INLINE_EM_STRONG_R_DELIM_AST
        } else {
            &g::INLINE_EM_STRONG_R_DELIM_UND
        };
        let masked = slice_from(masked, open - src.len() as i64);
        let mut from = 0;
        while let Some(found) = closing.exec_from(masked, from) {
            from = found.end().max(found.start() + 1);
            let Some((n, delimiter)) =
                (1..=found.captures.len()).find_map(|n| Some((n, found.group(n)?)))
            else {
                continue;
            };
            let mut length = delimiter.len() as i64;
            if n == 3 || n == 4 {
                total += length;
                continue;
            }
            if n >= 5 && open % 3 != 0 && (open + length) % 3 == 0 {
                middle += length;
                continue;
            }
            total -= length;
            if total > 0 {
                continue;
            }
            length = length.min(length + total + middle);
            let whole = &masked[found.range()];
            let first_width = char::decode_utf16(whole.iter().copied())
                .next()
                .map_or(0, |c| c.map_or(1, char::len_utf16));
            let end = open + found.start() as i64 + first_width as i64 + length;
            let raw = super::js::slice_to(src, end as usize);
            let (kind, width) =
                if open.min(length) % 2 != 0 { (Kind::Em, 1) } else { (Kind::Strong, 2) };
            let text = raw.get(width..raw.len() - width).unwrap_or_default().to_vec();
            let tokens = self.inline_tokens(&text);
            return Some(Token { tokens, ..Token::new(kind, raw, text) });
        }
        None
    }
}

fn mailto(address: &[u16]) -> Units {
    let mut href = units("mailto:");
    href.extend_from_slice(address);
    href
}

fn plain_link(raw: &[u16], text: Units, href: Units) -> Token {
    let tokens = vec![Token::new(Kind::Text, &text, text.clone())];
    Token { href, tokens, ..Token::new(Kind::Link, raw, text) }
}

fn table(src: &[u16]) -> Option<Token> {
    let found = g::BLOCK_TABLE.exec(src)?;
    let delimiters = group(src, &found, 2);
    // Without a pipe or colon the delimiter row is a setext rule.
    if !delimiters.iter().any(|&u| u == u16::from(b':') || u == u16::from(b'|')) {
        return None;
    }
    let cell = |text: Units| Cell { text, tokens: Vec::new() };
    let header: Vec<Cell> =
        split_cells(group(src, &found, 1), None).into_iter().map(cell).collect();
    let delimiters = TABLE_EDGES.replace_all(delimiters, |_, _| {});
    let align: Vec<Option<Align>> = split(&delimiters, u16::from(b'|'))
        .into_iter()
        .map(|text| {
            if ALIGN_RIGHT.test(text) {
                Some(Align::Right)
            } else if ALIGN_CENTER.test(text) {
                Some(Align::Center)
            } else if ALIGN_LEFT.test(text) {
                Some(Align::Left)
            } else {
                None
            }
        })
        .collect();
    if header.len() != align.len() {
        return None;
    }
    let body = group(src, &found, 3);
    let rows = if is_blank(body) {
        Vec::new()
    } else {
        split(&TABLE_TAIL.strip(body), NL)
            .into_iter()
            .map(|row| split_cells(row, Some(header.len())).into_iter().map(cell).collect())
            .collect()
    };
    let table = Some(Table { header, align, rows });
    Some(Token { table, ..Token::new(Kind::Table, &src[..found.end()], Units::new()) })
}
