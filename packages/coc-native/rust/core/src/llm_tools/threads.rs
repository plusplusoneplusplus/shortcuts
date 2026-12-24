//! `project_threads`: a project orchestrator's read-only view of its threads,
//! and the digest of them each orchestrator turn starts with.
//!
//! Lists what the project's Threads tab lists: every chat the project owns
//! except the orchestrator itself, and the project's sandbox chats with the
//! chats they started. Open threads come in full, resolved ones as a count
//! unless asked for (paged). Archived chats are only counted.
//!
//! `ctx`: `projectId`, `orchestratorProcessId`, `can.summaries`. Host:
//! - `chats.summaries(filter)`; `chats.children(id)` where the store has none;
//! - `threads.list(project)`: the project's sandbox links;
//! - `threads.marks()`: when the project was adopted, its Resolve / Reopen
//!   marks and paused chats, of the project last read with `projects.other`;
//! - `projects.other(id)`: another project on this server, or nothing.

use super::{can, error_result, first_set, is, items, or, some, when, Host, ToolError, ToolResult};
use crate::devtunnel::js::{regex, round, utf16_prefix};
use crate::ralph::json::Js;
use crate::repo_groups::values::date_parse;

const DEFAULT_RESOLVED_PAGE: f64 = 50.0;
const MAX_RESOLVED_PAGE: f64 = 200.0;
const PAUSED: &str = "paused (continues when the project resumes)";
const WAITING: &str = "waiting for the user";
const ORCHESTRATOR: &str = "the orchestrator";

pub(super) async fn project_threads(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    page(args, ctx, host).await.unwrap_or_else(ToolError::into_result)
}

async fn page(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let mut ctx = ctx.clone();
    let project = args.prop("project");
    if project != Js::Undef && project != ctx.prop("projectId") {
        let other = match &project {
            Js::Str(id) if !id.is_empty() => {
                host.call("projects.other", vec![project.clone()]).await?
            }
            _ => Js::Undef,
        };
        if !other.truthy() {
            return Ok(error_result(format!(
                "'{}' is not a project on this server. Use an id from list_projects; remote \
                 projects cannot be listed here.",
                project.js_string()
            )));
        }
        let orchestrator = first_set(vec![other.prop("orchestratorProcessId"), Js::str("")]);
        ctx.set("projectId", project);
        ctx.set("orchestratorProcessId", orchestrator);
    }
    let rows = list(&ctx, host).await?;
    let (resolved, open): (Vec<&Js>, Vec<&Js>) =
        items(&rows).iter().partition(|row| row.prop("resolved").truthy());
    let copied = |rows: &[&Js]| Js::Arr(rows.iter().map(|row| (*row).clone()).collect());
    let mut result = Js::obj(vec![
        ("threads", copied(&open)),
        ("resolvedCount", Js::Num(resolved.len() as f64)),
        ("archivedCount", some(Js::Num(archived_count(&ctx, host).await?))),
    ]);
    if args.prop("include_resolved").truthy() {
        let number = |key: &str, default: f64| {
            first_set(vec![args.prop(key), Js::Num(default)]).to_number().floor()
        };
        let offset = number("offset", 0.0).max(0.0);
        let limit = number("limit", DEFAULT_RESOLVED_PAGE).clamp(1.0, MAX_RESOLVED_PAGE);
        let end = offset + limit;
        let from = (offset as usize).min(resolved.len());
        let to = (end as usize).min(resolved.len());
        result.set("resolved", copied(&resolved[from..to]));
        result.set("nextOffset", when(end < resolved.len() as f64, Js::Num(end)));
    }
    Ok(result)
}

/// The project's archived chats: all minus unarchived, two index-only counts
/// that never visit archived rows (0 when the store cannot count).
async fn archived_count(ctx: &Js, host: &impl Host) -> Result<f64, ToolError> {
    if !can(ctx, "summaries") {
        return Ok(0.0);
    }
    let count = |archived: Js| {
        let filter = Js::obj(vec![
            ("workspaceId", ctx.prop("projectId")),
            ("archived", archived),
            ("limit", Js::Num(0.0)),
        ]);
        host.call("chats.summaries", vec![filter])
    };
    let all = count(Js::Undef).await?;
    let live = count(Js::Bool(false)).await?;
    Ok((all.prop("total").to_number() - live.prop("total").to_number()).max(0.0))
}

/// Same rule as the Threads tab's Resolved stage: cancelled, or finished (done
/// or failed) with no activity after its cutoff, which is its own Resolve mark
/// (none after a Reopen), else the project's `adoptedAt`.
/// `{ status, activityAt?, mark?, adoptedAt? }`.
pub(crate) fn is_resolved(state: &Js) -> bool {
    let status = state.prop("status");
    if is(&status, "cancelled") {
        return true;
    }
    if !is(&status, "completed") && !is(&status, "failed") {
        return false;
    }
    let mark = state.prop("mark");
    let cutoff = if !mark.truthy() {
        state.prop("adoptedAt")
    } else if mark.prop("resolved").truthy() {
        mark.prop("at")
    } else {
        Js::Undef
    };
    if !cutoff.truthy() {
        return false;
    }
    let activity = time(&state.prop("activityAt"));
    !activity.is_finite() || activity <= time(&cutoff)
}

/// `Date.parse` of an ISO time; NaN for anything else.
fn time(value: &Js) -> f64 {
    match value {
        Js::Str(text) => date_parse(text),
        _ => f64::NAN,
    }
}

fn chat_title(entry: &Js) -> Js {
    ["customTitle", "title", "promptPreview", "id"]
        .into_iter()
        .map(|key| entry.prop(key))
        .find(Js::truthy)
        .unwrap_or(Js::Undef)
}

async fn chats(ctx: &Js, host: &impl Host) -> ToolResult {
    if can(ctx, "summaries") {
        let filter =
            Js::obj(vec![("workspaceId", ctx.prop("projectId")), ("archived", Js::Bool(false))]);
        return Ok(host.call("chats.summaries", vec![filter]).await?.prop("entries"));
    }
    // Stores without summaries: the orchestrator's own threads only.
    let children = host.call("chats.children", vec![ctx.prop("orchestratorProcessId")]).await?;
    let live = items(&children).iter().filter(|chat| !chat.prop("archived").truthy());
    Ok(Js::Arr(live.cloned().collect()))
}

/// Summaries count only questions that still wait on the user (a running
/// turn's, or posted ones after it ended), so any count means waiting.
fn waits_on_user(status: &Js, pending: &Js) -> bool {
    !is(status, "cancelled") && pending.to_number() > 0.0
}

/// The later of two Resolve / Reopen marks, so a Reopen in the project
/// outlasts an older Resolve on the thread.
fn latest_mark(a: Js, b: Js) -> Js {
    if !a.truthy() || !b.truthy() {
        return first_set(vec![a, b]);
    }
    if time(&b.prop("at")) > time(&a.prop("at")) {
        b
    } else {
        a
    }
}

fn resolved_mark(at: Js) -> Js {
    when(at.truthy(), Js::obj(vec![("resolved", Js::Bool(true)), ("at", at)]))
}

/// The project's threads as rows, project chats first.
pub(super) async fn list(ctx: &Js, host: &impl Host) -> ToolResult {
    let marks = host.call("threads.marks", vec![]).await?;
    let entries = chats(ctx, host).await?;
    let rows = Rows {
        orchestrator: ctx.prop("orchestratorProcessId"),
        thread_marks: marks.prop("threadMarks"),
        adopted: marks.prop("adoptedAt"),
        paused: marks.prop("pausedChats"),
    };
    let entries: Vec<&Js> =
        items(&entries).iter().filter(|entry| entry.prop("id") != rows.orchestrator).collect();
    let mut result: Vec<Js> =
        entries.iter().map(|entry| rows.project_chat(entry, &entries)).collect();
    let links = host.call("threads.list", vec![ctx.prop("projectId")]).await?;
    for link in items(&links) {
        result.push(rows.sandbox_thread(link));
        let chats = link.prop("sandboxChats");
        result.extend(items(&chats).iter().map(|chat| rows.sandbox_chat(link, chat)));
    }
    Ok(Js::Arr(result))
}

struct Rows {
    orchestrator: Js,
    thread_marks: Js,
    adopted: Js,
    /// Chats a project pause stopped mid-turn: paused, not resolved.
    paused: Js,
}

impl Rows {
    fn is_paused(&self, id: &Js, status: &Js) -> bool {
        id.truthy() && is(status, "cancelled") && items(&self.paused).contains(id)
    }

    fn resolved(&self, status: &Js, activity: &Js, mark: Js) -> bool {
        is_resolved(&Js::obj(vec![
            ("status", status.clone()),
            ("activityAt", activity.clone()),
            ("mark", mark),
            ("adoptedAt", self.adopted.clone()),
        ]))
    }

    fn mark(&self, key: &str) -> Js {
        self.thread_marks.prop(key)
    }

    fn project_chat(&self, entry: &Js, all: &[&Js]) -> Js {
        let id = entry.prop("id");
        let status = entry.prop("status");
        let parent = entry.prop("parentProcessId");
        let started_by = if !parent.truthy() {
            Js::Undef
        } else if parent == self.orchestrator {
            Js::str(ORCHESTRATOR)
        } else {
            all.iter().rfind(|other| other.prop("id") == parent).map_or(parent, |o| chat_title(o))
        };
        let activity = first_set(
            ["activityAt", "lastEventAt", "endTime", "startTime"].map(|key| entry.prop(key)).into(),
        );
        let paused = self.is_paused(&id, &status);
        let waiting = waits_on_user(&status, &entry.prop("pendingAskUserCount"))
            || entry.prop("openDecisionCount").to_number() > 0.0;
        let mark = first_set(vec![entry.prop("resolution"), self.mark(&id.js_string())]);
        let resolved = !paused && self.resolved(&status, &activity, mark);
        Js::obj(vec![
            ("title", chat_title(entry)),
            ("processId", id),
            ("startedBy", some(started_by)),
            ("where", Js::str("project folder")),
            ("status", state(paused, waiting, status)),
            ("resolved", Js::Bool(resolved)),
            ("activityAt", some(activity)),
        ])
    }

    fn sandbox_thread(&self, link: &Js) -> Js {
        let id = link.prop("id");
        let sandbox_status = link.prop("sandboxStatus");
        // Nothing runs in a closed or deleted sandbox: a started thread there
        // with no listed chat is finished.
        let closed = is(&link.prop("state"), "started")
            && !link.prop("chatStatus").truthy()
            && (is(&sandbox_status, "parked") || is(&sandbox_status, "removed"));
        let status = first_set(vec![
            link.prop("chatStatus"),
            when(closed, Js::str("completed")),
            link.prop("state"),
        ]);
        let paused = self.is_paused(&link.prop("processId"), &status);
        let lost = link.prop("chatLost").truthy();
        let waiting = waits_on_user(&status, &link.prop("pendingAskUserCount"));
        // The thread's own mark (its chat's, or its sandbox's removal) and the
        // project's: the later one wins.
        let mark = latest_mark(
            resolved_mark(link.prop("resolvedAt")),
            self.mark(&format!("sandbox:{}", id.js_string())),
        );
        let activity = first_set(vec![link.prop("activityAt"), link.prop("updatedAt")]);
        let resolved = !paused && self.resolved(&status, &activity, mark);
        let shown = if lost && !paused {
            Js::str("failed (its chat was lost; start the thread again)")
        } else {
            state(paused, waiting, status)
        };
        let in_sandbox = link.prop("sandboxId").truthy();
        let by_orchestrator = link.prop("parentProcessId") == self.orchestrator;
        let pull_requests = link.prop("pullRequests");
        let has_pull_requests = !items(&pull_requests).is_empty();
        let shows_error = !link.prop("chatStatus").truthy() || lost;
        Js::obj(vec![
            ("title", link.prop("title")),
            ("threadId", id),
            ("processId", some(link.prop("processId"))),
            ("startedBy", when(by_orchestrator, Js::str(ORCHESTRATOR))),
            ("where", Js::str("sandbox")),
            ("server", when(in_sandbox, link.prop("serverId"))),
            ("sandbox", when(in_sandbox, link.prop("sandboxId"))),
            ("status", shown),
            ("resolved", Js::Bool(resolved)),
            ("activityAt", some(activity)),
            ("pullRequests", when(has_pull_requests, pull_requests)),
            ("error", when(shows_error, some(link.prop("error")))),
            ("report", some(link.prop("report"))),
        ])
    }

    /// A chat the thread `link` started inside its sandbox.
    fn sandbox_chat(&self, link: &Js, chat: &Js) -> Js {
        let id = chat.prop("processId");
        let status = chat.prop("status");
        let waiting = waits_on_user(&status, &chat.prop("pendingAskUserCount"));
        let key = format!("sandbox:{}:{}", link.prop("id").js_string(), id.js_string());
        let mark = latest_mark(resolved_mark(chat.prop("resolvedAt")), self.mark(&key));
        let activity = chat.prop("activityAt");
        let resolved = self.resolved(&status, &activity, mark);
        Js::obj(vec![
            ("title", or(chat.prop("title"), or(chat.prop("promptPreview"), id.clone()))),
            ("threadId", link.prop("id")),
            ("processId", id),
            ("startedBy", link.prop("title")),
            ("where", Js::str("sandbox")),
            ("status", state(false, waiting, status)),
            ("resolved", Js::Bool(resolved)),
            ("activityAt", some(activity)),
        ])
    }
}

fn state(paused: bool, waiting: bool, status: Js) -> Js {
    if paused {
        Js::str(PAUSED)
    } else if waiting {
        Js::str(WAITING)
    } else {
        status
    }
}

// ---------------------------------------------------------------------------
// Digest
// ---------------------------------------------------------------------------

const DIGEST_MAX_OPEN: usize = 15;
const DIGEST_MAX_RESOLVED: usize = 5;
const DIGEST_RESOLVED_WINDOW_MS: f64 = 48.0 * 60.0 * 60.0 * 1000.0;

fn activity_ms(row: &Js) -> f64 {
    let at = time(&row.prop("activityAt"));
    if at.is_finite() {
        at
    } else {
        0.0
    }
}

/// The rows a digest lists: open threads, then threads resolved in the last
/// 48 hours, most recently active first.
fn digest_rows(rows: &Js, now: f64) -> Vec<&Js> {
    let (mut resolved, mut open): (Vec<&Js>, Vec<&Js>) =
        items(rows).iter().partition(|row| row.prop("resolved").truthy());
    resolved.retain(|row| now - activity_ms(row) <= DIGEST_RESOLVED_WINDOW_MS);
    for (rows, max) in [(&mut open, DIGEST_MAX_OPEN), (&mut resolved, DIGEST_MAX_RESOLVED)] {
        rows.sort_by(|a, b| activity_ms(b).total_cmp(&activity_ms(a)));
        rows.truncate(max);
    }
    open.extend(resolved);
    open
}

/// One listed thread as the orchestrator last saw it, which a later turn
/// compares with: `{ id, title, state }`.
fn digest_entry(row: &Js) -> Js {
    let title = row.prop("title").js_string();
    let title = regex(r"\s+", "").replace_all(&title, " ");
    Js::obj(vec![
        ("id", first_set(vec![row.prop("processId"), row.prop("threadId"), Js::str("?")])),
        ("title", Js::Str(utf16_prefix(&title, 100))),
        (
            "state",
            if row.prop("resolved").truthy() { Js::str("resolved") } else { row.prop("status") },
        ),
    ])
}

fn digest_line(row: &Js, now: f64) -> String {
    let entry = digest_entry(row);
    let at = activity_ms(row);
    let ago =
        if at == 0.0 { String::new() } else { format!(", active {} ago", format_ago(now - at)) };
    format!(
        "- \"{}\" (thread: {}; {}{ago})",
        entry.prop("title").js_string(),
        entry.prop("id").js_string(),
        entry.prop("state").js_string()
    )
}

fn format_ago(ms: f64) -> String {
    let minutes = round(ms / 60_000.0).max(0.0);
    if minutes < 60.0 {
        return format!("{minutes}m");
    }
    let hours = round(minutes / 60.0);
    if hours < 48.0 {
        return format!("{hours}h");
    }
    format!("{}d", round(hours / 24.0))
}

/// What a digest of `{ rows, now }` lists, for comparing the next turn's list.
pub(super) fn digest_entries(args: &Js) -> Js {
    let rows = args.prop("rows");
    Js::Arr(
        digest_rows(&rows, args.prop("now").to_number()).into_iter().map(digest_entry).collect(),
    )
}

/// A short list of the project's threads for the start of an orchestrator
/// turn, so it sees what it could continue before it starts a new thread.
/// Empty when the project has no such threads.
pub(super) fn digest(args: &Js) -> Js {
    let now = args.prop("now").to_number();
    let rows = args.prop("rows");
    let listed = digest_rows(&rows, now);
    if listed.is_empty() {
        return Js::str("");
    }
    let mut lines =
        vec!["[Project threads right now, most recent first. Before starting a new thread, check \
         whether this message continues one of them; if so, send it there with `send_message` \
         `thread`.]"
            .to_owned()];
    lines.extend(listed.into_iter().map(|row| digest_line(row, now)));
    Js::Str(lines.join("\n"))
}

/// Only what changed since `args.previous`, the list the chat already has:
/// threads that are new or whose title or state changed, and threads that
/// dropped off. Empty when nothing changed. Every turn stays in the chat's
/// context, so repeating the whole list would grow it by that list each time.
pub(super) fn digest_delta(args: &Js) -> Js {
    let now = args.prop("now").to_number();
    let (rows, previous) = (args.prop("rows"), args.prop("previous"));
    let listed: Vec<(&Js, Js)> =
        digest_rows(&rows, now).into_iter().map(|row| (row, digest_entry(row))).collect();
    let previous = items(&previous);
    let changed = listed.iter().filter(|(_, entry)| {
        let prior = previous.iter().rfind(|prior| prior.prop("id") == entry.prop("id"));
        !prior.is_some_and(|prior| {
            ["title", "state"].iter().all(|key| prior.prop(key) == entry.prop(key))
        })
    });
    let mut lines: Vec<String> = changed.map(|(row, _)| digest_line(row, now)).collect();
    let dropped = previous
        .iter()
        .filter(|prior| !listed.iter().any(|(_, entry)| entry.prop("id") == prior.prop("id")));
    lines.extend(dropped.map(|entry| {
        format!(
            "- \"{}\" (thread: {}; no longer in the recent list)",
            entry.prop("title").js_string(),
            entry.prop("id").js_string()
        )
    }));
    if lines.is_empty() {
        return Js::str("");
    }
    lines.insert(
        0,
        "[Project threads that changed since the last list (the others are as before; \
         `project_threads` lists them all).]"
            .to_owned(),
    );
    Js::Str(lines.join("\n"))
}
