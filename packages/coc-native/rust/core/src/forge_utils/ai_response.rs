//! Extracts structured fields from free-form AI replies: fenced or inline
//! JSON, near-JSON repair, `key: value` lines and natural-language fallbacks.

use std::fmt;
use std::sync::LazyLock;

use regress::Regex;
use serde::de::{IgnoredAny, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;

use super::js_trim;

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid AI response pattern")
}

static CODE_BLOCKS: LazyLock<[Regex; 4]> = LazyLock::new(|| {
    [
        regex(r"```json\s*([\s\S]*?)```"),
        regex(r"```javascript\s*([\s\S]*?)```"),
        regex(r"```js\s*([\s\S]*?)```"),
        regex(r"```\s*([\s\S]*?)```"),
    ]
});
static KEY_VALUE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*[:=\-]\s*(.+?)\s*$"));
static BARE_KEY: LazyLock<Regex> =
    LazyLock::new(|| regex(r"([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)\s*:"));
static TRAILING_COMMA: LazyLock<Regex> = LazyLock::new(|| regex(r",(\s*[}\]])"));
static SPLIT_STRINGS: LazyLock<Regex> = LazyLock::new(|| regex(r#""\s*\n\s*""#));
static NUMBER: LazyLock<Regex> = LazyLock::new(|| regex(r"^-?\d+\.?\d*$"));
static MARKUP: LazyLock<Regex> = LazyLock::new(|| regex(r"[*_`]"));
static EDGE_QUOTES: LazyLock<Regex> = LazyLock::new(|| regex(r#"^["']|["']$"#));

#[derive(Clone, Copy)]
struct Brackets {
    open: char,
    close: char,
}

const OBJECT: Brackets = Brackets { open: '{', close: '}' };
const ARRAY: Brackets = Brackets { open: '[', close: ']' };

fn is_json(text: &str) -> bool {
    serde_json::from_str::<IgnoredAny>(text).is_ok()
}

fn balanced(text: &str, b: Brackets) -> bool {
    let mut depth = 0i64;
    for c in text.chars() {
        if c == b.open {
            depth += 1;
        } else if c == b.close {
            depth -= 1;
        }
        if depth < 0 {
            return false;
        }
    }
    depth == 0
}

fn bracket_spans(text: &str, b: Brackets) -> Vec<(usize, usize)> {
    let (mut spans, mut depth, mut start) = (Vec::new(), 0i64, None);
    for (i, c) in text.char_indices() {
        if c == b.open {
            if depth == 0 {
                start = Some(i);
            }
            depth += 1;
        } else if c == b.close {
            depth -= 1;
            if let (0, Some(s)) = (depth, start) {
                spans.push((s, i));
                start = None;
            }
        }
    }
    spans
}

fn extract_structure(text: &str, b: Brackets, extra: impl Fn(&str) -> bool) -> Option<String> {
    let start = text.find(b.open)?;
    let end = text.rfind(b.close)?;
    if end < start {
        return None;
    }
    let candidate = &text[start..end + 1];
    if is_json(candidate) {
        return Some(candidate.to_string());
    }
    for (s, e) in bracket_spans(text, b).into_iter().rev() {
        let sub = &text[s..e + 1];
        if is_json(sub) {
            return Some(sub.to_string());
        }
    }
    (balanced(candidate, b) && extra(candidate)).then(|| candidate.to_string())
}

fn key_value_json(response: &str) -> Option<String> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for line in response.split('\n') {
        let Some(m) = KEY_VALUE.find(line) else { continue };
        let key = js_trim(&line[m.group(1)?]).to_string();
        let mut value = js_trim(&line[m.group(2)?]);
        value = value.strip_suffix([',', ';']).unwrap_or(value);
        let quoted = |q: char| value.len() >= 2 && value.starts_with(q) && value.ends_with(q);
        if quoted('"') || quoted('\'') {
            value = &value[1..value.len() - 1];
        }
        set(&mut pairs, key, value.to_string());
    }
    if pairs.is_empty() {
        return None;
    }
    Some(serde_json::to_string(&Ordered(&pairs)).expect("string pairs serialize"))
}

struct Ordered<'a, V>(&'a [(String, V)]);

impl<V: serde::Serialize> serde::Serialize for Ordered<'_, V> {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = s.serialize_map(Some(self.0.len()))?;
        for (k, v) in self.0 {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

/// Insert keeping first-seen position, like assigning to a JS object.
fn set<V>(pairs: &mut Vec<(String, V)>, key: String, value: V) {
    match pairs.iter_mut().find(|(k, _)| *k == key) {
        Some(slot) => slot.1 = value,
        None => pairs.push((key, value)),
    }
}

pub fn extract_json(response: &str) -> Option<String> {
    let response = js_trim(response);
    for pattern in CODE_BLOCKS.iter() {
        if let Some(m) = pattern.find(response) {
            let body = js_trim(&response[m.group(1)?]);
            if body.starts_with(['{', '[']) {
                return Some(body.to_string());
            }
        }
    }
    let object = || extract_structure(response, OBJECT, |c| c.contains(':'));
    let array = || extract_structure(response, ARRAY, |_| true);
    match (response.find('{'), response.find('[')) {
        (brace, Some(bracket)) if brace.is_none_or(|b| bracket < b) => {
            if let Some(found) = array().or_else(object) {
                return Some(found);
            }
        }
        (Some(_), _) => {
            if let Some(found) = object().or_else(array) {
                return Some(found);
            }
        }
        _ => {}
    }
    key_value_json(response)
}

fn json_fix(text: &str) -> Option<String> {
    let fixed = text.replace('\'', "\"");
    let fixed = BARE_KEY.replace_all(&fixed, "$1\"$2\":");
    let fixed = TRAILING_COMMA.replace_all(&fixed, "$1");
    let fixed = SPLIT_STRINGS.replace_all(&fixed, "\",\n\"");
    is_json(&fixed).then_some(fixed)
}

fn js_number(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i128)
    } else {
        format!("{n}")
    }
}

/// A JSON value rendered the way coercion needs it: `Some` for strings.
fn as_string(raw: &RawValue) -> Option<String> {
    raw.get().starts_with('"').then(|| serde_json::from_str(raw.get()).ok()).flatten()
}

fn coerce(raw: Option<&RawValue>) -> String {
    let Some(raw) = raw else { return "null".into() };
    let Some(value) = as_string(raw) else { return raw.get().to_string() };
    let lowered = js_trim(&value).to_lowercase();
    coerce_text(&lowered).unwrap_or_else(|| raw.get().to_string())
}

/// Coerced JSON for lower-cased, trimmed text; `None` keeps the original.
fn coerce_text(lowered: &str) -> Option<String> {
    match lowered {
        "true" | "yes" => return Some("true".into()),
        "false" | "no" => return Some("false".into()),
        "null" | "none" | "n/a" | "" => return Some("null".into()),
        _ => {}
    }
    if NUMBER.find(lowered).is_some() {
        let n: f64 = lowered.parse().ok()?;
        return Some(if !n.is_finite() {
            if n > 0.0 { "1e999" } else { "-1e999" }.into()
        } else if n == 0.0 {
            if n.is_sign_negative() { "-0" } else { "0" }.into()
        } else if n.fract() == 0.0 && n.abs() < 1e15 {
            format!("{}", n as i64)
        } else {
            serde_json::Number::from_f64(n).expect("finite").to_string()
        });
    }
    None
}

struct Pairs(Vec<(String, Box<RawValue>)>);

impl<'de> Deserialize<'de> for Pairs {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Pairs;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Pairs, A::Error> {
                let mut pairs = Vec::new();
                while let Some(key) = map.next_key::<String>()? {
                    set(&mut pairs, key, map.next_value::<Box<RawValue>>()?);
                }
                Ok(Pairs(pairs))
            }
        }
        d.deserialize_map(V)
    }
}

fn object_pairs(raw: &RawValue) -> Option<Vec<(String, Box<RawValue>)>> {
    match raw.get().as_bytes().first()? {
        b'{' => serde_json::from_str::<Pairs>(raw.get()).ok().map(|p| p.0),
        b'[' => {
            let items: Vec<Box<RawValue>> = serde_json::from_str(raw.get()).ok()?;
            Some(items.into_iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect())
        }
        _ => None,
    }
}

fn js_string(raw: &RawValue) -> String {
    if let Some(s) = as_string(raw) {
        return s;
    }
    match raw.get().as_bytes()[0] {
        b'{' => "[object Object]".into(),
        b'[' => serde_json::from_str::<Vec<Box<RawValue>>>(raw.get())
            .map(|items| {
                items
                    .iter()
                    .map(|i| if i.get() == "null" { String::new() } else { js_string(i) })
                    .collect::<Vec<_>>()
                    .join(",")
            })
            .unwrap_or_default(),
        _ => raw.get().parse::<f64>().map(js_number).unwrap_or_else(|_| raw.get().to_string()),
    }
}

fn parse_json(text: &str) -> Result<Box<RawValue>, ()> {
    serde_json::from_str::<Box<RawValue>>(text).map_err(|_| ())
}

fn failure(json: &str) -> String {
    let head: Vec<u16> = json.encode_utf16().take(100).collect();
    format!("Invalid JSON in AI response: {}...", String::from_utf16_lossy(&head))
}

/// Parse `response` and return each requested field as `(name, JSON text)`.
/// Missing fields are `null`.
pub fn parse_ai_response(
    response: &str,
    fields: &[String],
) -> Result<Vec<(String, String)>, String> {
    let Some(json) = extract_json(response) else {
        return match fields_from_text(response, fields)? {
            Some(found) => Ok(found),
            None => Err("No JSON found in AI response".into()),
        };
    };
    let mut parsed = match parse_json(&json) {
        Ok(v) => v,
        Err(()) => {
            let fixed = json_fix(&json).ok_or_else(|| failure(&json))?;
            parse_json(&fixed).map_err(|()| failure(&json))?
        }
    };
    if parsed.get().starts_with('[') {
        let items: Vec<Box<RawValue>> =
            serde_json::from_str(parsed.get()).map_err(|e| e.to_string())?;
        let is_object = |v: &RawValue| v.get().starts_with(['{', '[']);
        if items.len() == 1 && is_object(&items[0]) {
            parsed = items.into_iter().next().expect("one item");
        } else {
            let mut rebuilt: Vec<(String, Box<RawValue>)> = Vec::new();
            for item in &items {
                if !item.get().starts_with('{') {
                    continue;
                }
                let Some(pairs) = object_pairs(item) else { continue };
                let get = |name: &str| pairs.iter().find(|(k, _)| k == name).map(|(_, v)| v);
                let (Some(value), Some(key)) = (get("value"), get("field").or_else(|| get("key")))
                else {
                    continue;
                };
                set(&mut rebuilt, js_string(key), value.clone());
            }
            if rebuilt.is_empty() {
                return Err("AI returned array instead of object".into());
            }
            let object = serde_json::to_string(&Ordered(&rebuilt)).map_err(|e| e.to_string())?;
            parsed = parse_json(&object).map_err(|()| failure(&json))?;
        }
    }
    let pairs = object_pairs(&parsed)
        .ok_or_else(|| "Cannot use 'in' operator to search for a key in a primitive".to_string())?;
    Ok(fields
        .iter()
        .map(|field| {
            let exact = pairs.iter().find(|(k, _)| k == field);
            let lower = field.to_lowercase();
            let found = exact.or_else(|| pairs.iter().find(|(k, _)| k.to_lowercase() == lower));
            (field.clone(), coerce(found.map(|(_, v)| &**v)))
        })
        .collect())
}

fn fields_from_text(
    response: &str,
    fields: &[String],
) -> Result<Option<Vec<(String, String)>>, String> {
    let mut result: Vec<(String, String)> = Vec::new();
    let mut found_any = false;
    for field in fields {
        let tail = r"(?:\s+and\s+|\s*[,;]|\s*\n|\s*$)";
        let patterns = [
            format!(r#"{field}\s*[:=]\s*["']([^"']+)["']"#),
            format!(r"\*\*{field}\*\*\s*[:=]\s*([^\n,;]+?){tail}"),
            format!(r"{field}\s*[:=]\s*([^\n,;]+?){tail}"),
            format!(r"{field}\s+is\s+([^\n,;.]+?)(?:\s+and\s+|\s*[,;.]|\s*\n|\s*$)"),
            format!(r"{field}\s*-\s*([^\n,;]+?){tail}"),
        ];
        let mut value = "null".to_string();
        for pattern in &patterns {
            let re = Regex::with_flags(pattern, "i")
                .map_err(|e| format!("Invalid regular expression: /{pattern}/i: {e}"))?;
            let Some(m) = re.find(response) else { continue };
            let Some(group) = m.group(1) else { continue };
            let cleaned = MARKUP.replace_all(js_trim(&response[group]), "");
            let cleaned = EDGE_QUOTES.replace_all(&cleaned, "");
            value = match coerce_text(&js_trim(&cleaned).to_lowercase()) {
                Some(v) => v,
                None => serde_json::to_string(&cleaned).expect("string serializes"),
            };
            found_any = true;
            break;
        }
        set(&mut result, field.clone(), value);
    }
    Ok(found_any.then_some(result))
}
