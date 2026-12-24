//! The pure half of coc's `server/executors/turn-performance-tracker.ts`:
//! the metric turn index of a settling reply and the performance event a
//! finished turn records. Missing data is `null`, never zero. The tracker
//! (which turns are in flight) stays with the executors.

use crate::schedules::iso_from_ms;
use serde_json::{json, Map, Value as Json};

/// `computeAssistantResponseOrdinal`: how many finished assistant turns came
/// before the reply now settling, so `0` is a fresh session's first reply.
/// Turns still `streaming` are the reply itself, flushed mid-turn.
pub fn assistant_response_ordinal(turns: Option<&Json>) -> usize {
    turns.and_then(Json::as_array).map_or(0, |turns| {
        turns
            .iter()
            .filter(|t| t["role"] == "assistant" && !super::truthy(t.get("streaming")))
            .count()
    })
}

/// A JavaScript number as JSON: whole values print without a fraction.
fn number(n: f64) -> Json {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        Json::from(n as i64)
    } else {
        Json::from(n)
    }
}

/// `Math.round(value * 1000) / 1000`.
fn round3(value: f64) -> f64 {
    (value * 1000.0 + 0.5).floor() / 1000.0
}

/// A member that is a number, or `None` when absent, `null` or not a number.
fn num(map: Option<&Json>, key: &str) -> Option<f64> {
    map.and_then(|m| m.get(key)).and_then(Json::as_f64)
}

/// `value ?? null` for a member.
fn or_null(map: &Json, key: &str) -> Json {
    map.get(key).cloned().unwrap_or(Json::Null)
}

fn iso(ms: f64) -> Json {
    iso_from_ms(ms).map_or(Json::Null, Json::String)
}

/// `deriveTurnPerformanceEvent(processId, timing, context, endedAt)`. A rate
/// is `null` when its tokens or duration are missing, or the duration is not
/// above zero.
pub fn derive_event(process_id: &str, timing: &Json, context: &Json, ended_at: f64) -> Json {
    let started_at = num(Some(timing), "startedAt").unwrap_or(f64::NAN);
    let enqueued_at = num(Some(timing), "enqueuedAt");
    let first_output_at = num(Some(timing), "firstOutputAt");
    let usage = context.get("tokenUsage").filter(|u| u.is_object());

    let wall_ms = (ended_at - started_at).max(0.0);
    let ttft_ms = first_output_at.map(|f| (f - started_at).max(0.0));
    let generation_ms = first_output_at.map(|f| (ended_at - f).max(0.0));
    let queue_wait_ms = enqueued_at.map(|e| (started_at - e).max(0.0));

    let output_tokens = num(usage, "outputTokens");
    let tps_generation = match (output_tokens, generation_ms) {
        (Some(tokens), Some(ms)) if ms > 0.0 => Some(round3(tokens / (ms / 1000.0))),
        _ => None,
    };
    let tps_wall = output_tokens.filter(|_| wall_ms > 0.0).map(|t| round3(t / (wall_ms / 1000.0)));
    let opt = |v: Option<f64>| v.map_or(Json::Null, number);
    let turn_index = context.get("turnIndex").cloned().unwrap_or(Json::Null);

    let mut event = Map::new();
    let mut put = |key: &str, value: Json| {
        event.insert(key.to_owned(), value);
    };
    put("id", Json::String(format!("{process_id}:{}", super::js_string(context.get("turnIndex")))));
    put("processId", json!(process_id));
    put("turnIndex", turn_index);
    for key in ["workspaceId", "provider", "model", "effortTier", "mode", "kind"] {
        put(key, or_null(context, key));
    }
    put("enqueuedAt", enqueued_at.map_or(Json::Null, iso));
    put("startedAt", iso(started_at));
    put("firstOutputAt", first_output_at.map_or(Json::Null, iso));
    put("endedAt", iso(ended_at));
    put("ttftMs", opt(ttft_ms));
    put("queueWaitMs", opt(queue_wait_ms));
    put("generationMs", opt(generation_ms));
    put("wallMs", number(wall_ms));
    put("inputTokens", usage.map_or(Json::Null, |u| or_null(u, "inputTokens")));
    put("outputTokens", opt(output_tokens));
    put("totalTokens", usage.map_or(Json::Null, |u| or_null(u, "totalTokens")));
    put("tpsGeneration", opt(tps_generation));
    put("tpsWall", opt(tps_wall));
    put("status", or_null(context, "status"));
    Json::Object(event)
}
