//! The pull requests a sandbox chat opened, kept on the sandbox itself, and
//! which of its repos a pull request belongs to.
//!
//! The sandbox host follows a pull request's state (and closes the sandbox
//! once every one has merged or closed) from its repo's `pullRequest`. A chat
//! can also open one through `create_pull_request` or a `gh pr create` in its
//! shell; these record those. `args.record` is always the sandbox's record.

use crate::forge_skills::node_fs;
use crate::language_servers::runtimes::native_realpath;
use crate::llm_tools::{is, items, ToolError, ToolResult};
use crate::ralph::json::Js;
use crate::shared_git::pull_requests::{synthetic_remote, DetectedPullRequest};
use crate::shared_git::resolve_canonical_origin;

fn json(value: &Js) -> String {
    value.stringify().unwrap_or_default()
}

fn origin_id(record: &Js, remote_url: &str) -> Result<String, ToolError> {
    resolve_canonical_origin(Some(remote_url), Some(&record.prop("workspaceId").js_string()))
        .map(|origin| origin.origin_id)
        .map_err(ToolError::new)
}

fn repo_origin(record: &Js, repo: &Js) -> Result<String, ToolError> {
    origin_id(record, &repo.prop("url").js_string())
}

/// Last path segment of a repo URL, without `.git`, in lower case.
fn repo_name(url: &str) -> String {
    let name = url.trim_end_matches('/').rsplit(['/', ':']).next().unwrap_or_default();
    let name = name.to_lowercase();
    name.strip_suffix(".git").unwrap_or(&name).to_owned()
}

/// The number at the end of a pull request URL, 0 without one.
fn url_number(url: &str) -> f64 {
    let url = url.strip_suffix('/').unwrap_or(url);
    let digits = url.len() - url.trim_end_matches(|c: char| c.is_ascii_digit()).len();
    url[url.len() - digits..].parse().unwrap_or(0.0)
}

fn detected(pr: &Js) -> DetectedPullRequest {
    let text = |key: &str| match pr.get(key) {
        Some(Js::Str(text)) => Some(text.clone()),
        _ => None,
    };
    DetectedPullRequest {
        number: pr.prop("number").to_number(),
        url: text("url").unwrap_or_default(),
        provider: text("provider").unwrap_or_default(),
        owner: text("owner"),
        repo: text("repo"),
        organization: text("organization"),
        project: text("project"),
        tool_call_id: String::new(),
        auto_merge_notice: None,
    }
}

/// Index of the writable repo a pull request belongs to; `None` when none,
/// or more than one, fits.
fn repo_for(record: &Js, repos: &[Js], pr: &Js) -> Result<Option<usize>, ToolError> {
    let Some(remote) = synthetic_remote(&detected(pr)) else { return Ok(None) };
    let origin = origin_id(record, &remote)?;
    let mut matches = Vec::new();
    for (index, repo) in repos.iter().enumerate() {
        if !repo.prop("readOnly").truthy() && repo_origin(record, repo)? == origin {
            matches.push(index);
        }
    }
    if matches.len() > 1 && pr.prop("repo").truthy() {
        let name = pr.prop("repo").js_string().to_lowercase();
        matches.retain(|&index| repo_name(&repos[index].prop("url").js_string()) == name);
    }
    Ok(match matches[..] {
        [index] => Some(index),
        _ => None,
    })
}

fn pull_request(url: Js, id: Js, state: &str, now: &Js) -> Js {
    Js::obj(vec![("url", url), ("id", id), ("state", Js::str(state)), ("stateAt", now.clone())])
}

fn updated(record: &Js, repos: Vec<Js>, now: Js) -> Js {
    record.spread(vec![("repos", Js::Arr(repos)), ("updatedAt", now)])
}

/// Saves `prs` on the record: per writable repo the newest (highest-numbered)
/// one, unless the repo already has that one or a newer one. A new one starts
/// `open`; the background state check corrects it. Answers
/// `{ record?, changed }`, `changed` being how many repos gained one.
pub fn record(args: &Js, ctx: &Js) -> ToolResult {
    let record = args.prop("record");
    let now = ctx.prop("now");
    let Js::Arr(mut repos) = record.prop("repos") else { return Ok(Js::Undef) };
    let mut newest: Vec<Option<Js>> = vec![None; repos.len()];
    for pr in items(&args.prop("prs")) {
        if let Some(index) = repo_for(&record, &repos, pr)? {
            let number = |pr: &Js| pr.prop("number").to_number();
            if newest[index].as_ref().is_none_or(|current| number(pr) > number(current)) {
                newest[index] = Some(pr.clone());
            }
        }
    }
    let mut changed = 0;
    for (repo, pr) in repos.iter_mut().zip(newest) {
        let Some(pr) = pr else { continue };
        let (url, number) = (pr.prop("url"), pr.prop("number"));
        let recorded = repo.prop("pullRequest");
        if recorded.truthy() {
            let id = recorded.prop("id");
            let id = if id.truthy() {
                id.to_number()
            } else {
                url_number(&recorded.prop("url").js_string())
            };
            if recorded.prop("url").strict_eq(&url) || id >= number.to_number() {
                continue;
            }
        }
        repo.set("pullRequest", pull_request(url, number, "open", &now));
        changed += 1;
    }
    let record = if changed > 0 { updated(&record, repos, now) } else { Js::Undef };
    Ok(Js::obj(vec![("record", record), ("changed", Js::Num(f64::from(changed)))]))
}

/// Saves the pull request `create_pull_request` just opened on the repo named
/// `repo`, replacing an older one; undefined when nothing changes.
pub fn record_opened(args: &Js, ctx: &Js) -> ToolResult {
    let (record, name, pr) = (args.prop("record"), args.prop("repo"), args.prop("pr"));
    let now = ctx.prop("now");
    let Js::Arr(mut repos) = record.prop("repos") else { return Ok(Js::Undef) };
    let Some(repo) = repos.iter_mut().find(|repo| repo.prop("name").strict_eq(&name)) else {
        return Ok(Js::Undef);
    };
    let known = repo.prop("pullRequest");
    if repo.prop("readOnly").truthy()
        || (known.truthy() && known.prop("url").strict_eq(&pr.prop("url")))
    {
        return Ok(Js::Undef);
    }
    let state = if pr.prop("draft").truthy() { "draft" } else { "open" };
    repo.set("pullRequest", pull_request(pr.prop("url"), pr.prop("id"), state, &now));
    Ok(updated(&record, repos, now))
}

/// `[{ originId, number }]`: under which origin each of `prs` that belongs to
/// one of the sandbox's repos is bound to its chat.
pub fn owners(args: &Js) -> ToolResult {
    let record = args.prop("record");
    let Js::Arr(repos) = record.prop("repos") else { return Ok(Js::Arr(vec![])) };
    let mut owned: Vec<Js> = Vec::new();
    for pr in items(&args.prop("prs")) {
        if let Some(index) = repo_for(&record, &repos, pr)? {
            let owner = Js::obj(vec![
                ("originId", Js::Str(repo_origin(&record, &repos[index])?)),
                ("number", pr.prop("number")),
            ]);
            if !owned.contains(&owner) {
                owned.push(owner);
            }
        }
    }
    Ok(Js::Arr(owned))
}

/// The sandbox repo an origin belongs to, as the pull request services take a
/// repo (sandbox repos are not registered workspaces). Writable repos win.
pub fn repo_info(args: &Js) -> ToolResult {
    let record = args.prop("record");
    let Js::Arr(mut repos) = record.prop("repos") else { return Ok(Js::Undef) };
    if is(&record.prop("status"), "removed") {
        return Ok(Js::Undef);
    }
    repos.sort_by_key(|repo| repo.prop("readOnly").truthy());
    let wanted = args.prop("originId").js_string();
    for repo in repos {
        if repo_origin(&record, &repo)? == wanted {
            let head = repo.prop("baseSha");
            return Ok(Js::obj(vec![
                ("id", record.prop("workspaceId")),
                ("name", repo.prop("name")),
                ("localPath", repo.prop("path")),
                ("remoteUrl", repo.prop("url")),
                ("headSha", if head.is_nullish() { Js::str("") } else { head }),
                ("clonedAt", record.prop("createdAt")),
            ]));
        }
    }
    Ok(Js::Undef)
}

fn real_dir(path: &Js) -> Option<String> {
    native_realpath(&path.js_string()).filter(|real| node_fs::is_directory(real))
}

/// The writable repo a pull request goes to: the one `name`d, else the only
/// one. Its worktree must still be a folder inside the sandbox root, never a
/// registered workspace or any other path. Answers `{ ok, repo, root }` or
/// `{ ok: false, code, error, repositories }`.
pub fn select_repo(args: &Js) -> Js {
    let (record, name) = (args.prop("record"), args.prop("name"));
    let repos = record.prop("repos");
    let repos = items(&repos);
    let writable: Vec<&Js> = repos.iter().filter(|repo| !repo.prop("readOnly").truthy()).collect();
    let names: Vec<Js> = writable.iter().map(|repo| repo.prop("name")).collect();
    let refused = |code: &str, error: String| {
        Js::obj(vec![
            ("ok", Js::Bool(false)),
            ("code", Js::str(code)),
            ("error", Js::Str(error)),
            ("repositories", Js::Arr(names.clone())),
        ])
    };
    let invalid = |error: String| refused("invalid-repository", error);
    if !is(&record.prop("status"), "ready") {
        return invalid("This chat's sandbox is not ready.".into());
    }
    let repo = if !matches!(name, Js::Undef) {
        let Some(repo) = repos.iter().find(|repo| repo.prop("name").strict_eq(&name)) else {
            let known: Vec<String> = names.iter().map(Js::js_string).collect();
            let known = if known.is_empty() { "(none)".into() } else { known.join(", ") };
            return invalid(format!(
                "This sandbox has no repo named {}. Use one of its writable repos: {known}.",
                json(&name)
            ));
        };
        if repo.prop("readOnly").truthy() {
            return invalid(format!("The sandbox repo {} is read-only.", json(&name)));
        }
        repo
    } else {
        match writable[..] {
            [] => return invalid("This sandbox has no writable repo.".into()),
            [repo] => repo,
            _ => {
                return refused(
                    "repository-selection-required",
                    "This sandbox has more than one writable repo. Name one with `repository`."
                        .into(),
                )
            }
        }
    };
    let roots = real_dir(&record.prop("rootPath")).zip(real_dir(&repo.prop("path")));
    match roots {
        Some((sandbox, root))
            if root != sandbox && super::execution_path::is_within("", &sandbox, &root) =>
        {
            Js::obj(vec![("ok", Js::Bool(true)), ("repo", repo.clone()), ("root", Js::Str(root))])
        }
        _ => invalid(format!(
            "The sandbox repo {} is not checked out in this sandbox.",
            json(&repo.prop("name"))
        )),
    }
}
