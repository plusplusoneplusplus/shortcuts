//! Hands a project thread's finished run back to the chat that started it
//! (usually the project's orchestrator), so that chat can tell the user.
//!
//! - A completed or failed run goes into the parent chat as a message carrying
//!   fixed instructions and the result JSON, which the dashboard shows as a
//!   "Result from ‹thread›" row.
//! - With batching on, a result joins the parent's running turn when that turn
//!   is itself about thread results. Otherwise it is held and posted with the
//!   other held results as ONE message, so the chat writes one reply: at once
//!   for a failed run or a thread waiting on the user's answer, or when no
//!   other thread of that chat is running, else after a quiet window, never
//!   later than the max wait, and never while the chat answers the user or the
//!   user wrote in the last minute.
//! - While the parent waits for its provider's usage limit to end, every
//!   result is held (a turn now would fail at once). They post together once
//!   the wait ends, into the turn that ended it. Held results live only in
//!   memory: after a restart the report pass offers them again.
//! - A pull request opening, merging or closing goes in the same way (outcome
//!   `running`). A finished run's own result replaces a held event of the same
//!   thread, and pull requests the chat already heard about are marked `known`.
//! - A thread waiting out a usage limit, a cancelled run, or a parent the user
//!   stopped gets a display-only notice: it never wakes or resumes the parent.
//! - The receipt is a hash of the exact parent, thread and run, so a retry
//!   after a crash or restart finds the earlier delivery instead of adding one.
//! - Links are built here from the thread's owning server identity; nothing in
//!   the thread's output decides where the result goes.
//!
//! Host operations of the [`Reporter`]:
//! - `parent(projectId, processId)`: the chat as `{ id, status, archived,
//!   workspaceId, waitsForLimit, userTurns, pendingMessages }`, or undefined;
//! - `activeTask(processId)`: its running or queued task, if any;
//! - `deliver(projectId, processId, receipt, content, steer)` and
//!   `notice(projectId, processId, receipt, content)`: `{ state, reason? }`,
//!   where `rejected` and `stopped` mean the chat did not take it.

use std::collections::HashSet;
use std::sync::LazyLock;

use parking_lot::Mutex;
use regress::Regex;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::chats::usage_limit_wait;
use crate::devtunnel::js::{regex, utf16_len, utf16_prefix};
use crate::llm_tools::{is, items, when, Host, ToolError, ToolResult};
use crate::ralph::json::Js;
use crate::ralph::text::js_trim_end;
use crate::repo_groups::values::date_parse;
use crate::schedules::js_trim;
use crate::shared_reference::{build_canvas, chat_link_units, constants, is_receipt};

/// A result stays in the parent chat's context for good, so the summary is
/// capped; the rest stays in the thread, which the result links to.
const SUMMARY_MAX: usize = 4_000;
const SUMMARY_CUT: &str = "\n…[cut: the rest of this report is in the thread]";
const REASON_MAX: usize = 2_000;
const NOTICE_SUMMARY_MAX: usize = 1_000;
const LINKS_MAX: usize = 20;

fn constant(name: &str) -> &'static str {
    constants()[name].as_str().unwrap_or_default()
}

/// What every receipt starts with.
pub fn receipt_prefix() -> &'static str {
    constant("THREAD_RESULT_RECEIPT_PREFIX")
}

/// The `parent` of the [`Reporter`]'s host: a stored chat without its turns,
/// and its user turns.
pub fn parent(chat: &Js, user_turns: Vec<Js>) -> Js {
    let messages = chat.prop("pendingMessages");
    let waiting = items(&messages).iter().map(|message| {
        Js::obj(vec![
            ("relayRequestId", message.prop("relayRequestId")),
            ("content", message.prop("content")),
        ])
    });
    Js::obj(vec![
        ("id", chat.prop("id")),
        ("status", chat.prop("status")),
        ("archived", chat.prop("archived")),
        ("workspaceId", chat.prop("metadata").prop("workspaceId")),
        ("waitsForLimit", Js::Bool(usage_limit_wait(chat).0.truthy())),
        ("userTurns", Js::Arr(user_turns)),
        ("pendingMessages", Js::Arr(waiting.collect())),
    ])
}

/// The receipts of the results that wait in a [`parent`].
pub fn waiting(parent: &Js) -> Vec<String> {
    let messages = parent.prop("pendingMessages");
    let receipts = items(&messages).iter().map(|message| message.prop("relayRequestId"));
    receipts.map(|id| id.js_string()).filter(|id| id.starts_with(receipt_prefix())).collect()
}

fn hash_receipt(identity: &Js) -> String {
    let digest = Sha256::digest(identity.stringify().unwrap_or_default());
    format!("{}{digest:x}", receipt_prefix())
}

/// The run's receipt: the same run always has the same one.
pub fn receipt(report: &Js) -> String {
    let link = report.prop("link");
    let process = link.prop("processId");
    hash_receipt(&Js::Arr(vec![
        report.prop("projectId"),
        report.prop("parentProcessId"),
        link.prop("id"),
        link.prop("serverId"),
        link.prop("sandboxId"),
        link.prop("workspaceId"),
        if process.is_nullish() { Js::Null } else { process },
        report.prop("key"),
    ]))
}

/// The receipt of several results posted together: stable for the same set.
pub fn batch_receipt(receipts: &Js) -> String {
    let mut receipts: Vec<String> = items(receipts).iter().map(Js::js_string).collect();
    receipts.sort();
    hash_receipt(&Js::Arr(receipts.into_iter().map(Js::Str).collect()))
}

/// The thread's chat link, when its owning server identity is known.
fn thread_link(report: &Js) -> Option<String> {
    let link = report.prop("link");
    let parts = [report.prop("serverIdentity"), link.prop("workspaceId"), link.prop("processId")];
    if !parts[0].truthy() || !parts[2].truthy() {
        return None;
    }
    let [server, workspace, process] =
        parts.map(|part| part.js_string().encode_utf16().collect::<Vec<u16>>());
    let link = chat_link_units(&server, &workspace, &process, None).ok()?;
    String::from_utf16(&link).ok()
}

/// `summary` with each bare `canvas://` or `artifact://` marker owned by the
/// thread, and those links.
fn own_canvases(report: &Js, summary: &str) -> (String, Vec<String>) {
    static MARKER: LazyLock<Regex> = LazyLock::new(|| {
        regex(
            r#"\b(canvas|artifact):\/\/([a-z0-9][a-z0-9-]{0,127})(?=$|[\s<>"'`*\[\](),.!;:])"#,
            "i",
        )
    });
    let (server, link) = (report.prop("serverIdentity"), report.prop("link"));
    if !server.truthy() || !link.prop("processId").truthy() {
        return (summary.to_owned(), vec![]);
    }
    let (mut text, mut links, mut end) = (String::new(), Vec::new(), 0);
    for hit in MARKER.find_iter(summary) {
        let group = |index| hit.group(index).map_or("", |range| &summary[range]);
        let href = build_canvas(&json!({
            "canvasId": group(2),
            "artifact": group(1).eq_ignore_ascii_case("artifact"),
            "owner": {
                "serverIdentity": server.js_string(),
                "workspaceId": link.prop("workspaceId").js_string(),
                "processId": link.prop("processId").js_string(),
            },
        }));
        // Without an owner a link can name, the marker stays as written.
        let Ok(href) = href else { continue };
        text.push_str(&summary[end..hit.start()]);
        text.push_str(&href);
        links.push(href);
        end = hit.end();
    }
    text.push_str(&summary[end..]);
    (text, links)
}

/// Whether the parent chat was already told about `pr` in its state.
fn is_known(pr: &Js, known: &Js) -> bool {
    let state = |pr: &Js| {
        let state = pr.prop("state");
        if state.is_nullish() {
            Js::str("open")
        } else {
            state
        }
    };
    items(known)
        .iter()
        .any(|item| item.prop("url").strict_eq(&pr.prop("url")) && state(item) == state(pr))
}

/// What the parent chat reads about the run.
pub fn result(report: &Js) -> Js {
    let link = report.prop("link");
    let mut summary = report.prop("summary").js_string();
    if utf16_len(&summary) > SUMMARY_MAX {
        let kept = utf16_prefix(&summary, SUMMARY_MAX);
        summary = format!("{}{SUMMARY_CUT}", js_trim_end(&kept));
    }
    let (summary, canvases) = own_canvases(report, &summary);
    let set = |value: Js| when(value.truthy(), value);
    let reason = report.prop("reason");
    let initial = report.prop("initial");
    let pull_requests = link.prop("pullRequests");
    let known = report.prop("knownPullRequests");
    let listed = items(&pull_requests).iter().map(|pr| {
        Js::obj(vec![
            ("name", pr.prop("name")),
            ("url", pr.prop("url")),
            ("state", set(pr.prop("state"))),
            ("known", when(is_known(pr, &known), Js::Bool(true))),
        ])
    });
    let listed: Vec<Js> = listed.collect();
    let mut links: Vec<Js> = thread_link(report).map(Js::Str).into_iter().collect();
    links.extend(items(&pull_requests).iter().map(|pr| pr.prop("url")));
    let mut seen = HashSet::new();
    links.extend(canvases.into_iter().filter(|link| seen.insert(link.clone())).map(Js::Str));
    links.truncate(LINKS_MAX);
    Js::obj(vec![
        ("title", link.prop("title")),
        ("initial", if initial.is_nullish() { Js::Bool(true) } else { initial }),
        ("outcome", report.prop("outcome")),
        ("summary", Js::Str(summary)),
        ("reason", when(reason.truthy(), Js::Str(utf16_prefix(&reason.js_string(), REASON_MAX)))),
        ("askBatchId", set(report.prop("askBatchId"))),
        (
            "thread",
            Js::obj(vec![
                ("serverIdentity", set(report.prop("serverIdentity"))),
                ("workspaceId", link.prop("workspaceId")),
                ("processId", set(link.prop("processId"))),
                ("threadId", link.prop("id")),
                ("server", set(link.prop("serverLabel"))),
            ]),
        ),
        ("branch", set(link.prop("branch"))),
        ("pullRequests", when(!listed.is_empty(), Js::Arr(listed))),
        ("links", Js::Arr(links)),
    ])
}

/// The parent chat's turn: fixed instructions, then the result JSON.
pub fn content(result: &Js) -> String {
    message("THREAD_RESULT_INSTRUCTIONS", result)
}

fn message(instructions: &str, payload: &Js) -> String {
    format!(
        "{}\n\n{}\n{}",
        constant(instructions),
        constant("THREAD_RESULT_PREFIX"),
        payload.stringify().unwrap_or_default()
    )
}

fn outcome_words(result: &Js) -> &'static str {
    match result.prop("outcome").js_string().as_str() {
        "completed" => "finished",
        "failed" => "failed",
        "cancelled" => "was cancelled",
        "waiting" => "is waiting for your answer",
        "running" => "has a pull request update",
        _ => "undefined",
    }
}

/// One message for several results (`[{ receipt, result }]`): the plural
/// rules, then one JSON object listing them.
pub fn batch_content(held: &Js) -> String {
    let results: Vec<(Js, Js)> =
        items(held).iter().map(|item| (item.prop("receipt"), item.prop("result"))).collect();
    let titles: Vec<String> =
        results.iter().map(|(_, result)| result.prop("title").js_string()).collect();
    let title = match titles.split_last() {
        Some((last, rest)) if titles.len() > 2 => format!("{} and {last}", rest.join(", ")),
        _ => titles.join(" and "),
    };
    let summary: Vec<String> = results
        .iter()
        .zip(&titles)
        .map(|((_, result), title)| format!("{title}: {}", outcome_words(result)))
        .collect();
    let results =
        results.into_iter().map(|(receipt, result)| result.spread(vec![("receipt", receipt)]));
    let batch = Js::obj(vec![
        ("title", Js::Str(title)),
        ("summary", Js::Str(summary.join("\n"))),
        ("results", Js::Arr(results.collect())),
    ]);
    message("THREAD_RESULTS_INSTRUCTIONS", &batch)
}

fn quoted(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "undefined".into())
}

/// `[Open the thread](…)` for the result's in-app link, if it has one.
fn open_link(result: &Js) -> Option<String> {
    let links = result.prop("links");
    let link = items(&links).iter().map(Js::js_string).find(|link| link.starts_with('#'))?;
    Some(format!("[Open the thread]({link})"))
}

/// Display-only text for a cancelled run or a stopped parent.
pub fn notice(result: &Js) -> String {
    let mut lines =
        vec![format!("Thread {} {}.", quoted(&result.prop("title")), outcome_words(result))];
    if !is(&result.prop("outcome"), "cancelled") {
        let reason = result.prop("reason");
        let text = if reason.is_nullish() { result.prop("summary") } else { reason }.js_string();
        let text = js_trim(&text);
        if utf16_len(text) > NOTICE_SUMMARY_MAX {
            lines.push(format!("{}…", utf16_prefix(text, NOTICE_SUMMARY_MAX)));
        } else if !text.is_empty() {
            lines.push(text.to_owned());
        }
    }
    let pull_requests = result.prop("pullRequests");
    lines.extend(items(&pull_requests).iter().map(|pr| {
        format!("Pull request ({}): {}", pr.prop("name").js_string(), pr.prop("url").js_string())
    }));
    lines.extend(open_link(result));
    lines.join("\n\n")
}

/// `value` in UTC as `2026-12-21T09:07:00Z`.
fn instant(value: &str) -> String {
    let ms = date_parse(value);
    match jiff::Timestamp::from_millisecond(ms as i64) {
        Ok(time) if !ms.is_nan() => time.strftime("%Y-%m-%dT%H:%M:%SZ").to_string(),
        _ => "Invalid Date".into(),
    }
}

/// Notice that the thread waits out its provider's usage limit. Apps find the
/// time by the words before it and show it in the user's time zone (coc-shared's
/// `localLimitTimes`, and the same in the phone apps).
fn limit_notice(result: &Js, retry: &Js) -> String {
    let provider = retry.prop("provider");
    let provider = match provider.js_string().as_str() {
        _ if !provider.truthy() => String::new(),
        "codex" => "Codex ".into(),
        "claude" => "Claude ".into(),
        "copilot" => "Copilot ".into(),
        other => format!("{other} "),
    };
    let text = format!(
        "Thread {} hit its {provider}usage limit and retries at {}.",
        quoted(&result.prop("title")),
        instant(&retry.prop("firesAt").js_string())
    );
    std::iter::once(text).chain(open_link(result)).collect::<Vec<_>>().join("\n\n")
}

/// Whether the task's turn is itself about thread results.
fn is_result_task(task: &Js) -> bool {
    let request = task.prop("relayRequestId");
    let request = if request.is_nullish() { String::new() } else { request.js_string() };
    is_receipt(&request.encode_utf16().collect::<Vec<u16>>())
}

/// The user typed in the chat within `quiet_ms` (relayed and server turns don't count).
fn user_active(parent: &Js, now: f64, quiet_ms: f64) -> bool {
    let turns = parent.prop("userTurns");
    let typed =
        |turn: &&Js| !turn.prop("turnSource").truthy() && !turn.prop("relayRequestId").truthy();
    items(&turns)
        .iter()
        .rev()
        .find(typed)
        .is_some_and(|turn| now - turn.prop("at").to_number() < quiet_ms)
}

/// A result's receipt is already in the chat (alone, steered, queued or in a batch).
fn already_delivered(parent: &Js, receipt: &str) -> bool {
    let seen = |message: &Js| {
        is(&message.prop("relayRequestId"), receipt)
            || matches!(message.get("content"), Some(Js::Str(text)) if text.contains(receipt))
    };
    ["userTurns", "pendingMessages"].iter().any(|key| items(&parent.prop(key)).iter().any(seen))
}

/// `chat.threadResultBatching`, in milliseconds.
struct Batching {
    enabled: bool,
    /// Post once no new result arrived for this long, while other threads run.
    window: f64,
    /// Post at the latest this long after the first held result.
    max_wait: f64,
    /// Hold while the user wrote in the chat this recently.
    quiet: f64,
}

impl Batching {
    fn from_js(settings: &Js) -> Batching {
        Batching {
            enabled: settings.prop("enabled").truthy(),
            window: settings.prop("windowMs").to_number(),
            max_wait: settings.prop("maxWaitMs").to_number(),
            quiet: settings.prop("quietMs").to_number(),
        }
    }
}

struct Held {
    receipt: String,
    result: Js,
}

struct Batch {
    project: String,
    parent: String,
    items: Vec<Held>,
    first_at: f64,
    last_at: f64,
    /// Some result arrived while the parent waited for a usage limit.
    for_limit: bool,
}

impl Batch {
    /// A newer pull request event, or the run's own result, lists the thread's
    /// pull requests itself: the held events would only repeat them.
    fn drop_events_of(&mut self, thread: &Js) {
        self.items.retain(|item| {
            !is(&item.result.prop("outcome"), "running")
                || !item.result.prop("thread").prop("threadId").strict_eq(thread)
        });
    }
}

#[derive(Default)]
struct State {
    held: Vec<Batch>,
    /// Receipts posted inside a batch, until their next report marks them reported.
    posted: HashSet<String>,
}

impl State {
    fn index(&self, project: &str, parent: &str) -> Option<usize> {
        self.held.iter().position(|batch| batch.project == project && batch.parent == parent)
    }
}

/// How the chat took a message.
enum Taken {
    Delivered,
    /// It is busy; the notice waits.
    Busy,
    Rejected(String),
    /// The user stopped the chat.
    Stopped(String),
}

fn taken(answer: Js) -> Taken {
    let reason = answer.prop("reason");
    let reason = if reason.is_nullish() { String::new() } else { reason.js_string() };
    match answer.prop("state").js_string().as_str() {
        "delivered" => Taken::Delivered,
        "rejected" => Taken::Rejected(reason),
        "stopped" => Taken::Stopped(reason),
        _ => Taken::Busy,
    }
}

fn outcome(state: &str, reason: Option<&str>) -> Js {
    Js::obj(vec![("state", Js::str(state)), ("reason", Js::opt_str(reason))])
}

fn reported() -> Js {
    outcome("reported", None)
}

/// Hands finished runs to the chats that started their threads, and holds the
/// ones that are to be posted together.
#[derive(Default)]
pub struct Reporter(Mutex<State>);

impl Reporter {
    /// One finished run: `{ state: reported | wait | failed, reason? }`.
    /// `ctx` holds `nowMs` and the live `batching` settings, if any.
    pub async fn report(&self, report: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
        let (project, parent_id) = (report.prop("projectId"), report.prop("parentProcessId"));
        let parent = host.call("parent", vec![project.clone(), parent_id.clone()]).await?;
        // The parent must still be the same chat in the same project: results never cross projects.
        if !parent.truthy()
            || !parent.prop("id").strict_eq(&parent_id)
            || parent.prop("archived").truthy()
            || !parent.prop("workspaceId").strict_eq(&project)
        {
            let reason = "The chat that started this thread is gone or archived.";
            return Ok(outcome("failed", Some(reason)));
        }
        let (result, receipt) = (result(report), receipt(report));
        let retry = report.prop("usageLimitRetry");
        let taken = if retry.truthy() || is(&report.prop("outcome"), "cancelled") {
            self.notify(report, &result, &receipt, host).await?
        } else {
            let settings = Batching::from_js(&ctx.prop("batching"));
            let posted = self.0.lock().posted.remove(&receipt);
            if posted || (settings.enabled && already_delivered(&parent, &receipt)) {
                return Ok(reported());
            }
            let status = parent.prop("status");
            if is(&status, "cancelled") || is(&status, "cancelling") {
                // A stopped parent is never resumed by a result: show it instead.
                Taken::Stopped(String::new())
            } else {
                let task = host.call("activeTask", vec![parent_id.clone()]).await?;
                let waiting = parent.prop("waitsForLimit").truthy();
                if waiting || (settings.enabled && !is_result_task(&task)) {
                    let now = ctx.prop("nowMs").to_number();
                    self.hold(report, result, receipt, waiting, now);
                    let reason = "Held to post with other thread results.";
                    return Ok(outcome("wait", Some(reason)));
                }
                self.drop_held_events(report);
                // Already replying about thread results: this one joins that reply.
                let message = content(&result);
                deliver(&project, &parent_id, &receipt, message, settings.enabled, host).await?
            }
        };
        let taken = match taken {
            Taken::Stopped(_) => match self.notify(report, &result, &receipt, host).await? {
                Taken::Rejected(why) | Taken::Stopped(why) => return Err(ToolError::new(why)),
                taken => taken,
            },
            taken => taken,
        };
        Ok(match taken {
            Taken::Rejected(why) => outcome("failed", Some(&why)),
            Taken::Busy => {
                outcome("wait", Some("The chat is busy; the notice waits until it is idle."))
            }
            _ => reported(),
        })
    }

    async fn notify(
        &self,
        report: &Js,
        result: &Js,
        receipt: &str,
        host: &impl Host,
    ) -> Result<Taken, ToolError> {
        let retry = report.prop("usageLimitRetry");
        let text = if retry.truthy() { limit_notice(result, &retry) } else { notice(result) };
        let args = vec![
            report.prop("projectId"),
            report.prop("parentProcessId"),
            Js::Str(format!("{receipt}-notice")),
            Js::Str(text),
        ];
        host.call("notice", args).await.map(taken)
    }

    fn drop_held_events(&self, report: &Js) {
        let (project, parent) =
            (report.prop("projectId").js_string(), report.prop("parentProcessId").js_string());
        let mut state = self.0.lock();
        if let Some(index) = state.index(&project, &parent) {
            state.held[index].drop_events_of(&report.prop("link").prop("id"));
            if state.held[index].items.is_empty() {
                state.held.remove(index);
            }
        }
    }

    fn hold(&self, report: &Js, result: Js, receipt: String, for_limit: bool, now: f64) {
        let (project, parent) =
            (report.prop("projectId").js_string(), report.prop("parentProcessId").js_string());
        let mut state = self.0.lock();
        let index = state.index(&project, &parent).unwrap_or_else(|| {
            state.held.push(Batch {
                project,
                parent,
                items: vec![],
                first_at: now,
                last_at: now,
                for_limit: false,
            });
            state.held.len() - 1
        });
        let batch = &mut state.held[index];
        if !batch.items.iter().any(|item| item.receipt == receipt) {
            batch.drop_events_of(&report.prop("link").prop("id"));
            batch.items.push(Held { receipt, result });
            batch.last_at = now;
        }
        batch.for_limit |= for_limit;
    }

    /// After a report pass: posts the batches that are ready. `ctx.running`
    /// lists the parents, as `[projectId, processId]`, that still have a
    /// thread running.
    pub async fn end_pass(&self, ctx: &Js, host: &impl Host) -> Result<(), ToolError> {
        let running = ctx.prop("running");
        let settings = Batching::from_js(&ctx.prop("batching"));
        let now = ctx.prop("nowMs").to_number();
        let parents: Vec<(String, String)> = {
            let state = self.0.lock();
            state.held.iter().map(|batch| (batch.project.clone(), batch.parent.clone())).collect()
        };
        for (project, parent) in parents {
            let key = Js::Arr(vec![Js::str(&project), Js::str(&parent)]);
            let running = items(&running).contains(&key);
            if self.ready(&project, &parent, running, &settings, now, host).await? {
                self.flush(&project, &parent, host).await?;
            }
        }
        Ok(())
    }

    async fn ready(
        &self,
        project: &str,
        parent_id: &str,
        others_running: bool,
        settings: &Batching,
        now: f64,
        host: &impl Host,
    ) -> Result<bool, ToolError> {
        let parent = host.call("parent", vec![Js::str(project), Js::str(parent_id)]).await?;
        if !parent.truthy() {
            return Ok(true); // Delivery reports the problem.
        }
        if parent.prop("waitsForLimit").truthy() {
            return Ok(false);
        }
        let last_at = {
            let state = self.0.lock();
            let Some(index) = state.index(project, parent_id) else { return Ok(false) };
            let batch = &state.held[index];
            // Needs the user: never held behind other threads.
            let urgent = |item: &Held| {
                let outcome = item.result.prop("outcome");
                is(&outcome, "failed") || is(&outcome, "waiting")
            };
            if batch.for_limit
                || !settings.enabled
                || batch.items.iter().any(urgent)
                || now - batch.first_at >= settings.max_wait
            {
                return Ok(true);
            }
            batch.last_at
        };
        let task = host.call("activeTask", vec![Js::str(parent_id)]).await?;
        if task.truthy() && !is_result_task(&task) {
            return Ok(false); // Answering the user: don't interrupt.
        }
        if user_active(&parent, now, settings.quiet) {
            return Ok(false);
        }
        Ok(!others_running || now - last_at >= settings.window)
    }

    async fn flush(&self, project: &str, parent: &str, host: &impl Host) -> Result<(), ToolError> {
        let batch = {
            let mut state = self.0.lock();
            let Some(index) = state.index(project, parent) else { return Ok(()) };
            state.held.remove(index)
        };
        let task = host.call("activeTask", vec![Js::str(parent)]).await?;
        // After a usage-limit wait the results join the turn that ended it.
        let steer = is_result_task(&task) || (batch.for_limit && task.truthy());
        let receipts: Vec<Js> = batch.items.iter().map(|item| Js::str(&item.receipt)).collect();
        let (receipt, message) = match &batch.items[..] {
            [] => return Ok(()),
            [item] => (item.receipt.clone(), content(&item.result)),
            held => {
                let held = held.iter().map(|item| {
                    Js::obj(vec![
                        ("receipt", Js::str(&item.receipt)),
                        ("result", item.result.clone()),
                    ])
                });
                let content = batch_content(&Js::Arr(held.collect()));
                (batch_receipt(&Js::Arr(receipts)), content)
            }
        };
        let (project, parent) = (Js::str(project), Js::str(parent));
        match deliver(&project, &parent, &receipt, message, steer, host).await? {
            // Not posted: the next report pass offers these runs again.
            Taken::Rejected(_) | Taken::Stopped(_) => {}
            _ => {
                let receipts = batch.items.into_iter().map(|item| item.receipt);
                self.0.lock().posted.extend(receipts);
            }
        }
        Ok(())
    }
}

async fn deliver(
    project: &Js,
    parent: &Js,
    receipt: &str,
    content: String,
    steer: bool,
    host: &impl Host,
) -> Result<Taken, ToolError> {
    let args =
        vec![project.clone(), parent.clone(), Js::str(receipt), Js::Str(content), Js::Bool(steer)];
    host.call("deliver", args).await.map(taken)
}
