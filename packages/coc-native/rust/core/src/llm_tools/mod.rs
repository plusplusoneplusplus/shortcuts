//! The LLM tools of coc's chat sessions (was coc's `server/llm-tools`).
//!
//! - `definitions` holds what the model reads: each tool's description and
//!   input schema (`definitions.json`), plus the few parts filled in per turn.
//! - [`run`] runs one tool call, or one of the internal operations other
//!   server code shares with a tool (dotted names such as `decisions.answer`).
//! - Everything a call reads or changes outside itself (stores, services)
//!   goes through [`Host`] operations, which coc still answers in TypeScript.
//!   The operation names and their positional arguments are listed where each
//!   tool calls them.
//!
//! A tool whose host operations are all synchronous can be polled to the end
//! in one go ([`run_ready`]), so its read-modify-write stays atomic on the
//! JavaScript thread.

mod artifacts;
pub mod ask_user;
mod browser;
pub mod browser_sites;
mod chat;
mod conversations;
mod cron;
mod decisions;
pub mod definitions;
mod diffs;
pub(crate) mod keyed_locks;
pub mod kusto;
mod linked_plans;
mod project;
mod project_repos;
mod projects;
mod pull_requests;
mod send;
mod system_one;
mod thread_moves;
pub(crate) mod threads;
mod web_search;

use std::future::Future;
use std::pin::{pin, Pin};
use std::task::{Context, Poll, Waker};

use crate::ralph::json::Js;

pub use cron::parse_duration;
pub use decisions::close_auth_refusals;

/// Why a call failed: the message, and which host error it was if the host
/// raised it, so the caller can rethrow the original.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ToolError {
    pub message: String,
    /// The error's class name when the host raised it.
    pub name: Option<String>,
    /// The host's handle on the original error.
    pub host_id: Option<f64>,
}

impl ToolError {
    pub fn new(message: impl Into<String>) -> Self {
        ToolError { message: message.into(), ..Default::default() }
    }

    /// The `{ error }` result most tools give the model instead of failing.
    fn into_result(self) -> Js {
        error_result(self.message)
    }
}

pub type ToolResult = Result<Js, ToolError>;
pub type HostFuture<'a> = Pin<Box<dyn Future<Output = ToolResult> + Send + 'a>>;

/// A host operation as the text a host in another place gets: `{ op, args }`.
pub fn host_request(op: &str, args: Vec<Js>) -> String {
    Js::obj(vec![("op", Js::str(op)), ("args", Js::Arr(args))]).stringify().unwrap_or_default()
}

/// What such a host answers: `{ ok? }` or `{ error: { message, name?, id? } }`.
pub fn host_answer(text: &str) -> ToolResult {
    let answer = Js::parse(text).ok_or_else(|| ToolError::new("the host answer is not JSON"))?;
    match answer.get("error") {
        Some(error) => Err(ToolError {
            message: error.prop("message").js_string(),
            name: error.get("name").map(Js::js_string),
            host_id: error.get("id").map(Js::to_number),
        }),
        None => Ok(answer.prop("ok")),
    }
}

/// The server around a tool call.
pub trait Host {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a>;
}

/// Run a tool with the model's `args`. `ctx` is what the server binds: the
/// ids the model may not choose and `nowMs`, the time of the call.
pub async fn run(tool: &str, args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    match tool {
        "ask_user" => ask_user::call(args, host).await,
        "react" => chat::react(args),
        "suggest_follow_ups" => Ok(chat::suggest_follow_ups(args)),
        "update_checklist" => chat::update_checklist(args),
        "resolve_comment" => chat::resolve_comment(args, host).await,
        "reply_page_comment" => chat::reply_page_comment(args, ctx, host).await,
        "pad_set" => chat::pad_set(args, host).await,
        "request_decision" => Ok(decisions::request(args, ctx, host).await),
        "close_decision" => Ok(decisions::close(args, ctx, host).await),
        "decisions.answer" => decisions::answer(args, ctx, host).await,
        "decisions.postAuthRefusal" => decisions::post_auth_refusal(args, ctx, host).await,
        "decisions.clearAuthRefusal" => decisions::clear_auth_refusal(ctx, host).await,
        "decisions.authRefusalReason" => Ok(decisions::auth_refusal_reason(args)),
        "cron" => cron::cron(args, ctx, host).await,
        "cron.parseDuration" => parse_duration(&args.prop("input")).map(Js::Num),
        "scheduleWakeup" => cron::schedule_wakeup(args, ctx, host).await,
        "list_remote_servers" => Ok(project::list_remote_servers(host).await),
        "update_remote_server" => Ok(project::update_remote_server(args, host).await),
        "manage_sandbox" => Ok(project::manage_sandbox(args, host).await),
        "add_sandbox_repo" => Ok(project::add_sandbox_repo(args, host).await),
        "update_project_instructions" => Ok(project::update_project_instructions(args, host).await),
        "set_thread_reminder" => project::set_thread_reminder(args, ctx, host).await,
        "set_thread_resolved" => project::set_thread_resolved(args, ctx, host).await,
        "search_conversations" => conversations::search(args, ctx, host).await,
        "conversations.stripMarks" => {
            Ok(Js::Str(conversations::strip_marks(&args.prop("text").js_string())))
        }
        "conversations.excerpt" => Ok(Js::Str(conversations::excerpt(
            &args.prop("text").js_string(),
            &args.prop("query").js_string(),
            args.prop("max").to_number() as usize,
        ))),
        "get_conversation" => conversations::get(args, ctx, host).await,
        "conversations.compact" => Ok(conversations::compact_transcript(args)),
        "list_workspaces" => Ok(conversations::list_workspaces(args, ctx, host).await),
        "list_projects" => Ok(projects::list(ctx, host).await),
        "project_threads" => Ok(threads::project_threads(args, ctx, host).await),
        "threads.list" => threads::list(ctx, host).await,
        "threads.isResolved" => Ok(Js::Bool(threads::is_resolved(args))),
        "threads.digest" => Ok(threads::digest(args)),
        "threads.digestDelta" => Ok(threads::digest_delta(args)),
        "threads.digestEntries" => Ok(threads::digest_entries(args)),
        "threads.isOwnTask" => Ok(Js::Bool(send::is_own_task(args, host).await)),
        "send_message" => send::send_message(args, ctx, host).await,
        "send_to_conversation" => send::send_to_conversation(args, ctx, host).await,
        "cancel_thread" => send::cancel_thread(args, ctx, host).await,
        "chats.taskSpec" => Ok(send::task_spec(args)),
        "write_artifact" => artifacts::write(args, host).await,
        "read_artifact" => artifacts::read(args, host).await,
        "reply_artifact_comment" => artifacts::reply_comment(args, ctx, host).await,
        "save_artifact_file" => artifacts::save_file(args, host).await,
        "read_canvas" => artifacts::read_canvas(args, ctx, host).await,
        "execute_kusto_query" => kusto::execute(args, "query", "kusto.query", host).await,
        "execute_kusto_command" => kusto::execute(args, "command", "kusto.command", host).await,
        "kusto_query" => kusto::query_canvas(args, host).await,
        "tavily_web_search" => web_search::search(args, ctx, host).await,
        "add_diff_comment" => Ok(diffs::add_comment(args, ctx, host).await),
        "diffs.file" => diffs::file_diff(args, ctx, host).await,
        "diffs.parse" => Ok(diffs::parsed(args)),
        "diffs.locate" => diffs::located(args),
        "diffs.text" => Ok(diffs::text_of(args)),
        "browser" => Ok(browser::browser(args, ctx, host).await),
        "browser.enqueue" => Ok(Js::Num(browser::enqueue(ctx))),
        "browser.forget" => Ok(browser::forget(ctx)),
        "browser.snapshot" => Ok(browser::format_snapshot(args)),
        "browser.delta" => Ok(browser::format_delta(args)),
        "browserSites.list" => Ok(browser_sites::list(args)),
        "browserSites.replace" => browser_sites::replace(args),
        "browserSites.add" => browser_sites::add(args),
        "system_one" => system_one::system_one(args, ctx, host).await,
        "create_pull_request" => pull_requests::create(args, ctx, host).await,
        // `pullRequests.query(args)`: the answer as JSON text.
        "query_pull_request" => host.call("pullRequests.query", vec![args.clone()]).await,
        "pullRequests.watchNote" => Ok(Js::Str(pull_requests::watch_note(
            &args.prop("scope"),
            args.prop("autoMerge").truthy(),
        ))),
        "propose_linked_pull_requests" => Ok(linked_plans::propose(args, ctx, host).await),
        "move_thread" => Ok(thread_moves::move_thread(args, ctx, host).await),
        "add_project_repo" => Ok(project_repos::add(args, ctx, host).await),
        "systemOne.resolve" => Ok(system_one::resolve(args, ctx, host).await),
        _ => ask_user::run(tool, args, ctx),
    }
}

/// [`run`] for a host that answers every operation at once. `None` when the
/// call had to wait (for an asynchronous operation or for another call).
pub fn run_ready(tool: &str, args: &Js, ctx: &Js, host: &impl Host) -> Option<ToolResult> {
    let call = pin!(run(tool, args, ctx, host));
    match call.poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => Some(result),
        Poll::Pending => None,
    }
}

/// Tells the pages of a change that is already stored (`canvas.updated`,
/// `pad.updated`, ...). Its failure is logged, never the call's: the agent
/// would do the work twice.
async fn notify(host: &impl Host, op: &str, args: Vec<Js>) {
    if let Err(err) = host.call(op, args).await {
        eprintln!("[coc-server] {op} failed after its change was saved: {}", err.message);
    }
}

fn error_result(message: impl Into<String>) -> Js {
    Js::obj(vec![("error", Js::str(message))])
}

/// `{ success: false, error }`, how the tools that report `success` fail.
fn failure(message: impl Into<String>) -> Js {
    Js::obj(vec![("success", Js::Bool(false)), ("error", Js::str(message))])
}

/// An array's items, none for anything else.
pub(crate) fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

pub(crate) fn is(value: &Js, text: &str) -> bool {
    matches!(value, Js::Str(s) if s == text)
}

/// Whether the server can do `what` in this chat (`ctx.can`).
fn can(ctx: &Js, what: &str) -> bool {
    ctx.prop("can").prop(what).truthy()
}

/// The first of `values` that is neither undefined nor null.
fn first_set(values: Vec<Js>) -> Js {
    values.into_iter().find(|v| !v.is_nullish()).unwrap_or(Js::Undef)
}

/// `a || b`.
pub(crate) fn or(a: Js, b: Js) -> Js {
    if a.truthy() {
        a
    } else {
        b
    }
}

/// `value` when it is truthy; undefined, which results leave out, otherwise.
pub(crate) fn some(value: Js) -> Js {
    or(value, Js::Undef)
}

/// `value` when `condition` holds, else undefined.
pub(crate) fn when(condition: bool, value: Js) -> Js {
    if condition {
        value
    } else {
        Js::Undef
    }
}

/// A string field trimmed, `""` for anything else.
pub(crate) fn trimmed(value: &Js) -> &str {
    match value {
        Js::Str(text) => crate::schedules::js_trim(text),
        _ => "",
    }
}

pub(crate) fn now_ms(ctx: &Js) -> f64 {
    ctx.get("nowMs").map_or(f64::NAN, Js::to_number)
}

pub(crate) fn iso(ms: f64) -> Result<String, ToolError> {
    crate::schedules::iso_from_ms(ms).map_err(ToolError::new)
}

/// `<prefix>` and the first `length` hex digits of a random UUID.
fn random_id(prefix: &str, length: usize) -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("{prefix}{}", &hex[..length])
}
