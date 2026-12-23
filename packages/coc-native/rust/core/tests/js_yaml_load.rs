//! js-yaml's `load` against what js-yaml itself made of the corpus
//! (`fixtures/js_yaml/generate-golden.cjs`).

use std::collections::HashMap;

use coc_native_core::js_yaml_load::{load, load_utf16, Document, Mapping, Value};
use coc_native_core::transcripts::json::{write_js_number, write_js_string};

/// `JSON.stringify` of a string that may hold half a surrogate pair.
fn quote(units: &[u16]) -> String {
    let mut out = String::from("\"");
    for decoded in char::decode_utf16(units.iter().copied()) {
        match decoded {
            Ok(c) => {
                let mut one = String::new();
                write_js_string(&mut one, &c.to_string());
                out.push_str(&one[1..one.len() - 1]);
            }
            Err(lone) => out.push_str(&format!("\\u{:04x}", lone.unpaired_surrogate())),
        }
    }
    out.push('"');
    out
}

fn number(value: f64) -> String {
    let mut out = String::from("#");
    match value {
        value if value.is_nan() => out.push_str("NaN"),
        value if value.is_infinite() => {
            out.push_str(if value > 0.0 { "Infinity" } else { "-Infinity" })
        }
        value if value == 0.0 && value.is_sign_negative() => out.push_str("-0"),
        value => write_js_number(&mut out, value),
    }
    out
}

/// `Object.keys` order: array indexes ascending, then the rest as written.
fn key_order(mapping: &Mapping) -> Vec<&(std::sync::Arc<[u16]>, Value)> {
    let index = |key: &[u16]| {
        let text = String::from_utf16(key).ok()?;
        text.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == text)
    };
    let mut entries: Vec<_> = mapping.entries().iter().collect();
    entries.sort_by_key(|(key, _)| index(key).map_or(u64::MAX, u64::from));
    entries
}

/// The generator's `describe`.
fn describe(
    document: &Document,
    value: &Value,
    seen: &mut HashMap<(bool, usize), usize>,
) -> String {
    let id = match value {
        Value::Null => return "null".to_owned(),
        Value::Bool(value) => return value.to_string(),
        Value::Num(value) => return number(*value),
        Value::Str(text) => return quote(text),
        Value::Date(ms) => return format!("date({ms})"),
        Value::Binary(bytes) => {
            let bytes: Vec<String> = bytes.iter().map(u8::to_string).collect();
            return format!("bytes({})", bytes.join(","));
        }
        Value::Seq(id) => (true, *id),
        Value::Map(id) => (false, *id),
    };
    if let Some(name) = seen.get(&id) {
        return format!("*{name}");
    }
    let name = seen.len();
    seen.insert(id, name);
    if id.0 {
        let items: Vec<String> =
            document.sequences[id.1].iter().map(|item| describe(document, item, seen)).collect();
        return format!("&{name}[{}]", items.join(","));
    }
    let entries: Vec<String> = key_order(&document.mappings[id.1])
        .into_iter()
        .map(|(key, value)| format!("{}:{}", quote(key), describe(document, value, seen)))
        .collect();
    format!("&{name}{{{}}}", entries.join(","))
}

fn outcome(text: &str) -> String {
    match load(text) {
        Err(error) => format!("! {error}"),
        Ok(None) => "= undefined".to_owned(),
        Ok(Some(document)) => {
            format!("= {}", describe(&document, &document.root, &mut HashMap::new()))
        }
    }
}

#[test]
fn every_text_loads_as_js_yaml_loads_it() {
    // A date used as a key is spelled in the local time zone.
    std::env::set_var("TZ", "UTC");
    let golden: Vec<(String, String)> =
        serde_json::from_str(include_str!("fixtures/js_yaml/load-golden.json")).unwrap();
    assert!(golden.len() > 1_900);
    let wrong: Vec<String> = golden
        .iter()
        .filter_map(|(text, expected)| {
            let actual = outcome(text);
            (actual != *expected)
                .then(|| format!("{text:?}\n  expected {expected}\n  actual   {actual}"))
        })
        .collect();
    assert!(
        wrong.is_empty(),
        "{} differ:\n{}",
        wrong.len(),
        wrong[..wrong.len().min(12)].join("\n")
    );
}

#[test]
fn half_a_surrogate_pair_is_not_printable() {
    let error = load_utf16(vec![0x61, 0xD83D, 0x62]).unwrap_err();
    assert_eq!(error.reason, "the stream contains non-printable characters");
}

#[test]
fn nesting_stops_before_the_stack_does() {
    let error = load(&"[".repeat(100_000)).unwrap_err();
    assert_eq!(error.reason, "nesting exceeded maxDepth (100)");
}

#[test]
fn a_mapping_finds_its_keys() {
    let document = load("a: 1\nb: two").unwrap().unwrap();
    let Value::Map(root) = document.root else { panic!("a mapping") };
    assert!(matches!(document.mappings[root].get("b"), Some(Value::Str(_))));
    assert!(document.mappings[root].get("c").is_none());
}
