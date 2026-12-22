//! Which conversation turns a dream run may read
//! (`selectEligibleDreamConversations`'s decisions). The caller loads the
//! process entries and their turns; these functions plan the fetch, screen
//! each entry and build the eligible conversation from its turns.

use super::{field, field_str, integer, js_string, js_trim, number, object, string, truthy};
use crate::transcripts::json::Json;

const DEFAULT_LIMIT: f64 = 20.0;
const MAX_FETCH_LIMIT: f64 = 100.0;
const FETCH_MULTIPLIER: f64 = 3.0;

/// `clampIntegerLimit(value, fallback, min, max)`.
pub fn clamp_integer_limit(value: Option<&Json>, fallback: f64, min: f64, max: f64) -> f64 {
    let n = match number(value) {
        Some(n) if n.is_finite() => n.floor(),
        _ => fallback,
    };
    n.max(min).min(max)
}

/// The selection's plan: `{ workspaceId, limit, fetchLimit, coveredRanges }`
/// with the covered ranges grouped by process as `[processId, ranges][]`.
pub fn plan_selection(options: &Json) -> Result<Json, String> {
    let o = Some(options);
    let workspace_id = js_trim(field_str(o, "workspaceId").unwrap_or(""));
    if workspace_id.is_empty() {
        return Err("workspaceId is required".to_owned());
    }
    let limit = clamp_integer_limit(field(o, "limit"), DEFAULT_LIMIT, 1.0, MAX_FETCH_LIMIT);
    let fetch_limit = MAX_FETCH_LIMIT.min(limit.max(limit * FETCH_MULTIPLIER));
    let mut groups: Vec<(String, Vec<Json>)> = Vec::new();
    for range in field(o, "coveredRanges").and_then(Json::as_array).unwrap_or(&[]) {
        let r = Some(range);
        let process_id = js_trim(field_str(r, "processId").unwrap_or(""));
        if process_id.is_empty() {
            return Err("coveredRanges entries must include processId".to_owned());
        }
        let Some(start) = integer(field(r, "startTurnIndex")).filter(|s| *s >= 0.0) else {
            return Err(
                "coveredRanges entries must include a non-negative startTurnIndex".to_owned()
            );
        };
        let Some(end) = integer(field(r, "endTurnIndex")).filter(|e| *e >= start) else {
            return Err(
                "coveredRanges entries must include endTurnIndex >= startTurnIndex".to_owned()
            );
        };
        let normalized = object(vec![
            ("processId", string(process_id)),
            ("startTurnIndex", Json::Num(start)),
            ("endTurnIndex", Json::Num(end)),
        ]);
        match groups.iter_mut().find(|(id, _)| id == process_id) {
            Some((_, ranges)) => ranges.push(normalized),
            None => groups.push((process_id.to_owned(), vec![normalized])),
        }
    }
    Ok(object(vec![
        ("workspaceId", string(workspace_id)),
        ("limit", Json::Num(limit)),
        ("fetchLimit", Json::Num(fetch_limit)),
        (
            "coveredRanges",
            Json::Arr(
                groups
                    .into_iter()
                    .map(|(id, ranges)| Json::Arr(vec![Json::Str(id), Json::Arr(ranges)]))
                    .collect(),
            ),
        ),
    ]))
}

/// Why an entry is skipped before its turns are read: `wrongWorkspace`,
/// `nonCompleted` or `archived`.
pub fn screen_entry(workspace_id: &str, entry: &Json) -> Option<&'static str> {
    let e = Some(entry);
    if field_str(e, "workspaceId") != Some(workspace_id) {
        return Some("wrongWorkspace");
    }
    if field_str(e, "status") != Some("completed") {
        return Some("nonCompleted");
    }
    if truthy(field(e, "archived")) {
        return Some("archived");
    }
    None
}

fn is_visible_turn(turn: &Json) -> bool {
    let t = Some(turn);
    !truthy(field(t, "deletedAt"))
        && !truthy(field(t, "archived"))
        && !truthy(field(t, "streaming"))
        && !truthy(field(t, "interrupted"))
        && !js_trim(&js_string(field(t, "content"))).is_empty()
}

fn turn_index(turn: &Json) -> f64 {
    number(turn.get("turnIndex")).unwrap_or(f64::NAN)
}

/// The eligible conversation of one screened entry from its turns
/// (`timestamp` as the ISO string `JSON.stringify` writes for a `Date`), or
/// why it is skipped: `{ skip: 'noVisibleTurns' | 'fullyCovered' }` or
/// `{ conversation }`.
pub fn build_conversation(
    workspace_id: &str,
    entry: &Json,
    turns: &[Json],
    covered: &[Json],
) -> Result<Json, String> {
    let mut visible: Vec<&Json> = turns.iter().filter(|t| is_visible_turn(t)).collect();
    visible.sort_by(|a, b| {
        let diff = turn_index(a) - turn_index(b);
        if diff < 0.0 {
            std::cmp::Ordering::Less
        } else if diff > 0.0 {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    });
    if visible.is_empty() {
        return Ok(object(vec![("skip", string("noVisibleTurns"))]));
    }
    let is_covered = |turn: &Json| {
        let index = turn_index(turn);
        covered.iter().any(|range| {
            index >= number(range.get("startTurnIndex")).unwrap_or(f64::NAN)
                && index <= number(range.get("endTurnIndex")).unwrap_or(f64::NAN)
        })
    };
    let uncovered: Vec<&Json> = visible.iter().copied().filter(|t| !is_covered(t)).collect();
    if uncovered.is_empty() {
        return Ok(object(vec![("skip", string("fullyCovered"))]));
    }

    let process_id = entry.get("id").cloned().unwrap_or(Json::Null);
    let mut eligible = Vec::with_capacity(uncovered.len());
    for turn in &uncovered {
        let t = Some(*turn);
        let timestamp = match field(t, "timestamp") {
            Some(Json::Str(s)) => s.clone(),
            _ => return Err("Invalid time value".to_owned()),
        };
        eligible.push(object(vec![
            ("turnIndex", field(t, "turnIndex").cloned().unwrap_or(Json::Null)),
            ("role", field(t, "role").cloned().unwrap_or(Json::Null)),
            ("content", string(js_trim(&js_string(field(t, "content"))))),
            ("timestamp", Json::Str(timestamp)),
        ]));
    }

    let mut ranges: Vec<Json> = Vec::new();
    for turn in &eligible {
        let index = turn_index(turn);
        if let Some(Json::Obj(previous)) = ranges.last_mut() {
            let end =
                previous.iter_mut().find(|(k, _)| k == "endTurnIndex").expect("range has an end");
            if number(Some(&end.1)).is_some_and(|e| e + 1.0 == index) {
                end.1 = Json::Num(index);
                continue;
            }
        }
        ranges.push(object(vec![
            ("processId", process_id.clone()),
            ("startTurnIndex", Json::Num(index)),
            ("endTurnIndex", Json::Num(index)),
        ]));
    }

    let e = Some(entry);
    let activity_at = ["activityAt", "lastEventAt", "endTime", "startTime"]
        .iter()
        .find_map(|key| field(e, key).filter(|v| !matches!(v, Json::Null)))
        .cloned();
    let mut out = vec![("processId", process_id), ("workspaceId", string(workspace_id))];
    if truthy(field(e, "title")) {
        out.push(("title", field(e, "title").cloned().unwrap_or(Json::Null)));
    }
    for key in ["promptPreview", "startTime"] {
        if let Some(value) = field(e, key) {
            out.push((key, value.clone()));
        }
    }
    if truthy(field(e, "endTime")) {
        out.push(("endTime", field(e, "endTime").cloned().unwrap_or(Json::Null)));
    }
    if let Some(activity_at) = activity_at {
        out.push(("activityAt", activity_at));
    }
    out.push(("sourceRanges", Json::Arr(ranges)));
    let count = eligible.len() as f64;
    out.push(("turns", Json::Arr(eligible)));
    out.push(("uncoveredTurnCount", Json::Num(count)));
    out.push(("visibleTurnCount", Json::Num(visible.len() as f64)));
    Ok(object(vec![("conversation", object(out))]))
}
