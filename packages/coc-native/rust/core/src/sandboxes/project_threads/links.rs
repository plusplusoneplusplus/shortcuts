//! What a stored link says about its thread.

use coc_api_core::thread_reports::{merge_state, PrState};

use crate::devtunnel::js::utf16_len;
use crate::llm_tools::{is, items, some, when, ToolError};
use crate::ralph::json::Js;

/// Why reporting stops once a thread is resolved; a follow-up from its parent
/// chat starts it again.
pub const RESOLVED_REASON: &str = "The thread was resolved.";
pub const REMOVED_REASON: &str = "The sandbox was removed.";

/// The chat state a link remembers from its last listing (besides the title).
pub const KNOWN_CHAT_KEYS: [&str; 8] = [
    "chatStatus",
    "activityAt",
    "pendingAskUserCount",
    "openDecisionCount",
    "needsYouNote",
    "lastReplyPreview",
    "resolvedAt",
    "usageLimitRetryAt",
];

/// Link fields only this server uses.
const PRIVATE_KEYS: [&str; 18] = [
    "ask",
    "pending",
    "firstChatOnHost",
    "reportKey",
    "reportedAskKey",
    "reportedAskEnd",
    "reportRetry",
    "reportPendingRuns",
    "reportedRuns",
    "reportResolvedAt",
    "reportRecoveredKeys",
    "reportReadRetry",
    "reportPullRequests",
    "seenPullRequests",
    "startRequest",
    "reopenedAt",
    "removalVerified",
    "removedAt",
];

/// `{ ...base, ...patch }` where an undefined entry of `patch` is left out.
pub fn merge(base: &Js, patch: Vec<(&str, Js)>) -> Js {
    base.spread(patch.into_iter().filter(|(_, value)| !matches!(value, Js::Undef)).collect())
}

pub fn without(value: &Js, keys: &[&str]) -> Js {
    let mut next = value.clone();
    for key in keys {
        next.remove(key);
    }
    next
}

/// An object of the entries that are not undefined.
pub fn given(entries: Vec<(&str, Js)>) -> Js {
    merge(&Js::Obj(vec![]), entries)
}

/// `value` when it is a non-empty list.
pub fn filled(value: Js) -> Js {
    when(!items(&value).is_empty(), value)
}

pub fn now_iso(ctx: &Js) -> Result<Js, ToolError> {
    crate::llm_tools::iso(crate::llm_tools::now_ms(ctx)).map(Js::Str)
}

/// `date` in ms; NaN when it is missing or unreadable.
pub fn date_ms(date: &Js) -> f64 {
    match date {
        Js::Str(text) => crate::repo_groups::values::date_parse(text),
        _ => f64::NAN,
    }
}

pub fn stopped_as(link: &Js, reason: &str) -> bool {
    let report = link.prop("report");
    is(&report.prop("state"), "stopped") && is(&report.prop("reason"), reason)
}

/// A thread whose results still go back to the chat that started it.
pub fn is_watched(link: &Js) -> bool {
    let (report, state) = (link.prop("report"), link.prop("state"));
    if !link.prop("parentProcessId").truthy()
        || !report.truthy()
        || is(&report.prop("state"), "stopped")
        || is(&state, "preparing")
    {
        return false;
    }
    // A failed start is reported once.
    is(&state, "started") || !link.prop("reportKey").truthy()
}

/// A thread that stopped reporting because its sandbox looked removed, which a
/// listing of its project has not confirmed yet.
pub fn needs_removal_check(link: &Js) -> bool {
    link.prop("parentProcessId").truthy()
        && link.prop("processId").truthy()
        && is(&link.prop("state"), "started")
        && stopped_as(link, REMOVED_REASON)
        && !link.prop("removalVerified").truthy()
}

pub fn has_handled_result(link: &Js) -> bool {
    let state = link.prop("report").prop("state");
    is(&state, "reported")
        || is(&state, "suppressed")
        || !items(&link.prop("reportRecoveredKeys")).is_empty()
}

/// Whether the run `key` was already handed back.
pub fn was_reported(link: &Js, key: &Js) -> bool {
    link.prop("reportKey").strict_eq(key)
        || link.prop("reportedAskKey").strict_eq(key)
        || ["reportedRuns", "reportRecoveredKeys"]
            .iter()
            .any(|list| items(&link.prop(list)).iter().any(|known| known.strict_eq(key)))
}

/// Whether a missing (or removed) sandbox was deleted, not closed.
pub fn is_gone(sandbox: &Js) -> bool {
    sandbox.is_nullish() || is(&sandbox.prop("status"), "removed")
}

/// The chat `process` in the sandbox's listing.
pub fn chat_of(sandbox: &Js, process: &Js) -> Js {
    items(&sandbox.prop("chats"))
        .iter()
        .find(|chat| chat.prop("processId").strict_eq(process))
        .cloned()
        .unwrap_or(Js::Undef)
}

pub fn pull_requests_of(sandbox: &Js) -> Vec<Js> {
    items(&sandbox.prop("repos"))
        .iter()
        .filter(|repo| repo.prop("pullRequest").truthy())
        .map(|repo| {
            let pr = repo.prop("pullRequest");
            given(vec![
                ("name", repo.prop("name")),
                ("url", pr.prop("url")),
                ("state", some(pr.prop("state"))),
            ])
        })
        .collect()
}

/// A pull request's state as the rules see it.
pub fn pr_state(pr: &Js) -> PrState {
    match pr.prop("state") {
        Js::Str(state) if state == "merged" => PrState::Merged,
        Js::Str(state) if state == "closed" => PrState::Closed,
        _ => PrState::Open,
    }
}

/// `listed` where a pull request `known` to be merged stays merged, then, with
/// `keep`, the known ones it leaves out.
pub fn merge_pull_requests(known: &[Js], listed: &[Js], keep: bool) -> Vec<Js> {
    let same = |a: &Js, b: &Js| a.prop("url").strict_eq(&b.prop("url"));
    let mut next: Vec<Js> = listed
        .iter()
        .map(|pr| {
            let state = pr_state(pr);
            let merged = known
                .iter()
                .filter(|other| same(other, pr))
                .any(|other| merge_state(Some(pr_state(other)), state) == PrState::Merged);
            if merged && state != PrState::Merged {
                pr.spread(vec![("state", Js::str("merged"))])
            } else {
                pr.clone()
            }
        })
        .collect();
    if keep {
        for pr in known {
            if !next.iter().any(|other| same(other, pr)) {
                next.push(pr.clone());
            }
        }
    }
    next
}

/// The pull requests a thread row shows: the ones its sandbox has listed, or,
/// for a link saved before those were remembered, the ones last reported.
pub fn known_pull_requests(link: &Js) -> Vec<Js> {
    let seen = link.prop("seenPullRequests");
    let known = if seen.is_nullish() { link.prop("reportPullRequests") } else { seen };
    items(&known).to_vec()
}

/// Whether two lists differ in names, URLs or states; their order does not matter.
pub fn pull_requests_changed(current: &[Js], previous: &Js) -> bool {
    let Js::Arr(previous) = previous else { return true };
    let stable = |list: &[Js]| {
        let mut lines: Vec<String> = list
            .iter()
            .map(|pr| {
                let state = pr.prop("state");
                let state = if state.is_nullish() { String::new() } else { state.js_string() };
                format!("{}\0{}\0{state}", pr.prop("name").js_string(), pr.prop("url").js_string())
            })
            .collect();
        lines.sort();
        lines
    };
    stable(current) != stable(previous)
}

pub fn is_open(pr: &Js) -> bool {
    let state = pr.prop("state");
    !is(&state, "merged") && !is(&state, "closed")
}

/// Repos whose setup command failed, with the end of its output.
pub fn setup_failures(sandbox: &Js) -> Vec<Js> {
    items(&sandbox.prop("repos"))
        .iter()
        .filter(|repo| {
            let setup = repo.prop("setup");
            setup.truthy() && !setup.prop("ok").truthy()
        })
        .map(|repo| {
            let output = match repo.prop("setup").prop("output") {
                Js::Str(text) if !text.is_empty() => Js::Str(last_units(&text, 1000)),
                _ => Js::Undef,
            };
            given(vec![("name", repo.prop("name")), ("output", output)])
        })
        .collect()
}

/// `text.slice(-count)`.
fn last_units(text: &str, count: usize) -> String {
    let skip = utf16_len(text).saturating_sub(count);
    String::from_utf16_lossy(&text.encode_utf16().skip(skip).collect::<Vec<u16>>())
}

/// Branches holding a parked sandbox's work; none once it is back.
pub fn kept_branches(sandbox: &Js) -> Js {
    when(is(&sandbox.prop("status"), "parked"), filled(sandbox.prop("keptBranches")))
}

/// The link as the dashboard and the parent chat may see it.
pub fn public_link(link: &Js, server_label: &Js) -> Js {
    let removed_at = some(link.prop("removedAt"));
    let removed = removed_at.truthy();
    // A deleted sandbox's thread is resolved from its removal: its chat's own
    // mark is gone with the sandbox.
    merge(
        &without(link, &PRIVATE_KEYS),
        vec![
            ("sandboxStatus", when(removed, Js::str("removed"))),
            ("resolvedAt", removed_at),
            ("serverLabel", some(server_label.clone())),
        ],
    )
}

pub fn chat_lost_reason(link: &Js, server_label: &Js) -> String {
    let process = link.prop("processId");
    let process = if process.is_nullish() { String::new() } else { process.js_string() };
    let server =
        if server_label.is_nullish() { "its server".into() } else { server_label.js_string() };
    let next = if link.prop("startRequest").truthy() {
        "Start it again to re-send the brief."
    } else {
        "Its brief was not saved, so it can't be started again from here. Use Remove from project."
    };
    format!(
        "Its chat {process} is not on {server} any more (lost, for example in a server restart). {next}"
    )
}

/// Keep a started thread's removal on its link, from a host listing that
/// answered: a sandbox missing from it was deleted. `removedAt` is stamped
/// once, so repeat listings keep the first time, and cleared when the sandbox
/// is back. Closed (parked) sandboxes are still listed and untouched.
/// Answers the link to store, if it changed.
pub fn track_removal(link: &Js, sandbox: &Js, ctx: &Js) -> Result<Option<Js>, ToolError> {
    let removed = link.prop("removedAt").truthy();
    if is_gone(sandbox) {
        if removed || !is(&link.prop("state"), "started") {
            return Ok(None);
        }
        let stamp = now_iso(ctx)?;
        return Ok(Some(
            link.spread(vec![("sandboxStatus", Js::str("removed")), ("removedAt", stamp)]),
        ));
    }
    Ok(removed.then(|| {
        without(link, &["removedAt"]).spread(vec![("sandboxStatus", sandbox.prop("status"))])
    }))
}
