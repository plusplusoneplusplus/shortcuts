//! A sandbox's chats: what each one's stored process says about it, for
//! thread rows and for deciding whether the sandbox is still in use.
//!
//! `chats` are the stored processes, with only the fields these rules read
//! and times as ISO text.

use serde_json::json;

use super::project_threads::links::{date_ms, given};
use crate::llm_tools::{is, items, or, some, when, ToolResult};
use crate::ralph::json::Js;
use crate::{shared_helpers, shared_runtime};

/// The run is still going, or waits for its turn.
pub fn is_running(chat: &Js) -> bool {
    let status = chat.prop("status");
    ["queued", "running", "cancelling"].iter().any(|running| is(&status, running))
}

/// A failed or cancelled run the user restarted: the restarted run carries on,
/// in the same sandbox.
pub fn is_superseded(chat: &Js) -> bool {
    let restarted = chat.prop("metadata").prop("restartedAs").prop("processId");
    let status = chat.prop("status");
    restarted.truthy() && (is(&status, "failed") || is(&status, "cancelled"))
}

fn resolution(chat: &Js) -> Js {
    chat.prop("metadata").prop("threadResolution")
}

/// The first of `keys` that is set.
fn first_of(chat: &Js, keys: &[&str]) -> Js {
    keys.iter().map(|key| chat.prop(key)).find(|value| !value.is_nullish()).unwrap_or(Js::Undef)
}

/// When the chat last did something: its last event, else its end or start.
fn last_event(chat: &Js) -> Js {
    first_of(chat, &["lastEventAt", "endTime", "startTime"])
}

/// [`last_event`] in ms, 0 when unknown.
pub fn last_event_ms(chat: &Js) -> f64 {
    or_zero(date_ms(&last_event(chat)))
}

/// `ms || 0`.
pub fn or_zero(ms: f64) -> f64 {
    if ms.is_nan() {
        0.0
    } else {
        ms
    }
}

/// A chat the user resolved and that has not run since.
pub fn is_resolved(chat: &Js) -> bool {
    let resolution = resolution(chat);
    let at = resolution.prop("at");
    if resolution.prop("resolved") != Js::Bool(true) || !at.truthy() {
        return false;
    }
    let last = last_event(chat);
    !last.truthy() || date_ms(&last) <= date_ms(&at)
}

/// How many questions the chat holds, open or left over.
pub fn question_count(chat: &Js) -> usize {
    items(&chat.prop("pendingAskUser")).len()
}

/// Whether every chat (at least one) is resolved or was restarted as another run.
pub fn all_resolved(args: &Js) -> Js {
    let chats = args.prop("chats");
    let chats = items(&chats);
    Js::Bool(!chats.is_empty() && chats.iter().all(|chat| is_resolved(chat) || is_superseded(chat)))
}

/// The latest start or end among the chats in ms, 0 without any; `null` while one runs.
pub fn last_activity(args: &Js) -> Js {
    let mut latest = 0.0;
    for chat in items(&args.prop("chats")) {
        if is_running(chat) {
            return Js::Null;
        }
        for time in ["startTime", "endTime"] {
            let time = date_ms(&chat.prop(time));
            if time.is_finite() && time > latest {
                latest = time;
            }
        }
    }
    Js::Num(latest)
}

/// Ids of the chats to mark resolved now that their sandbox is closed.
pub fn to_resolve(args: &Js) -> Js {
    let chats = args.prop("chats");
    let done = items(&chats).iter().filter(|chat| {
        let status = chat.prop("status");
        !is(&status, "running") && !is(&status, "queued") && !is_resolved(chat)
    });
    Js::Arr(done.map(|chat| chat.prop("id")).collect())
}

/// When an interrupted chat resumes on its own; undefined unless it will.
pub(crate) fn restart_resume_at(chat: &Js) -> Js {
    let state = chat.prop("metadata").prop("restartResume");
    let text =
        |key: &str| matches!(state.prop(key), Js::Str(_)).then(|| state.prop(key).js_string());
    let facts = json!({
        "object": matches!(state, Js::Obj(_)),
        "wakeupId": text("wakeupId"),
        "firesAt": text("firesAt"),
        "attemptIsNumber": matches!(state.prop("attempt"), Js::Num(_)),
        "fired": state.prop("fired").truthy(),
    });
    let status = chat.prop("status").js_string();
    let pending = shared_runtime::call("pendingRestartValid", &json!([facts, status]));
    when(pending.is_ok_and(|pending| pending == true), state.prop("firesAt"))
}

/// When a chat stopped by a usage limit runs again, and whose limit it is.
pub(super) fn usage_limit_wait(chat: &Js) -> (Js, Js) {
    let retry = chat.prop("metadata").prop("usageLimitRetry");
    let json = |value: &Js| {
        value.stringify().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    };
    let facts: serde_json::Value = json(&retry);
    let valid = |op: &str, args| shared_helpers::call(op, &args).is_ok_and(|valid| valid == true);
    let known = date_ms(&retry.prop("firesAt")).is_finite();
    let status: serde_json::Value = json(&chat.prop("status"));
    let waits = valid("usageRetryValid", json!([facts]))
        && valid("usageWaitValid", json!([status, facts, known]));
    (when(waits, retry.prop("firesAt")), when(waits, retry.prop("provider")))
}

fn count(n: usize) -> Js {
    when(n > 0, Js::Num(n as f64))
}

/// One chat as listings show it: enough for a thread row and its stage.
pub fn row(chat: &Js) -> Js {
    // Posted questions and open decision cards wait on the user whether or
    // not a turn runs; the rest of an ended run's questions are left over.
    let status = chat.prop("status");
    let live = is(&status, "running") || is(&status, "cancelling");
    let questions = chat.prop("pendingAskUser");
    let mut asked = items(&questions).iter().filter(|q| live || q.prop("detached").truthy());
    let batch = asked.clone().next().map_or(Js::Undef, |question| question.prop("batchId"));
    let decisions = chat.prop("decisions");
    let mut open = items(&decisions).iter().filter(|d| is(&d.prop("state"), "open"));
    let resolved = is_resolved(chat);
    let refused = open.clone().find(|d| is(&d.prop("kind"), "not-authorized") && !resolved);
    let (retry_at, provider) = usage_limit_wait(chat);
    let mut row = given(vec![
        ("processId", chat.prop("id")),
        ("title", some(or(chat.prop("customTitle"), chat.prop("title")))),
        ("status", status),
        ("promptPreview", some(chat.prop("promptPreview"))),
        ("parentProcessId", some(chat.prop("parentProcessId"))),
        ("activityAt", some(first_of(chat, &["lastEventAt", "startTime"]))),
        ("endTime", some(chat.prop("endTime"))),
        ("startedAt", some(chat.prop("startTime"))),
        ("pendingAskUserCount", count(asked.by_ref().count())),
        ("pendingAskUserBatchId", some(batch)),
        ("openDecisionCount", count(open.by_ref().count())),
        ("needsYouNote", refused.map_or(Js::Undef, |decision| some(decision.prop("question")))),
        ("resolvedAt", when(resolved, resolution(chat).prop("at"))),
        ("restartResumeAt", restart_resume_at(chat)),
    ]);
    if retry_at.truthy() {
        row.set("usageLimitRetryAt", retry_at);
        row.set("usageLimitProvider", provider);
    }
    row
}

pub fn rows(args: &Js) -> Js {
    Js::Arr(items(&args.prop("chats")).iter().map(row).collect())
}

/// The rows with a running chat's progress. Its `activityAt` does not move
/// while it works, so lists would show a busy chat as stuck. It follows the
/// chat's last output (tool call or streamed text), rounded down to the
/// minute so listings change at most once a minute, and until the chat has a
/// reply its preview is the live status line.
pub fn progress(args: &Js) -> ToolResult {
    const MINUTE: f64 = 60_000.0;
    let rows = args.prop("rows");
    let mut shown = Vec::new();
    for row in items(&rows) {
        let mut row = row.clone();
        if is(&row.prop("status"), "running") {
            let output = date_ms(&row.prop("lastOutputAt"));
            let output = (output / MINUTE).floor() * MINUTE;
            let current = date_ms(&row.prop("activityAt"));
            if !output.is_nan() && (current.is_nan() || output > current) {
                row.set("activityAt", Js::Str(crate::llm_tools::iso(output)?));
            }
            if !row.prop("lastReplyPreview").truthy() && row.prop("liveStatus").truthy() {
                row.set("lastReplyPreview", row.prop("liveStatus"));
            }
        }
        shown.push(row);
    }
    Ok(Js::Arr(shown))
}
