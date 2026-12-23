//! One search over every live member of a project: how the matches a group may
//! return are shared out, which members failed, and how names rank together.

use std::cmp::Ordering;

use super::{items, text, text_of};
use crate::ralph::json::Js;

/// Splits `cap` across members that each want `counts[i]` matches, max-min
/// fair: every member gets an equal share, and the part of a share its member
/// cannot use goes back to those still waiting. The last indivisible units go
/// one apiece in membership order.
pub fn apportion(counts: &[f64], cap: f64) -> Vec<f64> {
    let mut allocated = vec![0.0; counts.len()];
    let mut remaining = cap.max(0.0);
    while remaining > 0.0 {
        let waiting: Vec<usize> = (0..counts.len()).filter(|&i| allocated[i] < counts[i]).collect();
        if waiting.is_empty() {
            break;
        }
        let share = (remaining / waiting.len() as f64).floor();
        if share == 0.0 {
            for i in waiting.into_iter().take(remaining as usize) {
                allocated[i] += 1.0;
            }
            break;
        }
        for i in waiting {
            let take = share.min(counts[i] - allocated[i]);
            allocated[i] += take;
            remaining -= take;
        }
    }
    allocated
}

/// The member counters and the status they imply.
pub fn summary(members: f64, searchable: f64, failed: f64) -> Js {
    let searched = searchable - failed;
    let unavailable = members - searchable;
    let status = if searchable == 0.0 {
        "no-searchable-members"
    } else if searched == 0.0 {
        "failed"
    } else if failed > 0.0 || unavailable > 0.0 {
        "partial"
    } else {
        "complete"
    };
    Js::obj(vec![
        ("status", Js::str(status)),
        ("memberCount", Js::Num(members)),
        ("searchableMemberCount", Js::Num(searchable)),
        ("searchedMemberCount", Js::Num(searched)),
        ("unavailableMemberCount", Js::Num(unavailable)),
        ("failedMemberCount", Js::Num(failed)),
    ])
}

fn is_stale(member: &Js) -> bool {
    member.prop("stale").truthy() || member.prop("name") == Js::Undef
}

fn failure(member: &Js, reason: &str, message: String) -> Js {
    Js::obj(vec![
        ("workspaceId", member.prop("workspaceId")),
        ("repoName", member.prop("name")),
        ("reason", Js::str(reason)),
        ("message", Js::Str(message)),
    ])
}

/// An error message without the member's root folder: this answer goes to a
/// browser that must never learn where a member lives on disk.
fn without_root(message: &str, member: &Js) -> String {
    let root = text(member, "rootPath");
    if root.is_empty() {
        return message.to_owned();
    }
    let label = text_of(&member.prop("name")).unwrap_or_else(|| text(member, "workspaceId"));
    message.replace(&root, &label).replace(&root.replace('\\', "/"), &label)
}

/// `{ members, searches, limit }`, with one search per live member:
/// `{ matches, truncated }` (a count) or `{ error, unavailable }`. Answers the
/// group result with a `keep` count per member in place of its matches.
pub(super) fn content(op: &Js) -> Js {
    let members = items(op, "members");
    let (stale, live): (Vec<&Js>, Vec<&Js>) = members.iter().partition(|m| is_stale(m));
    let mut failures: Vec<Js> = stale
        .iter()
        .map(|member| {
            let missing = member.prop("staleReason") == Js::str("path-missing");
            let message = if missing {
                "Repository folder is missing"
            } else {
                "Repository is no longer registered"
            };
            failure(member, "stale", message.to_owned())
        })
        .collect();
    let searches = items(op, "searches");
    let failed = |search: &Js| search.get("error").is_some();
    let count = |search: &Js| if failed(search) { 0.0 } else { search.prop("matches").to_number() };
    let counts: Vec<f64> = searches.iter().map(count).collect();
    let limit = op.prop("limit");
    let quota = apportion(&counts, limit.to_number());

    let (mut results, mut total, mut any_truncated, mut failed_count) =
        (Vec::new(), 0.0, false, 0.0);
    for (index, (search, member)) in searches.iter().zip(&live).enumerate() {
        if failed(search) {
            let reason = if search.prop("unavailable").truthy() { "unavailable" } else { "error" };
            failures.push(failure(member, reason, without_root(&text(search, "error"), member)));
            failed_count += 1.0;
            continue;
        }
        let keep = quota[index].min(counts[index]);
        let truncated = search.prop("truncated").truthy() || keep < counts[index];
        any_truncated |= truncated;
        total += keep;
        if keep == 0.0 && !truncated {
            continue;
        }
        results.push(Js::obj(vec![
            ("index", Js::Num(index as f64)),
            ("workspaceId", member.prop("workspaceId")),
            ("repoName", member.prop("name")),
            ("keep", Js::Num(keep)),
            ("totalMatches", Js::Num(counts[index])),
            ("truncated", Js::Bool(truncated)),
        ]));
    }
    summary(members.len() as f64, live.len() as f64, failed_count).spread(vec![
        ("limit", limit),
        ("members", Js::Arr(results)),
        ("failures", Js::Arr(failures)),
        ("truncated", Js::Bool(any_truncated)),
        ("totalMatches", Js::Num(total)),
    ])
}

/// `{ memberCount, searches, limit }`, with one search per live member in
/// membership order: null when it failed, else its matches as `[tier, score,
/// targetLength, pathLength, snapshotIndex]`. Answers the summary and the
/// best `limit` as `[search, match]` index pairs.
pub(super) fn rank_names(op: &Js) -> Js {
    let searches = items(op, "searches");
    let mut candidates: Vec<([f64; 5], usize, usize)> = Vec::new();
    let mut failed = 0.0;
    for (s, search) in searches.iter().enumerate() {
        let Js::Arr(matches) = search else {
            failed += 1.0;
            continue;
        };
        for (m, found) in matches.iter().enumerate() {
            let Js::Arr(values) = found else { continue };
            let mut rank = [0.0; 5];
            for (slot, value) in rank.iter_mut().zip(values) {
                *slot = value.to_number();
            }
            candidates.push((rank, s, m));
        }
    }
    let by = |a: f64, b: f64| a.partial_cmp(&b).unwrap_or(Ordering::Equal);
    candidates.sort_by(|(a, a_member, _), (b, b_member, _)| {
        by(b[0], a[0])
            .then(by(b[1], a[1]))
            .then(by(a[2], b[2]))
            .then(by(a[3], b[3]))
            .then(a_member.cmp(b_member))
            .then(by(a[4], b[4]))
    });
    candidates.truncate(op.prop("limit").to_number() as usize);
    let pair = |s: usize, m: usize| Js::Arr(vec![Js::Num(s as f64), Js::Num(m as f64)]);
    let picks = candidates.into_iter().map(|(_, s, m)| pair(s, m)).collect();
    summary(op.prop("memberCount").to_number(), searches.len() as f64, failed)
        .spread(vec![("picks", Js::Arr(picks))])
}
