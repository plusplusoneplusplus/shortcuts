//! Whether a conversation was compacted since an injected context block (was
//! coc `server/executors/conversation-context-invalidation.ts`).
//!
//! Turns arrive slimmed by the wrapper: `role`, `displayOnly`, the timeline's
//! `compaction` items only, and `timestamp` as epoch milliseconds (a `Date`,
//! `null` for an invalid one) or the text `String(timestamp)` gave.

use super::{as_str, get};
use crate::repo_groups::values::date_parse;
use serde_json::Value as Json;

/// `hasProviderCompaction`: an assistant turn whose provider finished a
/// compaction on its own.
pub fn has_provider_compaction(turn: Option<&Json>) -> bool {
    if as_str(get(turn, "role")) != Some("assistant") {
        return false;
    }
    get(turn, "timeline").and_then(Json::as_array).is_some_and(|items| {
        items.iter().any(|item| {
            as_str(get(Some(item), "type")) == Some("compaction")
                && as_str(get(get(Some(item), "compaction"), "phase")) == Some("completed")
        })
    })
}

/// The timestamp as epoch milliseconds, as the TypeScript read it.
pub fn timestamp_ms(timestamp: Option<&Json>) -> f64 {
    match timestamp {
        Some(Json::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Json::String(s)) => date_parse(s),
        _ => f64::NAN,
    }
}

/// `hasCompactionSince(turns, turnIndex, timestamp, compaction)`.
pub fn has_compaction_since(
    turns: Option<&Json>,
    turn_index: f64,
    timestamp: Option<&Json>,
    compaction: Option<&Json>,
) -> bool {
    let empty = Vec::new();
    let turns = turns.and_then(Json::as_array).unwrap_or(&empty);
    // `turns.slice(turnIndex + 1)`, negative starts counted from the end.
    let len = turns.len() as f64;
    let start = turn_index + 1.0;
    let start = if start.is_nan() {
        0.0
    } else if start < 0.0 {
        (len + start.trunc()).max(0.0)
    } else {
        start.trunc().min(len)
    } as usize;
    if turns[start..].iter().any(|turn| {
        let turn = Some(turn);
        (as_str(get(turn, "role")) == Some("assistant")
            && get(turn, "displayOnly") == Some(&Json::Bool(true)))
            || has_provider_compaction(turn)
    }) {
        return true;
    }
    if as_str(get(compaction, "state")) != Some("completed") {
        return false;
    }
    let Some(completed_at) = get(compaction, "completedAt").filter(|v| super::truthy(Some(v)))
    else {
        return false;
    };
    let completed_ms = match completed_at {
        Json::String(s) => date_parse(s),
        _ => f64::NAN,
    };
    let injected_ms = timestamp_ms(timestamp);
    completed_ms.is_finite() && (!injected_ms.is_finite() || completed_ms > injected_ms)
}
