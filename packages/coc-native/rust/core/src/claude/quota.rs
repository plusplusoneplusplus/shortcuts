//! Claude plan usage as CoC quota snapshots.
//!
//! Three sources: a `rate_limit_event`'s `rate_limit_info` (one window), the
//! `initialize` reply's account (no event seen yet, so well under every
//! threshold) and the OAuth usage endpoint (`five_hour` and `seven_day`).
//! Every snapshot counts 100 "requests", so `usedRequests` is the percentage.
//! Numbers follow JavaScript: `Math.round`, and a reset time below 1e10 is in
//! seconds, else milliseconds.

use serde_json::Value;

/// One quota window, `IAccountQuotaSnapshot`'s fields.
#[derive(Debug, Clone, PartialEq)]
pub struct QuotaSnapshot {
    pub used_requests: f64,
    pub usage_allowed_with_exhausted_quota: bool,
    pub remaining_percentage: f64,
    pub overage: f64,
    pub reset_date: Option<String>,
}

impl QuotaSnapshot {
    pub const ENTITLEMENT_REQUESTS: f64 = 100.0;

    fn from_used(
        used: f64,
        remaining: f64,
        overage_allowed: bool,
        reset_date: Option<String>,
    ) -> Self {
        Self {
            used_requests: used,
            usage_allowed_with_exhausted_quota: overage_allowed,
            remaining_percentage: remaining,
            overage: (used - Self::ENTITLEMENT_REQUESTS).max(0.0),
            reset_date,
        }
    }
}

/// The snapshot for a `rate_limit_event`, under its `rateLimitType`
/// (`claude` when blank).
pub fn rate_limit_quota(info: &Value) -> Vec<(String, QuotaSnapshot)> {
    let key = text(info, "rateLimitType")
        .filter(|kind| !kind.trim().is_empty())
        .unwrap_or("claude")
        .to_string();
    let raw = number(info, "utilization").or_else(|| number(info, "surpassedThreshold"));
    let utilization = match raw {
        Some(value) => clamp01(if value > 1.0 { value / 100.0 } else { value }),
        None if text(info, "status") == Some("rejected") => 1.0,
        None => 0.0,
    };
    let overage_allowed = info.get("isUsingOverage") == Some(&Value::Bool(true))
        || matches!(text(info, "overageStatus"), Some("allowed" | "allowed_warning"));
    let used = js_round(utilization * QuotaSnapshot::ENTITLEMENT_REQUESTS);
    let reset = number(info, "resetsAt").and_then(reset_date);
    vec![(key, QuotaSnapshot::from_used(used, clamp01(1.0 - utilization), overage_allowed, reset))]
}

/// "Subscription active, nothing used" from the account info, keyed by the
/// subscription type, else a third-party API provider, else `subscription`.
pub fn account_info_quota(info: &Value) -> Vec<(String, QuotaSnapshot)> {
    let trimmed = |key: &str| text(info, key).map(str::trim).filter(|value| !value.is_empty());
    let key = trimmed("subscriptionType")
        .or_else(|| trimmed("apiProvider").filter(|provider| *provider != "firstParty"))
        .unwrap_or("subscription")
        .to_string();
    vec![(key, QuotaSnapshot::from_used(0.0, 1.0, false, None))]
}

/// The OAuth usage endpoint's `five_hour` and `seven_day` windows; a window
/// without a numeric `utilization` (a percentage) is left out.
pub fn oauth_usage_quota(data: &Value) -> Vec<(String, QuotaSnapshot)> {
    ["five_hour", "seven_day"]
        .into_iter()
        .filter_map(|key| {
            let window = data.get(key).filter(|window| window.is_object())?;
            let utilization = window.get("utilization")?.as_f64()?;
            let reset = text(window, "resets_at").filter(|at| !at.is_empty()).map(str::to_string);
            let remaining = clamp01(1.0 - clamp01(utilization / 100.0));
            Some((
                key.to_string(),
                QuotaSnapshot::from_used(js_round(utilization), remaining, false, reset),
            ))
        })
        .collect()
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn number(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64).filter(|n| n.is_finite())
}

fn clamp01(value: f64) -> f64 {
    value.clamp(0.0, 1.0)
}

/// `Math.round`: halves go up.
fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// `new Date(ms).toISOString()` for a positive time in seconds (below 1e10)
/// or milliseconds; `None` when it is not a date.
fn reset_date(value: f64) -> Option<String> {
    if value <= 0.0 {
        return None;
    }
    let millis = if value < 10_000_000_000.0 { value * 1000.0 } else { value };
    if millis >= 8.64e15 {
        return None;
    }
    let timestamp = jiff::Timestamp::from_millisecond(millis.trunc() as i64).ok()?;
    Some(timestamp.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}

#[cfg(test)]
#[path = "quota/tests.rs"]
mod tests;
