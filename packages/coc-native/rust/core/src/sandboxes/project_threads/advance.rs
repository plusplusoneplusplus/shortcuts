//! Moving a preparing thread forward: from its sandbox being made to its
//! first message being queued.

use super::ask;
use super::links::{date_ms, now_iso, without};
use crate::llm_tools::{is, now_ms, ToolError};
use crate::ralph::json::Js;

/// A sandbox still preparing after this long is marked failed.
const PREPARE_DEADLINE_MS: f64 = 60.0 * 60.0 * 1000.0;

/// `link` with its request and first message dropped and `update` applied.
pub fn finish(link: &Js, update: Vec<(String, Js)>, ctx: &Js) -> Result<Js, ToolError> {
    let update = update.iter().map(|(key, value)| (key.as_str(), value.clone())).collect();
    Ok(without(link, &["pending", "ask"]).spread(update).spread(vec![("updatedAt", now_iso(ctx)?)]))
}

fn step(name: &str) -> Js {
    Js::obj(vec![("do", Js::str(name))])
}

/// What to do for `{ link, host?, read?, sandbox? }`: `ask` the server for the
/// sandbox (again), `fetch` it, `wait` for the next pass, `send` the first
/// message, or `finish` with the link to store. `host` is `{ label, reachable }`; `read` says whether the
/// sandbox was read (`ok`, `failed`) or not yet.
pub fn next(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let (link, host, sandbox) = (args.prop("link"), args.prop("host"), args.prop("sandbox"));
    let end = |update: Vec<(&str, Js)>| {
        let update = update.into_iter().map(|(key, value)| (key.to_owned(), value)).collect();
        Ok(Js::obj(vec![("do", Js::str("finish")), ("link", finish(&link, update, ctx)?)]))
    };
    let failed = |error: Js| end(vec![("state", Js::str("failed")), ("error", error)]);
    if !host.truthy() {
        let error = Js::str("The remote server is not registered any more");
        // It may have started before the server was forgotten.
        let asking = !link.prop("sandboxId").truthy();
        let state = if asking { "uncertain" } else { "failed" };
        return end(vec![("state", Js::str(state)), ("error", error)]);
    }
    let label = host.prop("label").js_string();
    if !link.prop("sandboxId").truthy() {
        if host.prop("reachable").truthy() && ask::may_ask_again(&link, ctx) {
            return Ok(step("ask"));
        }
        let put = ask::unanswered(&link, &label, &Js::Undef, ctx)?;
        if put == link {
            return Ok(step("wait"));
        }
        return Ok(Js::obj(vec![("do", Js::str("finish")), ("link", put)]));
    }
    let expired = now_ms(ctx) - date_ms(&link.prop("createdAt")) > PREPARE_DEADLINE_MS;
    let late = |error: String| if expired { failed(Js::Str(error)) } else { Ok(step("wait")) };
    if !host.prop("reachable").truthy() {
        return late(format!("{label} stayed offline while the sandbox was prepared"));
    }
    let read = args.prop("read");
    if read.is_nullish() {
        return Ok(step("fetch"));
    }
    if is(&read, "failed") {
        return late(format!("{label} did not report the sandbox"));
    }
    let status = sandbox.prop("status");
    if !sandbox.truthy() || is(&status, "failed") || is(&status, "removed") {
        let error = sandbox.prop("error");
        let error =
            if error.is_nullish() { Js::str("The sandbox could not be prepared") } else { error };
        return end(vec![
            ("state", Js::str("failed")),
            ("sandboxStatus", status),
            ("error", error),
        ]);
    }
    if !is(&status, "ready") {
        return late("The sandbox took too long to prepare".into());
    }
    let ready = ("sandboxStatus", Js::str("ready"));
    if !link.prop("firstChatOnHost").truthy() {
        return if link.prop("pending").truthy() {
            Ok(step("send"))
        } else {
            failed(Js::str("The first message was lost"))
        };
    }
    let first = sandbox.prop("firstChat");
    let state = first.prop("state");
    if is(&state, "started") && first.prop("processId").truthy() {
        let mut update = vec![
            ("state", Js::str("started")),
            ("processId", first.prop("processId")),
            ready,
            ("branch", sandbox.prop("branch")),
        ];
        let queued = first.prop("queuedAt");
        if queued.truthy() {
            update.push(("chatQueuedAt", queued));
        }
        return end(update);
    }
    if is(&state, "failed") || !first.truthy() {
        let error = first.prop("error");
        let error = if error.is_nullish() {
            Js::Str(format!("{label} did not queue the first message"))
        } else {
            error
        };
        return end(vec![("state", Js::str("failed")), ready, ("error", error)]);
    }
    late(format!("{label} did not queue the first message in time"))
}
