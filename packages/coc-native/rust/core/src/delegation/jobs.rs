//! The ledger of jobs a workspace's chats handed off: who owns each, its
//! result, the result's delivery and the pull requests it opened.
//!
//! A step answers `{ value, rows? }`; `rows` is the ledger to save.

use std::collections::HashSet;

use super::shapes::{DELIVERY, JOB, JOBS, PULL_REQUEST, REMOTE_DELIVERY, RESULT};
use super::{cut_result, head, is, object, parse, rows, same_json, state, string, unknown};
use super::{Answer, Refusal};
use crate::ralph::json::Js;
use crate::remote_servers::identity;
use crate::shared_git::pull_requests::parse_url;

pub(super) fn run(step: &str, op: &Js) -> Answer {
    match step {
        "list" => ledger(op).map(Js::Arr),
        "register" => register(op),
        "recordPullRequest" => record_pull_request(op),
        "requestOutcomeWatch" => request_outcome_watch(op),
        "outcomeWatchError" => outcome_watch_error(op),
        "recordResult" => record_result(op),
        "remoteDelivery" => remote_delivery(op),
        "delivery" => delivery(op),
        _ => unknown(step),
    }
}

/// Nothing to save.
fn unchanged(value: Js) -> Answer {
    Ok(object(vec![("value", value)]))
}

fn changed(value: Js, rows: Vec<Js>) -> Answer {
    Ok(object(vec![("value", value), ("rows", Js::Arr(rows))]))
}

/// The saved ledger, checked as a whole.
fn ledger(op: &Js) -> Result<Vec<Js>, Refusal> {
    let saved = op.prop("saved");
    if matches!(saved, Js::Undef) {
        return Ok(Vec::new());
    }
    let workspace = string(&op.prop("workspaceId"));
    let jobs = rows(parse(&JOBS, &saved)?);
    let mut ids = HashSet::new();
    if jobs.iter().any(|job| {
        !is(&job.prop("parent").prop("workspaceId"), &workspace)
            || !ids.insert(string(&job.prop("id")))
    }) {
        return Refusal::text(format!(
            "Invalid delegated job ownership or duplicate identity in {workspace}"
        ));
    }
    check_remote_owners(&jobs, op)?;
    let mut receipts = HashSet::new();
    for job in &jobs {
        let outputs = rows(job.prop("pullRequests"));
        let mut keys = HashSet::new();
        if !outputs.iter().all(|output| keys.insert(pull_request_key(&output.prop("pr")))) {
            let id = string(&job.prop("id"));
            return Refusal::text(format!("Duplicate delegated pull request identity in {id}"));
        }
        if !outputs.iter().all(|output| receipts.insert(string(&output.prop("id")))) {
            return Refusal::text(format!(
                "Duplicate delegated pull request receipt in {workspace}"
            ));
        }
    }
    Ok(jobs)
}

/// Remote rows are this server's own, one per request and Ralph session.
fn check_remote_owners(jobs: &[Js], op: &Js) -> Result<(), Refusal> {
    let mut owner = None;
    let mut requests = HashSet::new();
    let mut sessions = HashSet::new();
    for job in jobs {
        let (child, remote) = (job.prop("child"), job.prop("remote"));
        if !remote.truthy() {
            continue;
        }
        if owner.is_none() {
            let data_dir = string(&op.prop("dataDir"));
            owner = Some(identity::get_or_create(&data_dir).map_err(Refusal::Message)?);
        }
        if !owner.as_ref().is_some_and(|owner| is(&remote.prop("originServerIdentity"), owner)) {
            return Refusal::text("Remote delegation belongs to another originating server");
        }
        let key = |part: Js| {
            let (server, workspace) = (remote.prop("serverIdentity"), child.prop("workspaceId"));
            Js::Arr(vec![server, workspace, part]).stringify()
        };
        if !requests.insert(key(remote.prop("requestId"))) {
            return Refusal::text("Duplicate remote delegation request identity");
        }
        if is(&remote.prop("kind"), "ralph") && !sessions.insert(key(child.prop("sessionId"))) {
            return Refusal::text("Duplicate remote delegation session identity");
        }
    }
    Ok(())
}

fn pull_request_key(pr: &Js) -> Option<String> {
    Js::Arr(vec![
        pr.prop("provider"),
        pr.prop("host"),
        Js::Str(string(&pr.prop("repoPath")).to_lowercase()),
        pr.prop("number"),
    ])
    .stringify()
}

fn find(rows: &[Js], id: &Js) -> Option<usize> {
    rows.iter().position(|row| row.prop("id") == *id)
}

fn register(op: &Js) -> Answer {
    let job = op.prop("registration").spread(vec![("createdAt", op.prop("now"))]);
    let job = parse(&JOB, &job)?;
    let mut jobs = ledger(op)?;
    if let Some(at) = find(&jobs, &job.prop("id")) {
        let existing = &jobs[at];
        let same = |key: &str| same_json(&existing.prop(key), &job.prop(key));
        let owner = |job: &Js| match job.prop("remote") {
            Js::Undef => Js::Undef,
            remote => remote.spread(vec![("delivery", Js::Undef)]),
        };
        if !same("parent")
            || !same("child")
            || !same_json(&owner(existing), &owner(&job))
            || !same("messagingOrigin")
        {
            let id = string(&job.prop("id"));
            return Refusal::text(format!(
                "Delegated job {id} already belongs to another parent or child"
            ));
        }
        return unchanged(existing.clone());
    }
    jobs.push(job.clone());
    check_remote_owners(&jobs, op)?;
    changed(job, jobs)
}

fn record_pull_request(op: &Js) -> Answer {
    let (item, now, watch) = (op.prop("itemId"), op.prop("now"), op.prop("watch").truthy());
    let mut jobs = ledger(op)?;
    let Some(at) = find(&jobs, &op.prop("jobId")) else {
        let (job, workspace) = (string(&op.prop("jobId")), string(&op.prop("workspaceId")));
        return Refusal::text(format!("Delegated job {job} is not registered in {workspace}"));
    };
    let Some(pr) = parse_url(&string(&op.prop("url"))) else {
        return Refusal::text("A supported GitHub or Azure DevOps pull request URL is required");
    };
    let candidate = object(vec![
        ("id", op.prop("receiptId")),
        ("itemId", item.clone()),
        (
            "pr",
            Js::obj(vec![
                ("provider", Js::Str(pr.provider)),
                ("host", Js::Str(pr.host)),
                ("repoPath", Js::Str(pr.repo_path)),
                ("number", Js::Num(pr.number)),
                ("url", Js::Str(pr.url)),
            ]),
        ),
        ("recordedAt", now.clone()),
        ("outcomeWatchRequestedAt", if watch { now.clone() } else { Js::Undef }),
    ]);
    let candidate = parse(&PULL_REQUEST, &candidate)?;
    let key = pull_request_key(&candidate.prop("pr"));
    let mut outputs = rows(jobs[at].prop("pullRequests"));
    let known = outputs.iter().position(|output| pull_request_key(&output.prop("pr")) == key);
    let Some(known) = known else {
        outputs.push(candidate.clone());
        jobs[at].set("pullRequests", Js::Arr(outputs));
        return changed(candidate, jobs);
    };
    if outputs[known].prop("itemId") != item {
        return Refusal::text("Delegated pull request already belongs to another to-do item");
    }
    if !watch || outputs[known].prop("outcomeWatchRequestedAt").truthy() {
        return unchanged(outputs.swap_remove(known));
    }
    outputs[known].set("outcomeWatchRequestedAt", now);
    let output = outputs[known].clone();
    jobs[at].set("pullRequests", Js::Arr(outputs));
    changed(output, jobs)
}

/// The job's pull request receipt the operation names: the job's place, its
/// receipts and the receipt's place among them.
fn receipt(jobs: &[Js], op: &Js) -> Option<(usize, Vec<Js>, usize)> {
    let job = find(jobs, &op.prop("jobId"))?;
    let receipts = rows(jobs[job].prop("pullRequests"));
    let at = find(&receipts, &op.prop("receiptId"))?;
    Some((job, receipts, at))
}

fn request_outcome_watch(op: &Js) -> Answer {
    let mut jobs = ledger(op)?;
    let Some((job, mut receipts, at)) = receipt(&jobs, op) else {
        return Refusal::text("Exact delegated PR receipt not found");
    };
    if receipts[at].prop("outcomeWatchRequestedAt").truthy() {
        return unchanged(Js::Undef);
    }
    receipts[at].set("outcomeWatchRequestedAt", op.prop("now"));
    jobs[job].set("pullRequests", Js::Arr(receipts));
    changed(Js::Undef, jobs)
}

fn outcome_watch_error(op: &Js) -> Answer {
    let mut jobs = ledger(op)?;
    let found = receipt(&jobs, op)
        .filter(|(_, receipts, at)| receipts[*at].prop("outcomeWatchRequestedAt").truthy());
    let Some((job, mut receipts, at)) = found else {
        return Refusal::text("Requested delegated PR receipt not found");
    };
    let error = op.prop("error");
    if error.truthy() {
        let error = error.spread(vec![("message", head(&error.prop("message"), 500))]);
        receipts[at].set("outcomeWatchError", error);
    } else {
        receipts[at].remove("outcomeWatchError");
    }
    jobs[job].set("pullRequests", Js::Arr(receipts));
    changed(Js::Undef, jobs)
}

/// A finished grilling interview settles apart from the whole run.
fn settled_field(op: &Js) -> &'static str {
    if is(&op.prop("boundary"), "grill") {
        "grilling"
    } else {
        "terminal"
    }
}

/// The first result wins, also over a repeated event with another id.
fn record_result(op: &Js) -> Answer {
    let mut jobs = ledger(op)?;
    let field = settled_field(op);
    let open = find(&jobs, &op.prop("jobId")).filter(|at| !jobs[*at].prop(field).truthy());
    let Some(at) = open else { return unchanged(Js::Bool(false)) };
    let result = parse(&RESULT, &cut_result(&op.prop("result")))?;
    let delivery = parse(&DELIVERY, &op.prop("delivery"))?;
    jobs[at].set(field, Js::obj(vec![("result", result), ("delivery", delivery)]));
    changed(Js::Bool(true), jobs)
}

/// A failed transport may recover; a received result stays received.
fn remote_delivery(op: &Js) -> Answer {
    let mut jobs = ledger(op)?;
    let remote = |at: &usize| jobs[*at].prop("remote").truthy();
    let Some(at) = find(&jobs, &op.prop("jobId")).filter(remote) else {
        return Refusal::text("Remote delegation is not registered");
    };
    let (mut remote, next) = (jobs[at].prop("remote"), op.prop("delivery"));
    if state(&remote.prop("delivery")) == "received" && state(&next) != "received" {
        return unchanged(Js::Undef);
    }
    remote.set("delivery", parse(&REMOTE_DELIVERY, &next)?);
    jobs[at].set("remote", remote);
    changed(Js::Undef, jobs)
}

/// Only the expected state moves on, so a late worker reopens nothing.
fn delivery(op: &Js) -> Answer {
    let mut jobs = ledger(op)?;
    let field = settled_field(op);
    let expected = string(&op.prop("expected"));
    let waiting = find(&jobs, &op.prop("jobId"))
        .filter(|at| state(&jobs[*at].prop(field).prop("delivery")) == expected);
    let Some(at) = waiting else { return unchanged(Js::Bool(false)) };
    let next = parse(&DELIVERY, &op.prop("next"))?;
    let to = state(&next);
    if !matches!(
        (expected.as_str(), to.as_str()),
        ("pending", "queued" | "failed") | ("queued", "delivered" | "failed")
    ) {
        return Refusal::text(format!("Invalid delegated result transition: {expected} -> {to}"));
    }
    let mut settled = jobs[at].prop(field);
    if to == "delivered" && settled.prop("delivery").prop("receiptId") != next.prop("receiptId") {
        return Refusal::text("Delegated result delivery receipt does not match queue admission");
    }
    settled.set("delivery", next);
    jobs[at].set(field, settled);
    changed(Js::Bool(true), jobs)
}
