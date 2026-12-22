//! Answers as WhatsApp text.

use super::js::{index_of, string, units, Units, NL};
use super::markdown::{self, Cell, Kind, Table, Token};
use crate::connector::whatsapp::chunk_text;

/// WhatsApp's message limit, in UTF-16 code units.
const MESSAGE_LIMIT: usize = 4096;

/// `text` in messages headed with a desktop result's receipt and part number.
pub fn format_result_chunks(text: &str, receipt: &str) -> Vec<String> {
    let header = |part: usize, total: usize| {
        format!("CoC · Desktop result · Receipt {receipt} · Part {part}/{total}\n\n")
    };
    let mut total = 1;
    loop {
        let room = MESSAGE_LIMIT.saturating_sub(header(total, total).encode_utf16().count());
        let mut chunks = chunk_text(text, room.max(2));
        if chunks.is_empty() {
            chunks.push(String::new());
        }
        if chunks.len() == total {
            return chunks
                .iter()
                .enumerate()
                .map(|(index, chunk)| header(index + 1, total) + chunk)
                .collect();
        }
        total = chunks.len();
    }
}

/// Undo marked's code escaping; WhatsApp needs literal text.
fn unescape_code(text: &[u16]) -> String {
    string(text)
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

/// WhatsApp's own inline marks; links keep their destination.
fn inline_text(tokens: &[Token], out: &mut Units) {
    let wrap = |mark: &str, token: &Token, out: &mut Units| {
        out.extend(mark.encode_utf16());
        inline_text(&token.tokens, out);
        out.extend(mark.encode_utf16());
    };
    for token in tokens {
        match token.kind {
            Kind::Escape => out.extend_from_slice(&token.text),
            Kind::Strong => wrap("*", token, out),
            Kind::Em => wrap("_", token, out),
            Kind::Del => wrap("~", token, out),
            Kind::Codespan => {
                out.extend(format!("```{}```", unescape_code(&token.text)).encode_utf16());
            }
            Kind::Link => {
                let start = out.len();
                inline_text(&token.tokens, out);
                if out[start..] != token.href[..] {
                    out.extend(" (".encode_utf16());
                    out.extend_from_slice(&token.href);
                    out.extend(")".encode_utf16());
                }
            }
            Kind::Br => out.push(NL),
            _ => out.extend_from_slice(&token.raw),
        }
    }
}

fn cell_text(cell: &Cell, empty: impl FnOnce() -> String) -> String {
    let mut out = Units::new();
    inline_text(&cell.tokens, &mut out);
    if out.is_empty() {
        empty()
    } else {
        string(&out)
    }
}

fn table_text(table: &Table) -> String {
    let headers: Vec<String> = table
        .header
        .iter()
        .enumerate()
        .map(|(index, cell)| cell_text(cell, || format!("Column {}", index + 1)))
        .collect();
    let value = |cell: &Cell| cell_text(cell, || "—".into());
    if headers.len() == 2 {
        // Name the columns once, then use each first cell as its row's key.
        let rows = table.rows.iter().map(|row| format!("{}: {}", value(&row[0]), value(&row[1])));
        return std::iter::once(headers.join(" → ")).chain(rows).collect::<Vec<_>>().join("\n");
    }
    if table.rows.is_empty() {
        return headers.join(" · ");
    }
    let row_text = |row: &Vec<Cell>| {
        let lines: Vec<String> = row
            .iter()
            .zip(&headers)
            .map(|(cell, header)| format!("{header}: {}", value(cell)))
            .collect();
        lines.join("\n")
    };
    table.rows.iter().map(row_text).collect::<Vec<_>>().join("\n\n")
}

/// Convert GFM tables, which WhatsApp cannot show; other Markdown is kept.
pub fn format_answer(text: &str) -> String {
    let source = markdown::normalize_newlines(&units(text));
    let tokens = markdown::lex(&source, false);
    if !tokens.iter().any(|token| token.kind == Kind::Table) {
        return text.to_owned();
    }
    // Copy the prose between tables from the source, so link definitions the
    // lexer dropped stay in the message.
    let mut scanned = 0;
    let mut copied = 0;
    let mut out = Units::new();
    for token in &tokens {
        let Some(start) = index_of(&source, &token.raw, scanned) else { return text.to_owned() };
        scanned = start + token.raw.len();
        let Some(table) = &token.table else { continue };
        out.extend_from_slice(&source[copied..start]);
        out.extend(table_text(table).encode_utf16());
        let newlines = token.raw.iter().rev().take_while(|&&u| u == NL).count();
        out.extend(std::iter::repeat_n(NL, newlines));
        copied = scanned;
    }
    out.extend_from_slice(&source[copied..]);
    string(&out)
}
