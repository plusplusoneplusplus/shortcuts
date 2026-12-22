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

mod ask_user;
mod chat;
mod conversations;
mod cron;
mod decisions;
pub mod definitions;
mod project;

use std::future::Future;
use std::pin::{pin, Pin};
use std::task::{Context, Poll, Waker};

use crate::ralph::json::Js;

pub use cron::parse_duration;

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

/// The server around a tool call.
pub trait Host {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a>;
}

/// Run a tool with the model's `args`. `ctx` is what the server binds: the
/// ids the model may not choose and `nowMs`, the time of the call.
pub async fn run(tool: &str, args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    match tool {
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
        "set_thread_resolved" => project::set_thread_resolved(args, host).await,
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

fn error_result(message: impl Into<String>) -> Js {
    Js::obj(vec![("error", Js::str(message))])
}

/// A string field trimmed, `""` for anything else.
fn trimmed(value: &Js) -> &str {
    match value {
        Js::Str(text) => crate::schedules::js_trim(text),
        _ => "",
    }
}

fn now_ms(ctx: &Js) -> f64 {
    ctx.get("nowMs").map_or(f64::NAN, Js::to_number)
}

fn iso(ms: f64) -> Result<String, ToolError> {
    crate::schedules::iso_from_ms(ms).map_err(ToolError::new)
}

/// `<prefix>` and the first `length` hex digits of a random UUID.
fn random_id(prefix: &str, length: usize) -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("{prefix}{}", &hex[..length])
}
