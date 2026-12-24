//! A JSON value as JavaScript holds it: object keys in V8's order (array
//! indices ascending, then the rest in insertion order), numbers as `f64`,
//! and an `undefined` slot that `JSON.stringify` leaves out.

use crate::transcripts::json::{write_js_number, write_js_string, Json};

#[derive(Clone, Debug, PartialEq)]
pub enum Val {
    Undef,
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Val>),
    Obj(Vec<(String, Val)>),
}

/// A canonical array index (`0` .. `2^32 - 2`), which V8 orders first.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|i| *i != u32::MAX)
}

impl Val {
    /// `JSON.parse(text)`, or `None` where it would throw.
    pub fn parse(text: &str) -> Option<Val> {
        Json::parse(text).map(|json| Val::from_json(&json))
    }

    pub fn from_json(json: &Json) -> Val {
        match json {
            Json::Null => Val::Null,
            Json::Bool(b) => Val::Bool(*b),
            Json::Num(n) => Val::Num(*n),
            Json::Str(s) => Val::Str(s.clone()),
            Json::Arr(items) => Val::Arr(items.iter().map(Val::from_json).collect()),
            Json::Obj(entries) => {
                let mut out = Vec::with_capacity(entries.len());
                for (key, value) in entries {
                    obj_set(&mut out, key, Val::from_json(value));
                }
                Val::Obj(out)
            }
        }
    }

    pub fn empty_obj() -> Val {
        Val::Obj(Vec::new())
    }

    /// `value[key]` for an object; `None` when absent or not an object.
    pub fn get(&self, key: &str) -> Option<&Val> {
        match self {
            Val::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut Val> {
        match self {
            Val::Obj(entries) => entries.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// `obj[key] = value` (no-op on a non-object).
    pub fn set(&mut self, key: &str, value: Val) {
        if let Val::Obj(entries) = self {
            obj_set(entries, key, value);
        }
    }

    /// `delete obj[key]`.
    pub fn remove(&mut self, key: &str) {
        if let Val::Obj(entries) = self {
            entries.retain(|(k, _)| k != key);
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Val::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn is_obj(&self) -> bool {
        matches!(self, Val::Obj(_))
    }

    /// JavaScript truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            Val::Undef | Val::Null => false,
            Val::Bool(b) => *b,
            Val::Num(n) => *n != 0.0 && !n.is_nan(),
            Val::Str(s) => !s.is_empty(),
            Val::Arr(_) | Val::Obj(_) => true,
        }
    }

    /// `value === undefined || value === null`.
    pub fn nullish(&self) -> bool {
        matches!(self, Val::Undef | Val::Null)
    }

    /// `Object.keys(value).length` for a non-nullish value.
    pub fn key_count(&self) -> usize {
        match self {
            Val::Obj(entries) => entries.len(),
            Val::Arr(items) => items.len(),
            Val::Str(s) => s.encode_utf16().count(),
            _ => 0,
        }
    }

    /// `JSON.stringify(value)` (`undefined` for a top-level `undefined`).
    pub fn stringify(&self) -> Option<String> {
        if *self == Val::Undef {
            return None;
        }
        let mut out = String::new();
        write(self, None, 0, &mut out);
        Some(out)
    }

    /// `JSON.stringify(value, null, 2)`.
    pub fn pretty(&self) -> Option<String> {
        if *self == Val::Undef {
            return None;
        }
        let mut out = String::new();
        write(self, Some(2), 0, &mut out);
        Some(out)
    }
}

/// Insert or replace `key` keeping V8's key order.
pub fn obj_set(entries: &mut Vec<(String, Val)>, key: &str, value: Val) {
    if let Some(slot) = entries.iter_mut().find(|(k, _)| k == key) {
        slot.1 = value;
        return;
    }
    match array_index(key) {
        Some(index) => {
            let at = entries
                .iter()
                .position(|(k, _)| array_index(k).is_none_or(|other| other > index))
                .unwrap_or(entries.len());
            entries.insert(at, (key.to_owned(), value));
        }
        None => entries.push((key.to_owned(), value)),
    }
}

/// `{ ...target, ...source }` into `target`: own enumerable keys of an object
/// source; anything else adds nothing here.
pub fn spread(target: &mut Vec<(String, Val)>, source: Option<&Val>) {
    if let Some(Val::Obj(entries)) = source {
        for (key, value) in entries {
            obj_set(target, key, value.clone());
        }
    }
}

fn newline(indent: Option<usize>, depth: usize, out: &mut String) {
    if let Some(width) = indent {
        out.push('\n');
        out.push_str(&" ".repeat(width * depth));
    }
}

fn write(value: &Val, indent: Option<usize>, depth: usize, out: &mut String) {
    match value {
        Val::Undef | Val::Null => out.push_str("null"),
        Val::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Val::Num(n) => write_js_number(out, *n),
        Val::Str(s) => write_js_string(out, s),
        Val::Arr(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                newline(indent, depth + 1, out);
                write(item, indent, depth + 1, out);
            }
            newline(indent, depth, out);
            out.push(']');
        }
        Val::Obj(entries) => {
            let present: Vec<&(String, Val)> =
                entries.iter().filter(|(_, v)| *v != Val::Undef).collect();
            if present.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push('{');
            for (index, (key, item)) in present.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                newline(indent, depth + 1, out);
                write_js_string(out, key);
                out.push(':');
                if indent.is_some() {
                    out.push(' ');
                }
                write(item, indent, depth + 1, out);
            }
            newline(indent, depth, out);
            out.push('}');
        }
    }
}
