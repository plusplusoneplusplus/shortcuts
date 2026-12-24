//! `queue-ops`' request checks. Values arrive as [`JsInput`]: the
//! `typeof` of a JavaScript value, its number and its `String()`. Failures
//! carry the HTTP status the old REST route sent and its exact message.

use crate::forge_queue::is_valid_task_delay_minutes;
use crate::forge_utils::js_trim;

pub const DURATION_HOURS_ERROR: &str =
    "durationHours must be a number greater than 0 and at most 24";
pub const PAUSE_SCOPE_ERROR: &str = "scope must be either 'all' or 'autopilot'";
pub const TASK_DELAY_MINUTES_ERROR: &str =
    "delayMinutes must be an integer between 1 and 1440, or null";
pub const DEFAULT_FAIL_REASON: &str = "Task was force-failed (assumed stale)";
pub const BOTH_PAUSE_FORMS_ERROR: &str = "Specify either durationHours or until, not both";
pub const UNTIL_ERROR: &str = "until must be a future timestamp";
pub const POSITION_ERROR: &str = "position must be a whole number, 0 or more";

/// An unknown JavaScript value as the checks read it.
#[derive(Clone, Debug, PartialEq)]
pub struct JsInput {
    /// `typeof` (`null` for null).
    pub kind: String,
    /// The value when `kind` is `number`.
    pub number: Option<f64>,
    /// `String(value)`.
    pub text: String,
}

impl JsInput {
    pub fn undefined() -> Self {
        Self { kind: "undefined".into(), number: None, text: "undefined".into() }
    }
    pub fn is_undefined(&self) -> bool {
        self.kind == "undefined"
    }
    pub fn is_null(&self) -> bool {
        self.kind == "null"
    }
    fn as_number(&self) -> Option<f64> {
        (self.kind == "number").then(|| self.number.unwrap_or(f64::NAN))
    }
    fn as_str(&self) -> Option<&str> {
        (self.kind == "string").then_some(self.text.as_str())
    }
    /// JavaScript truthiness.
    pub fn truthy(&self) -> bool {
        match self.kind.as_str() {
            "undefined" | "null" => false,
            "boolean" => self.text == "true",
            "number" => self.as_number().is_some_and(|n| n != 0.0 && !n.is_nan()),
            "string" => !self.text.is_empty(),
            "bigint" => self.text != "0",
            _ => true,
        }
    }
}

/// A rejected request: the status and message of the `QueueOpError`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpError {
    pub status: u16,
    pub message: String,
}

fn bad(message: impl Into<String>) -> OpError {
    OpError { status: 400, message: message.into() }
}

/// `'all'` or `'autopilot'`.
pub type Scope = &'static str;

/// `parsePauseScope`: absent is `None`.
pub fn pause_scope(value: &JsInput) -> Result<Option<Scope>, OpError> {
    if value.is_undefined() {
        return Ok(None);
    }
    match value.as_str() {
        Some("all") => Ok(Some("all")),
        Some("autopilot") => Ok(Some("autopilot")),
        _ => Err(bad(PAUSE_SCOPE_ERROR)),
    }
}

/// A scope that must be given (`setTaskDelay`, `skipTaskDelay`).
pub fn required_scope(value: &JsInput) -> Result<Scope, OpError> {
    pause_scope(value)?.ok_or_else(|| bad(PAUSE_SCOPE_ERROR))
}

/// `parseDurationHours`: absent is `None`.
pub fn duration_hours(value: &JsInput) -> Result<Option<f64>, OpError> {
    if value.is_undefined() {
        return Ok(None);
    }
    match value.as_number() {
        Some(n) if n.is_finite() && n > 0.0 && n <= 24.0 => Ok(Some(n)),
        _ => Err(bad(DURATION_HOURS_ERROR)),
    }
}

/// `pauseUntil`: when a pause ends (epoch ms), `None` for a manual pause.
/// `until_parsed` is `Date.parse(String(until))`, read by the caller for a
/// non-number `until`.
pub fn pause_until(
    duration: &JsInput,
    until: &JsInput,
    until_parsed: f64,
    now: f64,
) -> Result<Option<f64>, OpError> {
    let has_duration = !duration.is_undefined();
    let has_until = !until.is_undefined();
    if has_duration && has_until {
        return Err(bad(BOTH_PAUSE_FORMS_ERROR));
    }
    if has_duration {
        let hours = duration_hours(duration)?.unwrap_or(f64::NAN);
        return Ok(Some(now + hours * 60.0 * 60.0 * 1000.0));
    }
    if !has_until {
        return Ok(None);
    }
    let at = until.as_number().unwrap_or(until_parsed);
    if !at.is_finite() || at <= now {
        return Err(bad(UNTIL_ERROR));
    }
    Ok(Some(at))
}

/// `setTaskDelay`'s checks: the scope, then minutes (`None` is `null`).
pub fn task_delay(scope: &JsInput, minutes: &JsInput) -> Result<(Scope, Option<f64>), OpError> {
    let scope = required_scope(scope)?;
    if minutes.is_null() {
        return Ok((scope, None));
    }
    match minutes.as_number() {
        Some(n) if is_valid_task_delay_minutes(n) => Ok((scope, Some(n))),
        _ => Err(bad(TASK_DELAY_MINUTES_ERROR)),
    }
}

/// `insertPauseMarker`'s request after its checks.
#[derive(Clone, Debug, PartialEq)]
pub struct PauseMarkerInput {
    pub after_index: f64,
    pub duration_hours: Option<f64>,
    pub scope: Option<Scope>,
}

pub fn pause_marker(
    after_index: &JsInput,
    duration: &JsInput,
    scope: &JsInput,
) -> Result<PauseMarkerInput, OpError> {
    let after_index = after_index.as_number().unwrap_or(-1.0);
    let duration_hours = duration_hours(duration)?;
    let scope = pause_scope(scope)?;
    Ok(PauseMarkerInput { after_index, duration_hours, scope })
}

/// `moveToPosition`'s check: a whole number, 0 or more.
pub fn position(value: &JsInput) -> Result<f64, OpError> {
    match value.as_number() {
        Some(n) if n.is_finite() && n.fract() == 0.0 && n >= 0.0 => Ok(n),
        _ => Err(bad(POSITION_ERROR)),
    }
}

/// `failReason`: the trimmed text, or the default.
pub fn fail_reason(value: &JsInput) -> String {
    match value.as_str().map(js_trim) {
        Some(t) if !t.is_empty() => t.to_owned(),
        _ => DEFAULT_FAIL_REASON.to_owned(),
    }
}

/// coc's `VALID_TASK_TYPES`: the enqueue kinds, then `custom`.
pub fn valid_task_types() -> Vec<String> {
    let constants = crate::shared_runtime::constants();
    let mut types: Vec<String> = constants["VALID_ENQUEUE_KIND_VALUES"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    types.push("custom".into());
    types
}

/// `checkType`: a valid type, `None` when falsy.
pub fn type_filter(value: &JsInput) -> Result<Option<String>, OpError> {
    if !value.truthy() {
        return Ok(None);
    }
    let types = valid_task_types();
    match value.as_str() {
        Some(t) if types.iter().any(|v| v == t) => Ok(Some(t.to_owned())),
        _ => Err(bad(format!(
            "Invalid type filter: {}. Valid types: {}",
            value.text,
            types.join(", ")
        ))),
    }
}
