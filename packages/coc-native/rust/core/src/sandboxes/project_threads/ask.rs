//! Asking a server for a thread's sandbox until it answers, and queuing the
//! thread's first message once. The decisions, and what is proved about them,
//! are in `coc_api_core::thread_start`.

use coc_api_core::thread_start::{after_ask, chat_step, may_ask, AfterAsk, Answer, ChatStep};

use super::advance::finish;
use super::links::{date_ms, now_iso, without};
use crate::llm_tools::{is, now_ms, ToolError};
use crate::ralph::json::Js;

/// How long ago the thread was stored, in ms.
fn age(link: &Js, ctx: &Js) -> u64 {
    (now_ms(ctx) - date_ms(&link.prop("createdAt"))) as u64
}

/// Whether the thread's server may be asked for its sandbox now.
pub fn may_ask_again(link: &Js, ctx: &Js) -> bool {
    may_ask(age(link, ctx))
}

fn ended(link: &Js, state: &str, error: Js, ctx: &Js) -> Result<Js, ToolError> {
    finish(link, vec![("state".into(), Js::str(state)), ("error".into(), error)], ctx)
}

/// The link after an ask nobody answered, or one that could not be made:
/// still waiting, or `uncertain` once that has gone on for too long.
pub fn unanswered(link: &Js, label: &str, error: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let why = if error.truthy() { format!(" ({})", error.js_string()) } else { String::new() };
    match after_ask(&Answer::Silent, age(link, ctx)) {
        AfterAsk::Uncertain => {
            let error = format!("{label} did not answer whether it started this thread{why}");
            ended(link, "uncertain", Js::Str(error), ctx)
        }
        _ if error.truthy() => {
            let error = format!("{label} has not answered yet, asking again{why}");
            Ok(link.spread(vec![("error", Js::Str(error))]))
        }
        _ => Ok(link.clone()),
    }
}

/// The link to store once its server was asked for the sandbox, for `{ link,
/// answer, sandbox?, error?, label }` with `answer` as `created`, `refused` or
/// `silent`.
pub fn asked(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (link, answer, error) = (args.prop("link"), args.prop("answer"), args.prop("error"));
    let answer = if is(&answer, "created") {
        Answer::Created
    } else if is(&answer, "refused") {
        Answer::Refused
    } else {
        Answer::Silent
    };
    match after_ask(&answer, age(&link, ctx)) {
        AfterAsk::Bind => {
            let sandbox = args.prop("sandbox");
            Ok(without(&link, &["ask", "error"]).spread(vec![
                ("sandboxId", sandbox.prop("id")),
                ("workspaceId", sandbox.prop("workspaceId")),
                ("branch", sandbox.prop("branch")),
                ("sandboxStatus", sandbox.prop("status")),
                ("updatedAt", now_iso(ctx)?),
                // Mostly the host making its sandbox record.
                ("recordMs", Js::Num(age(&link, ctx) as f64)),
            ]))
        }
        AfterAsk::Refuse => ended(&link, "failed", error, ctx),
        AfterAsk::AskAgain | AfterAsk::Uncertain => {
            unanswered(&link, &args.prop("label").js_string(), &error, ctx)
        }
    }
}

/// What to do about a first message for `{ recorded, found }`: `done`,
/// `record` one that was queued before a stop, or `queue` it.
pub fn first_chat_step(args: &Js) -> Js {
    let (recorded, found) = (args.prop("recorded").truthy(), args.prop("found").truthy());
    Js::str(match chat_step(recorded, found) {
        ChatStep::Done => "done",
        ChatStep::Record => "record",
        ChatStep::Queue => "queue",
    })
}
