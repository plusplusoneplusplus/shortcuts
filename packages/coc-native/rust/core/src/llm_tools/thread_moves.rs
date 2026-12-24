//! `move_thread`: the project chat moves one of its threads to another server,
//! when the user asked for that.
//!
//! Host: `threadMoves.files(projectId, threadId)` → `[{ path, tooBig }]`, the
//! files Git ignores there, and `threadMoves.begin(projectId, threadId,
//! serverId, leaveOut)`; both fail with why the thread can't move, also when
//! the chat's last message is not the user's.

use super::{error_result, items, trimmed, Host, ToolError, ToolResult};
use crate::ralph::json::Js;

const NOTE: &str =
    "The move has begun and goes on by itself; the thread shows how it gets on, and the user can \
    cancel it there. Until the other computer is ready the thread goes on where it is, and a reply \
    in progress continues there. Tell the user which files stay behind, if any.";

pub(super) async fn move_thread(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    begin(args, ctx, host).await.unwrap_or_else(ToolError::into_result)
}

async fn begin(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let id = args.prop("thread_id");
    // The project's marks name it with this in front.
    let thread = trimmed(&id).trim_start_matches("sandbox:").to_owned();
    let server = trimmed(&args.prop("server_id")).to_owned();
    if thread.is_empty() || server.is_empty() {
        return Ok(error_result("thread_id and server_id are required"));
    }
    let asked = args.prop("leave_out");
    let asked: Vec<&str> = items(&asked).iter().map(trimmed).collect();
    let of = vec![ctx.prop("projectId"), Js::Str(thread)];
    let files = host.call("threadMoves.files", of.clone()).await?;
    let known = |path: &str| items(&files).iter().any(|file| trimmed(&file.prop("path")) == path);
    if let Some(unknown) = asked.iter().find(|path| !known(path)) {
        return Ok(error_result(format!("Git ignores no file {unknown} there")));
    }
    let (stay, go): (Vec<&Js>, Vec<&Js>) = items(&files).iter().partition(|file| {
        file.prop("tooBig").truthy() || asked.contains(&trimmed(&file.prop("path")))
    });
    let paths = |files: Vec<&Js>| Js::Arr(files.iter().map(|file| file.prop("path")).collect());
    let stay = paths(stay);
    host.call("threadMoves.begin", [of, vec![Js::Str(server), stay.clone()]].concat()).await?;
    Ok(Js::obj(vec![
        ("moving", Js::Bool(true)),
        ("ignored_files_moved", paths(go)),
        ("ignored_files_left_behind", stay),
        ("note", Js::str(NOTE)),
    ]))
}
