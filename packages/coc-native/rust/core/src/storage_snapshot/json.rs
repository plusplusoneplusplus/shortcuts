//! A JSON value with the semantics `JSON.parse` / `JSON.stringify` have in V8.
//!
//! Strings and keys are UTF-16 code units, so a lone surrogate escape
//! (`"\ud83d"`, which `JSON.stringify` writes for a cut emoji) survives a
//! read-modify-write. Objects keep JavaScript's own-property order: array
//! index keys first, ascending, then the rest in insertion order; a duplicate
//! key keeps its first position and takes the last value. Every number is an
//! `f64`. The parser accepts exactly the JSON grammar; where it fails the
//! caller asks `JSON.parse` for V8's message, so only acceptance must match.

use crate::transcripts::json::write_js_number;

/// Nesting deeper than this is refused, so a hostile file cannot overflow the
/// native stack (V8's own `JSON.parse` has no fixed limit).
pub const MAX_DEPTH: usize = 1000;

#[derive(Clone, Debug, PartialEq)]
pub enum JsJson {
    Null,
    Bool(bool),
    Num(f64),
    Str(Vec<u16>),
    Arr(Vec<JsJson>),
    Obj(Vec<(Vec<u16>, JsJson)>),
}

/// Why a text did not parse.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParseError {
    /// `JSON.parse` throws a `SyntaxError` for this text.
    Syntax,
    /// Valid JSON nested deeper than [`MAX_DEPTH`].
    TooDeep,
}

pub fn utf16(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

impl JsJson {
    /// `JSON.parse(text)`.
    pub fn parse(text: &str) -> Result<JsJson, ParseError> {
        let mut parser = Parser { bytes: text.as_bytes(), text, pos: 0 };
        parser.skip_ws();
        let value = parser.value(0)?;
        parser.skip_ws();
        if parser.pos != parser.bytes.len() {
            return Err(ParseError::Syntax);
        }
        Ok(value)
    }

    pub fn string(text: &str) -> JsJson {
        JsJson::Str(utf16(text))
    }

    /// `value[key]` for an object (`undefined` for anything else).
    pub fn get(&self, key: &str) -> Option<&JsJson> {
        match self {
            JsJson::Obj(entries) => entries
                .iter()
                .find(|(k, _)| k.iter().copied().eq(key.encode_utf16()))
                .map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[JsJson]> {
        match self {
            JsJson::Arr(items) => Some(items),
            _ => None,
        }
    }

    /// The UTF-16 code units of a string value.
    pub fn as_units(&self) -> Option<&[u16]> {
        match self {
            JsJson::Str(units) => Some(units),
            _ => None,
        }
    }

    /// `obj[key] = value` on an object, as an assignment or a spread writes
    /// it: an existing key keeps its place, a new one goes in JavaScript's
    /// own-property order. Anything but an object is left alone.
    pub fn assign(&mut self, key: &[u16], value: JsJson) {
        if let JsJson::Obj(entries) = self {
            insert(entries, key.to_vec(), value);
            *entries = js_order(std::mem::take(entries));
        }
    }

    /// `typeof value === 'object' && value !== null` (arrays included).
    pub fn is_js_object(&self) -> bool {
        matches!(self, JsJson::Arr(_) | JsJson::Obj(_))
    }

    /// JavaScript truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            JsJson::Null => false,
            JsJson::Bool(b) => *b,
            JsJson::Num(n) => *n != 0.0 && !n.is_nan(),
            JsJson::Str(s) => !s.is_empty(),
            JsJson::Arr(_) | JsJson::Obj(_) => true,
        }
    }

    /// `String(value)`, as a template literal writes it.
    pub fn to_js_string(&self) -> String {
        match self {
            JsJson::Null => "null".to_owned(),
            JsJson::Bool(b) => b.to_string(),
            JsJson::Num(n) => number_to_string(*n),
            JsJson::Str(s) => String::from_utf16_lossy(s),
            JsJson::Arr(items) => items
                .iter()
                .map(|item| match item {
                    JsJson::Null => String::new(),
                    other => other.to_js_string(),
                })
                .collect::<Vec<_>>()
                .join(","),
            JsJson::Obj(_) => "[object Object]".to_owned(),
        }
    }

    /// `JSON.stringify(value)`.
    pub fn stringify(&self) -> String {
        let mut out = String::new();
        self.write(&mut out, None, 0);
        out
    }

    /// `JSON.stringify(value, null, 2)`.
    pub fn stringify_pretty(&self) -> String {
        let mut out = String::new();
        self.write(&mut out, Some(2), 0);
        out
    }

    fn write(&self, out: &mut String, indent: Option<usize>, level: usize) {
        let newline = |out: &mut String, level: usize| {
            if let Some(width) = indent {
                out.push('\n');
                out.extend(std::iter::repeat_n(' ', width * level));
            }
        };
        match self {
            JsJson::Null => out.push_str("null"),
            JsJson::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            JsJson::Num(n) => write_js_number(out, *n),
            JsJson::Str(s) => write_units(out, s),
            JsJson::Arr(items) if items.is_empty() => out.push_str("[]"),
            JsJson::Obj(entries) if entries.is_empty() => out.push_str("{}"),
            JsJson::Arr(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    newline(out, level + 1);
                    item.write(out, indent, level + 1);
                }
                newline(out, level);
                out.push(']');
            }
            JsJson::Obj(entries) => {
                out.push('{');
                for (index, (key, value)) in entries.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    newline(out, level + 1);
                    write_units(out, key);
                    out.push(':');
                    if indent.is_some() {
                        out.push(' ');
                    }
                    value.write(out, indent, level + 1);
                }
                newline(out, level);
                out.push('}');
            }
        }
    }
}

/// An object built key by key, in the order a JavaScript literal assigns them.
#[derive(Default)]
pub struct ObjectBuilder(Vec<(Vec<u16>, JsJson)>);

impl ObjectBuilder {
    pub fn new() -> Self {
        ObjectBuilder(Vec::new())
    }

    /// `obj[key] = value`; `None` leaves the key out (`undefined`).
    pub fn set(mut self, key: &str, value: Option<JsJson>) -> Self {
        if let Some(value) = value {
            insert(&mut self.0, utf16(key), value);
        }
        self
    }

    pub fn build(self) -> JsJson {
        JsJson::Obj(js_order(self.0))
    }
}

fn insert(entries: &mut Vec<(Vec<u16>, JsJson)>, key: Vec<u16>, value: JsJson) {
    match entries.iter_mut().find(|(k, _)| *k == key) {
        Some(entry) => entry.1 = value,
        None => entries.push((key, value)),
    }
}

/// A canonical array index key (`0` .. `2^32 - 2`).
fn array_index(key: &[u16]) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key[0] == u16::from(b'0')) {
        return None;
    }
    if !key.iter().all(|u| (u16::from(b'0')..=u16::from(b'9')).contains(u)) {
        return None;
    }
    let digits: String = key.iter().map(|u| char::from(*u as u8)).collect();
    digits.parse::<u64>().ok().filter(|n| *n < u64::from(u32::MAX)).map(|n| n as u32)
}

fn js_order(entries: Vec<(Vec<u16>, JsJson)>) -> Vec<(Vec<u16>, JsJson)> {
    if !entries.iter().any(|(k, _)| array_index(k).is_some()) {
        return entries;
    }
    let (mut indexes, others): (Vec<_>, Vec<_>) =
        entries.into_iter().partition(|(k, _)| array_index(k).is_some());
    indexes.sort_by_key(|(k, _)| array_index(k));
    indexes.extend(others);
    indexes
}

/// `Number.prototype.toString()`, `NaN` and the infinities included.
pub fn number_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_owned();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_owned();
    }
    let mut out = String::new();
    write_js_number(&mut out, n);
    out
}

/// `JSON.stringify` of a string of UTF-16 code units (well-formed: a lone
/// surrogate becomes `\udXXX`).
pub fn write_units(out: &mut String, units: &[u16]) {
    out.push('"');
    for item in char::decode_utf16(units.iter().copied()) {
        match item {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            Ok(c) => out.push(c),
            Err(lone) => out.push_str(&format!("\\u{:04x}", lone.unpaired_surrogate())),
        }
    }
    out.push('"');
}

struct Parser<'a> {
    bytes: &'a [u8],
    text: &'a str,
    pos: usize,
}

impl Parser<'_> {
    fn skip_ws(&mut self) {
        while matches!(self.bytes.get(self.pos), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn eat(&mut self, byte: u8) -> bool {
        if self.bytes.get(self.pos) == Some(&byte) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn literal(&mut self, word: &str, value: JsJson) -> Result<JsJson, ParseError> {
        if self.bytes[self.pos..].starts_with(word.as_bytes()) {
            self.pos += word.len();
            Ok(value)
        } else {
            Err(ParseError::Syntax)
        }
    }

    fn value(&mut self, depth: usize) -> Result<JsJson, ParseError> {
        match self.bytes.get(self.pos) {
            Some(b'{') => self.object(depth + 1),
            Some(b'[') => self.array(depth + 1),
            Some(b'"') => self.string().map(JsJson::Str),
            Some(b't') => self.literal("true", JsJson::Bool(true)),
            Some(b'f') => self.literal("false", JsJson::Bool(false)),
            Some(b'n') => self.literal("null", JsJson::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => Err(ParseError::Syntax),
        }
    }

    fn object(&mut self, depth: usize) -> Result<JsJson, ParseError> {
        if depth > MAX_DEPTH {
            return Err(ParseError::TooDeep);
        }
        self.pos += 1;
        let mut entries = Vec::new();
        self.skip_ws();
        if self.eat(b'}') {
            return Ok(JsJson::Obj(entries));
        }
        loop {
            self.skip_ws();
            if self.bytes.get(self.pos) != Some(&b'"') {
                return Err(ParseError::Syntax);
            }
            let key = self.string()?;
            self.skip_ws();
            if !self.eat(b':') {
                return Err(ParseError::Syntax);
            }
            self.skip_ws();
            let value = self.value(depth)?;
            insert(&mut entries, key, value);
            self.skip_ws();
            if self.eat(b',') {
                continue;
            }
            if self.eat(b'}') {
                return Ok(JsJson::Obj(js_order(entries)));
            }
            return Err(ParseError::Syntax);
        }
    }

    fn array(&mut self, depth: usize) -> Result<JsJson, ParseError> {
        if depth > MAX_DEPTH {
            return Err(ParseError::TooDeep);
        }
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_ws();
        if self.eat(b']') {
            return Ok(JsJson::Arr(items));
        }
        loop {
            self.skip_ws();
            items.push(self.value(depth)?);
            self.skip_ws();
            if self.eat(b',') {
                continue;
            }
            if self.eat(b']') {
                return Ok(JsJson::Arr(items));
            }
            return Err(ParseError::Syntax);
        }
    }

    fn string(&mut self) -> Result<Vec<u16>, ParseError> {
        self.pos += 1;
        let mut units = Vec::new();
        loop {
            let start = self.pos;
            while let Some(&b) = self.bytes.get(self.pos) {
                if b == b'"' || b == b'\\' || b < 0x20 {
                    break;
                }
                self.pos += 1;
            }
            units.extend(self.text[start..self.pos].encode_utf16());
            match self.bytes.get(self.pos) {
                Some(b'"') => {
                    self.pos += 1;
                    return Ok(units);
                }
                Some(b'\\') => {
                    self.pos += 1;
                    let unit = match self.bytes.get(self.pos) {
                        Some(b'"') => 0x22,
                        Some(b'\\') => 0x5c,
                        Some(b'/') => 0x2f,
                        Some(b'b') => 0x08,
                        Some(b'f') => 0x0c,
                        Some(b'n') => 0x0a,
                        Some(b'r') => 0x0d,
                        Some(b't') => 0x09,
                        Some(b'u') => {
                            let hex = self
                                .bytes
                                .get(self.pos + 1..self.pos + 5)
                                .ok_or(ParseError::Syntax)?;
                            if !hex.iter().all(u8::is_ascii_hexdigit) {
                                return Err(ParseError::Syntax);
                            }
                            self.pos += 4;
                            let hex = std::str::from_utf8(hex).map_err(|_| ParseError::Syntax)?;
                            u16::from_str_radix(hex, 16).map_err(|_| ParseError::Syntax)?
                        }
                        _ => return Err(ParseError::Syntax),
                    };
                    self.pos += 1;
                    units.push(unit);
                }
                _ => return Err(ParseError::Syntax),
            }
        }
    }

    fn number(&mut self) -> Result<JsJson, ParseError> {
        let start = self.pos;
        self.eat(b'-');
        let digits = |p: &mut Self| {
            let from = p.pos;
            while matches!(p.bytes.get(p.pos), Some(b'0'..=b'9')) {
                p.pos += 1;
            }
            p.pos - from
        };
        if self.eat(b'0') {
            // A leading zero stands alone.
        } else if digits(self) == 0 {
            return Err(ParseError::Syntax);
        }
        if self.eat(b'.') && digits(self) == 0 {
            return Err(ParseError::Syntax);
        }
        if matches!(self.bytes.get(self.pos), Some(b'e' | b'E')) {
            self.pos += 1;
            if !self.eat(b'+') {
                self.eat(b'-');
            }
            if digits(self) == 0 {
                return Err(ParseError::Syntax);
            }
        }
        self.text[start..self.pos].parse::<f64>().map(JsJson::Num).map_err(|_| ParseError::Syntax)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_like_v8() {
        let value =
            JsJson::parse(r#"{"b":1,"2":true,"a":[1.50,-0,1e21,"\ud83d\u00e9\/"],"1":null,"b":2}"#)
                .unwrap();
        assert_eq!(value.stringify(), r#"{"1":null,"2":true,"b":2,"a":[1.5,0,1e+21,"\ud83dé/"]}"#);
        assert_eq!(JsJson::parse("[]").unwrap().stringify_pretty(), "[]");
        assert_eq!(
            JsJson::parse(r#"{"a":[1,{}],"b":{"c":"x"}}"#).unwrap().stringify_pretty(),
            "{\n  \"a\": [\n    1,\n    {}\n  ],\n  \"b\": {\n    \"c\": \"x\"\n  }\n}"
        );
    }

    #[test]
    fn refuses_what_json_parse_refuses() {
        for bad in [
            "",
            " ",
            "01",
            "1.",
            ".5",
            "-",
            "1e",
            "+1",
            "[1,]",
            "{\"a\":1,}",
            "'a'",
            "\"\t\"",
            "\u{feff}{}",
            "{a:1}",
            "nul",
            "\"\\x\"",
            "[1] 2",
            "NaN",
        ] {
            assert_eq!(JsJson::parse(bad), Err(ParseError::Syntax), "{bad:?}");
        }
        let deep = format!("{}{}", "[".repeat(MAX_DEPTH + 1), "]".repeat(MAX_DEPTH + 1));
        assert_eq!(JsJson::parse(&deep), Err(ParseError::TooDeep));
    }

    #[test]
    fn strings_as_template_literals_write_them() {
        let value = JsJson::parse(r#"[[1,null,[2,3]],{"a":1},1e21,-0,true,"x"]"#).unwrap();
        let parts: Vec<String> =
            value.as_array().unwrap().iter().map(JsJson::to_js_string).collect();
        assert_eq!(parts, ["1,,2,3", "[object Object]", "1e+21", "0", "true", "x"]);
        assert_eq!(number_to_string(f64::INFINITY), "Infinity");
    }
}
