//! The git worktrees CoC made for a repo's isolated runs: `GitService/ListWorktrees`
//! and `Run {remove_worktree}`, over `coc_native_core::worktrees`, which the
//! Node server runs through the addon.
//!
//! Answered here while this front owns the chat database, which has the
//! records. Whether the `gitWorktreeExecution` setting is on is Node's to say:
//! its config can change while it runs.

use coc_api::v1::{ListWorktreesRequest, ListWorktreesResponse, RunResponse, Worktree};
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::forge_git::safe_directory;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::workspaces::OpError;
use coc_native_core::worktrees::Worktrees;
use serde::Deserialize;
use serde_json::json;

use super::git_service::{invalid, time};
use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::rpc::{query_as, repo_root, Upstream};

pub fn register(registry: &mut Registry, chats: &ChatDatabase, node: &Upstream) {
    let (chats, node) = (chats.clone(), node.clone());
    registry.register_unary("coc.v1.GitService/ListWorktrees", move |req| {
        list(chats.clone(), node.clone(), req)
    });
}

/// Node's answer to `git-worktrees`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Setting {
    enabled: bool,
    data_dir: String,
}

/// The stored worktrees; `None` while the setting is off.
pub(super) async fn open(
    database: Database,
    node: &Upstream,
) -> Result<Option<Worktrees>, Answer> {
    let setting: Setting = query_as(node, "git-worktrees", &json!({}))
        .await
        .map_err(|error| node_query_failed("asking whether worktrees are on", error))?;
    if !setting.enabled {
        return Ok(None);
    }
    let worktrees = Worktrees::new(database, setting.data_dir);
    worktrees.map(Some).map_err(|error| failed("opening the stored worktrees", error))
}

/// Newest first; empty while the setting is off.
async fn list(
    chats: ChatDatabase,
    node: Upstream,
    req: ListWorktreesRequest,
) -> Result<ListWorktreesResponse, Answer> {
    repo_root(node.addr, &req.repo_id).await?;
    let Some(worktrees) = open(chats.get().ok_or(Answer::Decline)?, &node).await? else {
        return Ok(ListWorktreesResponse::default());
    };
    let records = tokio::task::spawn_blocking(move || worktrees.list(&req.repo_id));
    let records = records
        .await
        .map_err(|error| failed("listing the worktrees", error))?
        .map_err(|error| failed("listing the worktrees", error.message))?;
    Ok(ListWorktreesResponse { worktrees: records.iter().map(worktree).collect() })
}

/// Remove a worktree's checkout, never forced; its branch stays.
pub(super) async fn remove(
    chats: &ChatDatabase,
    node: &Upstream,
    repo_id: String,
    id: String,
) -> Result<RunResponse, Answer> {
    let root = repo_root(node.addr, &repo_id).await?;
    if id.is_empty() {
        return Err(invalid("Missing worktree ID"));
    }
    let Some(worktrees) = open(chats.get().ok_or(Answer::Decline)?, node).await? else {
        return Err(invalid("Git worktree execution is not enabled"));
    };
    let safe_directory = safe_directory::entry_for(&root).await;
    // Runs to its end also when the client goes away.
    let removed = tokio::task::spawn_blocking(move || {
        worktrees.remove(&repo_id, &id, Some(&RepoGit::open(root, safe_directory)))
    });
    let removed = removed.await.map_err(|error| failed("removing the worktree", error))?;
    let removed = removed.map_err(refused)?;
    Ok(RunResponse {
        success: true,
        worktree: Some(worktree(&removed.prop("worktree"))),
        already_removed: removed.prop("alreadyCleaned").truthy(),
        ..Default::default()
    })
}

fn refused(error: OpError) -> Answer {
    let code = match error.status {
        Some(400) => Code::InvalidArgument,
        Some(404) => Code::NotFound,
        Some(409) => Code::Aborted,
        _ => return failed("removing the worktree", error.message),
    };
    ConnectError::new(code, error.message).into()
}

fn worktree(record: &Js) -> Worktree {
    let text = |key: &str| match record.prop(key) {
        Js::Str(text) => text,
        _ => String::new(),
    };
    Worktree {
        id: text("id"),
        path: text("path"),
        branch: text("branch"),
        base_ref: text("baseRef"),
        base_sha: text("baseSha"),
        created_at: time(&text("createdAt")),
        source_dirty: record.prop("sourceDirty").truthy(),
        source_dirty_warning: text("sourceDirtyWarning"),
        chat_id: text("processId"),
        ralph_session_id: text("ralphSessionId"),
        status: text("status"),
        cleaned_at: time(&text("cleanedAt")),
    }
}
