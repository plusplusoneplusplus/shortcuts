//! Creating a PR watch (`create-trigger-service.ts`): request validation
//! with its messages, the trigger record a request builds (defaults, TTL,
//! first tick) and reuse of the chat's existing monitor for the same PR.
//!
//! The request body crosses as JSON; a non-finite number crosses as
//! `{ "__jsNumber": "NaN" | "Infinity" | "-Infinity" }` so `typeof` and
//! `String()` answer as they did on the JavaScript value.

use serde::Serialize;
use serde_json::{Map, Value};

use super::js_text::trim;
use super::lifecycle::{
    is_trigger_expired, iso_from_ms, js_number, Patch, PatchOp, Trigger,
    DEFAULT_CI_POLL_INTERVAL_MS, DEFAULT_TRIGGER_TTL_MS, MIN_POLL_INTERVAL_MS,
};

const NUMBER_MARKER: &str = "__jsNumber";

fn marker(map: &Map<String, Value>) -> Option<f64> {
    if map.len() != 1 {
        return None;
    }
    match map.get(NUMBER_MARKER)?.as_str()? {
        "NaN" => Some(f64::NAN),
        "Infinity" => Some(f64::INFINITY),
        "-Infinity" => Some(f64::NEG_INFINITY),
        _ => None,
    }
}

/// The number a value holds (`typeof value === 'number'`).
fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::Object(map) => marker(map),
        _ => None,
    }
}

/// `typeof value === 'object' && value !== null` (arrays included).
fn is_object(value: &Value) -> bool {
    number(value).is_none() && matches!(value, Value::Object(_) | Value::Array(_))
}

/// JavaScript truthiness.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        _ => number(value).is_none_or(|n| n != 0.0 && !n.is_nan()),
    }
}

/// `value[key]` (`None` is `undefined`); only plain objects have the
/// properties read here.
fn get<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    match value? {
        Value::Object(map) if marker(map).is_none() => map.get(key),
        _ => None,
    }
}

/// `String(value)`.
fn js_string(value: Option<&Value>) -> String {
    let Some(value) = value else {
        return "undefined".into();
    };
    if let Some(n) = number(value) {
        return crate::devtunnel::js::number_string(n);
    }
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| if item.is_null() { String::new() } else { js_string(Some(item)) })
            .collect::<Vec<_>>()
            .join(","),
        _ => "[object Object]".into(),
    }
}

fn non_empty_string(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|text| !trim(text).is_empty())
}

fn is_str(value: Option<&Value>, expected: &str) -> bool {
    value.and_then(Value::as_str) == Some(expected)
}

/// Validate a create request: only an unbound `condition-monitor` /
/// `ci-failure` event with the `send-message` action. The error message,
/// or `None` when valid.
pub fn validate_create_trigger_body(body: &Value) -> Option<String> {
    let body = Some(body);
    if get(body, "binding").is_some()
        || get(body, "delivery").is_some()
        || get(body, "outcome").is_some()
    {
        return Some("Sentinel rules require the owner-scoped Sentinel To-do trigger API".into());
    }
    if non_empty_string(get(body, "processId")).is_none() {
        return Some("processId must be a non-empty string".into());
    }
    let event = get(body, "event");
    if !event.is_some_and(|event| truthy(event) && is_object(event)) {
        return Some("event is required".into());
    }
    let kind = get(event, "type");
    if !is_str(kind, "condition-monitor") {
        return Some(format!(
            "Unsupported event.type: {}. Only 'condition-monitor' is supported",
            js_string(kind)
        ));
    }
    let monitor = get(event, "monitor");
    if !is_str(monitor, "ci-failure") {
        return Some(format!(
            "Unsupported event.monitor: {}. Only 'ci-failure' is supported",
            js_string(monitor)
        ));
    }
    if non_empty_string(get(event, "originId")).is_none() {
        return Some("event.originId must be a non-empty string".into());
    }
    if non_empty_string(get(event, "prId")).is_none() {
        return Some("event.prId must be a non-empty string".into());
    }
    if let Some(scope) = get(event, "repairScope") {
        if scope.as_str() != Some("ci") && scope.as_str() != Some("ci-and-conflicts") {
            return Some("event.repairScope must be ci or ci-and-conflicts".into());
        }
    }
    if let Some(poll) = get(event, "pollIntervalMs") {
        // `NaN < MIN` is false, so NaN passes as the old check let it.
        if number(poll).is_none_or(|n| n < MIN_POLL_INTERVAL_MS) {
            return Some(format!(
                "event.pollIntervalMs must be a number ≥ {}",
                MIN_POLL_INTERVAL_MS as i64
            ));
        }
    }
    // No action: the defaults apply.
    get(body, "action").and_then(validate_action)
}

fn validate_action(action: &Value) -> Option<String> {
    if !is_object(action) {
        return Some("action must be an object".into());
    }
    let action = Some(action);
    if let Some(kind) = get(action, "type") {
        if kind.as_str() != Some("send-message") {
            return Some(format!(
                "Unsupported action.type: {}. Only 'send-message' is supported",
                js_string(Some(kind))
            ));
        }
    }
    if let Some(mode) = get(action, "mode") {
        if mode.as_str() != Some("autopilot") {
            return Some(format!(
                "Unsupported action.mode: {}. Only 'autopilot' is supported",
                js_string(Some(mode))
            ));
        }
    }
    if get(action, "prompt").is_some_and(|prompt| !prompt.is_string()) {
        return Some("action.prompt must be a string".into());
    }
    if get(action, "processId").is_some() && non_empty_string(get(action, "processId")).is_none() {
        return Some("action.processId must be a non-empty string".into());
    }
    None
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BuiltEvent<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    monitor: &'static str,
    origin_id: &'a Value,
    pr_id: String,
    poll_interval_ms: Value,
    last_seen_checks: Map<String, Value>,
    repair_scope: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BuiltAction<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    process_id: &'a str,
    prompt: &'a str,
    mode: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BuiltTrigger<'a> {
    id: &'a str,
    workspace_id: &'a str,
    process_id: &'a str,
    status: &'static str,
    event: BuiltEvent<'a>,
    action: BuiltAction<'a>,
    in_flight: bool,
    created_at: String,
    expires_at: String,
    last_tick_at: Value,
    next_tick_at: String,
    revision: u8,
}

/// The trigger record (JSON text) a validated request builds, with the
/// server-owned fields filled: `id` is `trigger_<uuid>`. `Err` is
/// JavaScript's `RangeError` message for an unusable date.
pub fn build_trigger(
    workspace_id: &str,
    body: &Value,
    now: f64,
    uuid: &str,
) -> Result<String, String> {
    let body = Some(body);
    let event = get(body, "event");
    let action = get(body, "action");
    let poll = match get(event, "pollIntervalMs").and_then(number) {
        Some(n) => super::js_text::js_max(MIN_POLL_INTERVAL_MS, n),
        None => DEFAULT_CI_POLL_INTERVAL_MS,
    };
    let process_id = get(body, "processId").and_then(Value::as_str).unwrap_or_default();
    let created_at = iso_from_ms(now)?;
    let expires_at = iso_from_ms(now + DEFAULT_TRIGGER_TTL_MS)?;
    let next_tick_at = iso_from_ms(now + poll)?;
    let id = format!("trigger_{uuid}");
    let built = BuiltTrigger {
        id: &id,
        workspace_id,
        process_id,
        status: "active",
        event: BuiltEvent {
            kind: "condition-monitor",
            monitor: "ci-failure",
            origin_id: get(event, "originId").unwrap_or(&Value::Null),
            pr_id: js_string(get(event, "prId")),
            poll_interval_ms: js_number(poll),
            last_seen_checks: Map::new(),
            repair_scope: if is_str(get(event, "repairScope"), "ci-and-conflicts") {
                "ci-and-conflicts"
            } else {
                "ci"
            },
        },
        action: BuiltAction {
            kind: "send-message",
            process_id: non_empty_string(get(action, "processId")).unwrap_or(process_id),
            prompt: get(action, "prompt").and_then(Value::as_str).unwrap_or_default(),
            mode: "autopilot",
        },
        in_flight: false,
        created_at,
        expires_at,
        last_tick_at: Value::Null,
        next_tick_at,
        revision: 1,
    };
    Ok(serde_json::to_string(&built).expect("serializable trigger"))
}

/// The chat's existing monitor for the candidate's PR.
#[derive(Clone, Debug, PartialEq)]
pub struct MonitorReuse {
    /// Index into the workspace's triggers.
    pub index: usize,
    /// Thrown (409) instead of reusing it.
    pub error: Option<&'static str>,
    /// Resume and/or widen it to conflicts, then re-arm and emit
    /// `trigger-updated`.
    pub update: Option<Patch>,
    /// The update widens the scope (the event object is replaced).
    pub upgrade: bool,
}

/// Find the chat's live CI monitor for the same PR among the workspace's
/// triggers (newest first), and what reusing it changes.
pub fn plan_monitor_reuse(
    candidate: &Trigger,
    existing: &[Trigger],
    now: f64,
    watch: bool,
) -> Option<MonitorReuse> {
    let index = existing.iter().position(|t| {
        (t.status == "active" || t.status == "paused")
            && !is_trigger_expired(t.expires_at.as_deref(), now)
            && t.process_id == candidate.process_id
            && t.action.process_id == candidate.action.process_id
            && t.event.kind == "condition-monitor"
            && t.event.is_ci()
            && candidate.event.is_ci()
            && t.event.origin_id == candidate.event.origin_id
            && t.event.pr_id == candidate.event.pr_id
    })?;
    let found = &existing[index];
    let wide = Some("ci-and-conflicts");
    let upgrade = candidate.event.repair_scope.as_deref() == wide
        && found.event.repair_scope.as_deref() != wide;
    if upgrade && found.in_flight {
        return Some(MonitorReuse {
            index,
            error: Some("Wait for the current CI repair before authorizing conflicts"),
            update: None,
            upgrade,
        });
    }
    if !((found.status == "paused" && watch) || upgrade) {
        return Some(MonitorReuse { index, error: None, update: None, upgrade });
    }
    let text = |value: &str| Some(serde_json::to_string(value).expect("string"));
    let mut patch = Vec::new();
    if watch {
        patch.push(PatchOp { path: vec!["status"], value: text("active") });
    }
    if upgrade {
        patch.push(PatchOp { path: vec!["event", "repairScope"], value: text("ci-and-conflicts") });
    }
    patch.push(PatchOp {
        path: vec!["revision"],
        value: Some(js_number(found.revision + 1.0).to_string()),
    });
    patch.push(PatchOp {
        path: vec!["nextTickAt"],
        value: Some(serde_json::to_string(&candidate.next_tick_at).expect("string")),
    });
    Some(MonitorReuse { index, error: None, update: Some(patch), upgrade })
}
