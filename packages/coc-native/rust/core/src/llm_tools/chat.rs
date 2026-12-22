//! Tools that act on the chat they run in: reactions, follow-up suggestions,
//! the progress checklist, comment replies and the Chat Pad.

use std::sync::LazyLock;

use regex::Regex;

use super::{iso, now_ms, trimmed, Host, ToolError, ToolResult};
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::ralph::json::Js;
use crate::schedules::js_trim;

const CHECKLIST_STATUSES: &[&str] = &["done", "in_progress", "pending"];
const CHECKLIST_MAX_STEPS: usize = 30;
const CHECKLIST_MAX_TEXT: usize = 200;

/// The dashboard reads the emoji from the reply's tool calls, so nothing is
/// stored.
pub(super) fn react(args: &Js) -> ToolResult {
    static NOT_EMOJI: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}\s\x{FEFF}]").expect("valid regex"));
    let emoji = args.prop("emoji");
    let value = trimmed(&emoji);
    if value.is_empty() || utf16_len(value) > 16 || NOT_EMOJI.is_match(value) {
        return Err(ToolError::new("Expected a single emoji"));
    }
    Ok(Js::obj(vec![("reacted", Js::str(value))]))
}

pub(super) fn suggest_follow_ups(args: &Js) -> Js {
    Js::obj(vec![("suggestions", args.prop("suggestions"))])
}

/// The dashboard shows the latest successful call, so nothing is stored.
pub(super) fn update_checklist(args: &Js) -> ToolResult {
    let steps = match args.prop("steps") {
        Js::Arr(steps) if !steps.is_empty() => steps,
        _ => return Err(ToolError::new("Expected at least one step")),
    };
    if steps.len() > CHECKLIST_MAX_STEPS {
        return Err(ToolError::new(format!("Expected at most {CHECKLIST_MAX_STEPS} steps")));
    }
    let mut done = 0;
    for step in &steps {
        let text = step.prop("text");
        let text = trimmed(&text);
        if text.is_empty() || utf16_len(text) > CHECKLIST_MAX_TEXT {
            return Err(ToolError::new(format!(
                "Each step needs text of 1 to {CHECKLIST_MAX_TEXT} characters"
            )));
        }
        match step.get("status") {
            Some(Js::Str(status)) if CHECKLIST_STATUSES.contains(&status.as_str()) => {
                done += usize::from(status == "done");
            }
            _ => return Err(ToolError::new("Each step status is done, in_progress or pending")),
        }
    }
    Ok(Js::obj(vec![
        ("updated", Js::Bool(true)),
        ("done", Js::Num(done as f64)),
        ("total", Js::Num(steps.len() as f64)),
    ]))
}

/// Host: `comments.resolved(commentId, summary)`.
pub(super) async fn resolve_comment(args: &Js, host: &impl Host) -> ToolResult {
    let id = args.prop("commentId");
    host.call("comments.resolved", vec![id.clone(), args.prop("summary")]).await?;
    Ok(Js::obj(vec![("resolved", Js::Bool(true)), ("commentId", id)]))
}

fn failure(message: impl Into<String>) -> Js {
    Js::obj(vec![("success", Js::Bool(false)), ("error", Js::str(message))])
}

/// Host: `pageComments.list()`, `pageComments.save(comments)` (which also
/// tells open dashboards). `ctx.maxLength` caps the reply.
pub(super) async fn reply_page_comment(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let text = args.prop("text");
    let text = trimmed(&text);
    let id = args.prop("commentId");
    if !id.truthy() || text.is_empty() {
        return Ok(failure("commentId and text are required"));
    }
    let Js::Arr(mut comments) = host.call("pageComments.list", vec![]).await? else {
        return Err(ToolError::new("pageComments.list must return a list"));
    };
    let fixed = args.prop("fixed").truthy();
    let now = Js::Str(iso(now_ms(ctx))?);
    let mut found = false;
    for comment in comments.iter_mut().filter(|c| c.prop("id").strict_eq(&id)) {
        found = true;
        let mut replies = match comment.prop("replies") {
            Js::Arr(replies) => replies,
            _ => Vec::new(),
        };
        replies.push(Js::obj(vec![
            ("id", Js::Str(uuid::Uuid::new_v4().to_string())),
            ("author", Js::str("AI")),
            ("isAI", Js::Bool(true)),
            ("text", Js::Str(utf16_prefix(text, ctx.prop("maxLength").to_number() as usize))),
            ("createdAt", now.clone()),
        ]));
        // A comment the user already resolved stays resolved.
        let mark_fixed = fixed && !comment.prop("status").strict_eq(&Js::str("resolved"));
        comment.set("replies", Js::Arr(replies));
        comment.set("updatedAt", now.clone());
        if mark_fixed {
            comment.set("status", Js::str("fixed"));
        }
    }
    if !found {
        return Ok(failure(format!("No page comment {} in this chat", id.js_string())));
    }
    host.call("pageComments.save", vec![Js::Arr(comments)]).await?;
    Ok(Js::obj(vec![("success", Js::Bool(true)), ("commentId", id), ("fixed", Js::Bool(fixed))]))
}

/// Host: `pad.set(key, value)` → `{ pad, action, row? }` (a
/// `PadValidationError` is the model's to fix), `pad.updated(pad, rowIds)`.
pub(super) async fn pad_set(args: &Js, host: &impl Host) -> ToolResult {
    let text = |key: &str| {
        let value = args.prop(key);
        if value.is_nullish() {
            String::new()
        } else {
            value.js_string()
        }
    };
    let key = text("key");
    let set = match host.call("pad.set", vec![Js::str(key.as_str()), Js::Str(text("value"))]).await
    {
        Ok(set) => set,
        Err(err) if err.name.as_deref() == Some("PadValidationError") => {
            return Ok(failure(err.message));
        }
        Err(err) => return Err(err),
    };
    let (action, row) = (set.prop("action"), set.prop("row"));
    let is = |name: &str| matches!(&action, Js::Str(a) if a == name);
    if !is("unchanged") {
        let changed = if is("deleted") || !row.truthy() { vec![] } else { vec![row.prop("id")] };
        host.call("pad.updated", vec![set.prop("pad"), Js::Arr(changed)]).await?;
    }
    let row_key = row.prop("key");
    let label = if row_key.is_nullish() { js_trim(&key).to_owned() } else { row_key.js_string() };
    let verb = if is("deleted") || is("unchanged") { "Removed from pad" } else { "Saved to pad" };
    Ok(Js::obj(vec![
        ("success", Js::Bool(true)),
        ("action", action),
        ("message", Js::Str(format!("{verb}: {label}"))),
    ]))
}
