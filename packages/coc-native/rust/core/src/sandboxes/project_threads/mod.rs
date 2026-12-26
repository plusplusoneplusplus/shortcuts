//! Project threads that run in sandboxes, on this server or on a remote one:
//! the rules for starting one, moving it forward, listing it and handing its
//! results back to the chat that started it.
//!
//! coc keeps one stored link per thread and talks to the servers. Every
//! function here takes the link as just read and answers the link to store,
//! so a read, the decision and the write stay one step on the server's
//! thread. No function here calls the host.

mod advance;
mod ask;
pub(super) mod links;
mod listing;
mod report;
mod runs;
mod start;

use crate::llm_tools::{ToolError, ToolResult};
use crate::ralph::json::Js;

/// The server id of sandboxes on this computer.
const LOCAL_SERVER: &str = "local";

/// Run the operation `threads.<op>`.
pub fn run(op: &str, args: &Js, ctx: &Js) -> ToolResult {
    match op {
        "startPlace" => Ok(start::place(args)),
        "startRepos" => Ok(start::repos(args)),
        "instructions" => Ok(start::instructions(args)),
        "firstChat" => Ok(start::first_chat(args)),
        "newLink" => start::new_link(args, ctx),
        "publicLink" => Ok(links::public_link(&args.prop("link"), &args.prop("label"))),
        "copySource" => Ok(start::copy_source(args)),
        "applyFolders" => Ok(start::apply_folders(args)),
        "advance" => advance::next(args, ctx),
        "asked" => ask::asked(args, ctx),
        "firstChatStep" => Ok(ask::first_chat_step(args)),
        "finish" => advance::finish(&args.prop("link"), args.prop("update").spread_entries(), ctx),
        "rows" => listing::rows(args, ctx),
        "listingCurrent" => {
            Ok(Js::Bool(listing::listing_current(&args.prop("read"), &args.prop("floor"))))
        }
        "lostCheck" => Ok(listing::lost_check(args, ctx)),
        "pullRequestRead" => Ok(listing::pull_request_read(args)),
        "reopen" => report::reopen(args, ctx),
        "watched" => Ok(Js::Bool(report::any_to_report(args))),
        "due" => Ok(Js::Bool(report::due(args))),
        "toReport" => Ok(report::to_report(args)),
        "reportStep" => report::step(args, ctx),
        "resolved" => Ok(report::resolved(args, ctx)),
        "resultRead" => report::result_read(args, ctx),
        "runSeen" => Ok(runs::seen(args)),
        "runEnded" => runs::ended(args, ctx),
        "found" => Ok(report::found(args)),
        "nextReport" => Ok(report::next_report(args)),
        "offered" => report::offered(args, ctx),
        "pullRequestEvent" => Ok(report::pull_request_event(args)),
        "pullRequestEventDelivered" => Ok(report::pull_request_event_delivered(args)),
        "stopWatching" => {
            Ok(report::stop_watching(&args.prop("link"), &args.prop("reason").js_string()))
        }
        "finishedRun" => Ok(report::finished_run(args)),
        "endedRun" => Ok(report::ended_run(args)),
        "unreadRead" => report::unread_read(args, ctx),
        "firstUnread" => Ok(report::first_unread(&args.prop("link"))),
        _ => Err(ToolError::new(format!("unknown sandbox operation threads.{op}"))),
    }
}
