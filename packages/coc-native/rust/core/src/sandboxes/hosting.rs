//! What the sandbox host decides about a sandbox and its chats: whether its
//! work is done, what closing it would cut short, who holds the slots, and
//! how its pull requests changed since the last look.
//!
//! Host operations besides the ones of [`super::worktrees`]:
//! `chats(workspaceId)` answers a sandbox's chats (see [`super::chats`]),
//! `hasScheduledWork(ids)` whether any of those chats has something scheduled,
//! `pullRequestState(url)` a pull request's current state and `now()` the time.

use std::cmp::Ordering;

use super::project_threads::links::{date_ms, filled, given};
use super::{chats, worktrees};
use crate::devtunnel::js::utf16_prefix;
use crate::llm_tools::{is, items, now_ms, or, some, trimmed, when, Host, ToolError, ToolResult};
use crate::ralph::json::Js;
use crate::sandbox_manager::key_of;
use crate::sandbox_repo_url;

/// How long a sandbox with no pull request may sit with no chat activity
/// before it is closed to free its slot. Long enough that a chat between turns
/// (or one the user is about to answer) keeps its folder; the branch keeps the
/// work either way.
const IDLE_RELEASE_MS: f64 = 30.0 * 60.0 * 1000.0;
/// Longest server or project name kept from a request.
const NAME_MAX: usize = 200;

/// Whether the sandbox can be closed on its own: `done` when every thread is
/// resolved, or every pull request merged or closed and no worktree holds
/// anything else; `idle` when nothing happened for a while and there is no
/// pull request to wait for; `false` otherwise.
pub async fn finished(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let record = args.prop("record");
    let all = args.prop("chats");
    let live: Vec<&Js> = items(&all).iter().filter(|chat| !chats::is_superseded(chat)).collect();
    let (not_yet, done) = (Js::Bool(false), Js::str("done"));
    let asks = |chat: &&Js| chats::question_count(chat) > 0 && !chats::is_resolved(chat);
    if live.iter().any(|chat| chats::is_running(chat)) || live.iter().any(asks) {
        return Ok(not_yet);
    }
    let open: Vec<&Js> = live.iter().filter(|chat| !chats::is_resolved(chat)).copied().collect();
    if !live.is_empty() && open.is_empty() {
        return Ok(done);
    }
    if !open.is_empty() {
        let ids = Js::Arr(open.iter().map(|chat| chat.prop("id")).collect());
        if host.call("hasScheduledWork", vec![ids]).await?.truthy() {
            return Ok(not_yet);
        }
    }
    let idle = || {
        let updated = chats::or_zero(date_ms(&record.prop("updatedAt")));
        // A chat that started meanwhile answers null and keeps the sandbox.
        match chats::last_activity(args) {
            Js::Num(last) if now_ms(ctx) - updated.max(last) >= IDLE_RELEASE_MS => Js::str("idle"),
            _ => Js::Bool(false),
        }
    };
    let repos = record.prop("repos");
    let writable = || items(&repos).iter().filter(|repo| !repo.prop("readOnly").truthy());
    let pull_requests: Vec<Js> =
        writable().map(|repo| repo.prop("pullRequest")).filter(Js::truthy).collect();
    if pull_requests.is_empty() {
        return Ok(if live.is_empty() { not_yet } else { idle() });
    }
    if !pull_requests.iter().all(worktrees::settled) {
        return Ok(not_yet);
    }
    // A chat that ran after its pull requests settled has moved on to more
    // work (it may have opened some CoC does not know about): only the idle
    // rule applies.
    let settled_at = pull_requests.iter().map(|pr| chats::or_zero(date_ms(&pr.prop("stateAt"))));
    let settled_at = settled_at.fold(0.0, f64::max);
    if settled_at > 0.0 && open.iter().any(|chat| chats::last_event_ms(chat) > settled_at) {
        return Ok(idle());
    }
    for repo in writable() {
        // Work in any worktree that is neither pushed and merged nor covered
        // by a settled pull request may still become one.
        if worktrees::still_working(&record, repo, host).await {
            return Ok(not_yet);
        }
    }
    Ok(done)
}

async fn chats_of(record: &Js, host: &impl Host) -> ToolResult {
    host.call("chats", vec![record.prop("workspaceId")]).await
}

/// What closing the sandbox would cut short, for the dashboard's confirmation:
/// `{ running, waiting, repos }`.
pub async fn close_check(args: &Js, host: &impl Host) -> ToolResult {
    let record = args.prop("record");
    let status = record.prop("status");
    let (mut running, mut waiting, mut repos) = (vec![], vec![], vec![]);
    if is(&status, "ready") {
        let all = chats_of(&record, host).await?;
        for chat in items(&all).iter().filter(|chat| !chats::is_superseded(chat)) {
            let title = or(chat.prop("customTitle"), chat.prop("title"));
            let title = some(or(title, chat.prop("promptPreview")));
            let row = |last: (&str, Js)| {
                given(vec![("processId", chat.prop("id")), ("title", title.clone()), last])
            };
            let questions = chats::question_count(chat);
            if chats::is_running(chat) {
                running.push(row(("status", chat.prop("status"))));
            } else if questions > 0 && !chats::is_resolved(chat) {
                waiting.push(row(("questions", Js::Num(questions as f64))));
            }
        }
    }
    if is(&status, "ready") || is(&status, "parked") {
        repos = worktrees::at_risk(&record, host).await?;
    }
    Ok(Js::obj(vec![
        ("running", Js::Arr(running)),
        ("waiting", Js::Arr(waiting)),
        ("repos", Js::Arr(repos)),
    ]))
}

fn age(ms: f64) -> String {
    let round = |value: f64| (value + 0.5).floor();
    let minutes = round(ms / 60_000.0).max(0.0);
    let hours = round(minutes / 60.0);
    if minutes < 60.0 {
        format!("{minutes}m")
    } else if hours < 48.0 {
        format!("{hours}h")
    } else {
        format!("{}d", round(hours / 24.0))
    }
}

/// `message` (why a limit refused the `requested` repos) with the sandboxes
/// holding the full repo's slots and what each is doing, so the user can pick
/// one to close.
pub async fn explain_capacity(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let message = args.prop("message").js_string();
    let key = |url: &Js| {
        let Js::Str(url) = url else { return None };
        sandbox_repo_url::parse(url).ok().map(|parsed| key_of(&parsed))
    };
    // The server-wide cap names every sandbox; a per-repo cap only that repo's.
    let server_wide = message.starts_with("This server already has");
    let requested = args.prop("requested");
    let requested = if server_wide { &[] } else { items(&requested) };
    let keys: Vec<String> = requested.iter().filter_map(|repo| key(&repo.prop("url"))).collect();
    let holds = |record: &&Js| {
        let repos = record.prop("repos");
        let mut held = items(&repos).iter().filter_map(|repo| key(&repo.prop("url")));
        !is(&record.prop("status"), "parked")
            && (keys.is_empty() || held.any(|key| keys.contains(&key)))
    };
    let records = args.prop("records");
    let mut lines = Vec::new();
    for record in items(&records).iter().filter(holds) {
        let all = chats_of(record, host).await?;
        let live: Vec<&Js> =
            items(&all).iter().filter(|chat| !chats::is_superseded(chat)).collect();
        let state = if is(&record.prop("status"), "preparing") {
            "preparing".to_owned()
        } else if live.iter().any(|chat| chats::is_running(chat)) {
            "running".to_owned()
        } else if live.iter().any(|chat| chats::question_count(chat) > 0) {
            "waiting for an answer".to_owned()
        } else {
            let updated = chats::or_zero(date_ms(&record.prop("updatedAt")));
            let last = live.iter().map(|chat| chats::last_event_ms(chat)).fold(updated, f64::max);
            format!("idle {}", age(now_ms(ctx) - last))
        };
        let repos = record.prop("repos");
        let pull_requests = items(&repos).iter().map(|repo| repo.prop("pullRequest"));
        let pull_requests = pull_requests
            .filter(Js::truthy)
            .map(|pr| format!("PR #{} {}", pr.prop("id").js_string(), state_of(&pr).js_string()));
        let pull_requests: Vec<String> = pull_requests.collect();
        let pull_requests =
            if pull_requests.is_empty() { "no PR".into() } else { pull_requests.join(", ") };
        let (title, id) = (record.prop("title").js_string(), record.prop("id").js_string());
        lines.push(format!("- \"{title}\" ({id}): {state}, {pull_requests}"));
    }
    if lines.is_empty() {
        return Ok(Js::Str(message));
    }
    Ok(Js::Str(format!(
        "{message}. Sandboxes holding a slot:\n{}\nClose one that is done with its thread's \
         \"Resolve and close sandbox\" (or Admin > Sandboxes); its branch is kept.",
        lines.join("\n")
    )))
}

fn state_of(pull_request: &Js) -> Js {
    let state = pull_request.prop("state");
    if state.is_nullish() {
        Js::str("open")
    } else {
        state
    }
}

/// The sandbox's pull requests whose state changed since it was recorded, as
/// `{ name, pullRequest }`. Merged and closed ones are never read again, and
/// one that cannot be read is left for the next look.
pub async fn changed_pull_requests(args: &Js, host: &impl Host) -> ToolResult {
    let mut changed = Vec::new();
    for repo in items(&args.prop("record").prop("repos")) {
        let pull_request = repo.prop("pullRequest");
        if !pull_request.truthy() || worktrees::settled(&pull_request) {
            continue;
        }
        let state = host.call("pullRequestState", vec![pull_request.prop("url")]).await;
        let Ok(state) = state else { continue };
        if state == state_of(&pull_request) {
            continue;
        }
        let at = host.call("now", vec![]).await?;
        let pull_request = pull_request.spread(vec![("state", state), ("stateAt", at)]);
        changed.push(Js::obj(vec![("name", repo.prop("name")), ("pullRequest", pull_request)]));
    }
    Ok(Js::Arr(changed))
}

/// The record as it is now with `changed` pull requests, where a repo still
/// has the one that was read.
pub fn record_pull_requests(args: &Js) -> Js {
    let (record, changed) = (args.prop("record"), args.prop("changed"));
    let repos = record.prop("repos");
    let repos = items(&repos).iter().map(|repo| {
        let read = items(&changed).iter().find(|read| read.prop("name") == repo.prop("name"));
        let read = read.map_or(Js::Undef, |read| read.prop("pullRequest"));
        if read.truthy() && read.prop("url") == repo.prop("pullRequest").prop("url") {
            repo.spread(vec![("pullRequest", read)])
        } else {
            repo.clone()
        }
    });
    let repos = Js::Arr(repos.collect());
    record.spread(vec![("repos", repos)])
}

/// The rows of Admin > Sandboxes, newest activity first: who made each
/// sandbox, its repos, chats, pull requests and last activity. `sandboxes`
/// holds `{ record, chats, projectName?, serverLabel? }`.
pub fn overview(args: &Js) -> Js {
    let mut rows: Vec<Js> = items(&args.prop("sandboxes")).iter().map(overview_row).collect();
    let at = |row: &Js| date_ms(&row.prop("activityAt"));
    rows.sort_by(|a, b| at(b).partial_cmp(&at(a)).unwrap_or(Ordering::Equal));
    Js::Arr(rows)
}

fn overview_row(sandbox: &Js) -> Js {
    let record = sandbox.prop("record");
    let chats = chats::rows(sandbox);
    let mut activity = record.prop("updatedAt");
    for at in items(&chats).iter().map(|chat| chat.prop("activityAt")) {
        if date_ms(&at) > date_ms(&activity) {
            activity = at;
        }
    }
    let origin = record.prop("origin");
    let used_by = given(vec![
        ("local", Js::Bool(record.prop("local") == Js::Bool(true))),
        ("server", some(origin.prop("server"))),
        ("serverLabel", some(sandbox.prop("serverLabel"))),
        ("projectId", some(origin.prop("project"))),
        ("projectName", some(sandbox.prop("projectName"))),
    ]);
    let names = |key: &str| {
        Js::Arr(items(&record.prop(key)).iter().map(|repo| repo.prop("name")).collect())
    };
    let repos = record.prop("repos");
    let opened = items(&repos).iter().filter(|repo| repo.prop("pullRequest").truthy());
    let opened = opened.map(|repo| {
        let url = repo.prop("pullRequest").prop("url");
        Js::obj(vec![("name", repo.prop("name")), ("url", url)])
    });
    given(vec![
        ("id", record.prop("id")),
        ("title", record.prop("title")),
        ("status", record.prop("status")),
        ("branch", record.prop("branch")),
        ("repos", names("repos")),
        ("availableRepos", filled(names("available"))),
        ("usedBy", used_by),
        ("chats", chats),
        ("pullRequests", filled(Js::Arr(opened.collect()))),
        ("sizeBytes", record.prop("sizeBytes")),
        ("createdAt", record.prop("createdAt")),
        ("activityAt", activity),
        ("parkedAt", some(record.prop("parkedAt"))),
        ("error", some(record.prop("error"))),
        ("startup", some(record.prop("startup"))),
    ])
}

/// The first chat a create request asks for, without its uploads.
/// `autoCompact` is the request's settings once checked, or why they are refused.
pub fn first_chat(args: &Js) -> ToolResult {
    let request = args.prop("request");
    let content = request.prop("content");
    let content = trimmed(&content);
    if content.is_empty() {
        return Err(ToolError::new("firstChat.content is required"));
    }
    let auto_compact = args.prop("autoCompact");
    if let Js::Str(refused) = auto_compact {
        return Err(ToolError::new(refused));
    }
    let text = |key: &str| {
        let value = request.prop(key);
        some(Js::str(trimmed(&value)))
    };
    let ask = is(&request.prop("mode"), "ask");
    Ok(given(vec![
        ("content", Js::str(content)),
        ("mode", Js::str(if ask { "ask" } else { "autopilot" })),
        ("autoCompact", auto_compact),
        ("provider", text("provider")),
        ("model", text("model")),
        ("reasoningEffort", text("reasoningEffort")),
        ("effortTier", text("effortTier")),
        ("timeZone", text("timeZone")),
    ]))
}

/// The server and project a create request names as the sandbox's owner, and
/// the name that server goes by.
pub fn origin(args: &Js) -> ToolResult {
    let origin = args.prop("origin");
    let name = |key: &str| {
        let value = origin.prop(key);
        some(Js::Str(utf16_prefix(trimmed(&value), NAME_MAX)))
    };
    let server = name("server");
    if !server.truthy() {
        return Err(ToolError::new("origin.server is required when origin is given"));
    }
    let instructions = origin.prop("instructions");
    let instructions = when(
        !trimmed(&instructions).is_empty(),
        Js::Str(utf16_prefix(
            &instructions.js_string(),
            args.prop("maxInstructions").to_number() as usize,
        )),
    );
    Ok(given(vec![
        ("server", server),
        ("project", name("project")),
        ("instructions", instructions),
        ("label", name("label")),
    ]))
}
