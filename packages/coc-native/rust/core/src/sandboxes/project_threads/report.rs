//! Handing a thread's finished runs, questions and pull request changes back
//! to the chat that started it, once each. Its server tells each completed run
//! ([`super::runs`]); questions, failures, pull requests and a run that was
//! never told are read from the server's listings, which are pulled, so this
//! survives restarts and works the same for local and remote sandboxes.
//!
//! One pass over a thread is [`step`], which answers `{ link, put?, changed?,
//! heard?, next }`: the link to go on with, the one to store (`changed` asks
//! to signal it), whether the listed chat was read, and `next.do`:
//! - `done` or `running` (the thread is still starting, running or unreadable);
//! - `askLost`: ask the server whether the chat still exists, then step again;
//! - `askGone`: the sandbox was deleted; ask the server for its chat's last
//!   run, then step again;
//! - `deliver` `next.run`: add it to the ledger ([`found`]), then `next.then`;
//! - `event`: offer a pull request event ([`pull_request_event`]), then
//!   `next.then`, where `resolved` means [`resolved`] unless it is pending;
//! - `read`: read the run's result, then [`result_read`].
//!
//! Runs to hand back wait in the link's ledger (`reportPendingRuns`), oldest
//! first, and are stored there before they are offered. Every pass offers the
//! oldest one ([`next_report`], [`offered`]) and goes on to the next once the
//! parent chat has it. What enters and leaves the ledger, and what is news, is
//! decided by `coc_api_core::thread_reports`, proved.

use std::collections::HashMap;

use coc_api_core::thread_reports::{self as rules, Answer, Place, PrNews, Settled};

use super::links::{
    chat_lost_reason, chat_of, date_ms, given, has_handled_result, is_gone, is_watched,
    kept_branches, known_pull_requests, merge, merge_pull_requests, needs_removal_check, now_iso,
    pr_state, public_link, pull_requests_of, setup_failures, stopped_as, track_removal,
    was_reported, without, REMOVED_REASON, RESOLVED_REASON,
};
use super::LOCAL_SERVER;
use crate::devtunnel::js::utf16_prefix;
use crate::forge_utils::final_reply::final_reply_text;
use crate::llm_tools::{is, items, now_ms, or, some, when, ToolError};
use crate::ralph::json::Js;
use crate::schedules::js_trim;

/// Transient delivery failures for a run or pull request event are retried
/// this many times (about five minutes), then abandoned.
const MAX_REPORT_ATTEMPTS: u64 = 30;
/// Tell the parent chat the reply could not be read after this many failed
/// reads of a run's result.
const MAX_RESULT_READ_ATTEMPTS: f64 = 3.0;
/// What the parent chat hears of a run whose reply could not be read.
pub(super) const UNREAD_REPLY: &str =
    "The thread finished, but its reply couldn't be read. Open the thread to see it.";
/// Allow the sandbox's pull request poll to catch up with the state that
/// resolved a thread.
const RESOLVED_PR_GRACE_MS: f64 = 5.0 * 60_000.0;
const REASON_MAX: usize = 500;
/// How long a handled run is remembered: twice as long as the event channel
/// keeps trying to deliver it.
const HANDLED_RUN_KEPT_MS: f64 = 48.0 * 3_600_000.0;

/// Whether any of `links` still has something to hand back.
pub fn any_to_report(args: &Js) -> bool {
    items(&args.prop("links"))
        .iter()
        .any(|link| is_watched(link) || needs_removal_check(link) || !held_runs(link).is_empty())
}

/// Whether a run waits to be handed back, or some thread's server does not push
/// its changes (local sandboxes, older or disconnected remotes), for `{ links, pushing: [serverId] }`.
pub fn due(args: &Js) -> bool {
    let pushing = args.prop("pushing");
    items(&args.prop("links")).iter().any(|link| {
        let server = link.prop("serverId");
        needs_removal_check(link)
            || !held_runs(link).is_empty()
            || (is_watched(link)
                && (is(&server, LOCAL_SERVER)
                    || !items(&pushing).iter().any(|pushes| pushes.strict_eq(&server))))
    })
}

/// The threads of `{ links }` a pass looks at, as `{ link, active }`: whether
/// to go through its listing, besides offering the runs that wait.
pub fn to_report(args: &Js) -> Js {
    let links = args.prop("links");
    let threads = items(&links).iter().filter_map(|link| {
        let active = is_watched(link) || needs_removal_check(link);
        (active || !held_runs(link).is_empty())
            .then(|| Js::obj(vec![("link", link.clone()), ("active", Js::Bool(active))]))
    });
    Js::Arr(threads.collect())
}

/// A follow-up from the parent chat reached the thread `link`: `{ reporting,
/// put? }`. One that stopped reporting because it was resolved is reopened by
/// it, so it is watched again.
pub fn reopen(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let link = args.prop("link");
    if !stopped_as(&link, RESOLVED_REASON) || link.prop("removedAt").truthy() {
        return Ok(given(vec![("reporting", Js::Bool(is_watched(&link)))]));
    }
    let next = without(&link, &["reportRetry", "reportReadRetry"]).spread(vec![
        ("report", given(vec![("state", Js::str("watching"))])),
        ("reopenedAt", now_iso(ctx)?),
    ]);
    Ok(given(vec![("reporting", Js::Bool(true)), ("put", next)]))
}

fn held_runs(link: &Js) -> Vec<Js> {
    items(&link.prop("reportPendingRuns")).to_vec()
}

fn holds(run: &Js, key: &Js) -> bool {
    run.prop("report").prop("key").strict_eq(key)
}

/// A notice that can stop being true: an open question, or a wait for a usage
/// limit to end.
fn is_passing(key: &Js) -> bool {
    matches!(key, Js::Str(key) if key.starts_with("ask:") || key.starts_with("limit:"))
}

fn is_question(key: &Js) -> bool {
    matches!(key, Js::Str(key) if key.starts_with("ask:"))
}

/// Report keys as the numbers the proved rules compare: equal keys, equal
/// numbers.
#[derive(Default)]
struct Keys(HashMap<String, u64>);

impl Keys {
    fn number(&mut self, key: &Js) -> u64 {
        let next = self.0.len() as u64;
        *self.0.entry(key.js_string()).or_insert(next)
    }
}

/// Where the run `key` goes in the thread's ledger.
fn place(link: &Js, key: &Js) -> Place {
    if was_reported(link, key) {
        return Place::Handled;
    }
    let mut keys = Keys::default();
    let waiting = held_runs(link)
        .iter()
        .map(|run| keys.number(&run.prop("report").prop("key")))
        .collect::<Vec<_>>();
    rules::place(&waiting, &vec![], keys.number(key))
}

/// Whether the run `key` still has to enter the ledger.
pub(super) fn is_new(link: &Js, key: &Js) -> bool {
    matches!(place(link, key), Place::Offer | Place::Queue)
}

/// The held runs without the passing notices that are no longer true;
/// `current` is the one that is.
fn without_passed(link: &Js, current: &Js) -> Option<Js> {
    let held = held_runs(link);
    let mut keys = Keys::default();
    let waiting = held
        .iter()
        .map(|run| {
            let key = run.prop("report").prop("key");
            rules::Waiting {
                key: keys.number(&key),
                attempts: attempts_of(run),
                passing: is_passing(&key),
            }
        })
        .collect::<Vec<_>>();
    let current = (!current.is_nullish()).then(|| keys.number(current));
    let kept = rules::withdraw(&waiting, current);
    (kept.len() < held.len())
        .then(|| with_held(link, kept.into_iter().map(|index| held[index].clone()).collect()))
}

/// A time in whole ms, if it is one.
fn whole_ms(date: &Js) -> Option<u64> {
    let ms = date_ms(date);
    (ms >= 0.0).then_some(ms as u64)
}

/// `link` with these held runs; the field is left out when there are none.
fn with_held(link: &Js, held: Vec<Js>) -> Js {
    let held = when(!held.is_empty(), Js::Arr(held));
    merge(&without(link, &["reportPendingRuns"]), vec![("reportPendingRuns", held)])
}

/// The link once its thread is no longer watched, or undefined when it was not.
pub fn stop_watching(link: &Js, reason: &str) -> Js {
    if !is_watched(link) {
        return Js::Undef;
    }
    let report = link
        .prop("report")
        .spread(vec![("state", Js::str("stopped")), ("reason", Js::str(reason))]);
    merge(
        link,
        vec![
            ("removalVerified", when(reason == REMOVED_REASON, Js::Bool(true))),
            ("report", report),
        ],
    )
}

/// What a pass found out about one thread so far.
struct Pass {
    /// The link the rest of the pass goes on with.
    link: Js,
    /// The link as stored, with this pass's changes.
    current: Js,
    put: bool,
    changed: bool,
    heard: bool,
}

impl Pass {
    fn store(&mut self, link: Js) {
        self.current = link;
        self.put = true;
    }

    fn then(self, next: Js) -> Js {
        given(vec![
            ("link", self.link),
            ("put", when(self.put, self.current)),
            ("changed", when(self.changed, Js::Bool(true))),
            ("heard", when(self.heard, Js::Bool(true))),
            ("next", next),
        ])
    }

    fn is(self, step: &str) -> Js {
        self.then(Js::obj(vec![("do", Js::str(step))]))
    }

    fn event(self, terminal_only: bool, then: &str) -> Js {
        self.then(Js::obj(vec![
            ("do", Js::str("event")),
            ("terminalOnly", Js::Bool(terminal_only)),
            ("then", Js::str(then)),
        ]))
    }
}

fn deliver(run: Js, then: &str) -> Js {
    Js::obj(vec![("do", Js::str("deliver")), ("run", run), ("then", Js::str(then))])
}

/// `text`, or `""` when it is missing.
fn text_or_empty(value: Js) -> Js {
    if value.is_nullish() {
        Js::str("")
    } else {
        value
    }
}

fn first_set(values: [Js; 3]) -> String {
    values.into_iter().find(|v| !v.is_nullish()).map_or(String::new(), |v| v.js_string())
}

/// Whether the chat counts as resolved. A mark from before a follow-up
/// reopened the thread lasts only until that follow-up runs.
pub(super) fn is_resolved(link: &Js, chat: &Js) -> bool {
    let (resolved, reopened) = (chat.prop("resolvedAt"), link.prop("reopenedAt"));
    resolved.truthy() && !(reopened.truthy() && date_ms(&resolved) <= date_ms(&reopened))
}

/// The key of the run `chat` lists as ended. endTime is set once per finished
/// run; older hosts only report activity.
pub(super) fn run_key(chat: &Js) -> Js {
    let at = first_set([chat.prop("endTime"), chat.prop("activityAt"), Js::Undef]);
    Js::Str(format!("run:{}:{at}", chat.prop("status").js_string()))
}

/// The ended run of a resolved or deleted chat that the parent chat is still
/// owed: it finished before that, and was not told.
pub(super) fn owed_run(link: &Js, chat: &Js, resolved_at: &Js) -> Option<Js> {
    let status = chat.prop("status");
    let ended = whole_ms(&chat.prop("endTime"))?;
    let resolved = if resolved_at.truthy() { whole_ms(resolved_at)? } else { u64::MAX };
    let finished = is(&status, "completed") || is(&status, "failed");
    let key = run_key(chat);
    (finished
        && !told_with_question(link, chat)
        && rules::owed_after_resolve(ended, resolved, false)
        && !was_reported(link, &key))
    .then_some(key)
}

/// Whether `chat`'s run is the one that asked a question the parent chat was
/// told: its answer starts the next run, and a set the user skipped adds
/// nothing to tell. Older hosts' keys can't tell, so they report it.
pub(super) fn told_with_question(link: &Js, chat: &Js) -> bool {
    let ended = chat.prop("endTime");
    is(&chat.prop("status"), "completed")
        && (is_question(&link.prop("reportKey")) || link.prop("reportedAskKey").truthy())
        && link.prop("reportedAskEnd").strict_eq(&text_or_empty(ended))
}

/// The next step for one thread: `{ link, current?, host?, listed, sandbox?,
/// lost?, last? }`, where `current` is the link as stored now, `host` is `{ label,
/// reachable, serverIdentity? }`, `listed` says whether the server's listing
/// was read, `lost` answers `askLost`, and `last` answers `askGone` with the
/// deleted sandbox's chat, or null when it is gone too.
pub fn step(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (link, host, sandbox) = (args.prop("link"), args.prop("host"), args.prop("sandbox"));
    let identity = host.prop("serverIdentity");
    let mut pass = Pass {
        link: link.clone(),
        current: args.prop("current"),
        put: false,
        changed: false,
        heard: false,
    };
    let state = link.prop("state");
    let uncertain = is(&state, "uncertain");
    if uncertain || is(&state, "failed") {
        let error = link.prop("error");
        let run = given(vec![
            ("key", Js::Str(format!("start:{}", state.js_string()))),
            ("outcome", Js::str("failed")),
            (
                "summary",
                if error.is_nullish() { Js::str("The thread did not start.") } else { error },
            ),
            (
                "reason",
                when(
                    uncertain,
                    Js::str(
                        "Its first message may or may not have been queued. \
                         Check the thread before starting it again.",
                    ),
                ),
            ),
            ("serverIdentity", identity),
        ]);
        return Ok(pass.then(deliver(run, "done")));
    }
    if !host.truthy() {
        let reason = "The server this thread runs on is not registered any more.";
        let stopped = stop_watching(&pass.current, reason);
        if stopped.truthy() {
            pass.store(stopped);
        }
        return Ok(pass.is("done"));
    }
    if !host.prop("reachable").truthy() || !link.prop("processId").truthy() {
        return Ok(pass.is("running"));
    }
    if !args.prop("listed").truthy() {
        // Offline or failing: try again next pass.
        return Ok(pass.is("running"));
    }
    let recovering = needs_removal_check(&link);
    if is_gone(&sandbox) {
        if recovering {
            if needs_removal_check(&pass.current) {
                pass.store(pass.current.spread(vec![("removalVerified", Js::Bool(true))]));
            }
            return Ok(pass.is("done"));
        }
        if is_watched(&pass.current) {
            // Its last run may have ended after the listing read before this one.
            let last = args.prop("last");
            if last == Js::Undef {
                if let Some(removed) = track_removal(&pass.current, &sandbox, ctx)? {
                    pass.store(removed);
                }
                return Ok(pass.is("askGone"));
            }
            if let Some(key) = owed_run(&pass.current, &last, &Js::Undef) {
                if !is_new(&pass.current, &key) {
                    // Waits in the ledger, which outlives the watch.
                } else {
                    pass.heard = true;
                    return Ok(pass.then(Js::obj(vec![("do", Js::str("read")), ("key", key)])));
                }
            }
        }
        if pass.current.truthy() {
            if let Some(removed) = track_removal(&pass.current, &sandbox, ctx)? {
                pass.store(removed);
            }
            let stopped = stop_watching(&pass.current, REMOVED_REASON);
            if stopped.truthy() {
                pass.store(stopped);
            }
        }
        return Ok(pass.is("done"));
    }
    let chat = chat_of(&sandbox, &link.prop("processId"));
    if recovering {
        // The sandbox is back: go on from where its reports stopped.
        if !needs_removal_check(&pass.current) {
            return Ok(pass.is("done"));
        }
        let tracked =
            track_removal(&pass.current, &sandbox, ctx)?.unwrap_or_else(|| pass.current.clone());
        let report = tracked.prop("report");
        let rest = without(&tracked, &["removalVerified"]);
        pass.changed = true;
        if is_resolved(&tracked, &chat) {
            let report = report
                .spread(vec![("state", Js::str("stopped")), ("reason", Js::str(RESOLVED_REASON))]);
            let at = some(chat.prop("resolvedAt"));
            pass.store(merge(&rest, vec![("report", report), ("reportResolvedAt", at)]));
            return Ok(pass.is("done"));
        }
        let reported_at = report.prop("reportedAt");
        let reported = reported_at.truthy() && tracked.prop("reportKey").truthy();
        let report = given(vec![
            ("state", Js::str(if reported { "reported" } else { "watching" })),
            ("reportedAt", when(reported, reported_at)),
        ]);
        pass.store(rest.spread(vec![("report", report)]));
        pass.link = pass.current.clone();
    }
    if !chat.truthy() {
        return Ok(match args.prop("lost") {
            Js::Bool(true) => {
                let run = given(vec![
                    ("key", Js::Str(format!("lost:{}", link.prop("processId").js_string()))),
                    ("outcome", Js::str("failed")),
                    ("summary", Js::Str(chat_lost_reason(&pass.link, &host.prop("label")))),
                    ("serverIdentity", identity),
                ]);
                pass.then(deliver(run, "done"))
            }
            Js::Bool(false) => pass.is("running"),
            _ => pass.is("askLost"),
        });
    }
    pass.heard = true;
    let status = chat.prop("status");
    let (completed, failed) = (is(&status, "completed"), is(&status, "failed"));
    let ended = text_or_empty(chat.prop("endTime"));
    let asked = chat.prop("pendingAskUserCount");
    let asking = asked.truthy() && !is(&status, "cancelled");
    let retry_at = chat.prop("usageLimitRetryAt");
    // The notice that is true now, if any. Others that still wait are stale.
    let notice = if is_resolved(&pass.link, &chat) {
        Js::Undef
    } else if asking {
        question_key(&chat, &ended)
    } else if failed && retry_at.truthy() {
        limit_key(&chat)
    } else {
        Js::Undef
    };
    if let Some(next) = without_passed(&pass.link, &notice) {
        pass.link = next.clone();
        pass.store(next);
    }
    if is_resolved(&pass.link, &chat) {
        if let Some(key) = owed_run(&pass.link, &chat, &chat.prop("resolvedAt")) {
            if is_new(&pass.link, &key) {
                return Ok(pass.then(Js::obj(vec![("do", Js::str("read")), ("key", key)])));
            }
        }
        // Deliver visible terminal changes even after the grace window,
        // including while the parent is busy.
        return Ok(pass.event(true, "resolved"));
    }
    // A thread waiting on the user's answer is reported once per question set,
    // and does not hold back other threads' results. ask_user posts its card
    // and the run usually ends right after, so a finished run with open
    // questions waits too.
    let mut later_run = false;
    if asking {
        let run_ended = if completed || failed { whole_ms(&ended) } else { None };
        // When the run that asked ended is kept on the link, so that run is not
        // reported again once the question is answered.
        let remember = |pass: &mut Pass| {
            let ended = if run_ended.is_some() { ended.clone() } else { Js::str("") };
            if !pass.link.prop("reportedAskEnd").strict_eq(&ended) {
                pass.link = pass.link.spread(vec![("reportedAskEnd", ended)]);
                pass.store(pass.link.clone());
            }
        };
        if is_new(&pass.link, &notice) {
            remember(&mut pass);
            let count = asked.js_string();
            let questions =
                if count == "1" { "a question".into() } else { format!("{count} questions") };
            let run = given(vec![
                ("key", notice),
                ("outcome", Js::str("waiting")),
                ("askBatchId", some(chat.prop("pendingAskUserBatchId"))),
                ("summary", text_or_empty(chat.prop("lastReplyPreview"))),
                (
                    "reason",
                    Js::Str(format!("Waiting for the user's answer to {questions} in the thread.")),
                ),
                ("serverIdentity", identity),
            ]);
            return Ok(pass.then(deliver(run, "done")));
        }
        // Told already and still open: a later run is news of its own.
        let asking_end = whole_ms(&pass.link.prop("reportedAskEnd"));
        match rules::after_question(asking_end, run_ended) {
            rules::AfterQuestion::LaterRun => later_run = true,
            rules::AfterQuestion::AskingRunEnded => {
                remember(&mut pass);
                return Ok(pass.event(false, "done"));
            }
            rules::AfterQuestion::Nothing => return Ok(pass.event(false, "done")),
        }
    }
    if !completed && !failed && !is(&status, "cancelled") {
        // A pull request opened mid-run reaches the parent now, not when the run ends.
        return Ok(pass.event(false, "running"));
    }
    if !later_run && told_with_question(&pass.link, &chat) {
        return Ok(pass.event(false, "done"));
    }
    if failed && retry_at.truthy() {
        if !is_new(&pass.link, &limit_key(&chat)) {
            return Ok(pass.is("running"));
        }
        let retry =
            given(vec![("firesAt", retry_at), ("provider", chat.prop("usageLimitProvider"))]);
        let run = given(vec![
            ("key", limit_key(&chat)),
            ("outcome", Js::str("waiting")),
            ("summary", Js::str("")),
            ("usageLimitRetry", retry),
            ("serverIdentity", identity),
        ]);
        return Ok(pass.then(deliver(run, "running")));
    }
    if failed && chat.prop("restartResumeAt").truthy() {
        // A restart cut this run off and its host retries it: not its outcome yet.
        return Ok(pass.is("running"));
    }
    let key = run_key(&chat);
    if !is_new(&pass.link, &key) {
        // The run was reported (or waits to be): a pull request that merges or
        // closes later is news of its own.
        if let Some(next) = with_listed(&pass.link, &key, &sandbox) {
            pass.link = next.clone();
            pass.store(next);
        }
        return Ok(pass.event(false, "done"));
    }
    Ok(pass.then(Js::obj(vec![("do", Js::str("read")), ("key", key)])))
}

/// One report per question set: hosts before the batch id fall back to the run
/// and count.
fn question_key(chat: &Js, ended: &Js) -> Js {
    let batch = some(chat.prop("pendingAskUserBatchId"));
    Js::Str(if batch.truthy() {
        format!("ask:{}", batch.js_string())
    } else {
        format!("ask:{}:{}", ended.js_string(), chat.prop("pendingAskUserCount").js_string())
    })
}

fn limit_key(chat: &Js) -> Js {
    let at =
        first_set([chat.prop("endTime"), chat.prop("activityAt"), chat.prop("usageLimitRetryAt")]);
    Js::Str(format!("limit:{at}"))
}

/// The link to store when a resolved thread stops being watched, for
/// `{ link, sandbox }`; undefined while a pull request that was open may still
/// close.
pub fn resolved(args: &Js, ctx: &Js) -> Js {
    let (link, sandbox) = (args.prop("link"), args.prop("sandbox"));
    let chat = chat_of(&sandbox, &link.prop("processId"));
    let listed = pull_requests_of(&sandbox);
    let open = |pr: &Js| {
        let state = pr.prop("state");
        matches!(state, Js::Undef) || is(&state, "open") || is(&state, "draft")
    };
    let may_close = items(&link.prop("reportPullRequests")).iter().any(|known| {
        open(known)
            && listed.iter().any(|pr| pr.prop("url").strict_eq(&known.prop("url")) && open(pr))
    });
    if may_close && now_ms(ctx) < date_ms(&chat.prop("resolvedAt")) + RESOLVED_PR_GRACE_MS {
        return Js::Undef;
    }
    let stopped = stop_watching(&link, RESOLVED_REASON);
    let at = some(chat.prop("resolvedAt"));
    when(stopped.truthy(), merge(&stopped, vec![("reportResolvedAt", at)]))
}

/// What a read of the finished run `key` leads to, for `{ link, key, result?,
/// sandbox, serverIdentity?, told? }` with `link` as stored now: `{ put?, run?
/// }`, where `run` is to be delivered. `told` means its host sent the run, so
/// there is no other read, and it counts for a thread no longer watched.
pub fn result_read(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (link, key, result) = (args.prop("link"), args.prop("key"), args.prop("result"));
    let sandbox = args.prop("sandbox");
    let (watched, told) = (is_watched(&link), args.prop("told").truthy());
    if !watched && !told {
        return Ok(given(vec![]));
    }
    let retry = link.prop("reportReadRetry");
    let mut next = link.clone();
    if !result.truthy() && !told {
        let attempts = (attempts_for(&retry, &key) + 1.0).min(MAX_RESULT_READ_ATTEMPTS);
        next = link.spread(vec![("reportReadRetry", attempt(&key, attempts))]);
        if attempts < MAX_RESULT_READ_ATTEMPTS {
            return Ok(given(vec![("put", next)]));
        }
    } else if retry.truthy() {
        next.remove("reportReadRetry");
    }
    let chat = chat_of(&sandbox, &link.prop("processId"));
    let status = chat.prop("status");
    let pull_requests = listed_pull_requests(&link, &sandbox);
    let initial = !has_handled_result(&link)
        && !held_runs(&link).iter().any(|run| !is_passing(&run.prop("report").prop("key")));
    let (reply, error) = (result.prop("reply"), result.prop("error"));
    // A later run that says nothing and changed nothing is not worth a turn.
    if is(&status, "completed")
        && !initial
        && matches!(&reply, Js::Str(text) if js_trim(text).is_empty())
        && !error.truthy()
        && setup_failures(&sandbox).is_empty()
        && !has_untold_pull_requests(&link, &pull_requests)
    {
        if !next.prop("reportKey").strict_eq(&key) {
            let report =
                given(vec![("state", Js::str("suppressed")), ("reportedAt", now_iso(ctx)?)]);
            next = without(&next, &["reportRetry", "reportReadRetry"]).spread(vec![
                ("reportedRuns", handled_with(&link, &key, ctx)),
                ("reportKey", key),
                ("reportPullRequests", told_with(&link, &pull_requests)),
                ("report", if watched { report } else { link.prop("report") }),
            ]);
        }
        return Ok(given(vec![("put", when(next != link, next.clone()))]));
    }
    // Never another run's text, nor a preview of this one: its reply, or why not.
    let reason = if result.truthy() {
        when(is(&status, "failed"), some(error))
    } else {
        Js::str(UNREAD_REPLY)
    };
    let summary = if result.truthy() { reply } else { Js::str("") };
    let run = given(vec![
        ("key", key),
        ("initial", Js::Bool(initial)),
        ("outcome", status),
        ("summary", summary),
        ("reason", reason),
        ("serverIdentity", args.prop("serverIdentity")),
    ]);
    Ok(given(vec![("put", when(next != link, next.clone())), ("run", run)]))
}

fn attempt(key: &Js, attempts: f64) -> Js {
    Js::obj(vec![("key", key.clone()), ("attempts", Js::Num(attempts))])
}

/// The failed attempts `retry` counts for `key`.
fn attempts_for(retry: &Js, key: &Js) -> f64 {
    match retry.prop("attempts") {
        Js::Num(attempts) if retry.prop("key").strict_eq(key) => attempts,
        _ => 0.0,
    }
}

/// The pull requests the sandbox lists, where one known to be merged stays so.
fn listed_pull_requests(link: &Js, sandbox: &Js) -> Vec<Js> {
    let mut known = known_pull_requests(link);
    let told = link.prop("reportPullRequests");
    known.extend(items(&told).iter().cloned());
    // A deleted sandbox lists none any more.
    let deleted = is(&sandbox.prop("status"), "removed");
    merge_pull_requests(&known, &pull_requests_of(sandbox), deleted)
}

/// The pull requests the parent chat knows once it was told `listed`. Ones it
/// heard of before stay known, though the sandbox may not list them any more.
fn told_with(link: &Js, listed: &[Js]) -> Js {
    Js::Arr(merge_pull_requests(items(&link.prop("reportPullRequests")), listed, true))
}

/// Whether some pull request, or its state, is new to the parent chat.
fn has_untold_pull_requests(link: &Js, listed: &[Js]) -> bool {
    let told = link.prop("reportPullRequests");
    !matches!(told, Js::Arr(_)) || listed.iter().any(|pr| !items(&told).contains(pr))
}

/// The pull requests the parent chat was already told about.
fn told_pull_requests(link: &Js) -> Js {
    let known: Vec<Js> = items(&link.prop("reportPullRequests"))
        .iter()
        .map(|pr| given(vec![("url", pr.prop("url")), ("state", some(pr.prop("state")))]))
        .collect();
    when(!known.is_empty(), Js::Arr(known))
}

/// The link with a found run added to its ledger, for `{ link, run, sandbox?,
/// label? }` with `link` as stored now; undefined when it is there already or
/// the parent chat has it.
pub fn found(args: &Js) -> Js {
    let (link, run, sandbox) = (args.prop("link"), args.prop("run"), args.prop("sandbox"));
    if !is_new(&link, &run.prop("key")) {
        return Js::Undef;
    }
    let mut held = held_runs(&link);
    let report = run_report(&link, &run, &sandbox, &args.prop("label"));
    held.push(Js::obj(vec![("report", report), ("attempts", Js::Num(0.0))]));
    with_held(&link, held)
}

/// The link with the pull requests its sandbox lists now on the run `key`,
/// if that waits: its host tells a run as it ends, and finds the pull requests
/// the run opened just after.
fn with_listed(link: &Js, key: &Js, sandbox: &Js) -> Option<Js> {
    let mut held = held_runs(link);
    let run = held.iter_mut().find(|run| holds(run, key))?;
    let listed = Js::Arr(listed_pull_requests(link, sandbox));
    let report = run.prop("report");
    let thread = report.prop("link");
    if items(&listed).is_empty() || thread.prop("pullRequests") == listed {
        return None;
    }
    let thread = thread.spread(vec![("pullRequests", listed)]);
    run.set("report", report.spread(vec![("link", thread)]));
    Some(with_held(link, held))
}

/// The report of `run`.
fn run_report(link: &Js, run: &Js, sandbox: &Js, label: &Js) -> Js {
    let mut thread = public_link(link, label);
    if sandbox.truthy() {
        let pull_requests = listed_pull_requests(link, sandbox);
        thread = merge(
            &thread.spread(vec![
                ("branch", sandbox.prop("branch")),
                ("sandboxStatus", sandbox.prop("status")),
            ]),
            vec![
                ("keptBranches", kept_branches(sandbox)),
                ("pullRequests", when(!pull_requests.is_empty(), Js::Arr(pull_requests))),
            ],
        );
    }
    let mut report = given(vec![
        ("projectId", link.prop("projectId")),
        ("parentProcessId", link.prop("parentProcessId")),
        ("link", thread),
    ]);
    for (key, value) in run.spread_entries() {
        report.set(&key, value);
    }
    let warning = link.prop("attachmentWarning");
    let reason = when(
        warning.truthy(),
        Js::Str(
            [&warning, &run.prop("reason")]
                .iter()
                .filter(|part| part.truthy())
                .map(|part| part.js_string())
                .collect::<Vec<_>>()
                .join("\n"),
        ),
    );
    merge(&report, vec![("reason", reason)])
}

/// A held run its host told without its text is read from its chat before it
/// is offered (`unread`: the sandbox as told, the host's label and the failed
/// reads). For `{ link, result? }` with `link` as stored now and `result` the
/// first held run's read: `{ put? }`. Read, it is the run [`result_read`]
/// makes of it, in the same place; after three failed reads it goes as it is,
/// saying its reply couldn't be read.
pub fn unread_read(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (link, result) = (args.prop("link"), args.prop("result"));
    let mut held = held_runs(&link);
    let Some(first) = held.first().cloned() else { return Ok(given(vec![])) };
    let unread = first.prop("unread");
    if !unread.truthy() {
        return Ok(given(vec![]));
    }
    if !result.truthy() {
        let attempts = attempts_for(&unread, &unread.prop("key")) + 1.0;
        held[0] = if attempts < MAX_RESULT_READ_ATTEMPTS {
            first.spread(vec![("unread", unread.spread(vec![("attempts", Js::Num(attempts))]))])
        } else {
            without(&first, &["unread"])
        };
        return Ok(given(vec![("put", with_held(&link, held))]));
    }
    let (report, sandbox) = (first.prop("report"), unread.prop("sandbox"));
    // Read as when it was told: the runs told after it wait behind it.
    let alone = with_held(&link, vec![]);
    let args = Js::obj(vec![
        ("link", alone.clone()),
        ("key", report.prop("key")),
        ("result", result),
        ("sandbox", sandbox.clone()),
        ("serverIdentity", report.prop("serverIdentity")),
        ("told", Js::Bool(true)),
    ]);
    let read = result_read(&args, ctx)?;
    let base = or(read.prop("put"), alone);
    let mut next = held[1..].to_vec();
    let run = read.prop("run");
    if run.truthy() {
        let report = run_report(&base, &run, &sandbox, &unread.prop("label"));
        next.insert(0, Js::obj(vec![("report", report), ("attempts", first.prop("attempts"))]));
    }
    Ok(given(vec![("put", with_held(&base, next))]))
}

/// `link` with its held run `key` marked to be read first ([`unread_read`]).
pub(super) fn mark_unread(link: &Js, key: &Js, sandbox: &Js, label: &Js) -> Js {
    let mut held = held_runs(link);
    let unread = given(vec![
        ("key", key.clone()),
        ("attempts", Js::Num(0.0)),
        ("sandbox", sandbox.clone()),
        ("label", label.clone()),
    ]);
    for run in held.iter_mut().filter(|run| holds(run, key)) {
        *run = run.spread(vec![("unread", unread.clone())]);
    }
    with_held(link, held)
}

/// The run that waits first, when it is still to be read: its `unread`.
pub fn first_unread(link: &Js) -> Js {
    held_runs(link).first().map_or(Js::Undef, |run| run.prop("unread"))
}

/// The report to offer next, for `{ link }`: the oldest run that waits.
pub fn next_report(args: &Js) -> Js {
    let link = args.prop("link");
    let Some(run) = held_runs(&link).into_iter().next() else { return Js::Undef };
    // As of now: another run may have been told since this one was found.
    let report = without(&run.prop("report"), &["knownPullRequests"]);
    merge(&report, vec![("knownPullRequests", told_pull_requests(&link))])
}

/// The runs of `link` the parent chat needs no more, with `key`; undefined when
/// `key` is no run. The same run can come from a listing and from its host,
/// in either order, but its host stops sending it after a day.
fn handled_with(link: &Js, key: &Js, ctx: &Js) -> Js {
    let ended = |key: &Js| match key {
        Js::Str(key) => key
            .strip_prefix("run:")
            .and_then(|run| run.split_once(':'))
            .map_or(f64::NAN, |(_, at)| date_ms(&Js::str(at))),
        _ => f64::NAN,
    };
    if !matches!(key, Js::Str(key) if key.starts_with("run:")) {
        return Js::Undef;
    }
    let since = now_ms(ctx) - HANDLED_RUN_KEPT_MS;
    let mut handled: Vec<Js> = items(&link.prop("reportedRuns"))
        .iter()
        .filter(|known| !known.strict_eq(key) && ended(known) >= since)
        .cloned()
        .collect();
    handled.push(key.clone());
    Js::Arr(handled)
}

fn attempts_of(run: &Js) -> u64 {
    match run.prop("attempts") {
        Js::Num(attempts) if attempts >= 0.0 => attempts as u64,
        _ => 0,
    }
}

fn answer(outcome: &Js) -> Answer {
    match outcome.prop("state").js_string().as_str() {
        "reported" => Answer::Told,
        "wait" => Answer::Busy,
        "retry" => Answer::Failed,
        _ => Answer::Refused,
    }
}

/// The ledger after the run `key` was offered, for `{ link, key, outcome }`
/// with `link` as stored now: `{ put?, settled?, error? }`. `settled` means the
/// next run may be offered.
pub fn offered(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (link, key, outcome) = (args.prop("link"), args.prop("key"), args.prop("outcome"));
    let mut held = held_runs(&link);
    let Some(index) = held.iter().position(|run| holds(run, &key)) else {
        return Ok(given(vec![]));
    };
    let before = attempts_of(&held[index]);
    let told = match rules::settle(before, &answer(&outcome), MAX_REPORT_ATTEMPTS) {
        Settled::Waits(attempts) if attempts == before => return Ok(given(vec![])),
        Settled::Waits(attempts) => {
            held[index].set("attempts", Js::Num(attempts as f64));
            return Ok(given(vec![("put", with_held(&link, held))]));
        }
        Settled::Told => true,
        Settled::GivenUp => false,
    };
    let run = held.remove(index).prop("report");
    let watched = is_watched(&link);
    let next = with_held(&without(&link, &["reportRetry", "reportReadRetry"]), held);
    if !told {
        let reason = utf16_prefix(&outcome.prop("reason").js_string(), REASON_MAX);
        let error = Js::Str(format!(
            "Could not report a run of thread {}: {reason}",
            link.prop("id").js_string()
        ));
        let report = link
            .prop("report")
            .spread(vec![("state", Js::str("failed")), ("reason", Js::Str(reason))]);
        let next = merge(&next, vec![("reportedRuns", handled_with(&link, &key, ctx))]);
        let failed = next.spread(vec![("reportKey", key), ("report", report)]);
        return Ok(given(vec![
            ("put", if watched { failed } else { next }),
            ("settled", Js::Bool(true)),
            ("error", error),
        ]));
    }
    let mut patch = vec![
        ("reportedRuns", handled_with(&link, &key, ctx)),
        ("reportPullRequests", told_with(&link, items(&run.prop("link").prop("pullRequests")))),
        ("reportedAskKey", when(is_question(&key), key.clone())),
    ];
    if needs_removal_check(&link) {
        let mut recovered = items(&link.prop("reportRecoveredKeys")).to_vec();
        recovered.push(key);
        patch.push(("reportRecoveredKeys", Js::Arr(recovered)));
    } else {
        patch.push(("reportKey", key));
    }
    if watched {
        let at = now_iso(ctx)?;
        let report = given(vec![("state", Js::str("reported")), ("reportedAt", at)]);
        patch.push(("report", report));
    }
    Ok(given(vec![("put", merge(&next, patch)), ("settled", Js::Bool(true))]))
}

/// What happened to a pull request since the parent chat last heard. A draft
/// turning ready is not news.
fn change_of(pr: &Js, told: &Js) -> Option<&'static str> {
    // A repeated URL counts with its last state.
    let before =
        items(told).iter().rev().find(|known| known.prop("url").strict_eq(&pr.prop("url")));
    let news = rules::pr_news(before.map(pr_state), pr_state(pr))?;
    Some(match news {
        PrNews::Opened => "opened",
        PrNews::Closed => "closed",
        PrNews::Merged => "merged",
    })
}

fn change_line(kind: &str, pr: &Js) -> String {
    let url = pr.prop("url").js_string();
    let path = url.strip_suffix('/').unwrap_or(&url);
    let number = &path[path.trim_end_matches(|c: char| c.is_ascii_digit()).len()..];
    let name = pr.prop("name").js_string();
    let label = if number.is_empty() { name } else { format!("{name}#{number}") };
    match kind {
        "opened" => {
            let draft = if is(&pr.prop("state"), "draft") { " (draft)" } else { "" };
            format!("Opened pull request {label}{draft}: {url}")
        }
        "merged" => format!("Pull request {label} merged: {url}"),
        _ => format!("Pull request {label} was closed without merging: {url}"),
    }
}

/// Tells the parent chat about pull requests that opened, merged or closed
/// since it last heard (a `running` event, never a run result), for `{ link,
/// current?, sandbox, terminalOnly, label?, serverIdentity? }`: `{ put?,
/// report?, pullRequests?, pending? }`. While a run of the thread waits to be
/// reported the event waits too (`pending`): that result lists the pull
/// requests itself.
pub fn pull_request_event(args: &Js) -> Js {
    let (link, current, sandbox) = (args.prop("link"), args.prop("current"), args.prop("sandbox"));
    let pull_requests = listed_pull_requests(&link, &sandbox);
    let told = link.prop("reportPullRequests");
    if !told.truthy() && has_handled_result(&link) {
        // Reported before pull requests were tracked: start from what is there
        // now rather than announce it all again.
        let track = current.truthy() && !pull_requests.is_empty();
        let next = current.spread(vec![("reportPullRequests", Js::Arr(pull_requests))]);
        return given(vec![("put", when(track, next))]);
    }
    let terminal_only = args.prop("terminalOnly").truthy();
    let changes: Vec<(&str, &Js)> = pull_requests
        .iter()
        .filter_map(|pr| Some((change_of(pr, &told)?, pr)))
        .filter(|(kind, _)| !terminal_only || *kind != "opened")
        .collect();
    if changes.is_empty() {
        return given(vec![]);
    }
    if !held_runs(&current).is_empty() {
        return given(vec![("pending", Js::Bool(true))]);
    }
    let mut states: Vec<String> = changes
        .iter()
        .map(|(_, pr)| {
            let state = pr.prop("state");
            let state = if state.is_nullish() { "open".into() } else { state.js_string() };
            format!("{}@{state}", pr.prop("url").js_string())
        })
        .collect();
    states.sort();
    let lines: Vec<String> = changes.iter().map(|(kind, pr)| change_line(kind, pr)).collect();
    // The pull requests this event is about come first: the dashboard row
    // shows the first.
    let changed =
        |pr: &Js| changes.iter().any(|(_, other)| other.prop("url").strict_eq(&pr.prop("url")));
    let (mut listed, rest): (Vec<Js>, Vec<Js>) =
        pull_requests.iter().cloned().partition(|pr| changed(pr));
    listed.extend(rest);
    let thread = public_link(&link, &args.prop("label")).spread(vec![
        ("branch", sandbox.prop("branch")),
        ("sandboxStatus", sandbox.prop("status")),
        ("pullRequests", Js::Arr(listed)),
    ]);
    let report = given(vec![
        ("projectId", link.prop("projectId")),
        ("parentProcessId", link.prop("parentProcessId")),
        ("link", thread),
        ("key", Js::Str(format!("pr:{}", states.join(",")))),
        ("initial", Js::Bool(false)),
        ("outcome", Js::str("running")),
        ("summary", Js::Str(lines.join("\n"))),
        ("serverIdentity", args.prop("serverIdentity")),
        ("knownPullRequests", told_pull_requests(&link)),
    ]);
    given(vec![("report", report), ("pullRequests", Js::Arr(pull_requests))])
}

/// The link after a pull request event was offered, for `{ link, key,
/// pullRequests, outcome }` with `link` as stored now: `{ put?, pending?,
/// error? }`. An event that was reported or given up on is not offered again:
/// the next run result still lists the pull requests.
pub fn pull_request_event_delivered(args: &Js) -> Js {
    let (link, key, outcome) = (args.prop("link"), args.prop("key"), args.prop("outcome"));
    let state = outcome.prop("state");
    if is(&state, "wait") {
        return given(vec![("pending", Js::Bool(true))]);
    }
    if !is_watched(&link) {
        return given(vec![]);
    }
    let error = |attempts: &str| {
        Js::Str(format!(
            "Could not report a pull request event of thread {}{attempts}: {}",
            link.prop("id").js_string(),
            or(outcome.prop("reason"), Js::str("")).js_string()
        ))
    };
    let told = without(&link, &["reportRetry"])
        .spread(vec![("reportPullRequests", told_with(&link, items(&args.prop("pullRequests"))))]);
    if !is(&state, "retry") {
        let error = when(!is(&state, "reported"), error(""));
        return given(vec![("put", told), ("error", error)]);
    }
    let attempts = attempts_for(&link.prop("reportRetry"), &key) + 1.0;
    if attempts >= MAX_REPORT_ATTEMPTS as f64 {
        return given(vec![
            ("put", told),
            ("error", error(&format!(" after {MAX_REPORT_ATTEMPTS} attempts"))),
        ]);
    }
    let log = attempts == 1.0 || attempts % 10.0 == 0.0;
    given(vec![
        ("put", link.spread(vec![("reportRetry", attempt(&key, attempts))])),
        ("pending", Js::Bool(true)),
        ("error", when(log, error(&format!(" (attempt {attempts})")))),
    ])
}

/// A finished run's final reply and error, for `{ process, chat, reply? }`;
/// undefined when `process` is not the listed run, or has neither. A run that
/// failed before any reply (an unsupported model, a sandbox that could not be
/// prepared) still has its error, so the chat that started the thread hears
/// why at once.
pub fn finished_run(args: &Js) -> Js {
    let (process, chat, reply) = (args.prop("process"), args.prop("chat"), args.prop("reply"));
    let status = process.prop("status");
    if !status.strict_eq(&chat.prop("status")) {
        return Js::Undef;
    }
    let listed = chat.prop("endTime");
    let listed = if listed.is_nullish() { chat.prop("activityAt") } else { listed };
    if listed.truthy() {
        let ended = process.prop("endTime");
        let ended = if ended.is_nullish() { process.prop("lastEventAt") } else { ended };
        if !ended.truthy() || date_ms(&ended) != date_ms(&listed) {
            return Js::Undef;
        }
    }
    let error = match process.prop("error") {
        Js::Str(error) if !error.is_empty() => Js::Str(error),
        _ => Js::Undef,
    };
    if !reply.is_nullish() {
        return given(vec![("reply", reply), ("error", error)]);
    }
    let told = is(&status, "failed") && error.truthy();
    when(told, given(vec![("reply", Js::str("")), ("error", error)]))
}

/// How long after its run ended a reply may still be stored: a run that is
/// stopped stores its reply as it winds down (2.5 s seen).
const LATE_REPLY_MS: f64 = 10_000.0;

/// The reply and error of the run `chat` lists as ended, for `{ process,
/// after?, chat, turns }`: `process` is the chat as stored before `turns` were
/// read, `after` as stored after (when the reads were apart), and `turns` its
/// stored turns, oldest first (all, or the newest ones back to the last reply
/// stored by the time the run ended). The run is found by when it ended and
/// how, never by where the chat stands now, so a run that started or ended
/// since adds neither its text nor its error. Undefined when the run's own
/// reply can't be told apart; a failed run still has its error while the chat
/// stands at it.
pub fn ended_run(args: &Js) -> Js {
    let (process, chat, turns) = (args.prop("process"), args.prop("chat"), args.prop("turns"));
    let after = or(args.prop("after"), process.clone());
    let turns = items(&turns);
    let ended = date_ms(&chat.prop("endTime"));
    if ended.is_nan() {
        // Older hosts list only the last activity: the chat must still stand at that run.
        let reply = final_reply_text(&values(turns));
        let args = Js::obj(vec![
            ("process", after),
            ("chat", chat),
            ("reply", reply.map_or(Js::Undef, Js::Str)),
        ]);
        return finished_run(&args);
    }
    // Read apart, both reads must agree.
    let stands = match (standing(&process, &chat, ended), standing(&after, &chat, ended)) {
        (Some(now), Some(then)) if now == then => now,
        _ => return Js::Undef,
    };
    let status = chat.prop("status").js_string();
    let failed = status == "failed";
    let reply = run_reply(turns, ended, stands, &status);
    let error = if stands {
        match process.prop("error") {
            Js::Str(error) if !error.is_empty() => Js::Str(error),
            _ => Js::Undef,
        }
    } else {
        match reply.as_ref().map(|(_, reason)| reason.clone()) {
            Some(Js::Str(reason)) if failed && !reason.is_empty() => Js::Str(reason),
            _ => Js::Undef,
        }
    };
    match reply {
        Some((reply, _)) => given(vec![("reply", Js::Str(reply)), ("error", error)]),
        None => {
            when(failed && error.truthy(), given(vec![("reply", Js::str("")), ("error", error)]))
        }
    }
}

/// Whether the chat as stored in `process` still stands at the run that
/// ended at `ended` (`Some(true)`), has moved on to a later run
/// (`Some(false)`), or neither can be told.
fn standing(process: &Js, chat: &Js, ended: f64) -> Option<bool> {
    let probe =
        Js::obj(vec![("process", process.clone()), ("chat", chat.clone()), ("reply", Js::str(""))]);
    if finished_run(&probe).truthy() {
        return Some(true);
    }
    let status = process.prop("status");
    let at = process.prop("endTime");
    let at = date_ms(&if at.is_nullish() { process.prop("lastEventAt") } else { at });
    let over = ["completed", "failed", "cancelled"].iter().any(|state| is(&status, state));
    (!over || at > ended).then_some(false)
}

/// Whether `turn` is one of the chat's own turns that counts for a run.
fn own_turn(turn: &Js) -> bool {
    !turn.prop("displayOnly").truthy()
        && !turn.prop("historical").truthy()
        && !turn.prop("deletedAt").truthy()
}

fn is_reply(turn: &Js) -> bool {
    own_turn(turn) && is(&turn.prop("role"), "assistant")
}

/// A message that starts a run: steering stays in the run it went to.
fn is_message(turn: &Js) -> bool {
    own_turn(turn) && is(&turn.prop("role"), "user") && !turn.prop("steered").truthy()
}

/// Whether the reply `turn` ended the way a run that ended as `status` does.
fn ends_as(turn: &Js, status: &str) -> bool {
    let interrupted = turn.prop("interrupted").truthy();
    let streaming = turn.prop("streaming").truthy();
    match status {
        "completed" => !interrupted && !streaming,
        "cancelled" => interrupted,
        "failed" => {
            interrupted
                || matches!(turn.prop("content"), Js::Str(text) if text.starts_with("Error:"))
        }
        _ => false,
    }
}

/// The final text of the run that ended at `ended` as `status`, and its
/// reply's interruption reason; `None` when its reply can't be told apart.
///
/// Every run's message is stored before the chat runs it, and a reply after
/// its message, but a run's reply can be stored after it ended (a stopped run
/// winds down), even after the next message. So the last reply stored by the
/// end (X) may be the run's own or the one before it, and the next reply (Y)
/// the run's late one or a later run's. What decides is the messages between
/// them and whether the chat has moved on (a later message is stored then);
/// where both are still possible, X by being stored just before the end and
/// Y just after it, each ending as the run did, nothing is returned.
fn run_reply(turns: &[Js], ended: f64, stands: bool, status: &str) -> Option<(String, Js)> {
    let at = |turn: &Js| date_ms(&turn.prop("timestamp"));
    let next = |from: usize, test: fn(&Js) -> bool| {
        turns[from..].iter().position(test).map_or(turns.len(), |index| from + index)
    };
    // The last reply in [from, to).
    let last_reply =
        |from: usize, to: usize| (from..to).rev().find(|&index| is_reply(&turns[index]));
    let x = turns.iter().rposition(|turn| is_reply(turn) && at(turn) <= ended);
    let start = x.map_or(0, |x| x + 1);
    let first_message = next(start, is_message);
    let x_reply = x.and_then(|x| last_reply(x, first_message));
    let chosen = if first_message == turns.len() {
        // Nothing asked since X: X is the run's (with what it stored late,
        // while no later run can have added to it).
        match x {
            Some(x) if stands => last_reply(x, turns.len()),
            Some(x) if x_reply == Some(x) => Some(x),
            _ => None,
        }
    } else {
        let y = next(first_message, is_reply);
        let between = turns[start..y].iter().filter(|turn| is_message(turn)).count();
        let after = if y < turns.len() {
            turns[y..].iter().filter(|turn| is_message(turn)).count()
        } else {
            0
        };
        let y_reply = (y < turns.len()).then(|| last_reply(y, next(y, is_message))).flatten();
        let x_fits = x_reply
            .is_some_and(|x| at(&turns[x]) >= ended - LATE_REPLY_MS && ends_as(&turns[x], status));
        let y_fits = y_reply
            .is_some_and(|y| at(&turns[y]) <= ended + LATE_REPLY_MS && ends_as(&turns[y], status));
        if stands {
            // No later run started: the message after X is this run's, and so is Y.
            match (between, after) {
                (1, 0) if y_reply.is_some_and(|y| !turns[y].prop("streaming").truthy()) => y_reply,
                _ => None,
            }
        } else {
            match (between, y < turns.len(), after) {
                // The next run's message is stored, and no reply after it
                // can be this run's: it would have come before that message.
                (1, false, _) | (1, true, 0) => x_reply,
                (1 | 2, true, _) => match (x_fits, y_fits) {
                    (true, false) => x_reply,
                    (false, true) => y_reply,
                    _ => None,
                },
                _ => None,
            }
        }
    }?;
    let reply = final_reply_text(&values(&turns[..=chosen]))?;
    Some((reply, turns[chosen].prop("interruptionReason")))
}

fn values(turns: &[Js]) -> Vec<serde_json::Value> {
    let text = Js::Arr(turns.to_vec()).stringify().unwrap_or_default();
    serde_json::from_str(&text).unwrap_or_default()
}
