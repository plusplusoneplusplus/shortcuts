//! When a dream runs: the idle check behind idle runs and the scheduling
//! limits (`DreamRunExecutor.checkIdleReadiness`, the run limits and the idle
//! scheduler's interval).

use super::{field, field_str, js_number, number, object, string, truthy};
use crate::providers::util::millis;
use crate::transcripts::json::Json;

pub const DEFAULT_DREAM_MIN_IDLE_MS: f64 = 15.0 * 60.0 * 1000.0;
pub const DEFAULT_DREAM_CONVERSATION_LIMIT: f64 = 20.0;
pub const DEFAULT_DREAM_IDLE_CHECK_INTERVAL_MS: f64 = 5.0 * 60.0 * 1000.0;

fn finite(value: Option<&Json>) -> Option<f64> {
    number(value).filter(|n| n.is_finite())
}

/// `normalizeMinIdleMs(value, fallback)`.
pub fn min_idle_ms(value: Option<&Json>, fallback: f64) -> f64 {
    finite(value).map_or(fallback, |n| n.trunc().max(0.0))
}

/// `normalizePositiveInteger(value, fallback)`.
pub fn positive_integer(value: Option<&Json>, fallback: f64) -> f64 {
    finite(value).map_or(fallback, |n| n.trunc().max(1.0))
}

/// The idle scheduler's interval: at least a second, five minutes by default.
pub fn idle_check_interval_ms(value: Option<&Json>) -> f64 {
    finite(value).map_or(DEFAULT_DREAM_IDLE_CHECK_INTERVAL_MS, |n| n.trunc().max(1_000.0))
}

/// `{ conversationLimit, defaultConversationLimit?, idleCheckIntervalMs }` to
/// the limits a run and the scheduler use.
pub fn resolve_limits(input: &Json) -> Json {
    let i = Some(input);
    let default_limit =
        number(field(i, "defaultConversationLimit")).unwrap_or(DEFAULT_DREAM_CONVERSATION_LIMIT);
    object(vec![
        (
            "conversationLimit",
            Json::Num(positive_integer(field(i, "conversationLimit"), default_limit)),
        ),
        ("idleCheckIntervalMs", Json::Num(idle_check_interval_ms(field(i, "idleCheckIntervalMs")))),
    ])
}

/// `checkIdleReadiness`'s decision from what the caller read:
/// `{ workspaceId, minIdleMs?, defaultMinIdleMs?, nowMs, tasks: [{ status,
/// repoId?, payloadWorkspaceId? }], runningChats: [{ processId, turns:
/// [{ role, streaming? }] }], latestActivityAt? }`.
pub fn check_idle_readiness(input: &Json) -> Json {
    let i = Some(input);
    let workspace_id = field_str(i, "workspaceId").unwrap_or("");
    let fallback = number(field(i, "defaultMinIdleMs")).unwrap_or(DEFAULT_DREAM_MIN_IDLE_MS);
    let min_idle = min_idle_ms(field(i, "minIdleMs"), fallback);
    let now_ms = number(field(i, "nowMs")).unwrap_or(f64::NAN);

    let empty = Vec::new();
    let tasks = field(i, "tasks").and_then(Json::as_array).unwrap_or(&empty);
    let mut queued = 0usize;
    let mut running = 0usize;
    for task in tasks {
        let t = Some(task);
        let belongs = field_str(t, "repoId") == Some(workspace_id)
            || field_str(t, "payloadWorkspaceId") == Some(workspace_id);
        match field_str(t, "status") {
            Some("queued") if belongs => queued += 1,
            Some("running") if belongs => running += 1,
            _ => {}
        }
    }

    let streaming: Vec<Json> = field(i, "runningChats")
        .and_then(Json::as_array)
        .unwrap_or(&empty)
        .iter()
        .filter(|chat| {
            field(Some(chat), "turns").and_then(Json::as_array).unwrap_or(&[]).iter().any(|turn| {
                field_str(Some(turn), "role") == Some("assistant")
                    && truthy(field(Some(turn), "streaming"))
            })
        })
        .map(|chat| chat.get("processId").cloned().unwrap_or(Json::Null))
        .collect();

    let latest = field_str(i, "latestActivityAt").filter(|s| !s.is_empty());
    let idle_for =
        latest.and_then(millis).map(|ms| (now_ms - ms as f64).max(0.0)).filter(|n| !n.is_nan());

    let mut reasons = Vec::new();
    if queued > 0 || running > 0 {
        reasons.push(Json::Str(format!(
            "workspace has {queued} queued and {running} running task(s)"
        )));
    }
    if !streaming.is_empty() {
        let ids: Vec<String> = streaming.iter().map(|id| super::js_string(Some(id))).collect();
        reasons.push(Json::Str(format!(
            "workspace has active streaming chat process(es): {}",
            ids.join(", ")
        )));
    }
    if let Some(idle_for) = idle_for.filter(|n| *n < min_idle) {
        reasons.push(Json::Str(format!(
            "workspace has been idle for {}ms, below required {}ms",
            js_number(idle_for),
            js_number(min_idle)
        )));
    }

    let mut entries = vec![
        ("isIdle", Json::Bool(reasons.is_empty())),
        ("reasons", Json::Arr(reasons)),
        ("queuedTaskCount", Json::Num(queued as f64)),
        ("runningTaskCount", Json::Num(running as f64)),
        ("activeStreamingChatProcessIds", Json::Arr(streaming)),
        ("minIdleMs", Json::Num(min_idle)),
    ];
    if let Some(latest) = latest {
        entries.push(("latestActivityAt", string(latest)));
    }
    if let Some(idle_for) = idle_for {
        entries.push(("idleForMs", Json::Num(idle_for)));
    }
    object(entries)
}
