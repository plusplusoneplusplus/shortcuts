//! Token counts a Codex turn or compaction reports, from the thread's rollout
//! (`codex-sdk-service.ts`).

use crate::ralph::json::Js;

/// A turn's usage with the rollout's real occupancy and window in place of the
/// registry's. Without a window from either, there is no occupancy: the meter
/// shows both or nothing.
pub fn turn_usage(args: &Js) -> Js {
    let (usage, context) = (args.prop("usage"), args.prop("context"));
    let mut next = usage.spread(vec![("currentTokens", context.prop("currentTokens"))]);
    let limit = context.prop("tokenLimit");
    if !limit.is_nullish() {
        next.set("tokenLimit", limit);
    } else if usage.prop("tokenLimit").is_nullish() {
        next.remove("currentTokens");
    }
    next
}

/// The result of a compaction: `rollout` has the occupancy around it where the
/// rollout recorded one, `done` what the app-server counted. How many messages
/// went is not known.
pub fn compact_result(args: &Js) -> Js {
    let (rollout, done) = (args.prop("rollout"), args.prop("done"));
    let tokens = |key: &str, fallback: &str| match rollout.prop(key) {
        value if value.is_nullish() => done.prop(fallback),
        value => value,
    };
    let (before, after) = (tokens("before", "firstTotal"), tokens("after", "latestTotal"));
    let removed = if before.is_nullish() || after.is_nullish() {
        0.0
    } else {
        (before.to_number() - after.to_number()).max(0.0)
    };
    let mut result = vec![
        ("success", Js::Bool(true)),
        ("tokensRemoved", Js::Num(removed)),
        ("messagesRemoved", Js::Num(0.0)),
    ];
    if !after.is_nullish() {
        result.push(("contextUsage", Js::obj(vec![("currentTokens", after)])));
    }
    Js::obj(result)
}
