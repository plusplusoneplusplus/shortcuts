//! Usage and compactions an ACP agent reports, in CoC's shapes
//! (`acp/acp-sdk-service.ts`, `acp/freehand-usage.ts`).

use crate::ralph::json::Js;

/// The turn's usage after a `usage_update`: the latest occupancy, window and
/// cost over what was known before.
pub fn usage(args: &Js) -> Js {
    let (update, previous) = (args.prop("update"), args.prop("previous"));
    let mut usage = if previous.is_nullish() {
        Js::obj(vec![
            ("inputTokens", Js::Num(0.0)),
            ("outputTokens", Js::Num(0.0)),
            ("cacheReadTokens", Js::Num(0.0)),
            ("cacheWriteTokens", Js::Num(0.0)),
            ("totalTokens", Js::Num(0.0)),
            ("turnCount", Js::Num(1.0)),
        ])
    } else {
        previous
    };
    for (from, to) in [("used", "currentTokens"), ("size", "tokenLimit"), ("cost", "cost")] {
        if let value @ Js::Num(_) = update.prop(from) {
            usage.set(to, value);
        }
    }
    usage
}

/// A turn's usage from Freehand's journal. The context meter needs both the
/// window and the occupancy, so both are unset for a model the registry does
/// not know.
pub fn freehand_usage(journal: &Js) -> Js {
    if journal.is_nullish() {
        return Js::Undef;
    }
    let same = |key: &'static str| (key, journal.prop(key));
    let mut usage = vec![
        same("inputTokens"),
        same("outputTokens"),
        same("cacheReadTokens"),
        same("cacheWriteTokens"),
        same("totalTokens"),
        same("turnCount"),
    ];
    let (limit, current) = (same("tokenLimit"), same("currentTokens"));
    if !limit.1.is_nullish() && !current.1.is_nullish() {
        usage.extend([limit, current]);
    }
    let cost = journal.prop("costUsd");
    if !cost.is_nullish() {
        usage.push(("actualUsdCost", cost.clone()));
        usage.push(("displayedUsdCost", cost));
        usage.push(("displayedUsdCostSource", Js::str("native")));
    }
    Js::obj(usage)
}

/// A compaction Freehand ran on its own. Its id comes from the record's place
/// in the journal, so it stays the same as the journal grows.
pub fn freehand_compaction(record: &Js) -> Js {
    let phase = if record.prop("completed").truthy() { "completed" } else { "failed" };
    let mut event = vec![
        ("id", Js::Str(format!("freehand-compaction-{}", record.prop("offset").js_string()))),
        ("phase", Js::str(phase)),
        ("trigger", record.prop("trigger")),
        ("execution", Js::str("blocking")),
    ];
    for key in ["tokensBefore", "tokensAfter"] {
        let tokens = record.prop(key);
        if !tokens.is_nullish() {
            event.push((key, tokens));
        }
    }
    let error = record.prop("error");
    if error.truthy() {
        event.push(("error", error));
    }
    Js::obj(event)
}
