//! Output values written as `JSON.stringify` would write them, with strings
//! held as UTF-16 so a lone surrogate (from a `slice` inside a pair) is kept.

use crate::preferences::Val;
use crate::transcripts::json::write_js_number;

#[derive(Clone, Debug, PartialEq)]
pub enum Out {
    Null,
    Bool(bool),
    Num(f64),
    Str(Vec<u16>),
    Arr(Vec<Out>),
    Obj(Vec<(String, Out)>),
    /// An input value passed through unchanged (`undefined` is left out of
    /// objects, like `JSON.stringify`).
    Raw(Val),
}

impl Out {
    pub fn str(text: &str) -> Out {
        Out::Str(text.encode_utf16().collect())
    }

    pub fn obj(entries: Vec<(&str, Out)>) -> Out {
        Out::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
    }

    fn omitted(&self) -> bool {
        matches!(self, Out::Raw(Val::Undef))
    }

    /// `JSON.stringify(value)`.
    pub fn stringify(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }

    fn write(&self, out: &mut String) {
        match self {
            Out::Null => out.push_str("null"),
            Out::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Out::Num(n) => write_js_number(out, *n),
            Out::Str(units) => write_utf16_string(out, units),
            Out::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    if item.omitted() {
                        out.push_str("null");
                    } else {
                        item.write(out);
                    }
                }
                out.push(']');
            }
            Out::Obj(entries) => {
                out.push('{');
                let mut first = true;
                for (key, value) in entries {
                    if value.omitted() {
                        continue;
                    }
                    if !first {
                        out.push(',');
                    }
                    first = false;
                    write_utf16_string(out, &key.encode_utf16().collect::<Vec<_>>());
                    out.push(':');
                    value.write(out);
                }
                out.push('}');
            }
            Out::Raw(value) => {
                out.push_str(&value.stringify().unwrap_or_else(|| "null".to_owned()))
            }
        }
    }
}

/// Well-formed `JSON.stringify` string escaping over UTF-16 code units.
pub fn write_utf16_string(out: &mut String, units: &[u16]) {
    out.push('"');
    for item in char::decode_utf16(units.iter().copied()) {
        match item {
            Ok(ch) => match ch {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\u{08}' => out.push_str("\\b"),
                '\u{0C}' => out.push_str("\\f"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                c => out.push(c),
            },
            Err(lone) => out.push_str(&format!("\\u{:04x}", lone.unpaired_surrogate())),
        }
    }
    out.push('"');
}

/// `text.slice(0, max)` in UTF-16 code units.
pub fn utf16_prefix(text: &str, max: usize) -> Vec<u16> {
    text.encode_utf16().take(max).collect()
}
