//! Each finished run of a thread, told by the server that ran it.
//!
//! A listing names only a chat's last run, so two runs that end between two
//! listings would leave one result. The host therefore tells each run on its
//! own: [`seen`] says, for every stored change of a sandbox chat, which run to
//! send (decided by `coc_api_core::thread_runs`, proved). The project's server
//! puts it in the thread's ledger with [`ended`], where a run it already knows
//! (from a listing, or sent twice) changes nothing.

use coc_api_core::thread_runs::{observe, Kept, Seen};

use super::links::{chat_of, is_watched, merge, stopped_as, REMOVED_REASON, RESOLVED_REASON};
use super::report::{
    finished_run, found, is_new, is_resolved, mark_unread, owed_run, result_read, run_key,
    told_with_question,
};
use crate::llm_tools::{is, or, when, ToolError};
use crate::ralph::json::Js;

/// A stored change of a sandbox chat, for `{ kept?, chat, process, reply? }`:
/// `chat` is its listing row, `process` its status, times and error, `reply`
/// the run's final text when this change stored it, and `kept` what the last
/// call answered. Answers `{ kept?, send? }`, where `send` is `{ key, chat,
/// result? }`.
pub fn seen(args: &Js) -> Js {
    let (kept, chat) = (args.prop("kept"), args.prop("chat"));
    let status = chat.prop("status");
    let completed = is(&status, "completed");
    let ended = completed || is(&status, "failed") || is(&status, "cancelled");
    let last = kept.prop("run");
    let key = run_key(&chat);
    let same = last.prop("key").strict_eq(&key);
    let run = when(ended, {
        let read = finished_run(args);
        let result = when(same, last.prop("result"));
        // Later changes of the same run do not carry its text.
        let result = if args.prop("reply").is_nullish() { or(result, read) } else { read };
        merge(&Js::obj(vec![("key", key), ("chat", chat.clone())]), vec![("result", result)])
    });
    let now = if ended {
        Seen::Ended {
            run: u64::from(!same),
            settled: completed
                && run.prop("result").truthy()
                && !chat.prop("pendingAskUserCount").truthy(),
            retries: chat.prop("restartResumeAt").truthy()
                || chat.prop("usageLimitRetryAt").truthy(),
        }
    } else {
        Seen::Running
    };
    let before = kept.truthy().then(|| Kept {
        run: 0,
        sent: kept.prop("sent").truthy(),
        retries: kept.prop("retries").truthy(),
    });
    let next = observe(&before, &now);
    let send = next.send.map_or(Js::Undef, |_| if ended { run.clone() } else { last });
    let kept = next.kept.map_or(Js::Undef, |kept| {
        Js::obj(vec![
            ("run", run),
            ("sent", Js::Bool(kept.sent)),
            ("retries", Js::Bool(kept.retries)),
        ])
    });
    merge(&Js::obj(vec![]), vec![("kept", kept), ("send", send)])
}

/// Whether the parent chat is still to hear the ended run `chat` of `link`:
/// a thread that was resolved or removed since still owes the runs from before.
fn owes(link: &Js, chat: &Js) -> bool {
    if is_watched(link) {
        return !is_resolved(link, chat)
            || owed_run(link, chat, &chat.prop("resolvedAt")).is_some();
    }
    if stopped_as(link, REMOVED_REASON) {
        return true;
    }
    let resolved_at = link.prop("reportResolvedAt");
    stopped_as(link, RESOLVED_REASON)
        && resolved_at.truthy()
        && owed_run(link, chat, &resolved_at).is_some()
}

/// The link to store when its host tells of an ended run, for `{ link,
/// sandbox, result?, serverIdentity?, label? }` with `link` as stored now and
/// the run as the sandbox's chat; undefined when there is nothing new.
pub fn ended(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let link = args.prop("link");
    let chat = chat_of(&args.prop("sandbox"), &link.prop("processId"));
    let key = run_key(&chat);
    if !chat.truthy()
        || !is_new(&link, &key)
        || told_with_question(&link, &chat)
        || !owes(&link, &chat)
    {
        return Ok(Js::Undef);
    }
    let told = args.prop("result").truthy();
    let read =
        result_read(&args.spread(vec![("key", key.clone()), ("told", Js::Bool(true))]), ctx)?;
    let put = read.prop("put");
    let run = read.prop("run");
    if !run.truthy() {
        return Ok(put);
    }
    let link = if put.truthy() { put } else { link };
    let held = found(&args.spread(vec![("link", link.clone()), ("run", run)]));
    if !held.truthy() {
        return Ok(link);
    }
    // Told without its text: its chat is read before the run is offered.
    Ok(if told {
        held
    } else {
        mark_unread(&held, &key, &args.prop("sandbox"), &args.prop("label"))
    })
}
