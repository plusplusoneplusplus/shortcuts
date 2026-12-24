//! js-yaml 4's `load`, with its default schema and options.
//!
//! coc reads YAML people write by hand (`~/.coc/config.yaml`,
//! `.github/schedules/*.yaml`, `related.yaml`), so what a file means must not
//! move: this follows js-yaml's `lib/loader.js` step by step rather than the
//! YAML specification, down to the error texts and the source snippet under
//! them. `rust/core/tests/fixtures/js_yaml/load-golden.json` pins it.
//!
//! Positions and lengths count UTF-16 code units, as JavaScript does, and
//! strings stay UTF-16, because an escape may name half a surrogate pair.
//! Collections live in an arena: an alias is the same collection as its
//! anchor, and a collection may contain itself.
//!
//! One difference: a date used as a mapping key is JavaScript's
//! `Date.toString()`, whose zone name comes from ICU; outside UTC the name
//! here is the zone's abbreviation.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};

use regex::Regex;

use crate::schedules::iso_from_ms;
use crate::transcripts::json::{write_js_number, Json};

const MAX_DEPTH: usize = 100;
const MAX_TOTAL_MERGE_KEYS: usize = 10_000;
const MAX_MERGE_SEQUENCE: usize = 100;
const CORE_TAG: &str = "tag:yaml.org,2002:";

/// A UTF-16 string.
pub type Text = Arc<[u16]>;

#[derive(Clone, Debug)]
pub enum Value {
    Null,
    Bool(bool),
    Num(f64),
    Str(Text),
    /// Milliseconds since the epoch.
    Date(f64),
    Binary(Arc<[u8]>),
    /// Index into [`Document::sequences`].
    Seq(usize),
    /// Index into [`Document::mappings`].
    Map(usize),
}

/// A mapping in insertion order (JavaScript lists array-index keys first).
#[derive(Clone, Debug, Default)]
pub struct Mapping {
    entries: Vec<(Text, Value)>,
    index: HashMap<Text, usize>,
}

impl Mapping {
    pub fn entries(&self) -> &[(Text, Value)] {
        &self.entries
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        let key: Vec<u16> = key.encode_utf16().collect();
        self.index.get(key.as_slice()).map(|&at| &self.entries[at].1)
    }

    fn has(&self, key: &[u16]) -> bool {
        self.index.contains_key(key)
    }

    fn set(&mut self, key: Text, value: Value) {
        if let Some(&at) = self.index.get(&key) {
            self.entries[at].1 = value;
        } else {
            self.index.insert(key.clone(), self.entries.len());
            self.entries.push((key, value));
        }
    }
}

/// What a YAML text holds, with every collection it built.
#[derive(Clone, Debug)]
pub struct Document {
    pub root: Value,
    pub sequences: Vec<Vec<Value>>,
    pub mappings: Vec<Mapping>,
}

/// Most values [`Document::to_json`] writes: aliases of aliases grow
/// exponentially when every use is written out.
const MAX_JSON_VALUES: usize = 200_000;

impl Document {
    /// The document as `JSON.stringify` writes it: dates as ISO text, numbers
    /// JSON has none for as `null`, an alias once per use. `None` for bytes, a
    /// collection that contains itself, or too many values.
    pub fn to_json(&self) -> Option<Json> {
        self.json_of(&self.root, 0, &mut 0)
    }

    fn json_of(&self, value: &Value, depth: usize, count: &mut usize) -> Option<Json> {
        *count += 1;
        // The loader nests at most MAX_DEPTH deep, so only a cycle is deeper.
        if *count > MAX_JSON_VALUES || depth > self.sequences.len() + self.mappings.len() {
            return None;
        }
        Some(match value {
            Value::Null => Json::Null,
            Value::Bool(value) => Json::Bool(*value),
            Value::Num(value) if value.is_finite() => Json::Num(*value + 0.0),
            Value::Num(_) => Json::Null,
            Value::Str(text) => Json::Str(String::from_utf16_lossy(text)),
            Value::Date(ms) => iso_from_ms(*ms).map_or(Json::Null, Json::Str),
            Value::Binary(_) => return None,
            Value::Seq(id) => Json::Arr(
                self.sequences[*id]
                    .iter()
                    .map(|item| self.json_of(item, depth + 1, count))
                    .collect::<Option<_>>()?,
            ),
            Value::Map(id) => Json::Obj(
                self.mappings[*id]
                    .entries()
                    .iter()
                    .map(|(key, item)| {
                        let item = self.json_of(item, depth + 1, count)?;
                        Some((String::from_utf16_lossy(key), item))
                    })
                    .collect::<Option<_>>()?,
            ),
        })
    }
}

/// Where in the text a load failed; lines and columns count from 0. A key
/// repeated on the first line has a column before its line's start when the
/// text went on to another line, as js-yaml counts it.
#[derive(Clone, Debug, PartialEq)]
pub struct Mark {
    pub position: usize,
    pub line: usize,
    pub column: i64,
    pub snippet: Option<String>,
}

/// js-yaml's `YAMLException`.
#[derive(Clone, Debug, PartialEq)]
pub struct LoadError {
    pub reason: String,
    pub mark: Option<Mark>,
}

impl std::fmt::Display for LoadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.reason)?;
        if let Some(mark) = &self.mark {
            write!(f, " ({}:{})", mark.line + 1, mark.column + 1)?;
            if let Some(snippet) = &mark.snippet {
                write!(f, "\n\n{snippet}")?;
            }
        }
        Ok(())
    }
}

impl std::error::Error for LoadError {}

type LoadResult<T> = Result<T, Box<LoadError>>;

/// `yaml.load(text)`; `None` is JavaScript's `undefined` (an empty text).
pub fn load(text: &str) -> Result<Option<Document>, Box<LoadError>> {
    load_utf16(text.encode_utf16().collect())
}

/// [`load`] for a text that may hold unpaired surrogates.
pub fn load_utf16(mut input: Vec<u16>) -> Result<Option<Document>, Box<LoadError>> {
    if let Some(&last) = input.last() {
        if !is_eol(last.into()) {
            input.push(LF as u16);
        }
        if input[0] == 0xFEFF {
            input.remove(0);
        }
    }
    let length = input.len();
    let null = input.iter().position(|&unit| unit == 0);
    let mut loader = Loader::new(input);
    if let Some(position) = null {
        loader.position = position;
        return loader.fail("null byte is not allowed in input");
    }
    // 0 ends the text, which simplifies the bounds checks.
    loader.input.push(0);
    while loader.current() == SPACE {
        loader.line_indent += 1;
        loader.position += 1;
    }
    let mut documents = 0;
    let mut root = Value::Null;
    while loader.position + 1 < length {
        root = loader.read_document()?;
        documents += 1;
    }
    match documents {
        0 => Ok(None),
        1 => Ok(Some(Document { root, sequences: loader.sequences, mappings: loader.mappings })),
        _ => Err(Box::new(LoadError {
            reason: "expected a single document in the stream, but found more".to_owned(),
            mark: None,
        })),
    }
}

// ----------------------------------------------------------------------------
// Characters
// ----------------------------------------------------------------------------

const TAB: u32 = 0x09;
const LF: u32 = 0x0A;
const CR: u32 = 0x0D;
const SPACE: u32 = 0x20;
/// What a read past the end gives; equal to no character (JavaScript's NaN).
const OUTSIDE: u32 = u32::MAX;

const fn code(c: char) -> u32 {
    c as u32
}

fn is(c: u32, set: &str) -> bool {
    set.chars().any(|one| code(one) == c)
}

fn is_eol(c: u32) -> bool {
    c == LF || c == CR
}

fn is_white_space(c: u32) -> bool {
    c == TAB || c == SPACE
}

fn is_ws_or_eol(c: u32) -> bool {
    is_white_space(c) || is_eol(c)
}

fn is_flow_indicator(c: u32) -> bool {
    is(c, ",[]{}")
}

fn simple_escape(c: u32) -> Option<u16> {
    Some(match char::from_u32(c)? {
        '0' => 0x00,
        'a' => 0x07,
        'b' => 0x08,
        't' | '\t' => 0x09,
        'n' => 0x0A,
        'v' => 0x0B,
        'f' => 0x0C,
        'r' => 0x0D,
        'e' => 0x1B,
        ' ' => 0x20,
        '"' => 0x22,
        '/' => 0x2F,
        '\\' => 0x5C,
        'N' => 0x85,
        '_' => 0xA0,
        'L' => 0x2028,
        'P' => 0x2029,
        _ => return None,
    })
}

fn escaped_hex_len(c: u32) -> usize {
    match char::from_u32(c) {
        Some('x') => 2,
        Some('u') => 4,
        Some('U') => 8,
        _ => 0,
    }
}

/// `String.fromCharCode`, with a pair for code points past the BMP. The
/// arithmetic is JavaScript's: 32-bit signed, then truncated to 16 bits.
fn push_code_point(out: &mut Vec<u16>, c: i32) {
    if c <= 0xFFFF {
        out.push(c as u16);
    } else {
        let c = c - 0x01_0000;
        out.push(((c >> 10) + 0xD800) as u16);
        out.push(((c & 0x03FF) + 0xDC00) as u16);
    }
}

fn has_non_printable(text: &[u16]) -> bool {
    char::decode_utf16(text.iter().copied()).any(|decoded| {
        !matches!(decoded, Ok(c) if !matches!(
            c as u32,
            0x00..=0x08 | 0x0B | 0x0C | 0x0E..=0x1F | 0x7F..=0x84 | 0x86..=0x9F | 0xFFFE | 0xFFFF
        ))
    })
}

fn text(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

fn units(text: &str) -> Text {
    text.encode_utf16().collect::<Vec<u16>>().into()
}

fn is_tag_handle(handle: &[u16]) -> bool {
    let bang = u16::from(b'!');
    match handle {
        [one] => *one == bang,
        [first, middle @ .., last] => {
            *first == bang
                && *last == bang
                && middle.iter().all(|&unit| {
                    u8::try_from(unit).is_ok_and(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
        }
        [] => false,
    }
}

fn is_hex(unit: Option<&u16>) -> bool {
    unit.is_some_and(|&unit| u8::try_from(unit).is_ok_and(|b| b.is_ascii_hexdigit()))
}

fn is_tag_uri(uri: &[u16]) -> bool {
    let Some((&first, mut rest)) = uri.split_first() else { return false };
    if is_flow_indicator(first.into()) {
        return false;
    }
    while let Some((&unit, tail)) = rest.split_first() {
        let c = u32::from(unit);
        if c == code('%') {
            if !(is_hex(tail.first()) && is_hex(tail.get(1))) {
                return false;
            }
            rest = &tail[2..];
        } else if u8::try_from(unit).is_ok_and(|b| b.is_ascii_alphanumeric())
            || is(c, "-#;/?:@&=+$,_.!~*'()[]")
        {
            rest = tail;
        } else {
            return false;
        }
    }
    true
}

/// `decodeURIComponent`; `None` where it throws.
fn decode_uri_component(uri: &[u16]) -> Option<String> {
    let whole = String::from_utf16(uri).ok()?;
    let mut bytes = Vec::with_capacity(whole.len());
    let mut rest = whole.as_bytes();
    while let Some((&byte, tail)) = rest.split_first() {
        if byte == b'%' {
            let digits = tail.get(..2).filter(|hex| hex.iter().all(u8::is_ascii_hexdigit))?;
            bytes.push(u8::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()?);
            rest = &tail[2..];
        } else {
            bytes.push(byte);
            rest = tail;
        }
    }
    String::from_utf8(bytes).ok()
}

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

static FLOAT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(?:[-+]?[0-9]+(?:\.[0-9]*)?(?:[eE][-+]?[0-9]+)?",
        r"|\.[0-9]+(?:[eE][-+]?[0-9]+)?",
        r"|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$",
    ))
    .expect("valid regex")
});

static DATE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})$").expect("valid regex"));

static TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})(?:[Tt]|[ \t]+)",
        r"([0-9]{1,2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]*))?",
        r"(?:[ \t]*(?:Z|([-+])([0-9]{1,2})(?::([0-9]{2}))?))?$",
    ))
    .expect("valid regex")
});

fn resolve_null(text: &str) -> bool {
    matches!(text, "~" | "null" | "Null" | "NULL")
}

fn resolve_bool(text: &str) -> Option<bool> {
    match text {
        "true" | "True" | "TRUE" => Some(true),
        "false" | "False" | "FALSE" => Some(false),
        _ => None,
    }
}

/// `parseInt(digits, 2 ** bits)`, rounded to the nearest number, ties to even.
fn parse_power_of_two(digits: &str, bits: u32) -> f64 {
    let mut mantissa: u64 = 0;
    let mut dropped: i32 = 0;
    let mut sticky = false;
    for digit in digits.chars().filter_map(|c| c.to_digit(1 << bits)) {
        for bit in (0..bits).rev().map(|at| u64::from(digit >> at & 1)) {
            if mantissa >> 62 == 0 {
                mantissa = mantissa << 1 | bit;
            } else {
                sticky |= bit == 1;
                dropped = dropped.saturating_add(1);
            }
        }
    }
    // The 63 bits kept are more than a double holds, so a set bit below them
    // can only break a tie.
    (mantissa | u64::from(sticky)) as f64 * 2f64.powi(dropped)
}

fn resolve_int(text: &str) -> Option<f64> {
    let (negative, digits) = match text.as_bytes().first()? {
        b'-' => (true, &text[1..]),
        b'+' => (false, &text[1..]),
        _ => (false, text),
    };
    if digits == "0" {
        return Some(0.0);
    }
    let prefixed = |prefix: &str, bits: u32| {
        digits
            .strip_prefix(prefix)
            .filter(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_digit(1 << bits)))
            .map(|rest| parse_power_of_two(rest, bits))
    };
    let value = prefixed("0b", 1).or_else(|| prefixed("0x", 4)).or_else(|| prefixed("0o", 3));
    let value = match value {
        Some(value) => value,
        None if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) => {
            digits.parse().ok()?
        }
        None => return None,
    };
    value.is_finite().then_some(if negative { -value } else { value })
}

fn resolve_float(text: &str) -> Option<f64> {
    if !FLOAT.is_match(text) {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    let (sign, digits) = match lower.as_bytes()[0] {
        b'-' => (-1.0, &lower[1..]),
        b'+' => (1.0, &lower[1..]),
        _ => (1.0, lower.as_str()),
    };
    match digits {
        ".inf" => Some(sign * f64::INFINITY),
        ".nan" => Some(f64::NAN),
        _ => digits.parse::<f64>().ok().filter(|value| value.is_finite()).map(|v| sign * v),
    }
}

/// Days since the epoch of a proleptic Gregorian date; `month` counts from 0
/// and may be out of range, as `Date.UTC` allows.
fn days_from_epoch(year: i64, month: i64, day: i64) -> i64 {
    let year = year + month.div_euclid(12);
    let month = month.rem_euclid(12) + 1;
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468 + day - 1
}

fn resolve_timestamp(text: &str) -> Option<f64> {
    let found = DATE.captures(text).or_else(|| TIMESTAMP.captures(text))?;
    let number =
        |i: usize| -> i64 { found.get(i).map_or(0, |part| part.as_str().parse().unwrap_or(0)) };
    // `Date.UTC` reads years 0 to 99 as 1900 to 1999.
    let year = if number(1) < 100 { 1900 + number(1) } else { number(1) };
    let days = days_from_epoch(year, number(2) - 1, number(3));
    let fraction: String = found.get(7).map_or("", |part| part.as_str()).chars().take(3).collect();
    let millis: i64 = format!("{fraction:0<3}").parse().unwrap_or(0);
    let seconds = days * 86_400 + number(4) * 3_600 + number(5) * 60 + number(6);
    let offset = (number(9) * 60 + number(10)) * 60_000;
    let ahead = found.get(8).is_none_or(|sign| sign.as_str() == "+");
    let utc = seconds * 1_000 + millis;
    Some((if ahead { utc - offset } else { utc + offset }) as f64)
}

/// `!!binary`: js-yaml counts padding as six bits and reads an empty text as
/// three zero bytes.
fn resolve_binary(text: &[u16]) -> Option<Vec<u8>> {
    let mut bit_length = 0usize;
    let mut sextets = Vec::with_capacity(text.len());
    for &unit in text {
        let sextet = match u8::try_from(unit).ok()? {
            b'\n' | b'\r' => continue,
            b'=' => {
                bit_length += 6;
                continue;
            }
            letter @ b'A'..=b'Z' => letter - b'A',
            letter @ b'a'..=b'z' => letter - b'a' + 26,
            digit @ b'0'..=b'9' => digit - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        bit_length += 6;
        sextets.push(sextet);
    }
    if !bit_length.is_multiple_of(8) {
        return None;
    }
    let mut bits: u32 = 0;
    let mut out = Vec::with_capacity(sextets.len() * 3 / 4 + 3);
    let push_three = |out: &mut Vec<u8>, bits: u32| {
        out.extend([(bits >> 16) as u8, (bits >> 8) as u8, bits as u8]);
    };
    for (at, sextet) in sextets.iter().enumerate() {
        if at > 0 && at % 4 == 0 {
            push_three(&mut out, bits);
        }
        bits = bits << 6 | u32::from(*sextet);
    }
    match sextets.len() % 4 {
        0 => push_three(&mut out, bits),
        3 => out.extend([(bits >> 10) as u8, (bits >> 2) as u8]),
        2 => out.push((bits >> 4) as u8),
        _ => {}
    }
    Some(out)
}

/// `Date.prototype.toString()`.
fn date_string(ms: f64) -> String {
    let Ok(at) = jiff::Timestamp::from_millisecond(ms as i64) else {
        // The last hours of the year 9999 lie past jiff's instants.
        let utc = jiff::civil::date(1970, 1, 1)
            .at(0, 0, 0, 0)
            .checked_add(jiff::SignedDuration::from_millis(ms as i64));
        return utc.map_or_else(
            |_| "Invalid Date".to_owned(),
            |utc| {
                let shown = utc.strftime("%a %b %d %Y %H:%M:%S");
                format!("{shown} GMT+0000 (Coordinated Universal Time)")
            },
        );
    };
    let zoned = at.to_zoned(jiff::tz::TimeZone::system());
    let zone = zoned.strftime("%Z").to_string();
    let zone = if zone == "UTC" { "Coordinated Universal Time".to_owned() } else { zone };
    format!("{} ({zone})", zoned.strftime("%a %b %d %Y %H:%M:%S GMT%z"))
}

fn number_string(value: f64) -> String {
    if value.is_nan() {
        "NaN".to_owned()
    } else if value.is_infinite() {
        (if value > 0.0 { "Infinity" } else { "-Infinity" }).to_owned()
    } else {
        let mut out = String::new();
        write_js_number(&mut out, value);
        out
    }
}

/// `String(value)` for anything but a mapping or a sequence.
fn scalar_string(value: &Value) -> Text {
    match value {
        Value::Str(text) => text.clone(),
        Value::Null => units("null"),
        Value::Bool(value) => units(if *value { "true" } else { "false" }),
        Value::Num(value) => units(&number_string(*value)),
        Value::Date(ms) => units(&date_string(*ms)),
        Value::Binary(bytes) => {
            units(&bytes.iter().map(u8::to_string).collect::<Vec<_>>().join(","))
        }
        Value::Seq(_) | Value::Map(_) => units("[object Object]"),
    }
}

// ----------------------------------------------------------------------------
// Errors
// ----------------------------------------------------------------------------

/// One line of a snippet, cut to `max` around the failing column.
fn snippet_line(
    buffer: &[u16],
    mut start: i64,
    end: Option<i64>,
    position: i64,
    max: i64,
) -> (String, usize) {
    let half = max.div_euclid(2) - 1;
    let (mut head, mut tail) = ("", "");
    let mut end_at = end.unwrap_or(buffer.len() as i64);
    if position - start > half {
        head = " ... ";
        start = position - half + head.len() as i64;
    }
    if end.is_some() && end_at - position > half {
        tail = " ...";
        end_at = position + half - tail.len() as i64;
    }
    let clamp = |at: i64| at.clamp(0, buffer.len() as i64) as usize;
    let (from, to) = (clamp(start), clamp(end_at));
    let line = if from < to { text(&buffer[from..to]) } else { String::new() };
    let shown = format!("{head}{}{tail}", line.replace('\t', "→"));
    (shown, (position - start + head.len() as i64).max(0) as usize)
}

/// The lines around a failure with a caret under it.
fn snippet(buffer: &[u16], position: usize, line: usize) -> Option<String> {
    if buffer.is_empty() {
        return None;
    }
    let mut starts = vec![0i64];
    let mut ends: Vec<i64> = Vec::new();
    let mut found = None;
    let mut at = 0;
    while at < buffer.len() {
        let c = u32::from(buffer[at]);
        if !is_eol(c) && c != 0 {
            at += 1;
            continue;
        }
        let crlf = c == CR && buffer.get(at + 1).is_some_and(|&next| u32::from(next) == LF);
        let next = at + if crlf { 2 } else { 1 };
        ends.push(at as i64);
        starts.push(next as i64);
        if position <= at && found.is_none() {
            found = Some(starts.len() - 2);
        }
        at = next;
    }
    let found = found.unwrap_or(starts.len() - 1);
    let width = (line + 2).min(ends.len()).to_string().len();
    let max = 79 - (1 + width as i64 + 3);
    let shown = |index: usize| {
        let moved = position as i64 - (starts[found] - starts[index]);
        snippet_line(buffer, starts[index], ends.get(index).copied(), moved, max)
    };
    let mut lines = Vec::new();
    for back in (1..=3).rev().filter(|back| *back <= found) {
        let number = line as i64 - back as i64 + 1;
        lines.push(format!(" {number:>width$} | {}", shown(found - back).0));
    }
    let (failing, column) = shown(found);
    lines.push(format!(" {:>width$} | {failing}", line + 1));
    lines.push(format!("{}^", "-".repeat(1 + width + 3 + column)));
    for ahead in (1..=2).take_while(|ahead| found + ahead < ends.len()) {
        lines.push(format!(" {:>width$} | {}", line + ahead + 1, shown(found + ahead).0));
    }
    Some(lines.join("\n"))
}

// ----------------------------------------------------------------------------
// Loader
// ----------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
enum Context {
    FlowIn,
    FlowOut,
    BlockIn,
    BlockOut,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Scalar,
    Sequence,
    Mapping,
}

impl Kind {
    fn name(kind: Option<Kind>) -> &'static str {
        match kind {
            Some(Kind::Scalar) => "scalar",
            Some(Kind::Sequence) => "sequence",
            Some(Kind::Mapping) => "mapping",
            None => "null",
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Chomping {
    Clip,
    Strip,
    Keep,
}

/// The parts of the state a second reading of the same text restores.
#[derive(Clone)]
struct Snapshot {
    position: usize,
    line: usize,
    line_start: usize,
    line_indent: i64,
    first_tab_in_line: Option<usize>,
    tag: Option<String>,
    anchor: Option<Text>,
    kind: Option<Kind>,
    result: Value,
}

/// Where a mapping key starts, for a repeated key's error.
#[derive(Clone, Copy, Default)]
struct KeyStart {
    line: usize,
    line_start: usize,
    position: usize,
}

struct Loader {
    input: Vec<u16>,
    position: usize,
    line: usize,
    line_start: usize,
    line_indent: i64,
    depth: usize,
    total_merge_keys: usize,
    /// The first leading tab of the current line: tabs must not indent.
    first_tab_in_line: Option<usize>,
    has_version: bool,
    tag_map: HashMap<String, String>,
    anchors: HashMap<Text, Value>,
    /// The anchors each open transaction replaced, with what they were.
    transactions: Vec<HashMap<Text, Option<Value>>>,
    tag: Option<String>,
    anchor: Option<Text>,
    kind: Option<Kind>,
    result: Value,
    sequences: Vec<Vec<Value>>,
    mappings: Vec<Mapping>,
}

impl Loader {
    fn new(input: Vec<u16>) -> Self {
        Loader {
            input,
            position: 0,
            line: 0,
            line_start: 0,
            line_indent: 0,
            depth: 0,
            total_merge_keys: 0,
            first_tab_in_line: None,
            has_version: false,
            tag_map: HashMap::new(),
            anchors: HashMap::new(),
            transactions: Vec::new(),
            tag: None,
            anchor: None,
            kind: None,
            result: Value::Null,
            sequences: Vec::new(),
            mappings: Vec::new(),
        }
    }

    fn at(&self, position: usize) -> u32 {
        self.input.get(position).map_or(OUTSIDE, |&unit| unit.into())
    }

    fn current(&self) -> u32 {
        self.at(self.position)
    }

    fn advance(&mut self) -> u32 {
        self.position += 1;
        self.current()
    }

    fn slice(&self, start: usize, end: usize) -> &[u16] {
        let end = end.min(self.input.len());
        &self.input[start.min(end)..end]
    }

    fn error(&self, reason: impl Into<String>) -> Box<LoadError> {
        // Without the closing 0.
        let buffer = &self.input[..self.input.len().saturating_sub(1)];
        Box::new(LoadError {
            reason: reason.into(),
            mark: Some(Mark {
                position: self.position,
                line: self.line,
                column: self.position as i64 - self.line_start as i64,
                snippet: snippet(buffer, self.position, self.line),
            }),
        })
    }

    fn fail<T>(&self, reason: impl Into<String>) -> LoadResult<T> {
        Err(self.error(reason))
    }

    fn new_sequence(&mut self) -> usize {
        self.sequences.push(Vec::new());
        self.sequences.len() - 1
    }

    fn new_mapping(&mut self) -> usize {
        self.mappings.push(Mapping::default());
        self.mappings.len() - 1
    }

    // Anchors ---------------------------------------------------------------

    fn store_anchor(&mut self, value: Value) {
        let Some(name) = self.anchor.clone() else { return };
        let previous = self.anchors.insert(name.clone(), value);
        if let Some(transaction) = self.transactions.last_mut() {
            transaction.entry(name).or_insert(previous);
        }
    }

    fn commit_anchors(&mut self) {
        let transaction = self.transactions.pop().unwrap_or_default();
        if let Some(parent) = self.transactions.last_mut() {
            for (name, previous) in transaction {
                parent.entry(name).or_insert(previous);
            }
        }
    }

    fn rollback_anchors(&mut self) {
        for (name, previous) in self.transactions.pop().unwrap_or_default() {
            match previous {
                Some(value) => self.anchors.insert(name, value),
                None => self.anchors.remove(&name),
            };
        }
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot {
            position: self.position,
            line: self.line,
            line_start: self.line_start,
            line_indent: self.line_indent,
            first_tab_in_line: self.first_tab_in_line,
            tag: self.tag.clone(),
            anchor: self.anchor.clone(),
            kind: self.kind,
            result: self.result.clone(),
        }
    }

    fn restore(&mut self, snapshot: Snapshot) {
        self.position = snapshot.position;
        self.line = snapshot.line;
        self.line_start = snapshot.line_start;
        self.line_indent = snapshot.line_indent;
        self.first_tab_in_line = snapshot.first_tab_in_line;
        self.tag = snapshot.tag;
        self.anchor = snapshot.anchor;
        self.kind = snapshot.kind;
        self.result = snapshot.result;
    }

    // Mappings --------------------------------------------------------------

    fn charge_merge_work(&mut self) -> LoadResult<()> {
        self.total_merge_keys += 1;
        if self.total_merge_keys > MAX_TOTAL_MERGE_KEYS {
            return self
                .fail(format!("merge keys exceeded maxTotalMergeKeys ({MAX_TOTAL_MERGE_KEYS})"));
        }
        Ok(())
    }

    fn merge_mappings(
        &mut self,
        destination: usize,
        source: &Value,
        overridable: &mut HashSet<Text>,
    ) -> LoadResult<()> {
        let indexed = |values: Vec<Value>| -> Vec<(Text, Value)> {
            values.into_iter().enumerate().map(|(at, v)| (units(&at.to_string()), v)).collect()
        };
        let entries = match source {
            Value::Map(id) => self.mappings[*id].entries.clone(),
            Value::Seq(id) => indexed(self.sequences[*id].clone()),
            Value::Binary(bytes) => {
                indexed(bytes.iter().map(|&byte| Value::Num(byte.into())).collect())
            }
            Value::Date(_) => Vec::new(),
            _ => {
                return self
                    .fail("cannot merge mappings; the provided source object is unacceptable")
            }
        };
        self.charge_merge_work()?;
        for (key, value) in entries {
            self.charge_merge_work()?;
            if !self.mappings[destination].has(&key) {
                self.mappings[destination].set(key.clone(), value);
                overridable.insert(key);
            }
        }
        Ok(())
    }

    fn key_string(&self, key: &Value) -> LoadResult<Text> {
        let Value::Seq(id) = key else { return Ok(scalar_string(key)) };
        let mut joined: Vec<u16> = Vec::new();
        for (at, item) in self.sequences[*id].iter().enumerate() {
            if at > 0 {
                joined.push(u16::from(b','));
            }
            match item {
                Value::Seq(_) => return self.fail("nested arrays are not supported inside keys"),
                Value::Null => {}
                other => joined.extend_from_slice(&scalar_string(other)),
            }
        }
        Ok(joined.into())
    }

    #[allow(clippy::too_many_arguments)]
    fn store_pair(
        &mut self,
        mapping: usize,
        overridable: &mut HashSet<Text>,
        key_tag: Option<&str>,
        key: &Value,
        value: Value,
        start: KeyStart,
    ) -> LoadResult<()> {
        let key = self.key_string(key)?;
        if key_tag.and_then(|tag| tag.strip_prefix(CORE_TAG)) == Some("merge") {
            if let Value::Seq(id) = value {
                let sources = self.sequences[id].clone();
                if sources.len() > MAX_MERGE_SEQUENCE {
                    return self.fail("abnormal merge sequence size");
                }
                for source in &sources {
                    self.merge_mappings(mapping, source, overridable)?;
                }
                return Ok(());
            }
            return self.merge_mappings(mapping, &value, overridable);
        }
        if !overridable.contains(&key) && self.mappings[mapping].has(&key) {
            // 0 is falsy in JavaScript, so it keeps the current place.
            let or = |start: usize, now: usize| if start == 0 { now } else { start };
            self.line = or(start.line, self.line);
            self.line_start = or(start.line_start, self.line_start);
            self.position = or(start.position, self.position);
            return self.fail("duplicated mapping key");
        }
        overridable.remove(&key);
        self.mappings[mapping].set(key, value);
        Ok(())
    }

    // Spaces ----------------------------------------------------------------

    fn read_line_break(&mut self) -> LoadResult<()> {
        match self.current() {
            LF => self.position += 1,
            CR => {
                if self.advance() == LF {
                    self.position += 1;
                }
            }
            _ => return self.fail("a line break is expected"),
        }
        self.line += 1;
        self.line_start = self.position;
        self.first_tab_in_line = None;
        Ok(())
    }

    fn skip_separation_space(&mut self, allow_comments: bool) -> LoadResult<usize> {
        let mut line_breaks = 0;
        let mut ch = self.current();
        while ch != 0 {
            while is_white_space(ch) {
                if ch == TAB && self.first_tab_in_line.is_none() {
                    self.first_tab_in_line = Some(self.position);
                }
                ch = self.advance();
            }
            if allow_comments && ch == code('#') {
                while !is_eol(ch) && ch != 0 {
                    ch = self.advance();
                }
            }
            if !is_eol(ch) {
                break;
            }
            self.read_line_break()?;
            ch = self.current();
            line_breaks += 1;
            self.line_indent = 0;
            while ch == SPACE {
                self.line_indent += 1;
                ch = self.advance();
            }
        }
        Ok(line_breaks)
    }

    fn test_document_separator(&self) -> bool {
        let ch = self.current();
        if (ch != code('-') && ch != code('.'))
            || self.at(self.position + 1) != ch
            || self.at(self.position + 2) != ch
        {
            return false;
        }
        let after = self.at(self.position + 3);
        after == 0 || is_ws_or_eol(after)
    }

    // Scalars ---------------------------------------------------------------

    fn capture(
        &self,
        out: &mut Vec<u16>,
        start: usize,
        end: usize,
        check_json: bool,
    ) -> LoadResult<()> {
        if start >= end {
            return Ok(());
        }
        let segment = self.slice(start, end);
        if check_json {
            if segment.iter().any(|&unit| u32::from(unit) != TAB && unit < 0x20) {
                return self.fail("expected valid JSON character");
            }
        } else if has_non_printable(segment) {
            return self.fail("the stream contains non-printable characters");
        }
        out.extend_from_slice(segment);
        Ok(())
    }

    fn finish_scalar(&mut self, text: Vec<u16>) {
        self.kind = Some(Kind::Scalar);
        self.result = Value::Str(text.into());
    }

    fn read_plain_scalar(&mut self, node_indent: i64, in_flow: bool) -> LoadResult<bool> {
        let mut ch = self.current();
        if is_ws_or_eol(ch) || is_flow_indicator(ch) || is(ch, "#&*!|>'\"%@`") {
            return Ok(false);
        }
        let ends_indicator =
            |following: u32| is_ws_or_eol(following) || (in_flow && is_flow_indicator(following));
        if is(ch, "?-") && ends_indicator(self.at(self.position + 1)) {
            return Ok(false);
        }
        let mut out = Vec::new();
        let mut start = self.position;
        let mut end = start;
        // The line the scalar broke off on, while blank text follows.
        let mut pending: Option<usize> = None;
        while ch != 0 {
            if ch == code(':') {
                if ends_indicator(self.at(self.position + 1)) {
                    break;
                }
            } else if ch == code('#') {
                if is_ws_or_eol(self.at(self.position.wrapping_sub(1))) {
                    break;
                }
            } else if (self.position == self.line_start && self.test_document_separator())
                || (in_flow && is_flow_indicator(ch))
            {
                break;
            } else if is_eol(ch) {
                let (line, line_start, line_indent) =
                    (self.line, self.line_start, self.line_indent);
                self.skip_separation_space(false)?;
                if self.line_indent >= node_indent {
                    pending = Some(line);
                    ch = self.current();
                    continue;
                }
                self.position = end;
                self.line = line;
                self.line_start = line_start;
                self.line_indent = line_indent;
                break;
            }
            if let Some(line) = pending.take() {
                self.capture(&mut out, start, end, false)?;
                write_folded_lines(&mut out, self.line - line);
                start = self.position;
                end = start;
            }
            if !is_white_space(ch) {
                end = self.position + 1;
            }
            ch = self.advance();
        }
        self.capture(&mut out, start, end, false)?;
        if out.is_empty() {
            return Ok(false);
        }
        self.finish_scalar(out);
        Ok(true)
    }

    fn read_single_quoted(&mut self) -> LoadResult<bool> {
        if self.current() != code('\'') {
            return Ok(false);
        }
        self.kind = Some(Kind::Scalar);
        let mut out = Vec::new();
        self.position += 1;
        let mut start = self.position;
        let mut end = start;
        loop {
            let ch = self.current();
            if ch == 0 {
                break;
            }
            if ch == code('\'') {
                self.capture(&mut out, start, self.position, true)?;
                if self.advance() != code('\'') {
                    self.finish_scalar(out);
                    return Ok(true);
                }
                start = self.position;
                self.position += 1;
                end = self.position;
            } else if is_eol(ch) {
                self.capture(&mut out, start, end, true)?;
                let breaks = self.skip_separation_space(false)?;
                write_folded_lines(&mut out, breaks);
                start = self.position;
                end = start;
            } else if self.position == self.line_start && self.test_document_separator() {
                return self.fail("unexpected end of the document within a single quoted scalar");
            } else {
                self.position += 1;
                if !is_white_space(ch) {
                    end = self.position;
                }
            }
        }
        self.fail("unexpected end of the stream within a single quoted scalar")
    }

    fn read_double_quoted(&mut self) -> LoadResult<bool> {
        if self.current() != code('"') {
            return Ok(false);
        }
        self.kind = Some(Kind::Scalar);
        let mut out = Vec::new();
        self.position += 1;
        let mut start = self.position;
        let mut end = start;
        loop {
            let mut ch = self.current();
            if ch == 0 {
                break;
            }
            if ch == code('"') {
                self.capture(&mut out, start, self.position, true)?;
                self.position += 1;
                self.finish_scalar(out);
                return Ok(true);
            } else if ch == code('\\') {
                self.capture(&mut out, start, self.position, true)?;
                ch = self.advance();
                let hex = escaped_hex_len(ch);
                if is_eol(ch) {
                    self.skip_separation_space(false)?;
                } else if let Some(unit) = simple_escape(ch) {
                    out.push(unit);
                    self.position += 1;
                } else if hex > 0 {
                    let mut value: i32 = 0;
                    for _ in 0..hex {
                        ch = self.advance();
                        let Some(digit) = char::from_u32(ch).and_then(|c| c.to_digit(16)) else {
                            return self.fail("expected hexadecimal character");
                        };
                        value = value.wrapping_shl(4).wrapping_add(digit as i32);
                    }
                    push_code_point(&mut out, value);
                    self.position += 1;
                } else {
                    return self.fail("unknown escape sequence");
                }
                start = self.position;
                end = start;
            } else if is_eol(ch) {
                self.capture(&mut out, start, end, true)?;
                let breaks = self.skip_separation_space(false)?;
                write_folded_lines(&mut out, breaks);
                start = self.position;
                end = start;
            } else if self.position == self.line_start && self.test_document_separator() {
                return self.fail("unexpected end of the document within a double quoted scalar");
            } else {
                self.position += 1;
                if !is_white_space(ch) {
                    end = self.position;
                }
            }
        }
        self.fail("unexpected end of the stream within a double quoted scalar")
    }

    fn read_block_scalar(&mut self, node_indent: i64) -> LoadResult<bool> {
        let mut ch = self.current();
        let folding = match char::from_u32(ch) {
            Some('|') => false,
            Some('>') => true,
            _ => return Ok(false),
        };
        let mut out: Vec<u16> = Vec::new();
        let mut chomping = Chomping::Clip;
        let mut did_read_content = false;
        let mut detected_indent = false;
        let mut text_indent = node_indent;
        let mut empty_lines = 0;
        let mut at_more_indented = false;
        self.kind = Some(Kind::Scalar);
        while ch != 0 {
            ch = self.advance();
            if is(ch, "+-") {
                if chomping != Chomping::Clip {
                    return self.fail("repeat of a chomping mode identifier");
                }
                chomping = if ch == code('+') { Chomping::Keep } else { Chomping::Strip };
            } else if let Some(digit) = char::from_u32(ch).and_then(|c| c.to_digit(10)) {
                if digit == 0 {
                    return self.fail("bad explicit indentation width of a block scalar; it cannot be less than one");
                }
                if detected_indent {
                    return self.fail("repeat of an indentation width identifier");
                }
                text_indent = node_indent + i64::from(digit) - 1;
                detected_indent = true;
            } else {
                break;
            }
        }
        if is_white_space(ch) {
            while is_white_space(ch) {
                ch = self.advance();
            }
            if ch == code('#') {
                while !is_eol(ch) && ch != 0 {
                    ch = self.advance();
                }
            }
        }
        while ch != 0 {
            self.read_line_break()?;
            self.line_indent = 0;
            ch = self.current();
            while (!detected_indent || self.line_indent < text_indent) && ch == SPACE {
                self.line_indent += 1;
                ch = self.advance();
            }
            if !detected_indent && self.line_indent > text_indent {
                text_indent = self.line_indent;
            }
            if is_eol(ch) {
                empty_lines += 1;
                continue;
            }
            if !detected_indent && text_indent == 0 {
                return self.fail("missing indentation for block scalar");
            }
            let breaks = if did_read_content { 1 + empty_lines } else { empty_lines };
            if self.line_indent < text_indent {
                match chomping {
                    Chomping::Keep => push_breaks(&mut out, breaks),
                    Chomping::Clip if did_read_content => push_breaks(&mut out, 1),
                    _ => {}
                }
                break;
            }
            if !folding {
                push_breaks(&mut out, breaks);
            } else if is_white_space(ch) {
                // More-indented lines are not folded.
                at_more_indented = true;
                push_breaks(&mut out, breaks);
            } else if at_more_indented {
                at_more_indented = false;
                push_breaks(&mut out, empty_lines + 1);
            } else if empty_lines > 0 {
                push_breaks(&mut out, empty_lines);
            } else if did_read_content {
                out.push(SPACE as u16);
            }
            did_read_content = true;
            detected_indent = true;
            empty_lines = 0;
            let start = self.position;
            while !is_eol(ch) && ch != 0 {
                ch = self.advance();
            }
            self.capture(&mut out, start, self.position, false)?;
        }
        self.finish_scalar(out);
        Ok(true)
    }

    // Collections -----------------------------------------------------------

    fn read_flow_collection(&mut self, node_indent: i64) -> LoadResult<bool> {
        let (terminator, is_mapping) = match char::from_u32(self.current()) {
            Some('[') => (code(']'), false),
            Some('{') => (code('}'), true),
            _ => return Ok(false),
        };
        let tag = self.tag.clone();
        let anchor = self.anchor.clone();
        let id = if is_mapping { self.new_mapping() } else { self.new_sequence() };
        let collection = if is_mapping { Value::Map(id) } else { Value::Seq(id) };
        self.store_anchor(collection.clone());
        let mut overridable = HashSet::new();
        let mut read_next = true;
        let mut ch = self.advance();
        while ch != 0 {
            self.skip_separation_space(true)?;
            ch = self.current();
            if ch == terminator {
                self.position += 1;
                self.tag = tag;
                self.anchor = anchor;
                self.kind = Some(if is_mapping { Kind::Mapping } else { Kind::Sequence });
                self.result = collection;
                return Ok(true);
            }
            if !read_next {
                return self.fail("missed comma between flow collection entries");
            }
            if ch == code(',') {
                return self.fail("expected the node content, but found ','");
            }
            let mut is_pair = false;
            if ch == code('?') && is_ws_or_eol(self.at(self.position + 1)) {
                is_pair = true;
                self.position += 1;
                self.skip_separation_space(true)?;
            }
            let is_explicit_pair = is_pair;
            let start =
                KeyStart { line: self.line, line_start: self.line_start, position: self.position };
            self.compose_node(node_indent, Context::FlowIn, false, true)?;
            let key_tag = self.tag.clone();
            let key = self.result.clone();
            let mut value = Value::Null;
            self.skip_separation_space(true)?;
            ch = self.current();
            if (is_explicit_pair || self.line == start.line) && ch == code(':') {
                is_pair = true;
                self.position += 1;
                self.skip_separation_space(true)?;
                self.compose_node(node_indent, Context::FlowIn, false, true)?;
                value = self.result.clone();
            }
            if is_mapping {
                self.store_pair(id, &mut overridable, key_tag.as_deref(), &key, value, start)?;
            } else if is_pair {
                let pair = self.new_mapping();
                self.store_pair(pair, &mut overridable, key_tag.as_deref(), &key, value, start)?;
                self.sequences[id].push(Value::Map(pair));
            } else {
                self.sequences[id].push(key);
            }
            self.skip_separation_space(true)?;
            ch = self.current();
            read_next = ch == code(',');
            if read_next {
                ch = self.advance();
            }
        }
        self.fail("unexpected end of the stream within a flow collection")
    }

    fn tab_indentation<T>(&mut self, tab: usize) -> LoadResult<T> {
        self.position = tab;
        self.fail("tab characters must not be used in indentation")
    }

    fn read_block_sequence(&mut self, node_indent: i64) -> LoadResult<bool> {
        // A tab leads this token, so it cannot start a block collection.
        if self.first_tab_in_line.is_some() {
            return Ok(false);
        }
        let tag = self.tag.clone();
        let anchor = self.anchor.clone();
        let mut id = None;
        if anchor.is_some() {
            let created = self.new_sequence();
            id = Some(created);
            self.store_anchor(Value::Seq(created));
        }
        let mut detected = false;
        let mut ch = self.current();
        while ch != 0 {
            if let Some(tab) = self.first_tab_in_line {
                return self.tab_indentation(tab);
            }
            if ch != code('-') || !is_ws_or_eol(self.at(self.position + 1)) {
                break;
            }
            detected = true;
            let id = *id.get_or_insert_with(|| {
                self.sequences.push(Vec::new());
                self.sequences.len() - 1
            });
            self.position += 1;
            if self.skip_separation_space(true)? > 0 && self.line_indent <= node_indent {
                self.sequences[id].push(Value::Null);
                ch = self.current();
                continue;
            }
            let line = self.line;
            self.compose_node(node_indent, Context::BlockIn, false, true)?;
            let item = self.result.clone();
            self.sequences[id].push(item);
            self.skip_separation_space(true)?;
            ch = self.current();
            if (self.line == line || self.line_indent > node_indent) && ch != 0 {
                return self.fail("bad indentation of a sequence entry");
            }
            if self.line_indent < node_indent {
                break;
            }
        }
        if let (true, Some(id)) = (detected, id) {
            self.tag = tag;
            self.anchor = anchor;
            self.kind = Some(Kind::Sequence);
            self.result = Value::Seq(id);
        }
        Ok(detected)
    }

    fn read_block_mapping(&mut self, node_indent: i64, flow_indent: i64) -> LoadResult<bool> {
        // A tab leads this token, so it cannot start a block collection.
        if self.first_tab_in_line.is_some() {
            return Ok(false);
        }
        let tag = self.tag.clone();
        let anchor = self.anchor.clone();
        let id = self.new_mapping();
        self.store_anchor(Value::Map(id));
        let mut overridable = HashSet::new();
        let mut key_tag: Option<String> = None;
        let mut key = Value::Null;
        let mut value = Value::Null;
        let mut start = KeyStart::default();
        let mut at_explicit_key = false;
        let mut detected = false;
        let mut ch = self.current();
        while ch != 0 {
            if let (false, Some(tab)) = (at_explicit_key, self.first_tab_in_line) {
                return self.tab_indentation(tab);
            }
            let following = self.at(self.position + 1);
            let line = self.line;
            let allow_compact;
            if is(ch, "?:") && is_ws_or_eol(following) {
                // Explicit notation: "? key" then ": value".
                if ch == code('?') {
                    if at_explicit_key {
                        self.store_pair(
                            id,
                            &mut overridable,
                            key_tag.as_deref(),
                            &key,
                            Value::Null,
                            start,
                        )?;
                        key_tag = None;
                        key = Value::Null;
                        value = Value::Null;
                    }
                    detected = true;
                    at_explicit_key = true;
                } else if at_explicit_key {
                    at_explicit_key = false;
                } else {
                    return self.fail("incomplete explicit mapping pair; a key node is missed; or followed by a non-tabulated empty line");
                }
                allow_compact = true;
                self.position += 1;
            } else {
                // Implicit notation: a flow-style key, then ":".
                start = KeyStart {
                    line: self.line,
                    line_start: self.line_start,
                    position: self.position,
                };
                if !self.compose_node(flow_indent, Context::FlowOut, false, true)? {
                    break;
                }
                if self.line == line {
                    ch = self.current();
                    while is_white_space(ch) {
                        ch = self.advance();
                    }
                    if ch == code(':') {
                        if !is_ws_or_eol(self.advance()) {
                            return self.fail("a whitespace character is expected after the key-value separator within a block mapping");
                        }
                        if at_explicit_key {
                            self.store_pair(
                                id,
                                &mut overridable,
                                key_tag.as_deref(),
                                &key,
                                Value::Null,
                                start,
                            )?;
                            value = Value::Null;
                        }
                        detected = true;
                        at_explicit_key = false;
                        allow_compact = false;
                        key_tag = self.tag.clone();
                        key = self.result.clone();
                    } else if detected {
                        return self
                            .fail("can not read an implicit mapping pair; a colon is missed");
                    } else {
                        // Keep what `compose_node` read.
                        self.tag = tag;
                        self.anchor = anchor;
                        return Ok(true);
                    }
                } else if detected {
                    return self.fail("can not read a block mapping entry; a multiline key may not be an implicit key");
                } else {
                    self.tag = tag;
                    self.anchor = anchor;
                    return Ok(true);
                }
            }
            if self.line == line || self.line_indent > node_indent {
                if at_explicit_key {
                    start = KeyStart {
                        line: self.line,
                        line_start: self.line_start,
                        position: self.position,
                    };
                }
                if self.compose_node(node_indent, Context::BlockOut, true, allow_compact)? {
                    if at_explicit_key {
                        key = self.result.clone();
                    } else {
                        value = self.result.clone();
                    }
                }
                if !at_explicit_key {
                    let value = std::mem::replace(&mut value, Value::Null);
                    self.store_pair(id, &mut overridable, key_tag.as_deref(), &key, value, start)?;
                    key_tag = None;
                    key = Value::Null;
                }
                self.skip_separation_space(true)?;
            }
            ch = self.current();
            if (self.line == line || self.line_indent > node_indent) && ch != 0 {
                return self.fail("bad indentation of a mapping entry");
            }
            if self.line_indent < node_indent {
                break;
            }
        }
        // The last entry may be a lone explicit key.
        if at_explicit_key {
            self.store_pair(id, &mut overridable, key_tag.as_deref(), &key, Value::Null, start)?;
        }
        if detected {
            self.tag = tag;
            self.anchor = anchor;
            self.kind = Some(Kind::Mapping);
            self.result = Value::Map(id);
        }
        Ok(detected)
    }

    // Properties ------------------------------------------------------------

    fn read_tag_property(&mut self) -> LoadResult<bool> {
        let bang = code('!');
        if self.current() != bang {
            return Ok(false);
        }
        if self.tag.is_some() {
            return self.fail("duplication of a tag property");
        }
        let mut handle = units("!");
        let mut is_named = false;
        let mut ch = self.advance();
        let is_verbatim = ch == code('<');
        if is_verbatim {
            self.position += 1;
        } else if ch == bang {
            is_named = true;
            handle = units("!!");
            ch = self.advance();
        }
        let mut start = self.position;
        let name: Vec<u16>;
        if is_verbatim {
            // At least one character, even ">".
            loop {
                ch = self.advance();
                if ch == 0 || ch == code('>') || ch == OUTSIDE {
                    break;
                }
            }
            // The text without its closing 0.
            if self.position + 1 >= self.input.len() {
                return self.fail("unexpected end of the stream within a verbatim tag");
            }
            name = self.slice(start, self.position).to_vec();
            self.position += 1;
        } else {
            while ch != 0 && !is_ws_or_eol(ch) {
                if ch == bang {
                    if is_named {
                        return self.fail("tag suffix cannot contain exclamation marks");
                    }
                    handle = self.slice(start - 1, self.position + 1).into();
                    if !is_tag_handle(&handle) {
                        return self.fail("named tag handle cannot contain such characters");
                    }
                    is_named = true;
                    start = self.position + 1;
                }
                ch = self.advance();
            }
            name = self.slice(start, self.position).to_vec();
            if name.iter().any(|&unit| is_flow_indicator(unit.into())) {
                return self.fail("tag suffix cannot contain flow indicator characters");
            }
        }
        if !name.is_empty() && !is_tag_uri(&name) {
            return self.fail(format!("tag name cannot contain such characters: {}", text(&name)));
        }
        let Some(name) = decode_uri_component(&name) else {
            return self.fail(format!("tag name is malformed: {}", text(&name)));
        };
        let handle = text(&handle);
        self.tag = Some(if is_verbatim {
            name
        } else if let Some(prefix) = self.tag_map.get(&handle) {
            format!("{prefix}{name}")
        } else if handle == "!" {
            format!("!{name}")
        } else if handle == "!!" {
            format!("{CORE_TAG}{name}")
        } else {
            return self.fail(format!("undeclared tag handle \"{handle}\""));
        });
        Ok(true)
    }

    /// The name after `&` or `*`.
    fn read_anchor_name(&mut self, missing: &str) -> LoadResult<Text> {
        let mut ch = self.advance();
        let start = self.position;
        while ch != 0 && !is_ws_or_eol(ch) && !is_flow_indicator(ch) {
            ch = self.advance();
        }
        if self.position == start {
            return self.fail(missing);
        }
        Ok(self.slice(start, self.position).into())
    }

    fn read_anchor_property(&mut self) -> LoadResult<bool> {
        if self.current() != code('&') {
            return Ok(false);
        }
        if self.anchor.is_some() {
            return self.fail("duplication of an anchor property");
        }
        let missing = "name of an anchor node must contain at least one character";
        self.anchor = Some(self.read_anchor_name(missing)?);
        Ok(true)
    }

    fn read_alias(&mut self) -> LoadResult<bool> {
        if self.current() != code('*') {
            return Ok(false);
        }
        let missing = "name of an alias node must contain at least one character";
        let name = self.read_anchor_name(missing)?;
        let Some(value) = self.anchors.get(&name).cloned() else {
            return self.fail(format!("unidentified alias \"{}\"", text(&name)));
        };
        self.result = value;
        self.skip_separation_space(true)?;
        Ok(true)
    }

    // Nodes -----------------------------------------------------------------

    fn try_block_mapping_from_property(
        &mut self,
        property_start: Snapshot,
        node_indent: i64,
        flow_indent: i64,
    ) -> LoadResult<bool> {
        let fallback = self.snapshot();
        self.transactions.push(HashMap::new());
        self.restore(property_start);
        // The leading properties belong to the first key, not to this node.
        self.tag = None;
        self.anchor = None;
        self.kind = None;
        self.result = Value::Null;
        if self.read_block_mapping(node_indent, flow_indent)? && self.kind == Some(Kind::Mapping) {
            self.commit_anchors();
            return Ok(true);
        }
        self.rollback_anchors();
        self.restore(fallback);
        Ok(false)
    }

    fn compose_node(
        &mut self,
        parent_indent: i64,
        context: Context,
        allow_to_seek: bool,
        allow_compact: bool,
    ) -> LoadResult<bool> {
        if self.depth >= MAX_DEPTH {
            return self.fail(format!("nesting exceeded maxDepth ({MAX_DEPTH})"));
        }
        self.depth += 1;
        self.tag = None;
        self.anchor = None;
        self.kind = None;
        self.result = Value::Null;

        let allow_block_styles = matches!(context, Context::BlockOut | Context::BlockIn);
        let mut allow_block_collections = allow_block_styles;
        let mut at_new_line = false;
        // Whether this node is indented more than (1), as (0) or less than
        // (-1) its parent.
        let mut indent_status = 1;
        let mut has_content = false;
        let mut property_start: Option<Snapshot> = None;

        if allow_to_seek && self.skip_separation_space(true)? > 0 {
            at_new_line = true;
            indent_status = (self.line_indent - parent_indent).signum();
        }

        if indent_status == 1 {
            loop {
                let ch = self.current();
                // A second property after a line break may start the first key
                // of a nested mapping: `!!map\n  !!str key: value`.
                if at_new_line
                    && ((ch == code('!') && self.tag.is_some())
                        || (ch == code('&') && self.anchor.is_some()))
                {
                    break;
                }
                if !is(ch, "!&") {
                    break;
                }
                let before = self.snapshot();
                if !self.read_tag_property()? && !self.read_anchor_property()? {
                    break;
                }
                property_start.get_or_insert(before);
                if self.skip_separation_space(true)? > 0 {
                    at_new_line = true;
                    allow_block_collections = allow_block_styles;
                    indent_status = (self.line_indent - parent_indent).signum();
                } else {
                    allow_block_collections = false;
                }
            }
        }

        if allow_block_collections {
            allow_block_collections = at_new_line || allow_compact;
        }

        if indent_status == 1 || context == Context::BlockOut {
            let flow_indent = match context {
                Context::FlowIn | Context::FlowOut => parent_indent,
                Context::BlockIn | Context::BlockOut => parent_indent + 1,
            };
            let block_indent = self.position as i64 - self.line_start as i64;
            if indent_status == 1 {
                has_content = (allow_block_collections
                    && (self.read_block_sequence(block_indent)?
                        || self.read_block_mapping(block_indent, flow_indent)?))
                    || self.read_flow_collection(flow_indent)?
                    || self.read_scalar_node(
                        context,
                        flow_indent,
                        allow_block_styles,
                        property_start.filter(|_| allow_block_styles && !allow_block_collections),
                    )?;
            } else if indent_status == 0 {
                // A block sequence may be as indented as its parent.
                has_content = allow_block_collections && self.read_block_sequence(block_indent)?;
            }
        }

        self.resolve_node()?;
        self.depth -= 1;
        Ok(self.tag.is_some() || self.anchor.is_some() || has_content)
    }

    fn read_scalar_node(
        &mut self,
        context: Context,
        flow_indent: i64,
        allow_block_scalars: bool,
        property_start: Option<Snapshot>,
    ) -> LoadResult<bool> {
        let mut has_content = false;
        let from_property = match property_start {
            Some(start) if !is(self.current(), "|>") => {
                let indent = start.position as i64 - start.line_start as i64;
                self.try_block_mapping_from_property(start, indent, flow_indent)?
            }
            _ => false,
        };
        if from_property
            || (allow_block_scalars && self.read_block_scalar(flow_indent)?)
            || self.read_single_quoted()?
            || self.read_double_quoted()?
        {
            has_content = true;
        } else if self.read_alias()? {
            has_content = true;
            if self.tag.is_some() || self.anchor.is_some() {
                return self.fail("alias node should not have any properties");
            }
        } else if self.read_plain_scalar(flow_indent, context == Context::FlowIn)? {
            has_content = true;
            self.tag.get_or_insert_with(|| "?".to_owned());
        }
        if self.anchor.is_some() {
            self.store_anchor(self.result.clone());
        }
        Ok(has_content)
    }

    fn resolve_node(&mut self) -> LoadResult<()> {
        let has_result = !matches!(self.result, Value::Null);
        match self.tag.as_deref() {
            None => {
                if self.anchor.is_some() {
                    self.store_anchor(self.result.clone());
                }
            }
            Some("!") => {}
            Some("?") => {
                if has_result && self.kind != Some(Kind::Scalar) {
                    return self.fail(format!(
                        "unacceptable node kind for !<?> tag; it should be \"scalar\", not \"{}\"",
                        Kind::name(self.kind)
                    ));
                }
                let Some((name, value)) = implicit(&self.result) else { return Ok(()) };
                self.tag = Some(format!("{CORE_TAG}{name}"));
                self.result = value;
                if self.anchor.is_some() {
                    self.store_anchor(self.result.clone());
                }
            }
            Some(tag) => {
                let tag = tag.to_owned();
                let name = tag.strip_prefix(CORE_TAG).unwrap_or_default();
                let expected = match name {
                    "str" | "null" | "bool" | "int" | "float" | "timestamp" | "merge"
                    | "binary" => Kind::Scalar,
                    "seq" | "omap" | "pairs" => Kind::Sequence,
                    "map" | "set" => Kind::Mapping,
                    _ => return self.fail(format!("unknown tag !<{tag}>")),
                };
                if self.kind.is_none() && has_result {
                    // An alias read as this node's content has no kind.
                    return self.fail(format!(
                        "unacceptable node kind for !<{tag}> tag; it should be \"{}\", not \"null\"",
                        Kind::name(Some(expected))
                    ));
                }
                if self.kind.is_some_and(|kind| kind != expected) {
                    return self.fail(format!("unknown tag !<{tag}>"));
                }
                let Some(value) = self.construct(name) else {
                    return self.fail(format!("cannot resolve a node with !<{tag}> explicit tag"));
                };
                self.result = value;
                if self.anchor.is_some() {
                    self.store_anchor(self.result.clone());
                }
            }
        }
        Ok(())
    }

    /// The value an explicit tag makes of what was read; `None` when it does
    /// not fit. Nothing read (`Null`) is an empty text or collection.
    fn construct(&mut self, name: &str) -> Option<Value> {
        let result = self.result.clone();
        match (name, &result) {
            ("str", Value::Null) => Some(Value::Str(units(""))),
            ("seq" | "omap" | "pairs", Value::Null) => Some(Value::Seq(self.new_sequence())),
            ("map" | "set", Value::Null) => Some(Value::Map(self.new_mapping())),
            ("null" | "merge", Value::Null) => Some(Value::Null),
            ("str" | "seq" | "map", _) => Some(result),
            ("binary", Value::Str(units)) => {
                resolve_binary(units).map(|bytes| Value::Binary(bytes.into()))
            }
            ("set", Value::Map(id)) => self.mappings[*id]
                .entries
                .iter()
                .all(|(_, value)| matches!(value, Value::Null))
                .then_some(result),
            ("omap" | "pairs", Value::Seq(id)) => {
                let mut pairs = Vec::new();
                for item in &self.sequences[*id] {
                    let Value::Map(pair) = item else { return None };
                    let [entry] = self.mappings[*pair].entries.as_slice() else { return None };
                    pairs.push(entry.clone());
                }
                if name == "omap" {
                    let mut seen = HashSet::new();
                    return pairs.iter().all(|(key, _)| seen.insert(key)).then_some(result);
                }
                let mut items = Vec::with_capacity(pairs.len());
                for (key, value) in pairs {
                    let pair = self.new_sequence();
                    self.sequences[pair] = vec![Value::Str(key), value];
                    items.push(Value::Seq(pair));
                }
                let list = self.new_sequence();
                self.sequences[list] = items;
                Some(Value::Seq(list))
            }
            (_, Value::Str(units)) => scalar(name, &String::from_utf16(units).ok()?),
            _ => None,
        }
    }

    // Documents -------------------------------------------------------------

    fn read_document(&mut self) -> LoadResult<Value> {
        let mut has_directives = false;
        self.has_version = false;
        self.tag_map.clear();
        self.anchors.clear();
        while self.current() != 0 {
            self.skip_separation_space(true)?;
            if self.line_indent > 0 || self.current() != code('%') {
                break;
            }
            has_directives = true;
            self.read_directive()?;
        }
        self.skip_separation_space(true)?;
        let dash = code('-');
        if self.line_indent == 0 && (0..3).all(|ahead| self.at(self.position + ahead) == dash) {
            self.position += 3;
            self.skip_separation_space(true)?;
        } else if has_directives {
            return self.fail("directives end mark is expected");
        }
        self.compose_node(self.line_indent - 1, Context::BlockOut, false, true)?;
        self.skip_separation_space(true)?;
        let root = self.result.clone();
        if self.position == self.line_start && self.test_document_separator() {
            if self.current() == code('.') {
                self.position += 3;
                self.skip_separation_space(true)?;
            }
            return Ok(root);
        }
        // The text without its closing 0 and last line break.
        if self.position + 2 < self.input.len() {
            return self.fail("end of the stream or a document separator is expected");
        }
        Ok(root)
    }

    fn read_directive(&mut self) -> LoadResult<()> {
        let mut ch = self.advance();
        let mut start = self.position;
        while ch != 0 && !is_ws_or_eol(ch) {
            ch = self.advance();
        }
        let name = text(self.slice(start, self.position));
        if name.is_empty() {
            return self.fail("directive name must not be less than one character in length");
        }
        let mut args: Vec<Vec<u16>> = Vec::new();
        while ch != 0 {
            while is_white_space(ch) {
                ch = self.advance();
            }
            if ch == code('#') {
                while ch != 0 && !is_eol(ch) {
                    ch = self.advance();
                }
                break;
            }
            if is_eol(ch) {
                break;
            }
            start = self.position;
            while ch != 0 && !is_ws_or_eol(ch) {
                ch = self.advance();
            }
            args.push(self.slice(start, self.position).to_vec());
        }
        if ch != 0 {
            self.read_line_break()?;
        }
        match name.as_str() {
            "YAML" => self.yaml_directive(&args),
            "TAG" => self.tag_directive(&args),
            _ => Ok(()),
        }
    }

    fn yaml_directive(&mut self, args: &[Vec<u16>]) -> LoadResult<()> {
        if self.has_version {
            return self.fail("duplication of %YAML directive");
        }
        let [version] = args else {
            return self.fail("YAML directive accepts exactly one argument");
        };
        let version = text(version);
        let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
        let Some((major, _)) =
            version.split_once('.').filter(|(major, minor)| digits(major) && digits(minor))
        else {
            return self.fail("ill-formed argument of the YAML directive");
        };
        if major.trim_start_matches('0') != "1" {
            return self.fail("unacceptable YAML version of the document");
        }
        self.has_version = true;
        Ok(())
    }

    fn tag_directive(&mut self, args: &[Vec<u16>]) -> LoadResult<()> {
        let [handle, prefix] = args else {
            return self.fail("TAG directive accepts exactly two arguments");
        };
        if !is_tag_handle(handle) {
            return self.fail("ill-formed tag handle (first argument) of the TAG directive");
        }
        let handle = text(handle);
        if self.tag_map.contains_key(&handle) {
            return self.fail(format!(
                "there is a previously declared suffix for \"{handle}\" tag handle"
            ));
        }
        if !is_tag_uri(prefix) {
            return self.fail("ill-formed tag prefix (second argument) of the TAG directive");
        }
        let Some(prefix) = decode_uri_component(prefix) else {
            return self.fail(format!("tag prefix is malformed: {}", text(prefix)));
        };
        self.tag_map.insert(handle, prefix);
        Ok(())
    }
}

fn push_breaks(out: &mut Vec<u16>, count: usize) {
    out.extend(std::iter::repeat_n(LF as u16, count));
}

fn write_folded_lines(out: &mut Vec<u16>, count: usize) {
    if count == 1 {
        out.push(SPACE as u16);
    } else {
        push_breaks(out, count.saturating_sub(1));
    }
}

/// A scalar type's value for a text it accepts.
fn scalar(name: &str, text: &str) -> Option<Value> {
    match name {
        "null" => resolve_null(text).then_some(Value::Null),
        "bool" => resolve_bool(text).map(Value::Bool),
        "int" => resolve_int(text).map(Value::Num),
        "float" => resolve_float(text).map(Value::Num),
        "timestamp" => resolve_timestamp(text).map(Value::Date),
        "merge" => (text == "<<").then(|| Value::Str(units(text))),
        _ => None,
    }
}

/// The type a plain scalar has by its spelling, and its value.
fn implicit(result: &Value) -> Option<(&'static str, Value)> {
    let units = match result {
        Value::Null => return Some(("null", Value::Null)),
        Value::Str(units) => units,
        // Read and typed already, as `!<?>` on the line above allows.
        _ => return None,
    };
    let text = String::from_utf16(units).ok()?;
    ["null", "bool", "int", "float", "timestamp", "merge"]
        .into_iter()
        .find_map(|name| scalar(name, &text).map(|value| (name, value)))
}
