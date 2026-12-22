//! The few JavaScript value rules the canvas store's TypeScript leaned on:
//! `JSON.parse` key order (array-index keys first, ascending), object spread
//! (an existing key keeps its place), `JSON.stringify(v, null, 2)`, strict
//! equality, `+ 1` and the `Number()` / `String()` conversions of a field.

use crate::notes_sync::reconcile::stringify_pretty;
use crate::transcripts::json::{write_js_number, Json};

/// `JSON.parse(text)`, or `None` where it would throw. Object keys come back
/// in V8's order: canonical array indexes first, ascending, then the rest in
/// insertion order.
pub fn parse(text: &str) -> Option<Json> {
    let mut value = Json::parse(text)?;
    order_keys(&mut value);
    Some(value)
}

fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u64>().ok().filter(|n| *n < u32::MAX as u64).map(|n| n as u32)
}

/// Put array-index keys first, ascending, recursively.
pub fn order_keys(value: &mut Json) {
    match value {
        Json::Arr(items) => items.iter_mut().for_each(order_keys),
        Json::Obj(entries) => {
            entries.iter_mut().for_each(|(_, v)| order_keys(v));
            if entries.iter().any(|(k, _)| array_index(k).is_some()) {
                let mut indexed: Vec<(String, Json)> = Vec::new();
                let mut named: Vec<(String, Json)> = Vec::new();
                for entry in entries.drain(..) {
                    if array_index(&entry.0).is_some() {
                        indexed.push(entry);
                    } else {
                        named.push(entry);
                    }
                }
                indexed.sort_by_key(|(k, _)| array_index(k));
                indexed.extend(named);
                *entries = indexed;
            }
        }
        _ => {}
    }
}

/// `JSON.stringify(value, null, 2)`.
pub fn pretty(value: &Json) -> String {
    stringify_pretty(value)
}

/// `obj[key]` on an object; `None` for a missing key or a non-object.
pub fn get<'a>(value: &'a Json, key: &str) -> Option<&'a Json> {
    value.get(key)
}

/// `obj.key = v` / `{ ...obj, key: v }`: an existing key keeps its place, a
/// new one goes last. A no-op on a non-object.
pub fn set(value: &mut Json, key: &str, item: Json) {
    if let Json::Obj(entries) = value {
        match entries.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1 = item,
            None => entries.push((key.to_owned(), item)),
        }
    }
}

/// `delete obj[key]`.
pub fn remove(value: &mut Json, key: &str) -> Option<Json> {
    if let Json::Obj(entries) = value {
        if let Some(at) = entries.iter().position(|(k, _)| k == key) {
            return Some(entries.remove(at).1);
        }
    }
    None
}

pub fn str_of(value: Option<&Json>) -> Option<&str> {
    value.and_then(Json::as_str)
}

/// JavaScript truthiness of a present value.
pub fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(Json::Str(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `a === b` for values read from JSON (distinct objects are never equal).
pub fn strict_eq(a: &Json, b: &Json) -> bool {
    match (a, b) {
        (Json::Null, Json::Null) => true,
        (Json::Bool(x), Json::Bool(y)) => x == y,
        (Json::Num(x), Json::Num(y)) => x == y,
        (Json::Str(x), Json::Str(y)) => x == y,
        _ => false,
    }
}

/// `String(value)` for a primitive.
pub fn to_js_string(value: &Json) -> String {
    match value {
        Json::Null => "null".to_owned(),
        Json::Bool(b) => b.to_string(),
        Json::Num(n) => number_string(*n),
        Json::Str(s) => s.clone(),
        Json::Arr(items) => items
            .iter()
            .map(|item| match item {
                Json::Null => String::new(),
                other => to_js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Json::Obj(_) => "[object Object]".to_owned(),
    }
}

/// `Number.prototype.toString()`, with `NaN` and the infinities.
pub fn number_string(n: f64) -> String {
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

/// `Number(text)` for a string.
pub fn string_to_number(text: &str) -> f64 {
    let t = crate::transcripts::turns::js_trim(text);
    if t.is_empty() {
        return 0.0;
    }
    let radix = |digits: &str, r: u32| {
        if digits.is_empty() {
            return f64::NAN;
        }
        digits
            .chars()
            .try_fold(0f64, |acc, c| c.to_digit(r).map(|d| acc * r as f64 + d as f64))
            .unwrap_or(f64::NAN)
    };
    let lower = t.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("0x") {
        return radix(rest, 16);
    }
    if let Some(rest) = lower.strip_prefix("0o") {
        return radix(rest, 8);
    }
    if let Some(rest) = lower.strip_prefix("0b") {
        return radix(rest, 2);
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let valid =
        t.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'));
    if !valid || lower.contains("inf") || lower.contains("nan") {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// `Number(value)`.
pub fn to_number(value: Option<&Json>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Json::Null) => 0.0,
        Some(Json::Bool(b)) => f64::from(u8::from(*b)),
        Some(Json::Num(n)) => *n,
        Some(Json::Str(s)) => string_to_number(s),
        Some(other) => string_to_number(&to_js_string(other)),
    }
}

/// `value + 1`: numeric addition, or string concatenation for a string or an
/// object.
pub fn plus_one(value: Option<&Json>) -> Json {
    match value {
        Some(Json::Str(s)) => Json::Str(format!("{s}1")),
        Some(other @ (Json::Arr(_) | Json::Obj(_))) => {
            Json::Str(format!("{}1", to_js_string(other)))
        }
        other => Json::Num(to_number(other) + 1.0),
    }
}

/// A number as `JSON.stringify` writes it (`null` when not finite).
pub fn num(n: f64) -> Json {
    Json::Num(n)
}

/// Length in UTF-16 code units, as `String.prototype.length` counts.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(0, n)` in UTF-16 code units (a split pair becomes U+FFFD).
pub fn utf16_prefix(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// A stable merge sort that, unlike `slice::sort_by`, never panics on a
/// comparator that is not a total order (V8's `Array.prototype.sort` does
/// not either).
pub fn stable_sort<T: Clone>(items: &mut Vec<T>, cmp: &impl Fn(&T, &T) -> std::cmp::Ordering) {
    if items.len() < 2 {
        return;
    }
    let right = items.split_off(items.len() / 2);
    let mut left = std::mem::take(items);
    let mut right = right;
    stable_sort(&mut left, cmp);
    stable_sort(&mut right, cmp);
    let mut out = Vec::with_capacity(left.len() + right.len());
    let (mut i, mut j) = (0, 0);
    while i < left.len() && j < right.len() {
        if cmp(&right[j], &left[i]) == std::cmp::Ordering::Less {
            out.push(right[j].clone());
            j += 1;
        } else {
            out.push(left[i].clone());
            i += 1;
        }
    }
    out.extend_from_slice(&left[i..]);
    out.extend_from_slice(&right[j..]);
    *items = out;
}
