//! Which resolved threads of a project are due for archiving.

use super::{items, or, text};
use crate::llm_tools::threads::is_resolved;
use crate::ralph::json::Js;
use crate::repo_groups::values::date_parse;

/// The ids of `entries` that have been resolved since before `cutoff` (epoch
/// ms). Age counts from the thread's Resolve mark, else its last activity.
/// Kept: open threads, archived, pinned and bot-controlled chats, the
/// orchestrator, chats in the queue (`active`) and chats waiting on the user.
pub(super) fn due(op: &Js) -> Js {
    let group = op.prop("group");
    let orchestrator = group.prop("orchestratorProcessId");
    let active = items(op, "active");
    let cutoff = op.prop("cutoff").to_number();
    let waiting = |entry: &Js, key: &str| matches!(entry.prop(key), Js::Num(n) if n > 0.0);
    let is_due = |entry: &Js| {
        let id = entry.prop("id");
        if entry.prop("archived").truthy() || id == orchestrator || active.contains(&id) {
            return false;
        }
        if entry.prop("pinnedAt").truthy()
            || entry.prop("botControl").truthy()
            || waiting(entry, "pendingAskUserCount")
            || waiting(entry, "openDecisionCount")
        {
            return false;
        }
        let mark = or(entry.prop("resolution"), || group.prop("threadMarks").prop(&id.js_string()));
        let activity = ["activityAt", "lastEventAt", "endTime", "startTime"]
            .iter()
            .map(|key| entry.prop(key))
            .find(|value| !value.is_nullish())
            .unwrap_or(Js::Undef);
        let resolved = is_resolved(&Js::obj(vec![
            ("status", entry.prop("status")),
            ("activityAt", activity.clone()),
            ("mark", mark.clone()),
            ("adoptedAt", group.prop("adoptedAt")),
        ]));
        let since = if mark.prop("resolved").truthy() {
            date_parse(&text(&mark, "at"))
        } else {
            date_parse(&activity.js_string())
        };
        resolved && since.is_finite() && since <= cutoff
    };
    Js::Arr(items(op, "entries").iter().filter(|e| is_due(e)).map(|e| e.prop("id")).collect())
}
