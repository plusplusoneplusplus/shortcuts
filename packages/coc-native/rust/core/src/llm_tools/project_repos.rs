//! `add_project_repo`: lets a project orchestrator add a repo or folder to its
//! own project. One CoC already has is added right away. For a new one the tool
//! adds nothing: it posts a card and returns, and the server adds what the card
//! showed when the user picks Allow (`repo_groups::project_access`).

use super::{can, error_result, is, items, trimmed, Host, ToolError};
use crate::ralph::json::Js;
use crate::repo_groups::values::is_group_id;

const POSTED_GUIDANCE: &str = "The approval card is posted and nothing is added yet. Do not wait, \
    ask again, or say it was added. Continue with work that does not need it, or end your turn. \
    The answer arrives later as a new user message.";

/// A string argument trimmed; undefined when it was left out.
fn text(args: &Js, key: &str) -> Js {
    match args.prop(key) {
        Js::Str(text) => Js::str(trimmed(&Js::Str(text))),
        _ => Js::Undef,
    }
}

fn invalid(args: &Js, ctx: &Js) -> Option<String> {
    if !is_group_id(&ctx.prop("projectId").js_string()) {
        return Some(
            "This chat is not in a project, so there is no project to add a repo to.".into(),
        );
    }
    for name in ["workspaceId", "url", "branch", "path", "description"] {
        if !matches!(args.prop(name), Js::Undef | Js::Str(_)) {
            return Some(format!("{name} must be a string"));
        }
    }
    if !matches!(args.prop("readOnly"), Js::Undef | Js::Bool(_)) {
        return Some("readOnly must be a boolean".into());
    }
    let given = ["workspaceId", "url", "path"].iter().filter(|key| text(args, key).truthy());
    (given.count() != 1).then(|| "Pass exactly one of workspaceId, url or path".into())
}

/// Host: `workspaces.registered(id)` and `directory.list()` to find a repo by
/// name; `projects.resolveAccess(request)` → the approval a card shows,
/// `projects.isRegistered(approval)`, `projects.applyAccess(approval)`;
/// `questions.open()` (the chat's unanswered questions),
/// `projects.askAccess(approval)` → `{ batchId, questionIds }`.
pub(super) async fn add(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    if let Some(error) = invalid(args, ctx) {
        return error_result(error);
    }
    resolve_and_add(args, ctx, host).await.unwrap_or_else(ToolError::into_result)
}

async fn resolve_and_add(args: &Js, ctx: &Js, host: &impl Host) -> super::ToolResult {
    let requested = text(args, "workspaceId");
    let mut workspace_id = Js::Undef;
    if requested.truthy() {
        let wanted = Js::obj(vec![("workspaceId", requested.clone())]);
        let target = super::send::resolve_workspace(&wanted, &Js::obj(vec![]), host).await?;
        if target.get("error").is_some() {
            return Ok(target);
        }
        if is(&target.prop("kind"), "remote") {
            let name = requested.js_string();
            return Ok(error_result(format!(
                "'{name}' is on another server. Pass the repo's url instead."
            )));
        }
        workspace_id = target.prop("workspaceId");
    }
    let request = Js::obj(vec![
        ("workspaceId", workspace_id),
        ("url", text(args, "url")),
        ("path", text(args, "path")),
        ("branch", args.prop("branch")),
        ("readOnly", args.prop("readOnly")),
        ("note", args.prop("description")),
    ]);
    let approval = host.call("projects.resolveAccess", vec![request]).await?;
    if host.call("projects.isRegistered", vec![approval.clone()]).await?.truthy() {
        host.call("projects.applyAccess", vec![approval.clone()]).await?;
        let added = ["name", "location", "readOnly"].map(|key| (key, approval.prop(key)));
        return Ok(Js::obj(vec![("status", Js::str("added")), ("added", Js::obj(added.to_vec()))]));
    }
    if !can(ctx, "ask") {
        return Ok(error_result(
            "Adding something new to the project needs the user's approval, and nobody can answer \
             in this run. Nothing was added.",
        ));
    }
    let open = host.call("questions.open", vec![]).await?;
    let asked = |question: &Js| {
        let pending = question.prop("approval");
        is(&pending.prop("kind"), "project-access")
            && pending.prop("location").strict_eq(&approval.prop("location"))
    };
    if items(&open).iter().any(asked) {
        return Ok(error_result(format!(
            "A card asking to add {} is already waiting for the user. Do not ask again.",
            approval.prop("name").js_string()
        )));
    }
    let card = host.call("projects.askAccess", vec![approval.clone()]).await?;
    Ok(Js::obj(vec![
        ("status", Js::str("posted")),
        ("batchId", card.prop("batchId")),
        ("questionIds", card.prop("questionIds")),
        ("approval", approval),
        ("guidance", Js::str(POSTED_GUIDANCE)),
    ]))
}
