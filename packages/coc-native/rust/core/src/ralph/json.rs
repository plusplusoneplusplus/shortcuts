//! An ordered JSON value rendered exactly as `JSON.stringify` renders it.

use crate::devtunnel::js::number_string;

/// The marker a key set to `undefined` renders as.
pub const UNDEFINED_SENTINEL: &str = r#"{"$undefined":true}"#;

#[derive(Clone, Debug, PartialEq)]
pub enum Js {
    /// A key present with the value `undefined`.
    Undef,
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Js>),
    Obj(Vec<(String, Js)>),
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
                for (i, (key, value)) in entries.iter().enumerate() {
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
