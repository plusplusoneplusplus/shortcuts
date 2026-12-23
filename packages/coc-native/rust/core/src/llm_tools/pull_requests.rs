//! `create_pull_request`: picks the repository a chat may open a pull request
//! from, opens it, links it to the chat and has CoC watch it. Pull requests
//! themselves, bindings and triggers are the server's.

use super::{items, or, some, trimmed, when, Host, ToolError, ToolResult};
use crate::forge_queue::to_task_id;
use crate::ralph::json::Js;
use crate::repo_groups::values::is_group_id;
use crate::shared_git::resolve_canonical_origin;

const MERGE_METHODS: [&str; 3] = ["merge", "squash", "rebase"];

fn is_sandbox(workspace_id: &str) -> bool {
    workspace_id.starts_with("sandbox-")
}

/// `{ success: false, code, error, ...more }`.
fn refused(code: &str, error: impl Into<String>, more: Vec<(&str, Js)>) -> Js {
    let mut result = Js::obj(vec![
        ("success", Js::Bool(false)),
        ("code", Js::str(code)),
        ("error", Js::str(error)),
    ]);
    for (key, value) in more {
        result.set(key, value);
    }
    result
}

fn json(value: &Js) -> String {
    value.stringify().unwrap_or_default()
}

fn origin_id(remote_url: &str, workspace_id: &str) -> Result<String, ToolError> {
    resolve_canonical_origin(Some(remote_url), Some(workspace_id))
        .map(|origin| origin.origin_id)
        .map_err(|err| ToolError::new(err.to_string()))
}

/// The arguments that are wrong whatever the chat's repository is.
fn invalid(args: &Js, sandbox: bool) -> Option<Js> {
    let wrong = |error: String| Some(refused("invalid-input", error, vec![]));
    let method = args.prop("mergeMethod");
    let blank = |key: &str| {
        let value = args.prop(key);
        !matches!(value, Js::Undef) && trimmed(&value).is_empty()
    };
    if trimmed(&args.prop("title")).is_empty() {
        wrong("title is required".into())
    } else if !matches!(args.prop("autoFix"), Js::Undef | Js::Bool(_)) {
        wrong("autoFix must be a boolean".into())
    } else if !matches!(method, Js::Undef)
        && !MERGE_METHODS.iter().any(|known| super::is(&method, known))
    {
        wrong(format!("mergeMethod must be one of {}", MERGE_METHODS.join(", ")))
    } else if blank("repositoryWorkspaceId") {
        wrong("repositoryWorkspaceId must be an exact non-empty workspace ID.".into())
    } else if blank("repository") {
        wrong("repository must be a sandbox repo folder name.".into())
    } else if !sandbox && !matches!(args.prop("repository"), Js::Undef) {
        wrong("repository applies only to sandbox chats; use repositoryWorkspaceId.".into())
    } else {
        None
    }
}

/// Where the pull request is opened from.
struct Target {
    root: Js,
    /// The registered repository whose origin the chat is bound under.
    workspace_id: Js,
    /// A sandbox's repo: its origin, which no registered workspace carries, and its name.
    sandbox: Option<(String, Js)>,
}

type Selected = Result<Result<Target, Js>, ToolError>;

/// The sandbox repo a sandbox chat's pull request goes to. Registered
/// workspaces (the project's own checkouts included) are never targets here,
/// and the worktree's `origin` must still be the repo the sandbox cloned.
async fn sandbox_target(args: &Js, workspace_id: &Js, host: &impl Host) -> Selected {
    let requested = args.prop("repositoryWorkspaceId");
    if !matches!(requested, Js::Undef) && !requested.strict_eq(workspace_id) {
        let record = host.call("sandboxes.record", vec![]).await?;
        let repos = record.prop("repos");
        let writable = items(&repos).iter().filter(|repo| !repo.prop("readOnly").truthy());
        let names = writable.map(|repo| repo.prop("name")).collect();
        return Ok(Err(refused(
            "invalid-repository",
            "This chat runs in a sandbox: registered workspaces, including the project's own \
             checkouts, are not PR targets here. Omit repositoryWorkspaceId and name the sandbox \
             repo with `repository`.",
            vec![("repositories", Js::Arr(names))],
        )));
    }
    let named = args.prop("repository");
    let named = when(!matches!(named, Js::Undef), Js::str(trimmed(&named)));
    let selection = host.call("sandboxes.selectRepo", vec![named]).await?;
    if !selection.prop("ok").truthy() {
        return Ok(Err(refused(
            &selection.prop("code").js_string(),
            selection.prop("error").js_string(),
            vec![("repositories", selection.prop("repositories"))],
        )));
    }
    let (repo, root) = (selection.prop("repo"), selection.prop("root"));
    let name = repo.prop("name");
    let remote = host.call("git.remoteUrl", vec![root.clone()]).await.unwrap_or(Js::Undef);
    let remote = trimmed(&remote);
    if remote.is_empty() {
        return Ok(Err(refused(
            "unknown-remote",
            format!("The sandbox repo {} has no `origin` remote.", json(&name)),
            vec![("repository", name)],
        )));
    }
    let id = workspace_id.js_string();
    let url = repo.prop("url").js_string();
    let origin = origin_id(&url, &id)?;
    if origin_id(remote, &id)? != origin {
        return Ok(Err(refused(
            "invalid-repository",
            format!(
                "The `origin` remote of sandbox repo {} no longer points at {url}.",
                json(&name)
            ),
            vec![("repository", name)],
        )));
    }
    Ok(Ok(Target { root, workspace_id: workspace_id.clone(), sandbox: Some((origin, name)) }))
}

/// The writable member of the project a pull request goes to.
async fn member_target(
    requested: Js,
    project: Option<&Js>,
    workspaces: &[Js],
    host: &impl Host,
) -> Selected {
    if project.is_none() {
        return Err(ToolError::new("The current project is not registered."));
    }
    let members = host.call("projects.members", vec![]).await?;
    let ids = members.prop("ids");
    if matches!(requested, Js::Undef) && items(&ids).len() != 1 {
        return Ok(Err(refused(
            "repository-selection-required",
            "Select a target member repository using repositoryWorkspaceId.",
            vec![("repositoryWorkspaceIds", ids)],
        )));
    }
    let id = match requested {
        Js::Undef => items(&ids)[0].clone(),
        id => id,
    };
    let live = members.prop("live");
    let member = items(&live).iter().find(|member| member.prop("workspaceId").strict_eq(&id));
    let registered = workspaces.iter().find(|workspace| workspace.prop("id").strict_eq(&id));
    match (member, registered) {
        (Some(member), Some(workspace))
            if !member.prop("readOnly").truthy()
                && !workspace.prop("virtual").truthy()
                && !is_group_id(&id.js_string()) =>
        {
            // Project working directories are metadata, never Git execution roots.
            Ok(Ok(Target { root: member.prop("rootPath"), workspace_id: id, sandbox: None }))
        }
        _ => Err(ToolError::new(
            "repositoryWorkspaceId must select an available, writable repository member of this \
             project.",
        )),
    }
}

async fn target(args: &Js, ctx: &Js, host: &impl Host) -> Selected {
    let own = ctx.prop("workspaceId");
    let requested = args.prop("repositoryWorkspaceId");
    let id = own.js_string();
    let workspaces = host.call("workspaces.list", vec![]).await?;
    let workspaces = items(&workspaces);
    let workspace = workspaces.iter().find(|workspace| workspace.prop("id").strict_eq(&own));
    let unrelated = |error: String| Ok(Err(refused("invalid-repository", error, vec![])));
    let target = if is_sandbox(&id) {
        // The sandbox root is a plain folder; Git runs only in the selected repo's worktree.
        sandbox_target(args, &own, host).await?
    } else if is_group_id(&id) {
        match member_target(requested, workspace, workspaces, host).await {
            Ok(target) => target,
            Err(err) => return unrelated(err.message),
        }
    } else if !matches!(requested, Js::Undef) && !requested.strict_eq(&own) {
        return unrelated(
            "repositoryWorkspaceId must match this chat’s repository workspace.".into(),
        );
    } else {
        let root = workspace.map_or(Js::Undef, |workspace| workspace.prop("rootPath"));
        let root = or(ctx.prop("workingDirectory"), root);
        Ok(Target { root, workspace_id: own, sandbox: None })
    };
    Ok(target.and_then(|target| {
        if target.root.truthy() {
            Ok(target)
        } else {
            let error = "This chat has no repository working directory.";
            Err(refused("invalid-input", error, vec![]))
        }
    }))
}

/// What the pull request service is asked, naming only what the model set.
fn request(args: &Js, root: Js) -> Js {
    let mut input =
        Js::obj(vec![("repoRoot", root), ("title", Js::str(trimmed(&args.prop("title"))))]);
    let base = args.prop("base");
    let commits = args.prop("commits");
    let has_commits = match &commits {
        Js::Str(_) => !trimmed(&commits).is_empty(),
        other => !items(other).is_empty(),
    };
    let flag = |key: &str| Some(args.prop(key)).filter(|value| matches!(value, Js::Bool(_)));
    for (key, value) in [
        ("body", Some(args.prop("body")).filter(|body| matches!(body, Js::Str(_)))),
        ("base", Some(trimmed(&base)).filter(|base| !base.is_empty()).map(Js::str)),
        ("draft", flag("draft")),
        ("autoMerge", flag("autoMerge")),
        ("mergeMethod", Some(args.prop("mergeMethod")).filter(Js::truthy)),
        ("commits", has_commits.then_some(commits)),
    ] {
        if let Some(value) = value {
            input.set(key, value);
        }
    }
    input
}

/// Adds what a watching trigger does to the result's `autoFix`.
fn watched(auto_fix: &mut Js, trigger: &Js) {
    auto_fix.set("enabled", Js::Bool(super::is(&trigger.prop("status"), "active")));
    auto_fix.set("triggerId", trigger.prop("id"));
    let event = trigger.prop("event");
    if super::is(&event.prop("monitor"), "ci-failure") {
        let scope = super::first_set(vec![event.prop("repairScope"), Js::str("ci")]);
        auto_fix.set("scope", scope);
    }
}

/// Host: `workspaces.list()`; `projects.members()` → `{ ids, live }`;
/// `sandboxes.record()`, `sandboxes.selectRepo(name?)`,
/// `git.remoteUrl(folder)`; `pullRequests.create(input)` → the pull request,
/// or `{ refused: { code, message, commit?, provider?, step? } }`;
/// `authRefusal.post(provider, step)` and `authRefusal.clear()`;
/// `sandboxes.recordPullRequest(repo, pullRequest)`;
/// `pullRequests.bind(workspaceId, originId, id, preserveOwner)` (falsy when it
/// could not) → `{ originId, prId, taskId }`; `triggers.available()`,
/// `triggers.create(event)` and `triggers.autoArm(originId, prId)` (falsy when
/// nothing was armed) → trigger.
pub(super) async fn create(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let own = ctx.prop("workspaceId").js_string();
    if let Some(failure) = invalid(args, is_sandbox(&own)) {
        return Ok(failure);
    }
    let target = match target(args, ctx, host).await? {
        Ok(target) => target,
        Err(failure) => return Ok(failure),
    };
    let created = match host.call("pullRequests.create", vec![request(args, target.root)]).await {
        Ok(created) => created,
        Err(err) => return Ok(refused("command-failed", err.message, vec![])),
    };
    let refusal = created.prop("refused");
    if refusal.truthy() {
        let code = refusal.prop("code").js_string();
        if code == "not-authorized" {
            let provider = or(refusal.prop("provider"), Js::str("github"));
            let step = or(refusal.prop("step"), Js::str("push"));
            host.call("authRefusal.post", vec![provider, step]).await?;
        }
        let commit = vec![("commit", some(refusal.prop("commit")))];
        return Ok(refused(&code, refusal.prop("message").js_string(), commit));
    }
    // A push and PR that worked: the connected account can write, so the refusal no longer holds.
    host.call("authRefusal.clear", vec![]).await?;

    let (id, existing) = (created.prop("id"), created.prop("existing").truthy());
    let (origin, repo) = target.sandbox.map_or((Js::Undef, None), |(o, r)| (Js::Str(o), Some(r)));
    if let Some(repo) = repo {
        // The sandbox tracks this PR's state and closes itself once it merges or closes.
        let draft = args.prop("draft").strict_eq(&Js::Bool(true));
        let pull_request = Js::obj(vec![
            ("url", created.prop("url")),
            ("id", id.clone()),
            ("draft", Js::Bool(draft)),
        ]);
        host.call("sandboxes.recordPullRequest", vec![repo, pull_request]).await?;
    }

    let requested = args.prop("autoFix").strict_eq(&Js::Bool(true));
    let bind = vec![target.workspace_id, origin, id, Js::Bool(requested && existing)];
    let binding = host.call("pullRequests.bind", bind).await.unwrap_or(Js::Undef);
    let process_id = ctx.prop("processId").js_string();
    let task_id = to_task_id(&process_id).unwrap_or(process_id);
    let bound = super::is(&binding.prop("taskId"), &task_id);

    let mut auto_fix =
        Js::obj(vec![("requested", Js::Bool(requested)), ("enabled", Js::Bool(false))]);
    if requested {
        let trigger = if !host.call("triggers.available", vec![]).await?.truthy() {
            Err(ToolError::new("Triggers are unavailable."))
        } else if !binding.truthy() {
            Err(ToolError::new("The PR could not be bound to this conversation."))
        } else if !bound {
            Err(ToolError::new(
                "This PR already belongs to another owner conversation; authorize Auto-fix CI & \
                 conflicts there.",
            ))
        } else {
            let event = Js::obj(vec![
                ("type", Js::str("condition-monitor")),
                ("monitor", Js::str("ci-failure")),
                ("originId", binding.prop("originId")),
                ("prId", binding.prop("prId")),
                ("repairScope", Js::str("ci-and-conflicts")),
            ]);
            host.call("triggers.create", vec![event]).await
        };
        match trigger {
            Ok(trigger) => watched(&mut auto_fix, &trigger),
            Err(err) => auto_fix.set("warning", Js::Str(err.message)),
        }
    } else if matches!(args.prop("autoFix"), Js::Undef)
        && bound
        && (is_group_id(&own) || is_sandbox(&own))
    {
        // Project threads own their PRs: auto-fix CI and merge conflicts by default.
        let watch = vec![binding.prop("originId"), binding.prop("prId")];
        let trigger = host.call("triggers.autoArm", watch).await?;
        if trigger.truthy() {
            watched(&mut auto_fix, &trigger);
        }
    }

    let mut result = Js::obj(vec![("success", Js::Bool(true))]);
    for (key, value) in created.spread_entries() {
        result.set(&key, value);
    }
    result.set("bound", Js::Bool(bound));
    if auto_fix.prop("enabled").truthy() {
        let auto_merge = created.prop("autoMerge").prop("enabled").strict_eq(&Js::Bool(true));
        let note = watch_note(&auto_fix.prop("scope"), auto_merge);
        result.set("autoFix", auto_fix);
        result.set("nextStep", Js::Str(note));
    } else {
        result.set("autoFix", auto_fix);
    }
    Ok(result)
}

/// What the chat should do once an Auto-fix monitor watches its PR: end the
/// turn. The `ci-failure` monitor polls the PR (about once a minute) and wakes
/// the owner chat only for a new failing check or, with the `ci-and-conflicts`
/// scope, a merge conflict. Green CI and a merge or close never wake the chat
/// (the monitor just stops), so this says so rather than promising a wake.
pub(super) fn watch_note(scope: &Js, auto_merge: bool) -> String {
    let wakes = if super::is(scope, "ci-and-conflicts") {
        "a CI check fails or the PR gets a merge conflict"
    } else {
        "a CI check fails"
    };
    let after = if auto_merge {
        "Auto-merge merges it once checks pass and reviews allow."
    } else {
        "Merging is up to the reviewer."
    };
    format!(
        "CoC is watching this PR and will wake this chat with a fix request if {wakes}. It does \
         not wake you when CI passes or the PR merges. {after} End your turn now: do not sleep, \
         loop or poll `gh pr checks` to wait for CI."
    )
}
