//! Which turns never get the plan save destination (was coc
//! `server/executors/auto-folder-utils.ts`). Inputs are a queued chat's
//! payload (first turn), a process's metadata (follow-ups), or both.

use super::{as_str, js_trim};
use serde_json::{Map, Value as Json};

/// A non-null, non-array object.
fn record(value: Option<&Json>) -> Option<&Map<String, Json>> {
    value.and_then(Json::as_object)
}

/// `suppressesAutoFolder`: a chat bound to a pull request, a commit or a
/// note. Those chats are about that thing; a standing plan file target
/// invites writes nobody asked for.
pub fn suppresses_auto_folder(payload: Option<&Json>, metadata: Option<&Json>) -> bool {
    let bound = |map: &Map<String, Json>, key: &str| record(map.get(key)).is_some();
    if let Some(context) = record(payload).and_then(|p| record(p.get("context"))) {
        if bound(context, "pullRequestChat")
            || bound(context, "commitChat")
            || bound(context, "noteChat")
        {
            return true;
        }
    }
    if let Some(metadata) = record(metadata) {
        if bound(metadata, "pullRequestChat") || bound(metadata, "commitChat") {
            return true;
        }
        if as_str(metadata.get("notePath")).is_some_and(|path| !js_trim(path).is_empty()) {
            return true;
        }
    }
    false
}

/// `isRalphGrillingContext`: a Ralph chat in its grilling phase, read from
/// the payload's context (first turn) or `metadata.ralph` (follow-ups).
/// Grilling writes its own output, so it never gets the plan file too.
pub fn is_ralph_grilling(payload: Option<&Json>, metadata: Option<&Json>) -> bool {
    let sources = [
        record(payload).and_then(|p| p.get("context")),
        record(metadata).and_then(|m| m.get("ralph")),
    ];
    sources.into_iter().filter_map(record).any(|source| {
        let grilling =
            |map: &Map<String, Json>| map.get("phase").and_then(Json::as_str) == Some("grilling");
        grilling(source) || record(source.get("ralph")).is_some_and(grilling)
    })
}

/// `suppressesPlanSaveGuidance`: either exclusion, shared by first turns
/// and follow-ups so the two never drift apart.
pub fn suppresses_plan_save_guidance(payload: Option<&Json>, metadata: Option<&Json>) -> bool {
    suppresses_auto_folder(payload, metadata) || is_ralph_grilling(payload, metadata)
}
