//! Project threads that resolve themselves: a thread asks once its work is
//! done, and is resolved when its turn has ended, nothing waits on the user
//! and its pull requests have merged. Requests outlive a restart in
//! `thread_resolve_requests`.

use super::text;
use crate::ralph::json::Js;

pub use crate::store::thread_resolves::ThreadResolveRequests;

/// A request older than this is dropped: its pull requests never settled.
const MAX_AGE_MS: f64 = 14.0 * 86_400_000.0;
/// How long after its turn a thread may resolve: the pull requests a turn
/// opened are linked to it as the turn finishes.
const SETTLE_MS: f64 = 30_000.0;

/// What happens to a request: `resolve` the thread, `wait`, `drop` the
/// request, or decide by its `pullRequests` ([`pull_request_verdict`]).
pub fn verdict(thread: &Js) -> &'static str {
    let number = |key: &str| match thread.prop(key) {
        Js::Num(at) => Some(at),
        _ => None,
    };
    let now = number("now").unwrap_or(f64::NAN);
    if number("requestedAt").is_some_and(|at| now - at > MAX_AGE_MS) {
        return "drop";
    }
    match text(&thread.prop("status")) {
        // No status: the thread is gone.
        "" | "failed" | "cancelled" => return "drop",
        "completed" => {}
        _ => return "wait",
    }
    let settled = number("endedAt").is_some_and(|at| now - at >= SETTLE_MS);
    if thread.prop("needsUser").truthy() || !settled {
        return "wait";
    }
    "pullRequests"
}

/// Waits for an open pull request, and drops the request when all of them
/// closed without merging.
pub fn pull_request_verdict(states: &[&str]) -> &'static str {
    if states.iter().any(|state| !matches!(*state, "merged" | "closed")) {
        "wait"
    } else if !states.is_empty() && !states.contains(&"merged") {
        "drop"
    } else {
        "resolve"
    }
}
