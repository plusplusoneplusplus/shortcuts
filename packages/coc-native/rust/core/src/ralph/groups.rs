//! A Ralph session as the chat list groups its chats: a task group with a
//! link to each iteration and final check. The same as
//! `syncRalphSessionToTaskGroup` in coc's `task-groups/feature-sync.ts`, which
//! does it for the sessions Node writes; the session's record stays the truth.

use super::json::Js;
use crate::sqlite::{Database, Result};
use crate::store::task_group::{self, ChildLink};
use crate::store::task_group_domain::upsert_group_json;

const TITLE_MAX_LENGTH: usize = 80;

/// The first line of the goal's text, as short as a title.
fn title(goal: &Js) -> Js {
    let Js::Str(goal) = goal else { return Js::Undef };
    let is_space = |c: char| c.is_whitespace() && c != '\u{85}' || c == '\u{feff}';
    let words: Vec<&str> = goal.split(is_space).filter(|word| !word.is_empty()).collect();
    let line = words.join(" ");
    if line.is_empty() {
        return Js::Undef;
    }
    let units: Vec<u16> = line.encode_utf16().collect();
    if units.len() <= TITLE_MAX_LENGTH {
        return Js::Str(line);
    }
    let cut = String::from_utf16_lossy(&units[..TITLE_MAX_LENGTH - 1]);
    Js::Str(format!("{}…", cut.trim_end()))
}

fn status(record: &Js) -> &'static str {
    let is = |key: &str, value: &str| record.prop(key).strict_eq(&Js::str(value));
    if is("phase", "grilling") {
        "draft"
    } else if is("phase", "complete") {
        if is("terminalReason", "CANCELLED") {
            "cancelled"
        } else {
            "completed"
        }
    } else {
        // One that waits for an answer is not finished either.
        "running"
    }
}

fn items(record: &Js, key: &str) -> Vec<Js> {
    match record.prop(key) {
        Js::Arr(items) => items,
        _ => Vec::new(),
    }
}

/// Stores the group of the session `record`, and its links, at the time `now`.
pub fn sync(database: &Database, record: &Js, now: &str) -> Result<()> {
    let workspace = record.prop("workspaceId").js_string();
    let session = record.prop("sessionId").js_string();
    let iterations = items(record, "iterations");
    let mut extra = vec![
        ("detailStatus", record.prop("phase")),
        ("currentIteration", record.prop("currentIteration")),
        ("maxIterations", record.prop("maxIterations")),
        ("iterationCount", Js::Num(iterations.len() as f64)),
    ];
    let loops = items(record, "loops").len();
    if loops > 0 {
        extra.push(("loopCount", Js::Num(loops as f64)));
    }
    if record.prop("terminalReason").truthy() {
        extra.push(("terminalReason", record.prop("terminalReason")));
    }
    let started = Some(record.prop("startedAt")).filter(|at| !at.is_nullish());
    let group = Js::obj(vec![
        ("groupId", Js::str(&*session)),
        ("workspaceId", Js::str(&*workspace)),
        ("type", Js::str("ralph")),
        ("title", title(&record.prop("originalGoal"))),
        ("status", Js::str(status(record))),
        ("createdAt", started.unwrap_or_else(|| Js::str(now))),
        ("updatedAt", Js::str(now)),
        ("completedAt", record.prop("completedAt")),
        ("extra", Js::obj(extra)),
    ]);
    upsert_group_json(database, &group.stringify().unwrap_or_default())?;
    let link = |of: &Js, role: &str, item_key: String, index: f64| {
        let id = |key: &str| Some(of.prop(key)).filter(Js::truthy).map(|id| id.js_string());
        let link = ChildLink {
            role: role.to_owned(),
            task_id: id("taskId"),
            process_id: id("processId"),
            item_key: Some(item_key),
            member_index: Some(index as i64),
            linked_at: now.to_owned(),
        };
        if link.task_id.is_none() && link.process_id.is_none() {
            return Ok(());
        }
        task_group::link_child(database, &workspace, &session, &link)
    };
    for iteration in &iterations {
        let number = iteration.prop("iteration");
        link(iteration, "iteration", number.js_string(), number.to_number())?;
    }
    for check in items(record, "finalChecks") {
        let number = check.prop("checkIndex");
        let at = iterations.len() as f64 + number.to_number();
        link(&check, "final-check", format!("check-{}", number.js_string()), at)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_is_one_short_line() {
        let of = |goal: &str| title(&Js::str(goal));
        assert_eq!(of("  Fix\n\n the\tparser "), Js::str("Fix the parser"));
        assert_eq!(of(" \n"), Js::Undef);
        assert_eq!(of(&"a".repeat(80)), Js::Str("a".repeat(80)));
        assert_eq!(of(&"a".repeat(81)), Js::Str(format!("{}…", "a".repeat(79))));
        // Counted as JavaScript does, two for an emoji, and no space before the dots.
        assert_eq!(
            of(&format!("{} bcd", "😀".repeat(39))),
            Js::Str(format!("{}…", "😀".repeat(39)))
        );
    }

    #[test]
    fn a_run_that_asks_is_still_running() {
        let of = |phase: &str, why: &str| {
            status(&Js::obj(vec![("phase", Js::str(phase)), ("terminalReason", Js::str(why))]))
        };
        assert_eq!(of("grilling", ""), "draft");
        assert_eq!(of("awaiting-input", ""), "running");
        assert_eq!(of("complete", "RALPH_COMPLETE"), "completed");
        assert_eq!(of("complete", "CANCELLED"), "cancelled");
    }
}
