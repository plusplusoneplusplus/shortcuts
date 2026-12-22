//! js-yaml 4's `dump` for JSON values, byte for byte.
//!
//! coc wrote schedule YAML with `yaml.dump(value, { lineWidth })` and the
//! files are read back (and diffed, and checked in under `.github/`), so the
//! output must not move: the same scalar styles (plain, single-quoted,
//! double-quoted, literal `|`, folded `>`), the same quoting of strings that
//! would load as another type (`'yes'`, `'1'`, `'2026-01-01'`), the same
//! folding at the width js-yaml derives from the nesting level, and the same
//! `-` / `+` chomping and indentation indicators.
//!
//! Only what a JSON value can hold is covered (no `undefined`, functions,
//! dates or shared references), with js-yaml's defaults otherwise: indent 2,
//! no flow level, no sorted keys, compat mode on, single quotes preferred.
//! Lengths and widths count UTF-16 code units, as JavaScript does.

use std::sync::LazyLock;

use regex::Regex;

use crate::transcripts::json::{write_js_number, Json};

const INDENT: usize = 2;

/// `yaml.dump(value, { lineWidth })`; `lineWidth` -1 is no limit and 0 is
/// js-yaml's default, 80.
pub fn dump(value: &Json, line_width: i64) -> String {
    let state = State { line_width: if line_width == 0 { 80 } else { line_width } };
    let mut out = state.write_node(0, value, true, true, false);
    out.push('\n');
    out
}

struct State {
    line_width: i64,
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn next_line(level: usize) -> String {
    let mut out = String::with_capacity(1 + INDENT * level);
    out.push('\n');
    out.extend(std::iter::repeat_n(' ', INDENT * level));
    out
}

impl State {
    fn write_node(
        &self,
        level: usize,
        value: &Json,
        block: bool,
        compact: bool,
        is_key: bool,
    ) -> String {
        match value {
            Json::Null => "null".to_owned(),
            Json::Bool(value) => (if *value { "true" } else { "false" }).to_owned(),
            Json::Num(value) => represent_number(*value),
            Json::Str(text) => self.write_scalar(text, level, is_key, block),
            Json::Arr(items) => {
                if block && !items.is_empty() {
                    self.write_block_sequence(level, items, compact)
                } else {
                    self.write_flow_sequence(level, items)
                }
            }
            Json::Obj(entries) => {
                if block && !entries.is_empty() {
                    self.write_block_mapping(level, entries, compact)
                } else {
                    self.write_flow_mapping(level, entries)
                }
            }
        }
    }

    fn write_flow_sequence(&self, level: usize, items: &[Json]) -> String {
        let parts: Vec<String> =
            items.iter().map(|item| self.write_node(level, item, false, false, false)).collect();
        format!("[{}]", parts.join(", "))
    }

    fn write_block_sequence(&self, level: usize, items: &[Json], compact: bool) -> String {
        let mut result = String::new();
        for item in items {
            let dump = self.write_node(level + 1, item, true, true, false);
            if !compact || !result.is_empty() {
                result.push_str(&next_line(level));
            }
            result.push_str(if dump.starts_with('\n') { "-" } else { "- " });
            result.push_str(&dump);
        }
        if result.is_empty() {
            "[]".to_owned()
        } else {
            result
        }
    }

    fn write_flow_mapping(&self, level: usize, entries: &[(String, Json)]) -> String {
        let mut result = String::new();
        for (key, value) in entries {
            let mut pair = String::new();
            if !result.is_empty() {
                pair.push_str(", ");
            }
            let key_dump = self.write_node(level, &Json::Str(key.clone()), false, false, false);
            if utf16_len(&key_dump) > 1024 {
                pair.push_str("? ");
            }
            pair.push_str(&key_dump);
            pair.push_str(": ");
            pair.push_str(&self.write_node(level, value, false, false, false));
            result.push_str(&pair);
        }
        format!("{{{result}}}")
    }

    fn write_block_mapping(
        &self,
        level: usize,
        entries: &[(String, Json)],
        compact: bool,
    ) -> String {
        let mut result = String::new();
        for (key, value) in entries {
            let mut pair = String::new();
            if !compact || !result.is_empty() {
                pair.push_str(&next_line(level));
            }
            let key_dump = self.write_node(level + 1, &Json::Str(key.clone()), true, true, true);
            let explicit = utf16_len(&key_dump) > 1024;
            if explicit {
                pair.push_str(if key_dump.starts_with('\n') { "?" } else { "? " });
            }
            pair.push_str(&key_dump);
            if explicit {
                pair.push_str(&next_line(level));
            }
            let value_dump = self.write_node(level + 1, value, true, explicit, false);
            pair.push_str(if value_dump.starts_with('\n') { ":" } else { ": " });
            pair.push_str(&value_dump);
            result.push_str(&pair);
        }
        if result.is_empty() {
            "{}".to_owned()
        } else {
            result
        }
    }

    fn write_scalar(&self, text: &str, level: usize, is_key: bool, in_block: bool) -> String {
        if text.is_empty() {
            return "''".to_owned();
        }
        if DEPRECATED_BOOLEANS.contains(&text) || DEPRECATED_BASE60.is_match(text) {
            return format!("'{text}'");
        }
        let indent = INDENT * level.max(1);
        let line_width = if self.line_width == -1 {
            -1
        } else {
            self.line_width.min(40).max(self.line_width - indent as i64)
        };
        let units: Vec<u16> = text.encode_utf16().collect();
        match choose_scalar_style(&units, is_key, line_width, in_block) {
            Style::Plain => {
                if is_ambiguous(text) {
                    format!("'{}'", text.replace('\'', "''"))
                } else {
                    text.to_owned()
                }
            }
            Style::Single => format!("'{}'", text.replace('\'', "''")),
            Style::Literal => {
                format!(
                    "|{}{}",
                    block_header(text),
                    drop_ending_newline(indent_string(text, indent))
                )
            }
            Style::Folded => {
                let folded = String::from_utf16_lossy(&fold_string(&units, line_width));
                format!(
                    ">{}{}",
                    block_header(text),
                    drop_ending_newline(indent_string(&folded, indent))
                )
            }
            Style::Double => format!("\"{}\"", escape_string(text)),
        }
    }
}

fn represent_number(value: f64) -> String {
    let negative_zero = value == 0.0 && value.is_sign_negative();
    if value.is_nan() {
        return ".nan".to_owned();
    }
    if value.is_infinite() {
        return (if value > 0.0 { ".inf" } else { "-.inf" }).to_owned();
    }
    let mut out = String::new();
    write_js_number(&mut out, value);
    if value.fract() == 0.0 && !negative_zero {
        return out;
    }
    if negative_zero {
        return "-0.0".to_owned();
    }
    if SCIENTIFIC_WITHOUT_DOT.is_match(&out) {
        out = out.replacen('e', ".e", 1);
    }
    out
}

const DEPRECATED_BOOLEANS: [&str; 16] = [
    "y", "Y", "yes", "Yes", "YES", "on", "On", "ON", "n", "N", "no", "No", "NO", "off", "Off",
    "OFF",
];

static DEPRECATED_BASE60: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[-+]?[0-9_]+(?::[0-9_]+)+(?:\.[0-9_]*)?$").unwrap());
static SCIENTIFIC_WITHOUT_DOT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[-+]?[0-9]+e").unwrap());
static YAML_FLOAT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?:[-+]?(?:[0-9]+)(?:\.[0-9]*)?(?:[eE][-+]?[0-9]+)?|\.[0-9]+(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$",
    )
    .unwrap()
});
static YAML_FLOAT_SPECIAL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$").unwrap());
static YAML_DATE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([0-9][0-9][0-9][0-9])-([0-9][0-9])-([0-9][0-9])$").unwrap());
static YAML_TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^([0-9][0-9][0-9][0-9])-([0-9][0-9]?)-([0-9][0-9]?)(?:[Tt]|[ \t]+)([0-9][0-9]?):([0-9][0-9]):([0-9][0-9])(?:\.([0-9]*))?(?:[ \t]*(Z|([-+])([0-9][0-9]?)(?::([0-9][0-9]))?))?$",
    )
    .unwrap()
});

/// Whether the default schema would load the plain scalar as something other
/// than a string (null, bool, int, float, timestamp or merge key).
fn is_ambiguous(text: &str) -> bool {
    matches!(text, "~" | "null" | "Null" | "NULL")
        || matches!(text, "true" | "True" | "TRUE" | "false" | "False" | "FALSE")
        || resolves_int(text)
        || resolves_float(text)
        || YAML_DATE.is_match(text)
        || YAML_TIMESTAMP.is_match(text)
        || text == "<<"
}

/// `parseInt(digits, radix)` is finite: accumulate in a double, as V8 does
/// for power-of-two radixes; decimal goes through the correctly rounded
/// parser.
fn radix_finite(digits: &str, radix: u32) -> bool {
    if radix == 10 {
        return digits.parse::<f64>().is_ok_and(f64::is_finite);
    }
    let mut value = 0f64;
    for c in digits.chars() {
        value = value * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0));
    }
    value.is_finite()
}

fn resolves_int(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    let mut index = 0;
    if bytes[0] == b'-' || bytes[0] == b'+' {
        index = 1;
    }
    let body = &text[index..];
    if bytes.get(index) == Some(&b'0') {
        if index + 1 == bytes.len() {
            return true;
        }
        let prefixed = |radix: u32| {
            let digits = &text[index + 2..];
            !digits.is_empty()
                && digits.chars().all(|c| c.is_digit(radix) && c.is_ascii())
                && radix_finite(digits, radix)
        };
        match bytes[index + 1] {
            b'b' => return prefixed(2),
            b'x' => return prefixed(16),
            b'o' => return prefixed(8),
            _ => index += 1,
        }
    }
    let rest = &text[index..];
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    radix_finite(body, 10)
}

fn resolves_float(text: &str) -> bool {
    if !YAML_FLOAT.is_match(text) {
        return false;
    }
    if text.parse::<f64>().is_ok_and(f64::is_finite) {
        return true;
    }
    YAML_FLOAT_SPECIAL.is_match(text)
}

#[derive(Debug, PartialEq)]
enum Style {
    Plain,
    Single,
    Literal,
    Folded,
    Double,
}

const BOM: u32 = 0xFEFF;

fn is_whitespace(c: u32) -> bool {
    c == 0x20 || c == 0x09
}

fn is_printable(c: u32) -> bool {
    (0x20..=0x7E).contains(&c)
        || ((0xA1..=0xD7FF).contains(&c) && c != 0x2028 && c != 0x2029)
        || ((0xE000..=0xFFFD).contains(&c) && c != BOM)
        || (0x10000..=0x10FFFF).contains(&c)
}

fn is_ns_char_or_whitespace(c: u32) -> bool {
    is_printable(c) && c != BOM && c != 0x0D && c != 0x0A
}

fn is_plain_safe(c: u32, prev: u32, in_block: bool) -> bool {
    let ns_or_ws = is_ns_char_or_whitespace(c);
    let ns = ns_or_ws && !is_whitespace(c);
    let safe = if in_block {
        ns_or_ws
    } else {
        ns_or_ws && !matches!(c, 0x2C | 0x5B | 0x5D | 0x7B | 0x7D)
    };
    (safe && c != 0x23 && !(prev == 0x3A && !ns))
        || (is_ns_char_or_whitespace(prev) && !is_whitespace(prev) && c == 0x23)
        || (prev == 0x3A && ns)
}

fn is_plain_safe_first(c: u32) -> bool {
    is_printable(c)
        && c != BOM
        && !is_whitespace(c)
        && !matches!(
            c,
            0x2D | 0x3F
                | 0x3A
                | 0x2C
                | 0x5B
                | 0x5D
                | 0x7B
                | 0x7D
                | 0x23
                | 0x26
                | 0x2A
                | 0x21
                | 0x7C
                | 0x3D
                | 0x3E
                | 0x27
                | 0x22
                | 0x25
                | 0x40
                | 0x60
        )
}

fn is_plain_safe_last(c: u32) -> bool {
    !is_whitespace(c) && c != 0x3A
}

/// `codePointAt`: a surrogate pair's code point, else the unit itself.
fn code_point_at(units: &[u16], pos: usize) -> u32 {
    let first = u32::from(units[pos]);
    if (0xD800..=0xDBFF).contains(&first) && pos + 1 < units.len() {
        let second = u32::from(units[pos + 1]);
        if (0xDC00..=0xDFFF).contains(&second) {
            return (first - 0xD800) * 0x400 + second - 0xDC00 + 0x10000;
        }
    }
    first
}

/// Plain is returned only when the text could be plain; the caller still
/// checks it does not resolve to another type.
fn choose_scalar_style(
    units: &[u16],
    single_line_only: bool,
    line_width: i64,
    in_block: bool,
) -> Style {
    let track_width = line_width != -1;
    let mut has_line_break = false;
    let mut has_foldable_line = false;
    let mut previous_line_break: i64 = -1;
    let mut plain = is_plain_safe_first(code_point_at(units, 0))
        && is_plain_safe_last(code_point_at(units, units.len() - 1));
    let mut prev = 0u32;
    let mut i = 0usize;
    let not_space_after = |at: i64| units.get((at + 1) as usize) != Some(&0x20);
    while i < units.len() {
        let c = code_point_at(units, i);
        if !single_line_only && c == 0x0A {
            has_line_break = true;
            if track_width {
                has_foldable_line = has_foldable_line
                    || (i as i64 - previous_line_break - 1 > line_width
                        && not_space_after(previous_line_break));
                previous_line_break = i as i64;
            }
        } else if !is_printable(c) {
            return Style::Double;
        }
        plain = plain && is_plain_safe(c, prev, in_block);
        prev = c;
        i += if c >= 0x10000 { 2 } else { 1 };
    }
    if !single_line_only {
        has_foldable_line = has_foldable_line
            || (track_width
                && i as i64 - previous_line_break - 1 > line_width
                && not_space_after(previous_line_break));
    }
    if !has_line_break && !has_foldable_line {
        return if plain { Style::Plain } else { Style::Single };
    }
    if has_foldable_line {
        Style::Folded
    } else {
        Style::Literal
    }
}

fn block_header(text: &str) -> String {
    let indicator = if text.trim_start_matches('\n').starts_with(' ') { "2" } else { "" };
    let clip = text.ends_with('\n');
    let keep = clip && (text.ends_with("\n\n") || text == "\n");
    let chomp = if keep {
        "+"
    } else if clip {
        ""
    } else {
        "-"
    };
    format!("{indicator}{chomp}\n")
}

fn indent_string(text: &str, spaces: usize) -> String {
    let pad = " ".repeat(spaces);
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        if !line.is_empty() && line != "\n" {
            out.push_str(&pad);
        }
        out.push_str(line);
    }
    out
}

fn drop_ending_newline(mut text: String) -> String {
    if text.ends_with('\n') {
        text.pop();
    }
    text
}

const LF: u16 = 0x0A;
const SPACE: u16 = 0x20;

fn fold_string(units: &[u16], width: i64) -> Vec<u16> {
    let first_lf = units.iter().position(|&u| u == LF).unwrap_or(units.len());
    let mut result = fold_line(&units[..first_lf], width);
    let mut prev_more_indented = units.first() == Some(&LF) || units.first() == Some(&SPACE);
    let mut pos = first_lf;
    while pos < units.len() {
        let prefix_end = pos + units[pos..].iter().take_while(|&&u| u == LF).count();
        let line_end = prefix_end
            + units[prefix_end..].iter().position(|&u| u == LF).unwrap_or(units.len() - prefix_end);
        let line = &units[prefix_end..line_end];
        let more_indented = line.first() == Some(&SPACE);
        result.extend_from_slice(&units[pos..prefix_end]);
        if !prev_more_indented && !more_indented && !line.is_empty() {
            result.push(LF);
        }
        result.extend(fold_line(line, width));
        prev_more_indented = more_indented;
        pos = line_end;
    }
    result
}

fn fold_line(line: &[u16], width: i64) -> Vec<u16> {
    if line.is_empty() || line[0] == SPACE {
        return line.to_vec();
    }
    let mut start = 0usize;
    let mut curr = 0usize;
    let mut result: Vec<u16> = Vec::new();
    let mut i = 0usize;
    while i + 1 < line.len() {
        if line[i] == SPACE && line[i + 1] != SPACE {
            let next = i;
            if (next - start) as i64 > width {
                let end = if curr > start { curr } else { next };
                result.push(LF);
                result.extend_from_slice(&line[start..end]);
                start = end + 1;
            }
            curr = next;
            i += 2;
        } else {
            i += 1;
        }
    }
    result.push(LF);
    if (line.len() - start) as i64 > width && curr > start {
        result.extend_from_slice(&line[start..curr]);
        result.push(LF);
        result.extend_from_slice(&line[curr + 1..]);
    } else {
        result.extend_from_slice(&line[start..]);
    }
    result.remove(0);
    result
}

fn escape_string(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        let c = ch as u32;
        let sequence = match c {
            0x00 => Some("\\0"),
            0x07 => Some("\\a"),
            0x08 => Some("\\b"),
            0x09 => Some("\\t"),
            0x0A => Some("\\n"),
            0x0B => Some("\\v"),
            0x0C => Some("\\f"),
            0x0D => Some("\\r"),
            0x1B => Some("\\e"),
            0x22 => Some("\\\""),
            0x5C => Some("\\\\"),
            0x85 => Some("\\N"),
            0xA0 => Some("\\_"),
            0x2028 => Some("\\L"),
            0x2029 => Some("\\P"),
            _ => None,
        };
        match sequence {
            Some(sequence) => out.push_str(sequence),
            None if is_printable(c) => out.push(ch),
            None if c <= 0xFF => out.push_str(&format!("\\x{c:02X}")),
            None if c <= 0xFFFF => out.push_str(&format!("\\u{c:04X}")),
            None => out.push_str(&format!("\\U{c:08X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn obj(entries: &[(&str, Json)]) -> Json {
        Json::Obj(entries.iter().map(|(k, v)| ((*k).to_owned(), v.clone())).collect())
    }

    #[test]
    fn dumps_a_mapping_with_quoted_keywords() {
        let value = obj(&[
            ("name", Json::Str("yes".into())),
            ("n", Json::Num(1.0)),
            ("count", Json::Num(1.5)),
            ("list", Json::Arr(vec![Json::Str("a".into()), Json::Null])),
            ("empty", Json::Obj(vec![])),
        ]);
        assert_eq!(
            dump(&value, 120),
            "name: 'yes'\n'n': 1\ncount: 1.5\nlist:\n  - a\n  - null\nempty: {}\n"
        );
    }

    #[test]
    fn multiline_strings_use_block_styles() {
        assert_eq!(dump(&Json::Str("a\nb\n".into()), -1), "|\n  a\n  b\n");
        assert_eq!(dump(&Json::Str("a\nb".into()), -1), "|-\n  a\n  b\n");
        assert_eq!(dump(&Json::Str("tab\t".into()), -1), "\"tab\\t\"\n");
    }
}
