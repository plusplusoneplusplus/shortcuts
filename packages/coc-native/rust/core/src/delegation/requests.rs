//! The origin's journal of work it sends to other servers.
//!
//! A dispatch is written down before anything is sent. From then on the
//! request is only ever looked up again: a missing answer never sends it
//! twice. A step answers `{ …, rows? }`; `rows` is the journal to save.

use std::collections::HashSet;

use super::shapes::{REQUEST, REQUESTS};
use super::{head, is, journal, object, parse, same_json, state, string, unknown};
use super::{Answer, Refusal};
use crate::ralph::json::Js;

pub(super) fn run(step: &str, op: &Js) -> Answer {
    match step {
        "list" => saved(op).map(Js::Arr),
        "reserve" => reserve(op),
        "rejectReserved" => reject_reserved(op),
        "beginDispatch" => begin_dispatch(op),
        "settle" => settle(op),
        "accept" => accept(op),
        "accepted" => accepted(op),
        "recordTransfer" => record_transfer(op),
        _ => unknown(step),
    }
}

fn saved(op: &Js) -> Result<Vec<Js>, Refusal> {
    let rows = journal(&REQUESTS, &op.prop("raw"))?;
    let (workspace, owner) = (op.prop("workspaceId"), op.prop("serverIdentity"));
    let mut ids = HashSet::new();
    if !rows.iter().all(|row| {
        row.prop("parent").prop("workspaceId") == workspace
            && row.prop("originServerIdentity") == owner
            && ids.insert(string(&row.prop("requestId")))
    }) {
        return Refusal::text("Invalid remote request ownership or duplicate request identity");
    }
    Ok(rows)
}

/// The rows as they are saved.
fn save(rows: Vec<Js>, mut answer: Vec<(&str, Js)>) -> Answer {
    answer.push(("rows", parse(&REQUESTS, &Js::Arr(rows))?));
    Ok(object(answer))
}

fn find(rows: &[Js], request_id: &Js) -> Option<usize> {
    rows.iter().position(|row| row.prop("requestId") == *request_id)
}

fn require(rows: &[Js], request_id: &Js) -> Result<usize, Refusal> {
    match find(rows, request_id) {
        Some(at) => Ok(at),
        None => Refusal::text("Remote request is not reserved in this workspace"),
    }
}

fn admission(row: &Js) -> String {
    state(&row.prop("admission"))
}

/// Answers `{ request, rows }` for a new request, `{ request }` for one that
/// is already there, and `{ invalid }` when nothing was reserved.
fn reserve(op: &Js) -> Answer {
    // The journal is read first: only a readable one proves nothing was sent.
    let mut rows = saved(op)?;
    let first = if op.prop("dispatch").truthy() { "dispatching" } else { "reserved" };
    let request = REQUEST.parse(&op.prop("input").spread(vec![
        ("proofToken", op.prop("proofToken")),
        ("requestId", op.prop("requestId")),
        ("originServerIdentity", op.prop("serverIdentity")),
        ("createdAt", op.prop("now")),
        ("admission", Js::obj(vec![("state", Js::str(first))])),
    ]));
    let existing = find(&rows, &op.prop("requestId")).map(|at| rows[at].clone());
    let request = match (request, &existing) {
        (Ok(request), _) => request,
        (Err(issues), Some(_)) => return Err(Refusal::Invalid(issues)),
        (Err(issues), None) => {
            return Ok(Js::obj(vec![("invalid", Refusal::Invalid(issues).to_js())]))
        }
    };
    if let Some(existing) = existing {
        let same = |key: &str| same_json(&existing.prop(key), &request.prop(key));
        let identity = [
            "parent",
            "destination",
            "kind",
            "targetProcessId",
            "intentDigest",
            "title",
            "purpose",
            "messagingOrigin",
        ];
        if !identity.into_iter().all(same) {
            return Refusal::text("Remote request identity cannot be reassigned");
        }
        return Ok(Js::obj(vec![("request", existing)]));
    }
    rows.push(request.clone());
    save(rows, vec![("request", request)])
}

fn set_admission(mut rows: Vec<Js>, at: usize, next: Vec<(&str, Js)>) -> Answer {
    rows[at].set("admission", Js::obj(next));
    save(rows, Vec::new())
}

fn reject_reserved(op: &Js) -> Answer {
    let rows = saved(op)?;
    let at = require(&rows, &op.prop("requestId"))?;
    if admission(&rows[at]) != "reserved" {
        return Ok(Js::obj(vec![]));
    }
    let reason = "Origin stopped before dispatch; no remote work was sent.";
    set_admission(rows, at, vec![("state", Js::str("rejected")), ("reason", Js::str(reason))])
}

/// Rows to save mean the request may be sent, this once.
fn begin_dispatch(op: &Js) -> Answer {
    let rows = saved(op)?;
    let at = require(&rows, &op.prop("requestId"))?;
    if admission(&rows[at]) != "reserved" {
        return Ok(Js::obj(vec![]));
    }
    set_admission(rows, at, vec![("state", Js::str("dispatching"))])
}

fn settle(op: &Js) -> Answer {
    let rows = saved(op)?;
    let at = require(&rows, &op.prop("requestId"))?;
    match admission(&rows[at]).as_str() {
        "accepted" | "rejected" => Ok(Js::obj(vec![])),
        "reserved" => Refusal::text("Remote request has not been dispatched"),
        _ => {
            let reason = head(&op.prop("reason"), 2_000);
            set_admission(rows, at, vec![("state", op.prop("state")), ("reason", reason)])
        }
    }
}

/// Takes the destination's receipt. Answers the job to register, also when
/// the request was accepted before: that repairs a registration that failed.
fn accept(op: &Js) -> Answer {
    let receipt = op.prop("receipt");
    let mut rows = saved(op)?;
    let at = require(&rows, &receipt.prop("requestId"))?;
    let request = &rows[at];
    let same = |key: &str| receipt.prop(key) == request.prop(key);
    let same_destination = |key: &str| receipt.prop(key) == request.prop("destination").prop(key);
    if !same("originServerIdentity")
        || !same_destination("serverIdentity")
        || !same_destination("workspaceId")
        || !same("intentDigest")
        || !same("kind")
    {
        return Refusal::text(
            "Remote admission receipt does not match the reserved owner and request",
        );
    }
    let taken = Js::obj(vec![("state", Js::str("accepted")), ("child", receipt.prop("child"))]);
    let next = parse(&REQUEST, &request.spread(vec![("admission", taken)]))?;
    let job = ("job", registration(&next));
    match admission(request).as_str() {
        "accepted" => {
            if !same_json(&request.prop("admission"), &next.prop("admission")) {
                return Refusal::text("Accepted remote child cannot be reassigned");
            }
            Ok(Js::obj(vec![job]))
        }
        "reserved" | "rejected" => {
            Refusal::text("Remote request cannot accept a receipt in its current state")
        }
        _ => {
            rows[at] = next;
            save(rows, vec![job])
        }
    }
}

/// The jobs of every accepted request.
fn accepted(op: &Js) -> Answer {
    let rows = saved(op)?;
    Ok(Js::Arr(rows.iter().filter(|row| admission(row) == "accepted").map(registration).collect()))
}

/// The ledger's job for an accepted request.
fn registration(request: &Js) -> Js {
    let (destination, child) =
        (request.prop("destination"), request.prop("admission").prop("child"));
    let request_id = request.prop("requestId");
    let follow_up = is(&request.prop("kind"), "follow-up");
    object(vec![
        ("id", Js::Str(format!("remote:{}", string(&request_id)))),
        ("parent", request.prop("parent")),
        ("title", request.prop("title")),
        ("kind", request.prop("purpose")),
        (
            "child",
            object(vec![
                ("processId", child.prop("processId")),
                ("sessionId", child.prop("sessionId")),
                ("workspaceId", destination.prop("workspaceId")),
                ("serverId", destination.prop("serverId")),
                ("requestId", if follow_up { request_id.clone() } else { Js::Undef }),
            ]),
        ),
        (
            "remote",
            Js::obj(vec![
                ("originServerIdentity", request.prop("originServerIdentity")),
                ("serverIdentity", destination.prop("serverIdentity")),
                ("requestId", request_id),
                ("kind", request.prop("kind")),
            ]),
        ),
        ("messagingOrigin", request.prop("messagingOrigin")),
    ])
}

/// Counts a try and sets the next one, up to a minute later.
fn record_transfer(op: &Js) -> Answer {
    let mut rows = saved(op)?;
    let at = require(&rows, &op.prop("requestId"))?;
    let tried = match rows[at].prop("transfer").prop("attempts") {
        Js::Num(tried) => tried,
        _ => 0.0,
    };
    let attempts = (tried + 1.0).min(30.0);
    let wait = (1_000.0 * 2f64.powf(attempts.min(6.0))).min(60_000.0);
    let error = op.prop("error");
    let transfer = object(vec![
        ("attempts", Js::Num(attempts)),
        ("nextAttemptAt", Js::Num(op.prop("nowMs").to_number() + wait)),
        ("error", if error.truthy() { head(&error, 500) } else { Js::Undef }),
    ]);
    rows[at].set("transfer", transfer);
    save(rows, Vec::new())
}
