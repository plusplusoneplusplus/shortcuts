//! The pull requests a chat opened, found in its tool calls and bound to it
//! (coc's `processes/bind-detected-pull-requests.ts` and
//! `bindDetectedSandboxPullRequests`): the pages bind one only while somebody
//! has the chat open.

use std::sync::{Arc, LazyLock};

use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::access::build_policy;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::shared_git::pull_requests::{
    calls_of_turns, detect, synthetic_remote, DetectedPullRequest,
};
use coc_native_core::shared_git::resolve_canonical_origin;
use coc_native_core::sqlite::Database;
use coc_native_core::store::chat_bindings::{BoundTo, ChatBindings};
use coc_native_core::store::process_ops::get_conversation_turns_json;
use serde_json::Value;

use super::project_service::{items, text, with_database, Known};
use super::pull_request_state::{bare, origin_id, Remotes};
use super::sandbox_reads::{rule, sandbox_record};
use super::{failed, Answer};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::Read;

const SANDBOX_PREFIX: &str = "sandbox-";

/// The remotes of the repos registered without one.
static REMOTES: LazyLock<Arc<Remotes>> = LazyLock::new(Arc::default);

/// A pull request this server knows, by its repo's origin.
#[derive(Clone, Debug, PartialEq)]
pub struct Opened {
    pub origin: String,
    pub number: String,
}

/// Bind the pull requests that `chat` of `workspace` opened to it, and answer
/// them. One of a sandbox's repo keeps the chat it was bound to before, and is
/// then left out.
pub async fn bind(
    chats: &ChatDatabase,
    workspace: String,
    chat: String,
) -> Result<Vec<Opened>, String> {
    let bound = with_database(chats, move |database, data_dir| {
        let turns = get_conversation_turns_json(database, &chat)
            .map_err(|error| failed("reading the chat's turns", error))?;
        let turns: Value = serde_json::from_str(&turns)
            .map_err(|error| failed("reading the chat's turns", error))?;
        let calls = calls_of_turns(&turns);
        if detect(&calls, None).is_empty() {
            return Ok(Vec::new());
        }
        let known = Known::read(database, data_dir)?;
        let task = bare(&chat);
        let mut bound = in_repos(database, &known, &workspace, &task, &calls)?;
        for opened in in_sandbox(database, &workspace, &task, &calls)? {
            if !bound.contains(&opened) {
                bound.push(opened);
            }
        }
        Ok(bound)
    });
    bound.await.map_err(reason)
}

/// The pull requests that `chat` opened, as the sandbox's rules take them.
pub fn opened_by(database: &Database, chat: &str) -> Result<Vec<Js>, String> {
    let turns = get_conversation_turns_json(database, chat).map_err(|error| error.to_string())?;
    let turns: Value = serde_json::from_str(&turns).map_err(|error| error.to_string())?;
    Ok(detect(&calls_of_turns(&turns), None).iter().map(facts).collect())
}

/// Bind pull request `number` to `chat`: of the registered repo, or of `origin`
/// when the repo is a sandbox's. With `keep` it stays with the chat it was bound
/// to before. Answers `{originId, prId, taskId}`; `Undef` for an unknown repo.
pub async fn bind_one(
    chats: &ChatDatabase,
    (repo, origin, number): (String, Option<String>, String),
    chat: String,
    keep: bool,
) -> Result<Js, String> {
    let bound = with_database(chats, move |database, data_dir| {
        let origin = match origin {
            Some(origin) => origin,
            None => match Known::read(database, data_dir)?.get(&repo) {
                Some(repo) => origin_id(database, &REMOTES, repo)?,
                None => return Ok(Js::Undef),
            },
        };
        let bindings = ChatBindings::new(database.clone(), BoundTo::PullRequest);
        let (task, now) = (bare(&chat), iso_from_millis(now_millis()));
        let owner = database.transaction(|| {
            if let Some(known) = bindings.get(&origin, &number)?.filter(|_| keep) {
                return Ok(known.task_id);
            }
            bindings.bind(&origin, &number, &task, &now).map(|()| task.clone())
        });
        Ok(Js::obj(vec![
            ("originId", Js::Str(origin)),
            ("prId", Js::Str(number)),
            ("taskId", Js::Str(owner.map_err(bindings_failed)?)),
        ]))
    });
    bound.await.map_err(reason)
}

/// The repos of `project`: the `ids` of all, and the `live` ones with their
/// real folders. Fails when the project can't be read.
pub async fn project_repos(chats: &ChatDatabase, project: String) -> Result<Js, String> {
    let repos = with_database(chats, move |database, data_dir| {
        let known = Known::read(database, data_dir)?;
        let members = known.run("resolveMembers", &project, vec![("strict", Js::Bool(true))])?;
        let mut ids: Vec<Js> = Vec::new();
        for id in items(&members).iter().map(|member| member.prop("workspaceId")) {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        let policy = build_policy(&members).map_err(|error| {
            failed("reading the project", error.to_js().prop("message").js_string())
        })?;
        Ok(Js::obj(vec![("ids", Js::Arr(ids)), ("live", policy.prop("liveMembers"))]))
    });
    repos.await.map_err(reason)
}

/// Why `with_database` has no answer.
pub(crate) fn reason(answer: Answer) -> String {
    match answer {
        Answer::Error(error) => error.message,
        _ => "the chat database is not open".to_owned(),
    }
}

fn bindings_failed(error: impl std::fmt::Display) -> Answer {
    failed("binding a pull request to its chat", error)
}

/// Those of the chat's repo, or of its project's repos that are still there.
fn in_repos(
    database: &Database,
    known: &Known,
    workspace: &str,
    task: &str,
    calls: &[Value],
) -> Read<Vec<Opened>> {
    let mut bound = Vec::new();
    if known.get(workspace).is_none() {
        return Ok(bound);
    }
    let repos = match is_group_id(workspace) {
        true => {
            let members = known.run("resolveMembers", workspace, vec![("strict", Js::Bool(true))])?;
            let live = items(&members).iter().filter(|member| !member.prop("stale").truthy());
            live.map(|member| text(member, "workspaceId")).collect()
        }
        false => vec![workspace.to_owned()],
    };
    let bindings = ChatBindings::new(database.clone(), BoundTo::PullRequest);
    for repo in repos.iter().filter_map(|id| known.get(id)) {
        let origin = origin_id(database, &REMOTES, repo)?;
        for pr in detect(calls, None) {
            let opened = Opened { origin: origin.clone(), number: pr.number.to_string() };
            if !belongs(&pr, &text(repo, "id"), &origin)? || bound.contains(&opened) {
                continue;
            }
            let now = iso_from_millis(now_millis());
            bindings.bind(&origin, &opened.number, task, &now).map_err(bindings_failed)?;
            bound.push(opened);
        }
    }
    Ok(bound)
}

fn belongs(pr: &DetectedPullRequest, repo: &str, origin: &str) -> Read<bool> {
    let Some(remote) = synthetic_remote(pr) else { return Ok(false) };
    let found = resolve_canonical_origin(Some(&remote), Some(repo));
    Ok(found.map_err(|error| failed("finding a pull request's repo", error))?.origin_id == origin)
}

/// Those of the sandbox's repos, which are not registered.
fn in_sandbox(
    database: &Database,
    workspace: &str,
    task: &str,
    calls: &[Value],
) -> Read<Vec<Opened>> {
    let Some(sandbox) = workspace.strip_prefix(SANDBOX_PREFIX) else { return Ok(Vec::new()) };
    let sandbox_failed = |error: String| failed("reading the chat's sandbox", error);
    let record = sandbox_record(database, sandbox).map_err(sandbox_failed)?;
    if record.is_nullish() {
        return Ok(Vec::new());
    }
    let prs = detect(calls, None).iter().map(facts).collect();
    let args = Js::obj(vec![("record", record), ("prs", Js::Arr(prs))]);
    let owners = rule("pullRequests.owners", args).map_err(sandbox_failed)?;
    let bindings = ChatBindings::new(database.clone(), BoundTo::PullRequest);
    let mut bound = Vec::new();
    for owner in items(&owners) {
        let origin = text(owner, "originId");
        let opened = Opened { origin, number: owner.prop("number").js_string() };
        let now = iso_from_millis(now_millis());
        // Two chats of a sandbox may end at the same time.
        let mine = database.transaction(|| match bindings.get(&opened.origin, &opened.number)? {
            Some(binding) => Ok(binding.task_id == task),
            None => bindings.bind(&opened.origin, &opened.number, task, &now).map(|()| true),
        });
        if mine.map_err(bindings_failed)? {
            bound.push(opened);
        }
    }
    Ok(bound)
}

/// A found pull request as the sandbox's rules take it.
fn facts(pr: &DetectedPullRequest) -> Js {
    Js::obj(vec![
        ("number", Js::Num(pr.number)),
        ("url", Js::str(&*pr.url)),
        ("provider", Js::str(&*pr.provider)),
        ("owner", Js::opt_str(pr.owner.as_deref())),
        ("repo", Js::opt_str(pr.repo.as_deref())),
        ("organization", Js::opt_str(pr.organization.as_deref())),
        ("project", Js::opt_str(pr.project.as_deref())),
    ])
}
