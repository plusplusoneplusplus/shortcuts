//! What happens to a shell command once a dangerous-command rule fired
//! (`dangerous-command-guard.ts`). It only runs when someone approved it.

use crate::ralph::json::Js;

/// `answer` is what the approval prompt gave: a decision, `error` when it
/// failed, nothing when there was no one to ask. Answers the guard's result and
/// the audit trail's word for it.
pub fn verdict(args: &Js) -> Js {
    let fired = args.prop("match");
    let answer = args.prop("answer");
    let (audit, why) = match super::text(&answer) {
        Some("approve-once") => ("approved-once", None),
        Some("approve-session") => ("approved-session", None),
        Some("deny") => ("denied", Some("The user denied it.")),
        None if answer.is_nullish() => (
            "auto-denied-non-interactive",
            Some("This turn is not interactive, so there was no one to approve it."),
        ),
        _ => ("denied", Some("The approval prompt failed, so it was denied.")),
    };
    let decision = if why.is_some() { Js::str("deny") } else { answer };
    let mut result = vec![
        ("allowed", Js::Bool(why.is_none())),
        ("match", fired.clone()),
        ("decision", decision),
    ];
    if let Some(why) = why {
        let part = |key: &str| fired.prop(key).js_string();
        result.push((
            "denialMessage",
            Js::Str(format!(
                "Blocked by the CoC dangerous-command guard: {} (rule {}, matched `{}`). {why} \
                 Do not retry this command — tell the user what you wanted to run and why, and let them decide.",
                part("description"),
                part("ruleId"),
                part("matchedSegment"),
            )),
        ));
    }
    Js::obj(vec![("result", Js::obj(result)), ("audit", Js::str(audit))])
}
