//! Raw JSON text helpers for the queue and task-group domain mapping.
//!
//! Values are copied as their raw JSON text and never re-encoded, so number
//! spellings, escapes and nested key order survive exactly as
//! `JSON.stringify` wrote them.

use std::fmt;

use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};
use serde_json::value::RawValue;

use crate::sqlite::{Error, Result, Value};
use crate::transcripts::json::{write_js_number, write_js_string};

/// One JSON object as `(key, raw value)` pairs in order. A duplicate key
/// keeps its first position and takes the last value, as `JSON.parse` does.
#[derive(Clone, Debug, Default)]
pub(super) struct Object {
    pub(super) entries: Vec<(String, String)>,
}

impl Object {
    /// `text` when it is a JSON object, else `None`.
    pub(super) fn parse(text: &str) -> Option<Self> {
        let text = trim_json(text);
        if !text.starts_with('{') {
            return None;
        }
        serde_json::from_str::<Entries>(text).ok().map(|entries| Object { entries: entries.0 })
    }

    pub(super) fn get(&self, key: &str) -> Option<&str> {
        self.entries.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }

    /// `obj[key] = value`: replaced in place, or appended when absent.
    pub(super) fn set(&mut self, key: &str, value: String) {
        match self.entries.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1 = value,
            None => self.entries.push((key.to_owned(), value)),
        }
    }
}

struct Entries(Vec<(String, String)>);

impl<'de> Deserialize<'de> for Entries {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct EntriesVisitor;
        impl<'de> Visitor<'de> for EntriesVisitor {
            type Value = Entries;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON object")
            }

            fn visit_map<A: MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<Entries, A::Error> {
                let mut object = Object::default();
                while let Some((key, value)) = map.next_entry::<String, Box<RawValue>>()? {
                    object.set(&key, value.get().to_owned());
                }
                Ok(Entries(object.entries))
            }
        }
        deserializer.deserialize_map(EntriesVisitor)
    }
}

/// Strip the whitespace `JSON.parse` allows around a value.
pub(super) fn trim_json(text: &str) -> &str {
    text.trim_matches([' ', '\t', '\n', '\r'])
}

/// `JSON.parse(text)` as raw text, or `None` where it would throw.
pub(super) fn parse_raw(text: &str) -> Option<&str> {
    let text = trim_json(text);
    serde_json::from_str::<&RawValue>(text).ok().map(|_| text)
}

/// The raw items of a JSON array, or `None` for anything else.
pub(super) fn parse_array(text: &str) -> Option<Vec<&str>> {
    let text = trim_json(text);
    if !text.starts_with('[') {
        return None;
    }
    serde_json::from_str::<Vec<&RawValue>>(text)
        .ok()
        .map(|items| items.into_iter().map(RawValue::get).collect())
}

/// `JSON.parse(text)` of a stored column: its raw text, or an error naming
/// the column where JavaScript would throw a `SyntaxError`.
pub(super) fn parse_column<'a>(text: &'a str, what: &str) -> Result<&'a str> {
    parse_raw(text).ok_or_else(|| Error::InvalidArgument(format!("{what} is not valid JSON")))
}

/// JavaScript truthiness of a raw JSON value.
pub(super) fn raw_truthy(raw: &str) -> bool {
    match raw.as_bytes().first() {
        None | Some(b'n') | Some(b'f') => false,
        Some(b'"') => raw != "\"\"",
        Some(b'{') | Some(b'[') | Some(b't') => true,
        Some(_) => raw.parse::<f64>().map(|n| n != 0.0 && !n.is_nan()).unwrap_or(true),
    }
}

/// The string a raw JSON string holds, or `None` for any other value.
pub(super) fn decode_string(raw: &str) -> Option<String> {
    if !raw.starts_with('"') {
        return None;
    }
    serde_json::from_str::<String>(raw).ok().or_else(|| {
        // A lone surrogate escape: Node hands such a string to native code
        // with U+FFFD in its place.
        let units = utf16_units(raw)?;
        Some(String::from_utf16_lossy(&units))
    })
}

/// The UTF-16 code units of a raw JSON string, lone surrogates included.
pub(super) fn utf16_units(raw: &str) -> Option<Vec<u16>> {
    let inner = raw.strip_prefix('"')?.strip_suffix('"')?;
    let mut units: Vec<u16> = Vec::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            let mut buffer = [0u16; 2];
            units.extend_from_slice(c.encode_utf16(&mut buffer));
            continue;
        }
        let unit = match chars.next()? {
            '"' => '"' as u16,
            '\\' => '\\' as u16,
            '/' => '/' as u16,
            'b' => 0x08,
            'f' => 0x0c,
            'n' => '\n' as u16,
            'r' => '\r' as u16,
            't' => '\t' as u16,
            'u' => {
                let hex: String = chars.by_ref().take(4).collect();
                u16::from_str_radix(&hex, 16).ok()?
            }
            _ => return None,
        };
        units.push(unit);
    }
    Some(units)
}

/// A raw JSON scalar as the SQLite value Node would bind for it: strings as
/// text, numbers as integers when whole, booleans as 0/1, `null` as NULL.
/// Objects and arrays cannot be bound.
pub(super) fn raw_to_value(raw: &str, what: &str) -> Result<Value> {
    match raw.as_bytes().first() {
        None | Some(b'n') => Ok(Value::Null),
        Some(b't') => Ok(Value::Integer(1)),
        Some(b'f') => Ok(Value::Integer(0)),
        Some(b'"') => Ok(Value::Text(decode_string(raw).unwrap_or_default())),
        Some(b'{') | Some(b'[') => {
            Err(Error::InvalidArgument(format!("{what} must be a string, number or null")))
        }
        Some(_) => {
            let number = raw.parse::<f64>().map_err(|_| {
                Error::InvalidArgument(format!("{what} is not a valid number: {raw}"))
            })?;
            Ok(number_value(number))
        }
    }
}

/// A JavaScript number as Node binds it: whole numbers as integers.
pub(super) fn number_value(number: f64) -> Value {
    if number.fract() == 0.0 {
        Value::Integer(number as i64)
    } else {
        Value::Real(number)
    }
}

/// A column value as JSON. Blobs never occur in these columns; they read as `null`.
pub(super) fn write_value(out: &mut String, value: &Value) {
    match value {
        Value::Null | Value::Blob(_) => out.push_str("null"),
        Value::Integer(n) => out.push_str(&n.to_string()),
        Value::Real(n) => write_js_number(out, *n),
        Value::Text(text) => write_js_string(out, text),
    }
}

/// `String(value)` of a column value, as a template literal writes it.
pub(super) fn js_string_of(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Integer(n) => n.to_string(),
        Value::Real(n) if n.is_nan() => "NaN".to_owned(),
        Value::Real(n) if n.is_infinite() => {
            if *n > 0.0 { "Infinity" } else { "-Infinity" }.to_owned()
        }
        Value::Real(n) => {
            let mut out = String::new();
            write_js_number(&mut out, *n);
            out
        }
        Value::Text(text) => text.clone(),
        Value::Blob(_) => String::new(),
    }
}

/// `value === 1` for a column read back as a JavaScript number.
pub(super) fn is_one(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Integer(n)) => *n == 1,
        Some(Value::Real(n)) => *n == 1.0,
        _ => false,
    }
}

/// A JSON object written key by key.
pub(super) struct Writer {
    out: String,
    empty: bool,
}

impl Writer {
    pub(super) fn new() -> Self {
        Writer { out: String::from("{"), empty: true }
    }

    fn key(&mut self, key: &str) {
        if !self.empty {
            self.out.push(',');
        }
        self.empty = false;
        write_js_string(&mut self.out, key);
        self.out.push(':');
    }

    pub(super) fn raw(&mut self, key: &str, raw: &str) {
        self.key(key);
        self.out.push_str(raw);
    }

    pub(super) fn value(&mut self, key: &str, value: &Value) {
        self.key(key);
        write_value(&mut self.out, value);
    }

    pub(super) fn string(&mut self, key: &str, value: &str) {
        self.key(key);
        write_js_string(&mut self.out, value);
    }

    pub(super) fn finish(mut self) -> String {
        self.out.push('}');
        self.out
    }
}

/// `[a,b,...]` of already-encoded items.
pub(super) fn array(items: impl IntoIterator<Item = String>) -> String {
    let mut out = String::from("[");
    for (index, item) in items.into_iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&item);
    }
    out.push(']');
    out
}

/// `JSON.stringify` escaping of UTF-16 code units, lone surrogates as `\uXXXX`.
pub(super) fn write_js_units(out: &mut String, units: &[u16]) {
    out.push('"');
    for item in char::decode_utf16(units.iter().copied()) {
        match item {
            Ok(c) => {
                let mut buffer = String::new();
                crate::transcripts::json::write_js_string(
                    &mut buffer,
                    c.encode_utf8(&mut [0u8; 4]),
                );
                out.push_str(&buffer[1..buffer.len() - 1]);
            }
            Err(error) => out.push_str(&format!("\\u{:04x}", error.unpaired_surrogate())),
        }
    }
    out.push('"');
}

/// An array index property key (`"0"` to `"4294967294"`), which JavaScript
/// orders first, ascending.
pub(super) fn array_index(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|index| *index != u32::MAX)
}

/// Entries in JavaScript's own-property order: array indexes ascending, then
/// the other keys in insertion order.
pub(super) fn js_key_order(entries: Vec<(String, String)>) -> Vec<(String, String)> {
    let (mut indexes, others): (Vec<_>, Vec<_>) =
        entries.into_iter().partition(|(key, _)| array_index(key).is_some());
    indexes.sort_by_key(|(key, _)| array_index(key));
    indexes.extend(others);
    indexes
}

/// `JSON.stringify(JSON.parse(raw))` for valid JSON text.
pub(super) fn js_restringify(raw: &str) -> String {
    let mut out = String::new();
    restringify_into(&mut out, trim_json(raw));
    out
}

fn restringify_into(out: &mut String, raw: &str) {
    let raw = trim_json(raw);
    match raw.as_bytes().first() {
        Some(b'{') => {
            let object = Object::parse(raw).unwrap_or_default();
            write_object(out, js_key_order(object.entries), true);
        }
        Some(b'[') => {
            out.push('[');
            for (index, item) in parse_array(raw).unwrap_or_default().into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                restringify_into(out, item);
            }
            out.push(']');
        }
        Some(b'"') => write_js_units(out, &utf16_units(raw).unwrap_or_default()),
        Some(b't') | Some(b'f') | Some(b'n') => out.push_str(raw),
        _ => match raw.parse::<f64>() {
            Ok(number) => write_js_number(out, number),
            Err(_) => out.push_str("null"),
        },
    }
}

/// `{"k":v,...}`; with `restringify`, each value is re-encoded as `JSON.stringify` would.
pub(super) fn write_object(out: &mut String, entries: Vec<(String, String)>, restringify: bool) {
    out.push('{');
    for (index, (key, value)) in entries.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        write_js_string(out, key);
        out.push(':');
        if restringify {
            restringify_into(out, value);
        } else {
            out.push_str(value);
        }
    }
    out.push('}');
}

/// The own enumerable properties `{ ...value }` copies from a parsed JSON
/// value: an object's entries, an array's or string's indexes; nothing for
/// other values.
pub(super) fn spread_entries(raw: &str) -> Vec<(String, String)> {
    let raw = trim_json(raw);
    match raw.as_bytes().first() {
        Some(b'{') => Object::parse(raw).map(|object| object.entries).unwrap_or_default(),
        Some(b'[') => parse_array(raw)
            .unwrap_or_default()
            .into_iter()
            .enumerate()
            .map(|(index, item)| (index.to_string(), item.to_owned()))
            .collect(),
        Some(b'"') => utf16_units(raw)
            .unwrap_or_default()
            .into_iter()
            .enumerate()
            .map(|(index, unit)| {
                let mut text = String::new();
                write_js_units(&mut text, &[unit]);
                (index.to_string(), text)
            })
            .collect(),
        _ => Vec::new(),
    }
}
