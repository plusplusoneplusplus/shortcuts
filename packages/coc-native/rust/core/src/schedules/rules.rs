//! The stateless schedule operations coc calls by name. Arguments and answers
//! cross as JSON ([`Js`]), in the key order the TypeScript produced.

use super::{fire, repo_event_watch, repo_items, tasks};
use crate::ralph::json::Js;

/// Runs `op`. `Err` is a caller mistake: an unknown operation or a bad time.
pub fn run(op: &str, args: &Js) -> Result<Js, String> {
    let arg = |key: &str| args.prop(key);
    let string = |key: &str| arg(key).js_string();
    let now = || match arg("now") {
        Js::Num(now) => now,
        _ => f64::NAN,
    };
    Ok(match op {
        "token.create" => fire::create_api_token(now())?,
        "token.hash" => Js::Str(fire::hash_api_token(&string("token"))),
        "token.verify" => Js::Bool(fire::verify_api_token(&arg("api"), &arg("presented"))),
        "token.bearer" => Js::opt_str(fire::bearer_token(&string("header")).as_deref()),
        "fire.text" => fire::fire_text(&arg("body")),
        "fire.payloadBlock" => Js::Str(fire::payload_block(&arg("fire"))),
        "fire.summary" => Js::opt_str(fire::summarize(&arg("fire")).as_deref()),
        "chat.canContinue" => {
            let status = arg("taskStatus");
            let status = match &status {
                Js::Str(status) => Some(status.as_str()),
                _ => None,
            };
            Js::Bool(fire::chat_can_continue(&arg("process"), status))
        }
        "ralph.failed" => Js::Bool(fire::ralph_reason_failed(&string("reason"))),
        "refine.prompt" => {
            let hint = arg("hint");
            let hint = if hint.is_nullish() { String::new() } else { hint.js_string() };
            Js::opt_str(fire::refine_prompt(&string("instructions"), &hint).as_deref())
        }
        "refine.answer" => Js::Str(fire::refined_instructions(&string("response"))),
        "task.kind" => Js::opt_str(tasks::execution_kind(&arg("schedule"))),
        "task.prompt" => Js::Str(tasks::prompt(&string("repoId"), &arg("schedule"), &arg("fire"))),
        "task.promptTask" => tasks::prompt_task(args),
        "task.followUp" => tasks::follow_up_task(args, &arg("processId")),
        "task.script" => tasks::script_task(args, &arg("kind")),
        "repo.plan" => repo_items::plan(&arg("source"), &arg("watched")),
        "repo.request" => repo_items::request(&arg("source"), &string("kind"), &arg("etag"))?,
        "repo.page" => match arg("answer") {
            Js::Undef | Js::Null => repo_items::no_answer(&arg("source")),
            answer => repo_items::page(&arg("source"), &string("kind"), &answer, now()),
        },
        "repo.rateLimited" => {
            let retry_at = arg("retryAt").to_number();
            Js::Str(repo_items::rate_limited_reason(&string("message"), retry_at)?)
        }
        "repo.isStale" => Js::Bool(repo_event_watch::is_stale(&arg("cursor"), now())),
        "repo.advance" => repo_event_watch::advance(
            &string("kind"),
            &string("repo"),
            &arg("cursor"),
            &arg("page"),
            now(),
        )?,
        "repo.skip" => repo_event_watch::skip_record(&arg("event"), &string("reason"), now())?,
        _ => return Err(format!("Unknown schedule operation: {op}")),
    })
}
