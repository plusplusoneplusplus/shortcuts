//! An ordered JSON value rendered exactly as `JSON.stringify` renders it,
//! parsed exactly as `JSON.parse` reads it, with the few JavaScript value
//! operations the session store's record updates need (truthiness, `+`,
//! `String(v)`, `Number(v)`, object spread).
//!
//! Objects keep insertion order; like a JavaScript object they render array
//! index keys (`"0"`, `"10"`) first, in ascending order.

use crate::devtunnel::js::{number_string, string_to_number};

/// The marker a key set to `undefined` renders as.
pub const UNDEFINED_SENTINEL: &str = r#"{"$undefined":true}"#;

#[derive(Clone, Debug, PartialEq, Default)]
pub enum Js {
    /// A key present with the value `undefined`.
    #[default]
    Undef,
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Js>),
    Obj(Vec<(String, Js)>),
}

impl From<bool> for Js {
    fn from(value: bool) -> Js {
        Js::Bool(value)
    }
}

impl Js {
    pub fn str(text: impl Into<String>) -> Js {
        Js::Str(text.into())
    }

    /// `Some` → the value, `None` → `undefined`.
    pub fn opt_str(text: Option<&str>) -> Js {
        text.map_or(Js::Undef, Js::str)
    }

    pub fn opt_num(n: Option<f64>) -> Js {
        n.map_or(Js::Undef, Js::Num)
    }

    pub fn obj(entries: Vec<(&str, Js)>) -> Js {
        Js::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
    }

    /// A field of an object, if present.
    pub fn get(&self, key: &str) -> Option<&Js> {
        match self {
            Js::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// `Object.entries(value)`: an object's entries in JavaScript's key order.
    pub fn js_entries(&self) -> Vec<&(String, Js)> {
        match self {
            Js::Obj(entries) => js_key_order(entries),
            _ => Vec::new(),
        }
    }

    /// `{ ...self, ...patch }`: existing keys keep their place.
    pub fn spread(&self, patch: Vec<(&str, Js)>) -> Js {
        let mut entries = match self {
            Js::Obj(entries) => entries.clone(),
            _ => Vec::new(),
        };
        for (key, value) in patch {
            if let Some(slot) = entries.iter_mut().find(|(k, _)| k == key) {
                slot.1 = value;
            } else {
                entries.push((key.to_owned(), value));
            }
        }
        Js::Obj(entries)
    }

    /// Converts a parsed agent JSON value (only strings and arrays of them
    /// pass through; objects never do, so serde's key order never shows).
    pub fn from_value(value: &serde_json::Value) -> Js {
        match value {
            serde_json::Value::Null => Js::Null,
            serde_json::Value::Bool(b) => Js::Bool(*b),
            serde_json::Value::Number(n) => Js::Num(n.as_f64().unwrap_or(f64::NAN)),
            serde_json::Value::String(s) => Js::Str(s.clone()),
            serde_json::Value::Array(items) => Js::Arr(items.iter().map(Js::from_value).collect()),
            serde_json::Value::Object(map) => {
                Js::Obj(map.iter().map(|(k, v)| (k.clone(), Js::from_value(v))).collect())
            }
        }
    }

    /// `JSON.stringify(value)`, with `undefined` keys as the sentinel.
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }

    /// `JSON.stringify(value)`: keys set to `undefined` are left out and
    /// `undefined` list items become `null`. `None` for a bare `undefined`.
    pub fn stringify(&self) -> Option<String> {
        fn json(value: &Js) -> Js {
            match value {
                Js::Undef => Js::Null,
                Js::Arr(items) => Js::Arr(items.iter().map(json).collect()),
                Js::Obj(entries) => Js::Obj(
                    entries
                        .iter()
                        .filter(|(_, v)| !matches!(v, Js::Undef))
                        .map(|(k, v)| (k.clone(), json(v)))
                        .collect(),
                ),
                other => other.clone(),
            }
        }
        (!matches!(self, Js::Undef)).then(|| json(self).to_json())
    }

    fn write(&self, out: &mut String) {
        match self {
            Js::Undef => out.push_str(UNDEFINED_SENTINEL),
            Js::Null => out.push_str("null"),
            Js::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Js::Num(n) => {
                if n.is_finite() {
                    out.push_str(&number_string(*n));
                } else {
                    out.push_str("null");
                }
            }
            Js::Str(s) => out.push_str(&serde_json::to_string(s).expect("a string serializes")),
            Js::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Js::Obj(entries) => {
                out.push('{');
                for (i, (key, value)) in js_key_order(entries).into_iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(key).expect("a string serializes"));
                    out.push(':');
                    value.write(out);
                }
                out.push('}');
            }
        }
    }
}

/// `true` for a canonical array index (`"0"` … `"4294967294"`), which a
/// JavaScript object lists before its other keys.
fn is_array_index(key: &str) -> bool {
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if key.len() > 1 && key.starts_with('0') {
        return false;
    }
    key.parse::<u64>().is_ok_and(|n| n < 4_294_967_295)
}

/// The entries in JavaScript's own-key order: index keys ascending, then
/// the rest in insertion order.
fn js_key_order(entries: &[(String, Js)]) -> Vec<&(String, Js)> {
    let mut index: Vec<&(String, Js)> = entries.iter().filter(|(k, _)| is_array_index(k)).collect();
    if index.is_empty() {
        return entries.iter().collect();
    }
    index.sort_by_key(|(k, _)| k.parse::<u64>().unwrap_or(0));
    index.extend(entries.iter().filter(|(k, _)| !is_array_index(k)));
    index
}

fn write_string(out: &mut String, text: &str) {
    out.push_str(&serde_json::to_string(text).expect("a string serializes"));
}

impl Js {
    /// `JSON.parse(text)`, or `None` where it would throw. A `\u` escape
    /// of a lone surrogate becomes U+FFFD (Rust strings cannot hold it).
    pub fn parse(text: &str) -> Option<Js> {
        Parser { text: text.as_bytes(), src: text, at: 0, undefined: false }.document()
    }

    /// [`Js::parse`] that also reads `{"$undefined":true}` back as [`Js::Undef`].
    pub fn parse_with_undefined(text: &str) -> Option<Js> {
        Parser { text: text.as_bytes(), src: text, at: 0, undefined: true }.document()
    }

    /// `JSON.stringify(value, null, 2)`; `None` for a bare `undefined`.
    pub fn to_pretty_json(&self) -> Option<String> {
        if matches!(self, Js::Undef) {
            return None;
        }
        let mut out = String::new();
        self.write_pretty(&mut out, 0);
        Some(out)
    }

    fn write_pretty(&self, out: &mut String, depth: usize) {
        let pad = |out: &mut String, depth: usize| out.extend(std::iter::repeat_n("  ", depth));
        match self {
            Js::Arr(items) if !items.is_empty() => {
                out.push_str("[\n");
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push_str(",\n");
                    }
                    pad(out, depth + 1);
                    match item {
                        Js::Undef => out.push_str("null"),
                        other => other.write_pretty(out, depth + 1),
                    }
                }
                out.push('\n');
                pad(out, depth);
                out.push(']');
            }
            Js::Obj(entries) => {
                let present: Vec<&(String, Js)> = js_key_order(entries)
                    .into_iter()
                    .filter(|(_, v)| !matches!(v, Js::Undef))
                    .collect();
                if present.is_empty() {
                    out.push_str("{}");
                    return;
                }
                out.push_str("{\n");
                for (i, (key, value)) in present.into_iter().enumerate() {
                    if i > 0 {
                        out.push_str(",\n");
                    }
                    pad(out, depth + 1);
                    write_string(out, key);
                    out.push_str(": ");
                    value.write_pretty(out, depth + 1);
                }
                out.push('\n');
                pad(out, depth);
                out.push('}');
            }
            other => other.write(out),
        }
    }

    /// JavaScript truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            Js::Undef | Js::Null => false,
            Js::Bool(b) => *b,
            Js::Num(n) => *n != 0.0 && !n.is_nan(),
            Js::Str(s) => !s.is_empty(),
            Js::Arr(_) | Js::Obj(_) => true,
        }
    }

    /// `null` or `undefined`.
    pub fn is_nullish(&self) -> bool {
        matches!(self, Js::Undef | Js::Null)
    }

    /// `value[key]` (own data only): `undefined` when absent.
    pub fn prop(&self, key: &str) -> Js {
        match self {
            Js::Obj(_) => self.get(key).cloned().unwrap_or(Js::Undef),
            Js::Arr(items) if key == "length" => Js::Num(items.len() as f64),
            Js::Arr(items) => key
                .parse::<usize>()
                .ok()
                .filter(|_| is_array_index(key))
                .and_then(|i| items.get(i).cloned())
                .unwrap_or(Js::Undef),
            Js::Str(s) if key == "length" => Js::Num(s.encode_utf16().count() as f64),
            _ => Js::Undef,
        }
    }

    /// The own enumerable entries `{ ...value }` copies.
    pub fn spread_entries(&self) -> Vec<(String, Js)> {
        match self {
            Js::Obj(entries) => entries.clone(),
            Js::Arr(items) => {
                items.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect()
            }
            Js::Str(s) => {
                s.chars().enumerate().map(|(i, c)| (i.to_string(), Js::Str(c.into()))).collect()
            }
            _ => Vec::new(),
        }
    }

    /// `value[key] = v` on an object (keeps the key's place).
    pub fn set(&mut self, key: &str, value: Js) {
        if let Js::Obj(entries) = self {
            if let Some(slot) = entries.iter_mut().find(|(k, _)| k == key) {
                slot.1 = value;
            } else {
                entries.push((key.to_owned(), value));
            }
        }
    }

    /// `delete value[key]`.
    pub fn remove(&mut self, key: &str) {
        if let Js::Obj(entries) = self {
            entries.retain(|(k, _)| k != key);
        }
    }

    /// `String(value)`.
    pub fn js_string(&self) -> String {
        match self {
            Js::Undef => "undefined".into(),
            Js::Null => "null".into(),
            Js::Bool(b) => b.to_string(),
            Js::Num(n) => number_string(*n),
            Js::Str(s) => s.clone(),
            Js::Arr(items) => items
                .iter()
                .map(|item| if item.is_nullish() { String::new() } else { item.js_string() })
                .collect::<Vec<_>>()
                .join(","),
            Js::Obj(_) => "[object Object]".into(),
        }
    }

    /// `Number(value)`.
    pub fn to_number(&self) -> f64 {
        match self {
            Js::Undef => f64::NAN,
            Js::Null => 0.0,
            Js::Bool(b) => f64::from(u8::from(*b)),
            Js::Num(n) => *n,
            Js::Str(s) => string_to_number(s),
            Js::Arr(_) | Js::Obj(_) => string_to_number(&self.js_string()),
        }
    }

    /// `a + b`.
    pub fn add(&self, other: &Js) -> Js {
        let primitive = |v: &Js| match v {
            Js::Arr(_) | Js::Obj(_) => Js::Str(v.js_string()),
            other => other.clone(),
        };
        let (a, b) = (primitive(self), primitive(other));
        if matches!(a, Js::Str(_)) || matches!(b, Js::Str(_)) {
            Js::Str(a.js_string() + &b.js_string())
        } else {
            Js::Num(a.to_number() + b.to_number())
        }
    }

    /// `a === b` for primitives (objects never compare equal here).
    pub fn strict_eq(&self, other: &Js) -> bool {
        match (self, other) {
            (Js::Undef, Js::Undef) | (Js::Null, Js::Null) => true,
            (Js::Bool(a), Js::Bool(b)) => a == b,
            (Js::Num(a), Js::Num(b)) => a == b,
            (Js::Str(a), Js::Str(b)) => a == b,
            _ => false,
        }
    }

    /// `Math.max(a, b)`.
    pub fn math_max(&self, other: &Js) -> Js {
        let (a, b) = (self.to_number(), other.to_number());
        Js::Num(if a.is_nan() || b.is_nan() { f64::NAN } else { a.max(b) })
    }
}

/// A `JSON.parse` reader that keeps key order (a repeated key keeps its
/// first place and takes the last value) and reads every number as `f64`.
struct Parser<'a> {
    text: &'a [u8],
    src: &'a str,
    at: usize,
    undefined: bool,
}

impl Parser<'_> {
    fn document(mut self) -> Option<Js> {
        let value = self.value(0)?;
        self.ws();
        (self.at == self.text.len()).then_some(value)
    }

    fn ws(&mut self) {
        while matches!(self.text.get(self.at), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, literal: &str) -> bool {
        if self.text[self.at..].starts_with(literal.as_bytes()) {
            self.at += literal.len();
            true
        } else {
            false
        }
    }

    fn value(&mut self, depth: usize) -> Option<Js> {
        if depth > 512 {
            return None;
        }
        self.ws();
        match *self.text.get(self.at)? {
            b'{' => self.object(depth),
            b'[' => self.array(depth),
            b'"' => self.string().map(Js::Str),
            b't' => self.eat("true").then_some(Js::Bool(true)),
            b'f' => self.eat("false").then_some(Js::Bool(false)),
            b'n' => self.eat("null").then_some(Js::Null),
            _ => self.number(),
        }
    }

    fn object(&mut self, depth: usize) -> Option<Js> {
        self.at += 1;
        let mut entries: Vec<(String, Js)> = Vec::new();
        self.ws();
        if self.eat("}") {
            return Some(self.wrap(entries));
        }
        loop {
            self.ws();
            if self.text.get(self.at) != Some(&b'"') {
                return None;
            }
            let key = self.string()?;
            self.ws();
            if !self.eat(":") {
                return None;
            }
            let value = self.value(depth + 1)?;
            match entries.iter_mut().find(|(k, _)| *k == key) {
                Some(slot) => slot.1 = value,
                None => entries.push((key, value)),
            }
            self.ws();
            if self.eat(",") {
                continue;
            }
            if self.eat("}") {
                return Some(self.wrap(entries));
            }
            return None;
        }
    }

    fn wrap(&self, entries: Vec<(String, Js)>) -> Js {
        if self.undefined
            && entries.len() == 1
            && entries[0].0 == "$undefined"
            && entries[0].1 == Js::Bool(true)
        {
            return Js::Undef;
        }
        Js::Obj(entries)
    }

    fn array(&mut self, depth: usize) -> Option<Js> {
        self.at += 1;
        let mut items = Vec::new();
        self.ws();
        if self.eat("]") {
            return Some(Js::Arr(items));
        }
        loop {
            items.push(self.value(depth + 1)?);
            self.ws();
            if self.eat(",") {
                continue;
            }
            if self.eat("]") {
                return Some(Js::Arr(items));
            }
            return None;
        }
    }

    fn number(&mut self) -> Option<Js> {
        let start = self.at;
        let digits = |p: &mut Self| {
            let from = p.at;
            while p.text.get(p.at).is_some_and(u8::is_ascii_digit) {
                p.at += 1;
            }
            p.at - from
        };
        if self.text.get(self.at) == Some(&b'-') {
            self.at += 1;
        }
        match self.text.get(self.at) {
            Some(b'0') => self.at += 1,
            Some(b'1'..=b'9') => {
                digits(self);
            }
            _ => return None,
        }
        if self.text.get(self.at) == Some(&b'.') {
            self.at += 1;
            if digits(self) == 0 {
                return None;
            }
        }
        if matches!(self.text.get(self.at), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.text.get(self.at), Some(b'+' | b'-')) {
                self.at += 1;
            }
            if digits(self) == 0 {
                return None;
            }
        }
        self.src[start..self.at].parse::<f64>().ok().map(Js::Num)
    }

    fn hex4(&mut self) -> Option<u16> {
        let hex = self.src.get(self.at..self.at + 4)?;
        if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        self.at += 4;
        u16::from_str_radix(hex, 16).ok()
    }

    fn string(&mut self) -> Option<String> {
        self.at += 1;
        let mut units: Vec<u16> = Vec::new();
        loop {
            let start = self.at;
            while let Some(&b) = self.text.get(self.at) {
                if b == b'"' || b == b'\\' || b < 0x20 {
                    break;
                }
                self.at += 1;
            }
            units.extend(self.src[start..self.at].encode_utf16());
            match *self.text.get(self.at)? {
                b'"' => {
                    self.at += 1;
                    return Some(String::from_utf16_lossy(&units));
                }
                b'\\' => {
                    self.at += 1;
                    let escape = *self.text.get(self.at)?;
                    self.at += 1;
                    match escape {
                        b'"' => units.push(u16::from(b'"')),
                        b'\\' => units.push(u16::from(b'\\')),
                        b'/' => units.push(u16::from(b'/')),
                        b'b' => units.push(0x08),
                        b'f' => units.push(0x0c),
                        b'n' => units.push(0x0a),
                        b'r' => units.push(0x0d),
                        b't' => units.push(0x09),
                        b'u' => units.push(self.hex4()?),
                        _ => return None,
                    }
                }
                _ => return None,
            }
        }
    }
}
