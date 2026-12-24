//! The project's thread rows, from the stored links and what the threads'
//! server lists.

use coc_api_core::thread_reports::{listing_is_current, PrState};

use super::links::{
    chat_lost_reason, chat_of, date_ms, filled, given, is_open, kept_branches, known_pull_requests,
    merge, merge_pull_requests, pr_state, public_link, pull_requests_changed, pull_requests_of,
    setup_failures, stopped_as, track_removal, without, KNOWN_CHAT_KEYS, REMOVED_REASON,
};
use crate::llm_tools::{is, items, now_ms, or, some, when, ToolError};
use crate::ralph::json::Js;

/// How long after a thread's last change its chat may be missing from the
/// host's listing before it counts as lost.
const CHAT_LOST_GRACE_MS: f64 = 60_000.0;

/// The rows of one server's threads: `{ threads: [{ link, stored, sandbox?,
/// lost?, floor }], live, read, pending, host? }` with `host` as `{ label,
/// baseUrl? }`. `live` means the server's listing was read; `read` numbers it by
/// when its read began, and one older than a thread's `floor` (the thread
/// changed here since, or a newer listing was used) is not used for that
/// thread. `stored` is false for a link removed meanwhile, which is not written
/// back. Each answer is `{ row, put?, changed?, used?, unread }`: `put` is the
/// link to store, `changed` asks to signal it, `used` says the listing was used,
/// and `unread` are the open pull requests the sandbox no longer tracks.
pub fn rows(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (live, host) = (args.prop("live").truthy(), args.prop("host"));
    let online = Js::Bool(live || args.prop("pending").truthy());
    items(&args.prop("threads"))
        .iter()
        .map(|thread| {
            let live = live && listing_current(&args.prop("read"), &thread.prop("floor"));
            // Not in a listing from before it changed: still as last known.
            let thread = if live { thread.clone() } else { without(thread, &["sandbox", "lost"]) };
            row(&thread, live, &online, &host, ctx)
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Js::Arr)
}

/// Whether the listing numbered `read` may be used for a thread whose floor is
/// `floor`.
pub fn listing_current(read: &Js, floor: &Js) -> bool {
    let number = |value: &Js| match value {
        Js::Num(number) if *number >= 0.0 => *number as u64,
        _ => 0,
    };
    listing_is_current(number(read), number(floor))
}

fn row(thread: &Js, live: bool, online: &Js, host: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (before, sandbox) = (thread.prop("link"), thread.prop("sandbox"));
    let stored = thread.prop("stored").truthy();
    let mut link = before.clone();
    let mut changed = false;
    if live && stored {
        if let Some(next) = track_removal(&link, &sandbox, ctx)? {
            link = next;
        }
        if sandbox.truthy()
            && !is(&sandbox.prop("status"), "removed")
            && link.prop("removalVerified").truthy()
            && stopped_as(&link, REMOVED_REASON)
        {
            link.remove("removalVerified");
            changed = true;
        }
    }
    let chat = chat_of(&sandbox, &link.prop("processId"));
    let lost = thread.prop("lost").truthy() && !chat.truthy();
    if live && stored && chat.truthy() {
        link = remember_chat(&link, &chat);
    }
    if stored && sandbox.truthy() {
        link = remember_pull_requests(&link, &sandbox);
    }
    let put = when(link != before, link.clone());
    let label = host.prop("label");
    let known = known_pull_requests(&link);
    let unread = if live {
        let tracked = pull_requests_of(&sandbox);
        let listed = |pr: &Js| tracked.iter().any(|t| t.prop("url").strict_eq(&pr.prop("url")));
        known.iter().filter(|pr| !listed(pr) && is_open(pr)).cloned().collect()
    } else {
        vec![]
    };
    // A live listing without the chat: what the link remembered no longer
    // holds. Offline, the row keeps the last listed state.
    let shown =
        if live && !chat.truthy() { without(&link, &KNOWN_CHAT_KEYS) } else { link.clone() };
    let mut row = merge(
        &public_link(&shown, &label),
        vec![
            ("online", online.clone()),
            ("baseUrl", when(live, some(host.prop("baseUrl")))),
            ("pullRequests", filled(Js::Arr(known))),
        ],
    );
    if lost {
        row = merge(
            &row,
            vec![
                ("chatStatus", Js::str("failed")),
                ("chatLost", Js::Bool(true)),
                ("error", Js::Str(chat_lost_reason(&link, &label))),
                ("brief", link.prop("startRequest").prop("content")),
            ],
        );
    }
    if sandbox.truthy() {
        let available =
            items(&sandbox.prop("available")).iter().map(|repo| repo.prop("name")).collect();
        row = merge(
            &row.spread(vec![
                ("sandboxStatus", sandbox.prop("status")),
                ("branch", sandbox.prop("branch")),
            ]),
            vec![
                ("keptBranches", kept_branches(&sandbox)),
                ("unpushedCommits", some(sandbox.prop("unpushedCommits"))),
                ("setupFailures", filled(Js::Arr(setup_failures(&sandbox)))),
                ("availableRepos", filled(Js::Arr(available))),
                ("startup", some(sandbox.prop("startup"))),
            ],
        );
    } else if live && link.prop("sandboxId").truthy() {
        row.set("sandboxStatus", Js::str("removed"));
    }
    if chat.truthy() {
        let set = |key: &'static str| (key, some(chat.prop(key)));
        row = merge(
            &row,
            vec![
                ("chatStatus", chat.prop("status")),
                set("title"),
                set("activityAt"),
                set("pendingAskUserCount"),
                set("openDecisionCount"),
                set("needsYouNote"),
                set("lastReplyPreview"),
                set("liveStatus"),
                set("lastOutputAt"),
                set("resolvedAt"),
                set("usageLimitRetryAt"),
                ("artifacts", filled(chat.prop("artifacts"))),
                ("chatStartedAt", some(chat.prop("startedAt"))),
            ],
        );
    }
    // Chats besides the linked one (threads it started, follow-ups).
    let others: Vec<Js> = items(&sandbox.prop("chats"))
        .iter()
        .filter(|other| !other.prop("processId").strict_eq(&link.prop("processId")))
        .cloned()
        .collect();
    row = merge(&row, vec![("sandboxChats", filled(Js::Arr(others)))]);
    Ok(given(vec![
        ("row", row),
        ("put", put),
        ("changed", when(changed, Js::Bool(true))),
        ("used", when(live, Js::Bool(true))),
        ("unread", Js::Arr(unread)),
    ]))
}

/// The chat's listed state on its link, so a restart or an unreachable host
/// still lists the thread as it last was. The live status line is left out:
/// it is stale the moment the host goes.
fn remember_chat(link: &Js, chat: &Js) -> Js {
    let mut known = vec![("chatStatus", chat.prop("status"))];
    known.extend(KNOWN_CHAT_KEYS[1..].iter().map(|key| (*key, some(chat.prop(key)))));
    known.push(("title", or(chat.prop("title"), link.prop("title"))));
    if known.iter().all(|(key, value)| link.prop(key).strict_eq(value)) {
        return link.clone();
    }
    let keys: Vec<&str> = known.iter().map(|(key, _)| *key).collect();
    merge(&without(link, &keys), known.clone())
}

/// The pull requests a live sandbox lists: its current ones first, then any
/// earlier one it no longer lists.
fn remember_pull_requests(link: &Js, sandbox: &Js) -> Js {
    let listed = pull_requests_of(sandbox);
    if listed.is_empty() {
        return link.clone();
    }
    let next = merge_pull_requests(&known_pull_requests(link), &listed, true);
    let same = |a: &Js, b: &Js| a.prop("url").strict_eq(&b.prop("url"));
    let seen = link.prop("seenPullRequests");
    if seen.truthy()
        && !pull_requests_changed(&next, &seen)
        && next.iter().zip(items(&seen)).all(|(a, b)| same(a, b))
    {
        return link.clone();
    }
    link.spread(vec![("seenPullRequests", Js::Arr(next))])
}

/// Whether a started thread's chat may be gone from its reachable server, for
/// `{ link, sandbox, lost }`: `found` in the listing, already known `lost`,
/// `ask` the server for the chat, or `no`.
pub fn lost_check(args: &Js, ctx: &Js) -> Js {
    let (link, sandbox) = (args.prop("link"), args.prop("sandbox"));
    let process = link.prop("processId");
    Js::str(
        if !is(&link.prop("state"), "started")
            || !process.truthy()
            || !sandbox.prop("chats").truthy()
            || is(&sandbox.prop("status"), "removed")
        {
            "no"
        } else if chat_of(&sandbox, &process).truthy() {
            "found"
        } else if args.prop("lost").truthy() {
            "lost"
        } else if now_ms(ctx) - date_ms(&link.prop("updatedAt")) < CHAT_LOST_GRACE_MS {
            "no"
        } else {
            "ask"
        },
    )
}

/// The link after the state of its remembered pull request `url` was read;
/// undefined when it does not remember that one any more.
pub fn pull_request_read(args: &Js) -> Js {
    let (link, url) = (args.prop("link"), args.prop("url"));
    let known = known_pull_requests(&link);
    if !known.iter().any(|pr| pr.prop("url").strict_eq(&url)) {
        return Js::Undef;
    }
    let known = known
        .into_iter()
        .map(|pr| {
            let read = pr.prop("url").strict_eq(&url);
            if read && pr_state(&pr) != PrState::Merged {
                pr.spread(vec![("state", args.prop("state"))])
            } else {
                pr
            }
        })
        .collect();
    link.spread(vec![("seenPullRequests", Js::Arr(known))])
}
