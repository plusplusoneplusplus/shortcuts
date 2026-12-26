//! The schedule create (POST) and update (PATCH) bodies to typed schedule
//! fields: `schedule-request-parser.ts` in coc before the port.
//!
//! Both bodies share one field vocabulary (`targetType`, `mode`, `provider`,
//! `status`, `onFailure`, `outputFolder`, `model`, `chatPolicy`), so they
//! share these validators. Error messages are the API contract and are kept
//! verbatim, `${value}` interpolation included (JavaScript `String(value)`).
//!
//! A parsed value is an ordered list of [`Field`]s: a key with a value, or a
//! key present with the value `undefined` (an update that clears a field).

use serde_json::Value;

use super::{js_string, js_trim, truthy};
use crate::agent_rules::models::mismatch;
use crate::cron::CronClock;
use crate::shared_helpers;
use crate::transcripts::json::Json;

/// The chat policies a schedule accepts.
pub const SCHEDULE_CHAT_POLICIES: [&str; 2] = ["new-per-run", "one-per-item"];
const STATUSES: [&str; 3] = ["active", "paused", "stopped"];
const ON_FAILURE: [&str; 2] = ["notify", "stop"];
const TARGET_TYPES: [&str; 2] = ["prompt", "script"];
const PROVIDERS: [&str; 4] = ["copilot", "codex", "claude", "freehand"];

/// One key of a parsed body, in insertion order. `None` is `undefined`.
pub type Field = (String, Option<Json>);

/// The parsed fields, or the 400 message.
pub type ParseResult = Result<Vec<Field>, String>;

fn one_of(value: Option<&Json>, allowed: &[&str]) -> bool {
    matches!(value, Some(Json::Str(s)) if allowed.contains(&s.as_str()))
}

/// `normalizeChatMode`: the legacy chat-mode map (`plan` and `sentinel` are Ask).
pub fn normalize_chat_mode(mode: Option<&Json>) -> Option<&'static str> {
    match mode {
        Some(Json::Str(s)) => match s.as_str() {
            "ask" | "plan" | "sentinel" => Some("ask"),
            "autopilot" => Some("autopilot"),
            "ralph" => Some("ralph"),
            _ => None,
        },
        _ => None,
    }
}

/// `normalizeScheduleMode`: a mode a REST caller may set (`ralph` excluded).
pub fn normalize_schedule_mode(mode: Option<&Json>) -> Option<&'static str> {
    normalize_chat_mode(mode).filter(|mode| *mode != "ralph")
}

/// `normalizeScheduleProvider`: a supported provider id, else `None`.
pub fn normalize_schedule_provider(provider: Option<&Json>) -> Option<&'static str> {
    match provider {
        Some(Json::Str(s)) => PROVIDERS.iter().copied().find(|p| p == s),
        _ => None,
    }
}

fn normalize_chat_policy(policy: Option<&Json>) -> Option<Json> {
    one_of(policy, &["one-per-item"]).then(|| Json::Str("one-per-item".into()))
}

fn chat_policy_error(policy: Option<&Json>) -> Option<String> {
    match policy {
        None | Some(Json::Null) => None,
        Some(value) if one_of(Some(value), &SCHEDULE_CHAT_POLICIES) => None,
        Some(value) => Some(format!(
            "Invalid chatPolicy: {}. Valid values: {}",
            js_string(value),
            SCHEDULE_CHAT_POLICIES.join(", ")
        )),
    }
}

/// `optionalTrimmed`: a truthy value as trimmed text, unless that is empty.
fn optional_trimmed(value: Option<&Json>) -> Option<Json> {
    if !truthy(value) {
        return None;
    }
    let text = js_string(value?);
    let trimmed = js_trim(&text);
    (!trimmed.is_empty()).then(|| Json::Str(trimmed.to_owned()))
}

/// A create body's cron: the full check, with the reason.
fn validate_optional_cron(cron: Option<&Json>, clock: &CronClock) -> Option<String> {
    match cron {
        None | Some(Json::Null) => None,
        Some(Json::Str(s)) if s.is_empty() => None,
        Some(Json::Str(s)) => clock.validate(s).err().map(|error| error.to_string()),
        Some(value) => Some(format!("Invalid cron expression: {}", js_string(value))),
    }
}

/// An update body's cron: only its shape. The stored schedule decides whether
/// it changed, and only a changed expression has to pass the check, so a
/// schedule saved before the check existed can still be renamed or paused.
fn validate_update_cron(cron: Option<&Json>, clock: &CronClock) -> Option<String> {
    match cron {
        None | Some(Json::Null) => None,
        Some(Json::Str(s)) if s.is_empty() || !js_trim(s).is_empty() => None,
        Some(Json::Str(s)) => clock.validate(s).err().map(|error| error.to_string()),
        Some(value) => Some(format!("Invalid cron expression: {}", js_string(value))),
    }
}

/// `parseRepoEventTriggers(body.events)`: the triggers, or the error.
pub(super) fn parse_events(events: Option<&Json>) -> Result<Vec<Json>, String> {
    let raw = events.map(json_to_value).unwrap_or(Value::Null);
    let parsed = shared_helpers::call("parseRepoEventTriggers", &Value::Array(vec![raw]))?;
    if parsed["ok"] != Value::Bool(true) {
        return Err(parsed["error"].as_str().unwrap_or_default().to_owned());
    }
    Ok(match value_to_json(&parsed["value"]) {
        Json::Arr(items) => items,
        _ => Vec::new(),
    })
}

fn json_to_value(json: &Json) -> Value {
    serde_json::from_str(&json.stringify()).unwrap_or(Value::Null)
}

fn value_to_json(value: &Value) -> Json {
    Json::parse(&value.to_string()).unwrap_or(Json::Null)
}

fn display(value: Option<&Json>) -> String {
    value.map(js_string).unwrap_or_else(|| "undefined".to_owned())
}

/// The enum-ish fields create and update share, as update reports them.
fn validate_shared_fields(body: &Json) -> Option<String> {
    let on_failure = body.get("onFailure");
    if truthy(on_failure) && !one_of(on_failure, &ON_FAILURE) {
        return Some(format!("Invalid onFailure: {}", display(on_failure)));
    }
    let status = body.get("status");
    if truthy(status) && !one_of(status, &STATUSES) {
        return Some(format!("Invalid status: {}", display(status)));
    }
    let target_type = body.get("targetType");
    if target_type.is_some() && !one_of(target_type, &TARGET_TYPES) {
        return Some(format!(
            "Invalid targetType: {}. Valid values: prompt, script",
            display(target_type)
        ));
    }
    let mode = body.get("mode");
    if mode.is_some() && normalize_schedule_mode(mode).is_none() {
        return Some(format!("Invalid mode: {}. Valid values: ask, autopilot", display(mode)));
    }
    chat_policy_error(body.get("chatPolicy"))
}

fn non_blank_string(value: Option<&Json>) -> bool {
    matches!(value, Some(Json::Str(s)) if !js_trim(s).is_empty())
}

fn provider_error(provider: Option<&Json>) -> String {
    format!(
        "Invalid provider: {}. Valid values: copilot, codex, claude, freehand",
        display(provider)
    )
}

/// `validateScheduleInput`: the create body's checks, first failure wins.
pub fn validate_schedule_input(body: &Json) -> Result<(), String> {
    validate_schedule_input_in(body, &CronClock::system())
}

/// [`validate_schedule_input`] judging the cron in the schedule's own zone.
pub fn validate_schedule_input_in(body: &Json, clock: &CronClock) -> Result<(), String> {
    if !non_blank_string(body.get("name")) {
        return Err("Missing required field: name".into());
    }
    if !non_blank_string(body.get("target")) {
        return Err("Missing required field: target".into());
    }
    if let Some(error) = validate_optional_cron(body.get("cron"), clock) {
        return Err(error);
    }
    parse_events(body.get("events"))?;
    let on_failure = body.get("onFailure");
    if truthy(on_failure) && !one_of(on_failure, &ON_FAILURE) {
        return Err(format!(
            "Invalid onFailure: {}. Valid values: notify, stop",
            display(on_failure)
        ));
    }
    let status = body.get("status");
    if truthy(status) && !one_of(status, &STATUSES) {
        return Err(format!(
            "Invalid status: {}. Valid values: active, paused, stopped",
            display(status)
        ));
    }
    let target_type = body.get("targetType");
    if target_type.is_some() && !one_of(target_type, &TARGET_TYPES) {
        return Err(format!(
            "Invalid targetType: {}. Valid values: prompt, script",
            display(target_type)
        ));
    }
    let mode = body.get("mode");
    if mode.is_some() && normalize_schedule_mode(mode).is_none() {
        return Err(format!("Invalid mode: {}. Valid values: ask, autopilot", display(mode)));
    }
    if let Some(error) = chat_policy_error(body.get("chatPolicy")) {
        return Err(error);
    }
    let provider = body.get("provider");
    if provider.is_some() && normalize_schedule_provider(provider).is_none() {
        return Err(provider_error(provider));
    }
    Ok(())
}

fn text(value: &'static str) -> Option<Json> {
    Some(Json::Str(value.into()))
}

fn or_default(value: Option<&Json>, default: &'static str) -> Option<Json> {
    if truthy(value) {
        value.cloned()
    } else {
        text(default)
    }
}

fn trimmed_string(value: Option<&Json>) -> Option<Json> {
    value.map(|value| Json::Str(js_trim(&js_string(value)).to_owned()))
}

/// Refuses a model that the schedule's own agent can't run. A schedule
/// without an agent has none to compare with.
fn check_model_fits(body: &Json) -> Result<(), String> {
    if matches!(body.get("targetType"), Some(Json::Str(kind)) if kind == "script") {
        return Ok(());
    }
    let model = match body.get("model") {
        Some(Json::Str(model)) => js_trim(model),
        _ => return Ok(()),
    };
    match normalize_schedule_provider(body.get("provider")) {
        Some(provider) => mismatch(provider, model).map_or(Ok(()), Err),
        None => Ok(()),
    }
}

/// `parseScheduleCreateBody`: the create fields with every default applied.
pub fn parse_schedule_create_body(body: &Json) -> ParseResult {
    parse_schedule_create_body_in(body, &CronClock::system())
}

/// [`parse_schedule_create_body`] judging the cron in the schedule's own zone.
pub fn parse_schedule_create_body_in(body: &Json, clock: &CronClock) -> ParseResult {
    validate_schedule_input_in(body, clock)?;
    check_model_fits(body)?;
    let events = parse_events(body.get("events"))?;
    let mut fields: Vec<Field> = vec![
        ("name".into(), trimmed_string(body.get("name"))),
        ("target".into(), trimmed_string(body.get("target"))),
        ("cron".into(), optional_trimmed(body.get("cron"))),
    ];
    if !events.is_empty() {
        fields.push(("events".into(), Some(Json::Arr(events))));
    }
    let params = body.get("params");
    fields.extend([
        (
            "params".into(),
            if truthy(params) { params.cloned() } else { Some(Json::Obj(Vec::new())) },
        ),
        ("onFailure".into(), or_default(body.get("onFailure"), "notify")),
        ("status".into(), or_default(body.get("status"), "active")),
        ("targetType".into(), or_default(body.get("targetType"), "prompt")),
        ("outputFolder".into(), optional_trimmed(body.get("outputFolder"))),
        ("model".into(), optional_trimmed(body.get("model"))),
        ("mode".into(), text(normalize_schedule_mode(body.get("mode")).unwrap_or("autopilot"))),
        ("provider".into(), normalize_schedule_provider(body.get("provider")).and_then(text)),
        ("chatPolicy".into(), normalize_chat_policy(body.get("chatPolicy"))),
    ]);
    Ok(fields)
}

/// `parseScheduleUpdateBody`: only the keys the body has, so an omitted field
/// never clears a stored value.
pub fn parse_schedule_update_body(body: &Json) -> ParseResult {
    parse_schedule_update_body_in(body, &CronClock::system())
}

/// [`parse_schedule_update_body`] judging the cron in the schedule's own zone.
pub fn parse_schedule_update_body_in(body: &Json, clock: &CronClock) -> ParseResult {
    if let Some(error) = validate_update_cron(body.get("cron"), clock) {
        return Err(error);
    }
    if let Some(error) = validate_shared_fields(body) {
        return Err(error);
    }
    check_model_fits(body)?;
    let events = parse_events(body.get("events"))?;

    // A blank/null provider clears a pinned provider.
    let provider = body.get("provider");
    let clears_provider = matches!(provider, Some(Json::Null))
        || matches!(provider, Some(Json::Str(s)) if s.is_empty());
    if provider.is_some() && !clears_provider && normalize_schedule_provider(provider).is_none() {
        return Err(provider_error(provider));
    }

    let mut fields: Vec<Field> = Vec::new();
    let mut push = |key: &str, value: Option<Json>| fields.push((key.to_owned(), value));
    if truthy(body.get("name")) {
        push("name", trimmed_string(body.get("name")));
    }
    if truthy(body.get("target")) {
        push("target", trimmed_string(body.get("target")));
    }
    match body.get("cron") {
        Some(Json::Null) => push("cron", Some(Json::Null)),
        Some(Json::Str(s)) if s.is_empty() => push("cron", Some(Json::Null)),
        Some(cron) => push("cron", trimmed_string(Some(cron))),
        None => {}
    }
    if body.get("events").is_some() {
        push("events", Some(if events.is_empty() { Json::Null } else { Json::Arr(events) }));
    }
    if let Some(params) = body.get("params") {
        push("params", Some(params.clone()));
    }
    if truthy(body.get("onFailure")) {
        push("onFailure", body.get("onFailure").cloned());
    }
    if truthy(body.get("status")) {
        push("status", body.get("status").cloned());
    }
    if let Some(target_type) = body.get("targetType") {
        push("targetType", Some(target_type.clone()));
    }
    if body.get("outputFolder").is_some() {
        push("outputFolder", optional_trimmed(body.get("outputFolder")));
    }
    if body.get("model").is_some() {
        push("model", optional_trimmed(body.get("model")));
    }
    if body.get("mode").is_some() {
        push("mode", normalize_schedule_mode(body.get("mode")).and_then(text));
    }
    if provider.is_some() {
        push("provider", normalize_schedule_provider(provider).and_then(text));
    }
    if body.get("chatPolicy").is_some() {
        push("chatPolicy", normalize_chat_policy(body.get("chatPolicy")));
    }
    Ok(fields)
}

/// A parse result as JSON: `{ ok: true, entries: [[key, value] | [key]] }`
/// or `{ ok: false, error }`.
pub fn parse_result_json(result: &ParseResult) -> Json {
    match result {
        Ok(fields) => Json::Obj(vec![
            ("ok".into(), Json::Bool(true)),
            (
                "entries".into(),
                Json::Arr(
                    fields
                        .iter()
                        .map(|(key, value)| {
                            let mut pair = vec![Json::Str(key.clone())];
                            pair.extend(value.clone());
                            Json::Arr(pair)
                        })
                        .collect(),
                ),
            ),
        ]),
        Err(error) => Json::Obj(vec![
            ("ok".into(), Json::Bool(false)),
            ("error".into(), Json::Str(error.clone())),
        ]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(text: &str) -> Json {
        Json::parse(text).unwrap()
    }

    #[test]
    fn update_keeps_a_cleared_provider_as_undefined() {
        let fields = parse_schedule_update_body(&body(r#"{"provider":""}"#)).unwrap();
        assert_eq!(fields, vec![("provider".to_owned(), None)]);
    }

    #[test]
    fn a_model_the_schedules_agent_cannot_run_is_refused() {
        let create = |provider: &str, model: &str| {
            let text = format!(
                r#"{{"name":"n","target":"t","cron":"0 9 * * *","provider":"{provider}","model":"{model}"}}"#
            );
            parse_schedule_create_body(&body(&text))
        };
        let update = |provider: &str, model: &str| {
            let text = format!(r#"{{"provider":"{provider}","model":"{model}"}}"#);
            parse_schedule_update_body(&body(&text))
        };
        for (provider, name, model) in [
            ("claude", "Claude", "no-such-model-xyz"),
            ("codex", "Codex", "claude-sonnet-4.6"),
            ("copilot", "Copilot", "codex-mini"),
        ] {
            let said = format!(
                "The model {model} can't be used with {name}. Pick one of {name}'s models, or leave the model out."
            );
            assert_eq!(create(provider, model).unwrap_err(), said);
            assert_eq!(update(provider, model).unwrap_err(), said);
        }
        for (provider, model) in [
            ("claude", "claude-something-new"),
            ("codex", "gpt-9-new"),
            ("copilot", "no-such-model-xyz"),
            ("claude", ""),
            ("codex", "default"),
        ] {
            assert!(create(provider, model).is_ok(), "{provider} {model}");
            assert!(update(provider, model).is_ok(), "{provider} {model}");
        }
        // With no agent named there is none to refuse the model.
        let bare = parse_schedule_update_body(&body(r#"{"model":"no-such-model-xyz"}"#));
        assert!(bare.is_ok());
    }

    #[test]
    fn create_reports_the_first_failure() {
        let error = parse_schedule_create_body(&body(r#"{"name":"n","target":"t","status":"x"}"#));
        assert_eq!(error.unwrap_err(), "Invalid status: x. Valid values: active, paused, stopped");
    }
}
