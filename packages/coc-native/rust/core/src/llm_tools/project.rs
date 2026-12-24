//! Tools for a project and the machines it runs on: remote servers,
//! sandboxes, project instructions and thread marks. The server binds the
//! project; the model never names it.

use super::{error_result, iso, now_ms, trimmed, Host, ToolResult};
use crate::devtunnel::js::utf16_len;
use crate::ralph::json::Js;

/// Longest project instructions accepted (as in the Project settings dialog).
const MAX_INSTRUCTIONS: usize = 16_000;
/// Past this many characters a save still succeeds but returns a hint: long
/// instructions are usually a task queue that every thread reads each turn.
const LONG_INSTRUCTIONS: usize = 8_000;
const LONG_INSTRUCTIONS_HINT: &str = "Saved, but the instructions are over 8,000 characters and \
    every thread reads them on every turn. Keep only lasting rules here: move task queues, item \
    specs and progress to a project file (for example work-queue.md in Project files), then save \
    the shorter instructions.";

/// Longest reminder, in days.
const MAX_REMINDER_DAYS: f64 = 30.0;
const DAY_MS: f64 = 86_400_000.0;

fn result_or_error(result: ToolResult) -> Js {
    result.unwrap_or_else(|err| err.into_result())
}

/// Host: `servers.list()`, `servers.projectDefault()` (the id of the server
/// the calling project runs its chats on).
pub(super) async fn list_remote_servers(host: &impl Host) -> Js {
    let list = async {
        let mut servers = host.call("servers.list", vec![]).await?;
        let default = host.call("servers.projectDefault", vec![]).await?;
        if let (true, Js::Arr(rows)) = (default.truthy(), &mut servers) {
            for row in rows.iter_mut().filter(|row| row.prop("id").strict_eq(&default)) {
                row.set("projectDefault", Js::Bool(true));
            }
        }
        Ok(Js::obj(vec![("servers", servers)]))
    };
    result_or_error(list.await)
}

/// Host: `servers.update(server, action)`.
pub(super) async fn update_remote_server(args: &Js, host: &impl Host) -> Js {
    let call = vec![args.prop("server"), args.prop("action")];
    result_or_error(host.call("servers.update", call).await)
}

/// Host: `sandboxes.manage(args)`.
pub(super) async fn manage_sandbox(args: &Js, host: &impl Host) -> Js {
    result_or_error(host.call("sandboxes.manage", vec![args.clone()]).await)
}

/// Host: `sandboxes.addRepo(repo)` → `{ repo, added }`.
pub(super) async fn add_sandbox_repo(args: &Js, host: &impl Host) -> Js {
    let result = host.call("sandboxes.addRepo", vec![args.prop("repo")]).await.map(|result| {
        let repo = result.prop("repo");
        let mut answer = Js::obj(vec![
            ("name", repo.prop("name")),
            ("path", repo.prop("path")),
            ("added", result.prop("added")),
            ("readOnly", repo.prop("readOnly")),
        ]);
        let setup = repo.prop("setup");
        if setup.truthy() {
            answer.set("setup", setup);
        }
        answer
    });
    result_or_error(result)
}

/// Host: `instructions.read()` (undefined when the project has none),
/// `instructions.write(text)` (`""` clears them; also tells open dashboards).
pub(super) async fn update_project_instructions(args: &Js, host: &impl Host) -> Js {
    let Js::Str(text) = args.prop("instructions") else {
        return error_result("instructions must be a string");
    };
    let length = utf16_len(&text);
    if length > MAX_INSTRUCTIONS {
        return error_result(format!(
            "instructions must be at most {MAX_INSTRUCTIONS} characters (got {length})"
        ));
    }
    let save = async {
        let previous = host.call("instructions.read", vec![]).await?;
        let cleared = trimmed(&Js::str(text.as_str())).is_empty();
        let (next, length) = if cleared { (String::new(), 0) } else { (text, length) };
        host.call("instructions.write", vec![Js::Str(next)]).await?;
        let mut result =
            Js::obj(vec![("updated", Js::Bool(true)), ("length", Js::Num(length as f64))]);
        if cleared {
            result.set("cleared", Js::Bool(true));
        }
        // The text before this update, so the change can be undone or shown.
        if previous.truthy() {
            result.set("previous", previous);
        }
        if length > LONG_INSTRUCTIONS {
            result.set("hint", Js::str(LONG_INSTRUCTIONS_HINT));
        }
        Ok(result)
    };
    result_or_error(save.await)
}

fn project_gone() -> Js {
    error_result("This project no longer exists.")
}

/// Park a thread: it moves to "Reminder set" and comes back, unread, when the
/// days pass. 0 days cancels.
///
/// Host: `threads.mark(threadId)`, `threads.setMark(mark)` (falsy when the
/// project is gone).
pub(super) async fn set_thread_reminder(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let id = args.prop("thread_id");
    let id = trimmed(&id);
    let days = match args.prop("days") {
        Js::Num(days) => days.floor(),
        _ => f64::NAN,
    };
    if id.is_empty() {
        return Ok(error_result("thread_id is required."));
    }
    if !(0.0..=MAX_REMINDER_DAYS).contains(&days) {
        return Ok(error_result(format!("days must be 0 to {MAX_REMINDER_DAYS}.")));
    }
    if host.call("threads.mark", vec![Js::str(id)]).await?.prop("resolved").truthy() {
        return Ok(error_result("That thread is resolved; reopen it before setting a reminder."));
    }
    let mut mark = Js::obj(vec![("threadId", Js::str(id)), ("resolved", Js::Bool(false))]);
    let mut result = Js::obj(vec![("threadId", Js::str(id))]);
    if days > 0.0 {
        let remind_at = Js::Str(iso(now_ms(ctx) + days * DAY_MS)?);
        mark.set("remindAt", remind_at.clone());
        result.set("remindAt", remind_at);
    } else {
        result.set("cancelled", Js::Bool(true));
    }
    let saved = host.call("threads.setMark", vec![mark]).await?;
    Ok(if saved.truthy() { result } else { project_gone() })
}

/// Resolve or reopen one of the project's threads. A project thread
/// resolves itself ([`resolve_own_thread`]).
///
/// Host: `threads.sandboxLinks()` (sandbox threads are marked under their
/// link's id, as the Threads tab does), `threads.setMark(mark)`.
pub(super) async fn set_thread_resolved(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    if ctx.prop("ownThread").truthy() {
        return resolve_own_thread(args, ctx, host).await;
    }
    let id = args.prop("thread_id");
    let id = trimmed(&id);
    if id.is_empty() {
        return Ok(error_result("thread_id is required."));
    }
    let resolved = Js::Bool(!args.prop("resolved").strict_eq(&Js::Bool(false)));
    let links = host.call("threads.sandboxLinks", vec![]).await.unwrap_or(Js::Undef);
    let link = match &links {
        Js::Arr(links) => links.iter().find(|link| {
            ["id", "processId"].iter().any(|key| link.prop(key).strict_eq(&Js::str(id)))
        }),
        _ => None,
    };
    let key = match link {
        Some(link) => format!("sandbox:{}", link.prop("id").js_string()),
        None => id.to_owned(),
    };
    let mark = Js::obj(vec![("threadId", Js::Str(key)), ("resolved", resolved.clone())]);
    let saved = host.call("threads.setMark", vec![mark]).await?;
    Ok(if saved.truthy() {
        Js::obj(vec![("threadId", Js::str(id)), ("resolved", resolved)])
    } else {
        project_gone()
    })
}

/// A project thread's own `set_thread_resolved` (the server binds `ownThread`):
/// asks for the thread to be resolved once its turn has ended and its pull
/// requests have merged, or takes that back.
///
/// Host: `thread.requestResolve(at)`, `thread.dropResolve()`.
async fn resolve_own_thread(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let (resolved, note) = if args.prop("resolved") == Js::Bool(false) {
        host.call("thread.dropResolve", vec![]).await?;
        ("cancelled", "This thread stays open.")
    } else {
        host.call("thread.requestResolve", vec![Js::Str(iso(now_ms(ctx))?)]).await?;
        ("pending", "This thread resolves when this turn ends and all its PRs have merged.")
    };
    Ok(Js::obj(vec![("resolved", Js::str(resolved)), ("note", Js::str(note))]))
}
