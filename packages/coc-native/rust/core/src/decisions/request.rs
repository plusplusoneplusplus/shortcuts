//! Which decision requests are accepted.

use super::DANGEROUS_KEYS;
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;

const BACKENDS: [&str; 2] = ["copilot", "typesafe"];
const MAX_QUESTIONS: usize = 64;
const MAX_KEY: usize = 100;
const MAX_DEPTH: usize = 64;

/// The request with its backend filled in and its questions as a list in
/// request order, or every problem found.
pub fn validate(body: &Js) -> Result<Js, Vec<String>> {
    if !matches!(body, Js::Obj(_)) {
        return Err(vec!["request body must be a JSON object".into()]);
    }
    let mut errors = Vec::new();
    for (key, _) in body.js_entries() {
        if !["backend", "state", "questions"].contains(&key.as_str()) {
            errors.push(format!("unknown field '{key}'"));
        }
    }
    let backend = match body.prop("backend") {
        Js::Undef => "copilot".to_owned(),
        Js::Str(name) if BACKENDS.contains(&name.as_str()) => name,
        _ => {
            errors.push(format!("backend must be one of {}", BACKENDS.join(", ")));
            String::new()
        }
    };
    let state = body.prop("state");
    if matches!(state, Js::Str(_) | Js::Arr(_) | Js::Obj(_)) {
        check_json(&state, "state", 0, &mut errors);
    } else {
        let got = kind(&state);
        errors.push(format!("state must be a string, object, or array (got {got})"));
    }
    let mut questions = Vec::new();
    let asked = body.prop("questions");
    if matches!(asked, Js::Obj(_)) {
        let asked = asked.js_entries();
        if asked.is_empty() {
            errors.push("questions must not be empty".into());
        }
        if asked.len() > MAX_QUESTIONS {
            errors.push(format!("questions must not exceed {MAX_QUESTIONS} entries"));
        }
        for (id, raw) in asked {
            if check_key(id, "question id", &mut errors) {
                questions.extend(question(id, raw, &mut errors));
            }
        }
    } else {
        errors.push("questions must be an object mapping question id → question".into());
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(Js::obj(vec![
        ("backend", Js::Str(backend)),
        ("state", state),
        ("questions", Js::Arr(questions)),
    ]))
}

fn kind(value: &Js) -> &'static str {
    match value {
        Js::Undef => "undefined",
        Js::Null => "null",
        Js::Bool(_) => "boolean",
        Js::Num(_) => "number",
        Js::Str(_) => "string",
        Js::Arr(_) => "array",
        Js::Obj(_) => "object",
    }
}

/// Values nest at most 64 deep and never use a key JavaScript treats specially.
fn check_json(value: &Js, path: &str, depth: usize, errors: &mut Vec<String>) {
    if depth > MAX_DEPTH {
        errors.push(format!("{path} exceeds maximum nesting depth of {MAX_DEPTH}"));
        return;
    }
    match value {
        Js::Arr(items) => {
            for (index, item) in items.iter().enumerate() {
                check_json(item, &format!("{path}[{index}]"), depth + 1, errors);
            }
        }
        Js::Obj(_) => {
            for (key, item) in value.js_entries() {
                if DANGEROUS_KEYS.contains(&key.as_str()) {
                    errors.push(format!("{path} contains forbidden key '{key}'"));
                } else {
                    check_json(item, &format!("{path}.{key}"), depth + 1, errors);
                }
            }
        }
        _ => {}
    }
}

fn is_empty(value: &Js) -> bool {
    match value {
        Js::Undef | Js::Null => true,
        Js::Str(text) => js_trim(text).is_empty(),
        Js::Arr(items) => items.is_empty(),
        Js::Obj(entries) => entries.is_empty(),
        _ => false,
    }
}

fn check_key(key: &str, label: &str, errors: &mut Vec<String>) -> bool {
    let problem = if js_trim(key).is_empty() {
        format!("{label} must not be empty")
    } else if utf16_len(key) > MAX_KEY {
        format!("{label} '{}…' exceeds {MAX_KEY} characters", utf16_prefix(key, 20))
    } else if DANGEROUS_KEYS.contains(&key) {
        format!("{label} '{key}' is forbidden")
    } else {
        return true;
    };
    errors.push(problem);
    false
}

fn question(id: &str, raw: &Js, errors: &mut Vec<String>) -> Option<Js> {
    let path = format!("questions.{id}");
    if !matches!(raw, Js::Obj(_)) {
        errors.push(format!("{path} must be an object"));
        return None;
    }
    let before = errors.len();
    check_json(raw, &path, 0, errors);
    let instructions = raw.prop("instructions");
    if is_empty(&instructions) {
        errors.push(format!("{path}.instructions must not be empty"));
    }
    let criteria = raw.prop("criteria");
    let kind = raw.prop("type");
    let mut options = Js::Undef;
    match (super::text(&kind), &criteria) {
        ("noul", Js::Undef) => {}
        ("noul", Js::Obj(_)) => {
            for (key, _) in criteria.js_entries() {
                if key != "true" && key != "false" {
                    errors.push(format!("{path}.criteria has unknown key '{key}'"));
                }
            }
        }
        ("noul", _) => errors
            .push(format!("{path}.criteria must be an object with optional 'true'/'false' keys")),
        ("choice", Js::Obj(_)) => {
            let keys: Vec<&String> = criteria.js_entries().iter().map(|(key, _)| key).collect();
            if !(2..=64).contains(&keys.len()) {
                errors.push(format!("{path}.criteria must have 2-64 options"));
            }
            for key in &keys {
                check_key(key, &format!("{path} option"), errors);
            }
            options = Js::Arr(keys.into_iter().map(Js::str).collect());
        }
        ("choice", _) => {
            errors.push(format!("{path}.criteria must be an object mapping option → description"))
        }
        ("score", Js::Arr(levels)) => {
            if !(2..=10).contains(&levels.len()) {
                errors.push(format!("{path}.criteria must have 2-10 levels"));
            }
            for (index, level) in levels.iter().enumerate() {
                if is_empty(level) {
                    errors.push(format!("{path}.criteria[{index}] must not be empty"));
                }
            }
        }
        ("score", _) => {
            errors.push(format!("{path}.criteria must be an array of level descriptions"));
        }
        _ => errors.push(format!("{path}.type must be one of 'noul', 'choice', 'score'")),
    }
    (errors.len() == before).then(|| {
        Js::obj(vec![
            ("id", Js::str(id)),
            ("type", kind),
            ("instructions", instructions),
            ("criteria", criteria),
            ("options", options),
        ])
    })
}
