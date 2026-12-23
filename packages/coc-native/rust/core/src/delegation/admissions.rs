//! The destination's journal of requests other servers claimed here.
//!
//! The first claim binds the submitter's secret and is the only one that may
//! run the work. A claimed request can only be looked up again, even after a
//! crash before it started. A step answers `{ receipt?, …, rows? }`; `rows`
//! is the journal to save.

use std::collections::HashSet;

use super::claims::{
    binding_for, owns, request_key, same_binding, terminal_event_id, token_digest,
};
use super::shapes::{ADMISSION, ADMISSIONS, CLAIM, RESULT};
use super::{cut_result, is, journal, object, parse, rows as items, same_json, state, string};
use super::{unknown, Answer, Refusal};
use crate::ralph::json::Js;

pub(super) fn run(step: &str, op: &Js) -> Answer {
    if step == "list" {
        return saved(op, &op.prop("workspaceId")).map(Js::Arr);
    }
    let input = match step {
        "bindClaim" | "claim" | "owned" => parse(&CLAIM, &op.prop("input"))?,
        _ => op.prop("input"),
    };
    let binding = binding_for(&input, &op.prop("serverIdentity"))?;
    let workspace = binding.prop("destination").prop("workspaceId");
    if matches!(step, "bind" | "bindClaim") {
        // Where the journal is, now that the workspace id is known to be one.
        return Ok(workspace);
    }
    let mut rows = saved(op, &workspace)?;
    let found = find(&rows, &binding)?;
    let token = input.prop("proofToken");
    let owned = |at: usize| owns(&rows[at].prop("receiptTokenDigest"), &token);
    match (step, found) {
        ("get", found) => Ok(object(vec![("receipt", row(&rows, found))])),
        ("owned", found) => {
            Ok(object(vec![("receipt", row(&rows, found.filter(|at| owned(*at))))]))
        }
        ("claim", Some(at)) if owned(at) => Ok(object(vec![("receipt", rows[at].clone())])),
        ("claim", Some(_)) => Ok(Js::obj(vec![("foreign", Js::Bool(true))])),
        ("claim", None) => {
            let receipt = binding.spread(vec![
                ("executionId", op.prop("executionId")),
                ("createdAt", op.prop("now")),
                ("admission", Js::obj(vec![("state", Js::str("dispatching"))])),
                ("receiptTokenDigest", Js::Str(token_digest(&string(&token)))),
            ]);
            let receipt = parse(&ADMISSION, &receipt)?;
            rows.push(receipt.clone());
            save(rows, op, vec![("receipt", receipt)])
        }
        (_, None) => Refusal::text("Destination execution has not been claimed"),
        ("accept", Some(at)) => accept(rows, at, op),
        ("settle", Some(at)) => settle(rows, at, op),
        ("recordResult", Some(at)) => record_result(rows, at, op),
        _ => unknown(step),
    }
}

fn row(rows: &[Js], at: Option<usize>) -> Js {
    at.map_or(Js::Undef, |at| rows[at].clone())
}

fn saved(op: &Js, workspace: &Js) -> Result<Vec<Js>, Refusal> {
    let rows = journal(&ADMISSIONS, &op.prop("raw"))?;
    validate(&rows, op, workspace)?;
    Ok(rows)
}

fn save(rows: Vec<Js>, op: &Js, mut answer: Vec<(&str, Js)>) -> Answer {
    let workspace = op.prop("input").prop("destination").prop("workspaceId");
    let rows = items(parse(&ADMISSIONS, &Js::Arr(rows))?);
    validate(&rows, op, &workspace)?;
    answer.push(("rows", Js::Arr(rows)));
    Ok(object(answer))
}

fn admission(row: &Js) -> String {
    state(&row.prop("admission"))
}

/// Every row is for this server, and no request, run, chat or session is
/// there twice.
fn validate(rows: &[Js], op: &Js, workspace: &Js) -> Result<(), Refusal> {
    let mut keys = HashSet::new();
    let mut executions = HashSet::new();
    let mut children = HashSet::new();
    let mut sessions = HashSet::new();
    for row in rows {
        binding_for(row, &op.prop("serverIdentity"))?;
        if row.prop("destination").prop("workspaceId") != *workspace
            || !keys.insert(request_key(row))
            || !executions.insert(string(&row.prop("executionId")))
        {
            return Refusal::text("Invalid or duplicate destination receipt");
        }
        if admission(row) != "accepted" {
            continue;
        }
        let child = row.prop("admission").prop("child");
        if !is(&row.prop("kind"), "follow-up") && !children.insert(string(&child.prop("processId")))
        {
            return Refusal::text("Duplicate destination child");
        }
        let session = child.prop("sessionId");
        if session.truthy() && !sessions.insert(string(&session)) {
            return Refusal::text("Duplicate destination Ralph session");
        }
    }
    Ok(())
}

fn find(rows: &[Js], binding: &Js) -> Result<Option<usize>, Refusal> {
    let key = request_key(binding);
    let found = rows.iter().position(|row| request_key(row) == key);
    if found.is_some_and(|at| !same_binding(&rows[at], binding)) {
        return Refusal::text("Remote request binding cannot be reassigned");
    }
    Ok(found)
}

fn with_admission(mut rows: Vec<Js>, at: usize, op: &Js, admission: Js) -> Answer {
    let next = parse(&ADMISSION, &rows[at].spread(vec![("admission", admission)]))?;
    rows[at] = next.clone();
    save(rows, op, vec![("receipt", next)])
}

fn accept(rows: Vec<Js>, at: usize, op: &Js) -> Answer {
    let taken = Js::obj(vec![("state", Js::str("accepted")), ("child", op.prop("child"))]);
    let next = parse(&ADMISSION, &rows[at].spread(vec![("admission", taken.clone())]))?;
    match admission(&rows[at]).as_str() {
        "accepted" if same_json(&rows[at].prop("admission"), &next.prop("admission")) => {
            Ok(Js::obj(vec![("receipt", rows[at].clone())]))
        }
        "accepted" => Refusal::text("Accepted child cannot be reassigned"),
        "rejected" => Refusal::text("Rejected admission cannot accept a child"),
        _ => with_admission(rows, at, op, taken),
    }
}

fn settle(rows: Vec<Js>, at: usize, op: &Js) -> Answer {
    if matches!(admission(&rows[at]).as_str(), "accepted" | "rejected") {
        return Ok(Js::obj(vec![("receipt", rows[at].clone())]));
    }
    with_admission(rows, at, op, Js::obj(vec![("state", op.prop("state"))]))
}

/// The first result wins; rows to save mean it was this one.
fn record_result(mut rows: Vec<Js>, at: usize, op: &Js) -> Answer {
    if admission(&rows[at]) != "accepted" {
        return Refusal::text("Remote execution is not accepted");
    }
    if rows[at].prop("terminal").truthy() {
        return Ok(Js::obj(vec![]));
    }
    // The event is the origin's exact request, whatever id the caller gave.
    let event = Js::Str(terminal_event_id(&rows[at]));
    let result = cut_result(&op.prop("result")).spread(vec![("terminalEventId", event)]);
    let result = parse(&RESULT, &result)?;
    rows[at].set("terminal", Js::obj(vec![("recordedAt", op.prop("now")), ("result", result)]));
    save(rows, op, Vec::new())
}
