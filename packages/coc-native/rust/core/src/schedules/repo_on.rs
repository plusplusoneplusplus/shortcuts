//! The `on:` block of a repo automation file (`.github/schedules/*.yaml`),
//! written GitHub Actions style:
//!
//! ```yaml
//! on:
//!   schedule: "0 9 * * 1-5"
//!   pull_request:
//!     types: [opened, ready_for_review]
//!     base: main                          # equals
//!     labels: { not_one_of: [skip-review] }
//! ```
//!
//! A filter value is a string (equals), a list (one_of) or a one-key map
//! naming the operator. Event triggers are validated by the shared
//! `parseRepoEventTriggers` rules. The API trigger is never in YAML.

use serde_json::Value;

use super::{js_string, js_trim, set_key};
use crate::shared_helpers;
use crate::transcripts::json::Json;

const KINDS: [&str; 4] = ["pull_request", "issues", "release", "workflow_run"];
const OPS: [&str; 6] = ["equals", "contains", "starts_with", "one_of", "not_one_of", "matches"];

/// The timer and event triggers an `on:` block declares.
#[derive(Clone, Debug, PartialEq)]
pub struct RepoScheduleTriggers {
    pub cron: Option<String>,
    /// Triggers as `parseRepoEventTriggers` returns them.
    pub events: Vec<Json>,
}

fn to_value(json: &Json) -> Value {
    match json {
        Json::Null => Value::Null,
        Json::Bool(value) => Value::Bool(*value),
        Json::Num(value) => serde_json::Number::from_f64(*value).map_or(Value::Null, Value::Number),
        Json::Str(value) => Value::String(value.clone()),
        Json::Arr(items) => Value::Array(items.iter().map(to_value).collect()),
        Json::Obj(entries) => Value::Object(
            entries.iter().map(|(key, value)| (key.clone(), to_value(value))).collect(),
        ),
    }
}

fn from_value(value: &Value) -> Json {
    match value {
        Value::Null => Json::Null,
        Value::Bool(value) => Json::Bool(*value),
        Value::Number(value) => Json::Num(value.as_f64().unwrap_or(f64::NAN)),
        Value::String(value) => Json::Str(value.clone()),
        Value::Array(items) => Json::Arr(items.iter().map(from_value).collect()),
        Value::Object(entries) => {
            Json::Obj(entries.iter().map(|(key, value)| (key.clone(), from_value(value))).collect())
        }
    }
}

fn strings(items: &[Json]) -> Json {
    Json::Arr(items.iter().map(|item| Json::Str(js_string(item))).collect())
}

fn filter_from_yaml(field: &str, value: &Json, location: &str) -> Result<Json, String> {
    let filter = |op: &str, value: Json| {
        Json::Obj(vec![
            ("field".to_owned(), Json::Str(field.to_owned())),
            ("op".to_owned(), Json::Str(op.to_owned())),
            ("value".to_owned(), value),
        ])
    };
    match value {
        Json::Str(_) | Json::Num(_) | Json::Bool(_) => {
            Ok(filter("equals", Json::Str(js_string(value))))
        }
        Json::Arr(items) => Ok(filter("one_of", strings(items))),
        Json::Obj(entries) => {
            let op = entries.first().map(|(key, _)| key.as_str()).unwrap_or_default();
            if entries.len() != 1 || !OPS.contains(&op) {
                return Err(format!(
                    "{location} must be a value, a list, or one of: {}",
                    OPS.join(", ")
                ));
            }
            let inner = match &entries[0].1 {
                Json::Arr(items) => strings(items),
                other => Json::Str(js_string(other)),
            };
            Ok(filter(op, inner))
        }
        Json::Null => Err(format!("{location} must be a value, a list, or an operator map")),
    }
}

/// Parse an untrusted `on:` value. A missing (`null`) block means no timer
/// and no events.
pub fn parse_on_block(raw: &Json) -> Result<RepoScheduleTriggers, String> {
    let entries = match raw {
        Json::Null => return Ok(RepoScheduleTriggers { cron: None, events: Vec::new() }),
        Json::Obj(entries) => entries,
        _ => return Err("on must be a map".to_owned()),
    };
    let mut cron = None;
    let mut events = Vec::new();
    for (key, value) in entries {
        if key == "schedule" {
            match value {
                Json::Str(text) if !js_trim(text).is_empty() => {
                    cron = Some(js_trim(text).to_owned())
                }
                _ => return Err("on.schedule must be a cron string".to_owned()),
            }
            continue;
        }
        if !KINDS.contains(&key.as_str()) {
            return Err(format!("on.{key} is not supported; use schedule, {}", KINDS.join(", ")));
        }
        let body: &[(String, Json)] = match value {
            Json::Null => &[],
            Json::Obj(body) => body,
            _ => return Err(format!("on.{key} must be a map")),
        };
        let types = match body.iter().find(|(field, _)| field == "types") {
            None => None,
            Some((_, Json::Arr(items))) => Some(strings(items)),
            Some(_) => return Err(format!("on.{key}.types must be a list")),
        };
        let mut filters = Vec::new();
        for (field, filter_value) in body.iter().filter(|(field, _)| field != "types") {
            filters.push(filter_from_yaml(field, filter_value, &format!("on.{key}.{field}"))?);
        }
        let mut trigger = vec![("event".to_owned(), Json::Str(key.clone()))];
        if let Some(types) = types {
            trigger.push(("actions".to_owned(), types));
        }
        if !filters.is_empty() {
            trigger.push(("filters".to_owned(), Json::Arr(filters)));
        }
        events.push(Json::Obj(trigger));
    }
    let parsed = shared_helpers::call(
        "parseRepoEventTriggers",
        &Value::Array(vec![to_value(&Json::Arr(events))]),
    )?;
    if parsed["ok"] != Value::Bool(true) {
        let error = parsed["error"].as_str().unwrap_or_default();
        return Err(strip_events_index(error));
    }
    let events = match from_value(&parsed["value"]) {
        Json::Arr(items) => items,
        _ => Vec::new(),
    };
    Ok(RepoScheduleTriggers { cron, events })
}

/// `error.replace(/^events\[\d+\]/, 'on')`.
fn strip_events_index(error: &str) -> String {
    if let Some(rest) = error.strip_prefix("events[") {
        let digits = rest.chars().take_while(char::is_ascii_digit).count();
        if digits > 0 && rest[digits..].starts_with(']') {
            return format!("on{}", &rest[digits + 1..]);
        }
    }
    error.to_owned()
}

fn field<'a>(object: &'a Json, key: &str) -> Option<&'a Json> {
    object.get(key)
}

fn filter_to_yaml(filter: &Json) -> Json {
    let op = field(filter, "op").and_then(Json::as_str);
    let value = field(filter, "value").cloned().unwrap_or(Json::Null);
    match op {
        Some("equals") => value,
        Some("one_of") if matches!(value, Json::Arr(_)) => value,
        _ => Json::Obj(vec![(op.map_or_else(|| "undefined".to_owned(), str::to_owned), value)]),
    }
}

/// Why a repo automation can't hold these events, or `None` when it can: a
/// YAML map holds one trigger per event kind.
pub fn repo_on_block_error(events: &[Json]) -> Option<String> {
    let kinds: Vec<String> = events
        .iter()
        .map(|trigger| {
            field(trigger, "event").map(js_string).unwrap_or_else(|| "undefined".to_owned())
        })
        .collect();
    let duplicate = kinds
        .iter()
        .enumerate()
        .find(|(index, kind)| kinds.iter().position(|other| other == *kind) != Some(*index))?
        .1;
    Some(format!(
        "A repo automation file has one on.{duplicate} entry; combine those triggers into one"
    ))
}

/// The `on:` block for a schedule's timer and events, or `None` when it has
/// neither. Callers check [`repo_on_block_error`] first.
pub fn to_on_block(cron: Option<&str>, events: &[Json]) -> Option<Json> {
    let mut block: Vec<(String, Json)> = Vec::new();
    if let Some(cron) = cron.filter(|cron| !cron.is_empty()) {
        block.push(("schedule".to_owned(), Json::Str(cron.to_owned())));
    }
    for trigger in events {
        let mut body: Vec<(String, Json)> = Vec::new();
        if let Some(Json::Arr(actions)) = field(trigger, "actions") {
            if !actions.is_empty() {
                body.push(("types".to_owned(), Json::Arr(actions.clone())));
            }
        }
        if let Some(Json::Arr(filters)) = field(trigger, "filters") {
            for filter in filters {
                let name =
                    field(filter, "field").map(js_string).unwrap_or_else(|| "undefined".to_owned());
                set_key(&mut body, &name, filter_to_yaml(filter));
            }
        }
        let kind = field(trigger, "event").map(js_string).unwrap_or_else(|| "undefined".to_owned());
        let value = if body.is_empty() { Json::Null } else { Json::Obj(body) };
        set_key(&mut block, &kind, value);
    }
    (!block.is_empty()).then_some(Json::Obj(block))
}
