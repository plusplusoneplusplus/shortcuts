//! Handing a thread's finished runs, questions and pull request changes back
//! to the chat that started it, once each. The server's listings are pulled,
//! so this survives restarts and works the same for local and remote
//! sandboxes.
//!
//! One pass over a thread is [`step`], which answers `{ link, put?, changed?,
//! heard?, next }`: the link to go on with, the one to store (`changed` asks
//! to signal it), whether the listed chat was read, and `next.do`:
//! - `done` or `running` (the thread is still starting, running or unreadable);
//! - `askLost`: ask the server whether the chat still exists, then step again;
//! - `deliver` `next.run`, then `next.then`;
//! - `event`: offer a pull request event ([`pull_request_event`]), then
//!   `next.then`, where `resolved` means [`resolved`] unless it is pending;
//! - `read`: read the run's result, then [`result_read`].

use super::links::{
    chat_lost_reason, chat_of, date_ms, given, has_handled_result, is_gone, is_watched,
    kept_branches, merge, needs_removal_check, now_iso, public_link, pull_requests_changed,
    pull_requests_of, setup_failures, stopped_as, track_removal, was_reported, without,
    REMOVED_REASON, RESOLVED_REASON,
};
use super::LOCAL_SERVER;
use crate::devtunnel::js::utf16_prefix;
use crate::llm_tools::{is, items, now_ms, or, some, when, ToolError};
use crate::ralph::json::Js;
use crate::schedules::js_trim;

/// Transient delivery failures for a run or pull request event are retried
/// this many times (about five minutes), then abandoned.
const MAX_REPORT_ATTEMPTS: f64 = 30.0;
/// Fall back to the listed run after this many failed reads of its result.
const MAX_RESULT_READ_ATTEMPTS: f64 = 3.0;
/// Allow the sandbox's pull request poll to catch up with the state that
/// resolved a thread.
const RESOLVED_PR_GRACE_MS: f64 = 5.0 * 60_000.0;
const REASON_MAX: usize = 500;

/// Whether any of `links` still has something to hand back.
pub fn any_to_report(args: &Js) -> bool {
    items(&args.prop("links"))
        .iter()
        .any(|link| is_watched(link) || needs_removal_check(link) || !held_runs(link).is_empty())
}

/// Whether some thread's server does not push its changes (local sandboxes,
/// older or disconnected remotes), for `{ links, pushing: [serverId] }`.
pub fn due(args: &Js) -> bool {
    let pushing = args.prop("pushing");
    items(&args.prop("links")).iter().any(|link| {
        let server = link.prop("serverId");
        needs_removal_check(link)
            || ((is_watched(link) || !held_runs(link).is_empty())
                && (is(&server, LOCAL_SERVER)
                    || !items(&pushing).iter().any(|pushes| pushes.strict_eq(&server))))
    })
}

/// The threads of `{ links }` a pass looks at, as `{ link, held, active }`:
/// the held runs of a stopped thread to offer again, and whether to go
/// through its listing.
pub fn to_report(args: &Js) -> Js {
    let links = args.prop("links");
    let threads = items(&links).iter().filter_map(|link| {
        let watched = is_watched(link);
        let held = if watched { vec![] } else { held_runs(link) };
        let active = watched || needs_removal_check(link);
        (active || !held.is_empty()).then(|| {
            Js::obj(vec![
                ("link", link.clone()),
                ("held", Js::Arr(held)),
                ("active", Js::Bool(active)),
            ])
        })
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
fn is_resolved(link: &Js, chat: &Js) -> bool {
    let (resolved, reopened) = (chat.prop("resolvedAt"), link.prop("reopenedAt"));
    resolved.truthy() && !(reopened.truthy() && date_ms(&resolved) <= date_ms(&reopened))
}

/// The next step for one thread: `{ link, current?, host?, listed, sandbox?,
/// lost? }`, where `current` is the link as stored now, `host` is `{ label,
/// reachable, serverIdentity? }`, `listed` says whether the server's listing
/// was read, and `lost` answers `askLost`.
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
            pass.store(rest.spread(vec![("report", report)]));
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
    if is_resolved(&pass.link, &chat) {
        // Deliver visible terminal changes even after the grace window,
        // including while the parent is busy.
        return Ok(pass.event(true, "resolved"));
    }
    let status = chat.prop("status");
    let end_time = chat.prop("endTime");
    let ended = text_or_empty(end_time.clone());
    // A thread waiting on the user's answer is reported once per question set,
    // and does not hold back other threads' results. ask_user posts its card
    // and the run usually ends right after, so a finished run with open
    // questions waits too.
    let asked = chat.prop("pendingAskUserCount");
    if asked.truthy() && !is(&status, "cancelled") {
        let batch = some(chat.prop("pendingAskUserBatchId"));
        let count = asked.js_string();
        // One report per question set: hosts before the batch id fall back to
        // the run and count.
        let key = if batch.truthy() {
            format!("ask:{}", batch.js_string())
        } else {
            format!("ask:{}:{count}", ended.js_string())
        };
        // Kept on the link, so the run that asked is not reported again once answered.
        if !pass.link.prop("reportedAskEnd").strict_eq(&ended) {
            pass.link = pass.link.spread(vec![("reportedAskEnd", ended)]);
            pass.store(pass.link.clone());
        }
        let questions =
            if count == "1" { "a question".into() } else { format!("{count} questions") };
        let run = given(vec![
            ("key", Js::Str(key)),
            ("outcome", Js::str("waiting")),
            ("askBatchId", batch),
            ("summary", text_or_empty(chat.prop("lastReplyPreview"))),
            (
                "reason",
                Js::Str(format!("Waiting for the user's answer to {questions} in the thread.")),
            ),
            ("serverIdentity", identity),
        ]);
        return Ok(pass.then(deliver(run, "done")));
    }
    let (completed, failed) = (is(&status, "completed"), is(&status, "failed"));
    if !completed && !failed && !is(&status, "cancelled") {
        // A pull request opened mid-run reaches the parent now, not when the run ends.
        return Ok(pass.event(false, "running"));
    }
    // The run that asked was reported as waiting: its answer starts the next
    // run, and a set the user skipped adds nothing to tell. Older hosts' keys
    // can't tell, so they report it.
    let last_key = pass.link.prop("reportKey");
    if completed
        && matches!(&last_key, Js::Str(key) if key.starts_with("ask:"))
        && pass.link.prop("reportedAskEnd").strict_eq(&ended)
    {
        return Ok(pass.event(false, "done"));
    }
    let activity = chat.prop("activityAt");
    let retry_at = chat.prop("usageLimitRetryAt");
    if failed && retry_at.truthy() {
        let at = first_set([end_time, activity, retry_at.clone()]);
        let retry =
            given(vec![("firesAt", retry_at), ("provider", chat.prop("usageLimitProvider"))]);
        let run = given(vec![
            ("key", Js::Str(format!("limit:{at}"))),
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
    // endTime is set once per finished run; older hosts only report activity.
    let key = Js::Str(format!(
        "run:{}:{}",
        status.js_string(),
        first_set([end_time, activity, Js::Undef])
    ));
    if was_reported(&pass.link, &key) {
        // The run was reported: a pull request that merges or closes later is
        // news of its own.
        return Ok(pass.event(false, "done"));
    }
    Ok(pass.then(Js::obj(vec![("do", Js::str("read")), ("key", key)])))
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
    stop_watching(&link, RESOLVED_REASON)
}

/// What a read of the finished run `key` leads to, for `{ link, key, result?,
/// sandbox, serverIdentity? }` with `link` as stored now: `{ put?, run? }`,
/// where `run` is to be delivered.
pub fn result_read(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (link, key, result) = (args.prop("link"), args.prop("key"), args.prop("result"));
    let sandbox = args.prop("sandbox");
    if !is_watched(&link) {
        return Ok(given(vec![]));
    }
    let retry = link.prop("reportReadRetry");
    let mut next = link.clone();
    if !result.truthy() {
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
    let pull_requests = pull_requests_of(&sandbox);
    let initial = !has_handled_result(&link);
    let (reply, error) = (result.prop("reply"), result.prop("error"));
    // A later run that says nothing and changed nothing is not worth a turn.
    if is(&status, "completed")
        && !initial
        && matches!(&reply, Js::Str(text) if js_trim(text).is_empty())
        && !error.truthy()
        && setup_failures(&sandbox).is_empty()
        && !pull_requests_changed(&pull_requests, &link.prop("reportPullRequests"))
    {
        if !next.prop("reportKey").strict_eq(&key) {
            let report =
                given(vec![("state", Js::str("suppressed")), ("reportedAt", now_iso(ctx)?)]);
            next = without(&next, &["reportRetry", "reportReadRetry"]).spread(vec![
                ("reportKey", key),
                ("reportPullRequests", Js::Arr(pull_requests)),
                ("report", report),
            ]);
        }
        return Ok(given(vec![("put", when(next != link, next.clone()))]));
    }
    let reason = if result.truthy() {
        when(is(&status, "failed"), some(error))
    } else {
        Js::str(
            "Could not verify the final reply after three reads; \
             summary uses the listed run preview.",
        )
    };
    let summary =
        if result.truthy() { reply } else { text_or_empty(chat.prop("lastReplyPreview")) };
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

/// The pull requests the parent chat was already told about.
fn told_pull_requests(link: &Js) -> Js {
    let known: Vec<Js> = items(&link.prop("reportPullRequests"))
        .iter()
        .map(|pr| given(vec![("url", pr.prop("url")), ("state", some(pr.prop("state")))]))
        .collect();
    when(!known.is_empty(), Js::Arr(known))
}

/// The report of `run` for `{ link, run, sandbox?, label? }`; undefined when
/// the parent chat already has it.
pub fn run_report(args: &Js) -> Js {
    let (link, run, sandbox) = (args.prop("link"), args.prop("run"), args.prop("sandbox"));
    if was_reported(&link, &run.prop("key")) {
        return Js::Undef;
    }
    let mut thread = public_link(&link, &args.prop("label"));
    if sandbox.truthy() {
        let pull_requests = pull_requests_of(&sandbox);
        thread = merge(
            &thread.spread(vec![
                ("branch", sandbox.prop("branch")),
                ("sandboxStatus", sandbox.prop("status")),
            ]),
            vec![
                ("keptBranches", kept_branches(&sandbox)),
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
    merge(&report, vec![("knownPullRequests", told_pull_requests(&link)), ("reason", reason)])
}

/// The link after a report was offered, for `{ link, report, sandbox?, outcome }`
/// with `link` as stored now; undefined to leave it.
pub fn run_delivered(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (link, report, outcome) = (args.prop("link"), args.prop("report"), args.prop("outcome"));
    if !is_watched(&link) {
        return Ok(Js::Undef);
    }
    let key = report.prop("key");
    let state = outcome.prop("state");
    let mut held = held_runs(&link);
    if is(&state, "wait") {
        // Waiting on a busy chat costs no attempt.
        let previous = held.iter().find(|run| holds(run, &key)).map(|run| run.prop("attempts"));
        held.retain(|run| !holds(run, &key));
        held.push(Js::obj(vec![
            ("report", report),
            ("attempts", previous.unwrap_or(Js::Num(0.0))),
        ]));
        return Ok(link.spread(vec![("reportPendingRuns", Js::Arr(held))]));
    }
    let attempts = attempts_for(&link.prop("reportRetry"), &key) + 1.0;
    if is(&state, "retry") && attempts < MAX_REPORT_ATTEMPTS {
        return Ok(link.spread(vec![("reportRetry", attempt(&key, attempts))]));
    }
    held.retain(|run| !holds(run, &key));
    let rest = with_held(&without(&link, &["reportRetry", "reportReadRetry"]), held);
    if is(&state, "reported") {
        let sandbox = args.prop("sandbox");
        let told = when(sandbox.truthy(), Js::Arr(pull_requests_of(&sandbox)));
        let report = given(vec![("state", Js::str("reported")), ("reportedAt", now_iso(ctx)?)]);
        return Ok(merge(
            &rest,
            vec![("reportKey", key), ("reportPullRequests", told), ("report", report)],
        ));
    }
    let reason = utf16_prefix(&outcome.prop("reason").js_string(), REASON_MAX);
    let report =
        link.prop("report").spread(vec![("state", Js::str("failed")), ("reason", Js::Str(reason))]);
    Ok(rest.spread(vec![("reportKey", key), ("report", report)]))
}

/// The link after a held run of a stopped thread was offered again, for
/// `{ link, key, outcome }` with `link` as stored now: `{ put?, error? }`.
pub fn held_run_delivered(args: &Js) -> Js {
    let (link, key, outcome) = (args.prop("link"), args.prop("key"), args.prop("outcome"));
    let state = outcome.prop("state");
    let mut held = held_runs(&link);
    let Some(run) = held.iter_mut().find(|run| holds(run, &key)) else { return given(vec![]) };
    if is(&state, "wait") {
        return given(vec![]);
    }
    let attempts = run.prop("attempts").to_number() + 1.0;
    if is(&state, "retry") && attempts < MAX_REPORT_ATTEMPTS {
        run.set("attempts", Js::Num(attempts));
        return given(vec![("put", with_held(&link, held))]);
    }
    held.retain(|run| !holds(run, &key));
    let mut next = with_held(&link, held);
    let reported = is(&state, "reported");
    if reported && needs_removal_check(&link) {
        let mut recovered = items(&link.prop("reportRecoveredKeys")).to_vec();
        if !recovered.iter().any(|known| known.strict_eq(&key)) {
            recovered.push(key);
        }
        next = next.spread(vec![("reportRecoveredKeys", Js::Arr(recovered))]);
    }
    let error = when(
        !reported,
        Js::Str(format!(
            "Could not report a held run of thread {}: {}",
            link.prop("id").js_string(),
            outcome.prop("reason").js_string()
        )),
    );
    given(vec![("put", next), ("error", error)])
}

/// What happened to a pull request since the parent chat last heard. A draft
/// turning ready is not news.
fn change_of(pr: &Js, told: &Js) -> Option<&'static str> {
    // A repeated URL counts with its last state.
    let before =
        items(told).iter().rev().find(|known| known.prop("url").strict_eq(&pr.prop("url")));
    let state = pr.prop("state");
    let same = before.is_some_and(|known| known.prop("state").strict_eq(&state));
    match &state {
        Js::Str(text) if text == "merged" => (!same).then_some("merged"),
        Js::Str(text) if text == "closed" => (!same).then_some("closed"),
        _ => before.is_none().then_some("opened"),
    }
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
/// report?, pullRequests? }`. Only when no run result of the thread is waiting
/// to be reported, since that result lists the pull requests itself.
pub fn pull_request_event(args: &Js) -> Js {
    let (link, current, sandbox) = (args.prop("link"), args.prop("current"), args.prop("sandbox"));
    let pull_requests = pull_requests_of(&sandbox);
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
        .spread(vec![("reportPullRequests", args.prop("pullRequests"))]);
    if !is(&state, "retry") {
        let error = when(!is(&state, "reported"), error(""));
        return given(vec![("put", told), ("error", error)]);
    }
    let attempts = attempts_for(&link.prop("reportRetry"), &key) + 1.0;
    if attempts >= MAX_REPORT_ATTEMPTS {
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
