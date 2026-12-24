//! Where a chat task goes when it is queued the way coc's queue router queues
//! it (`MultiRepoQueueRouter.enqueueAdmitted` in
//! `server/queue/multi-repo-queue-router.ts`): change both.
//!
//! The router, before it puts a task in a queue:
//! - finds the task's workspace: that of the chat it goes on with
//!   (`metadata.workspaceId`), else the task's `payload.workspaceId`, else its
//!   `repoId`;
//! - has a sandbox chat's checkout ready (`prepareChatWorkspace`: the sandbox
//!   service's `ensureReadyForWorkspace`, which restores and checks the
//!   checkout and may refuse, for example when the sandbox is closed). Node
//!   does that, so it is asked (`queue-workspace`, answered by
//!   `server/queue/front-queue.ts`, and without Node by
//!   [`crate::turn_folder`]); the answer has the sandbox and Node's
//!   working directory. The preparer only ever has a sandbox for a
//!   `sandbox-` workspace, so Node is not asked for any other;
//! - then a sandbox task runs in its sandbox: its `workingDirectory` and
//!   `folderPath` are moved there (core `sandboxes` `paths.execution`, with
//!   the chat's saved folder as the one before), its `repoId` is the sandbox's
//!   workspace and its queue is the sandbox's root;
//! - any other task's queue is its `payload.workingDirectory`, else its
//!   workspace's folder (written back as `workingDirectory`), else Node's
//!   `process.cwd()` (not the global workspace's folder, which Node's
//!   `queue-add` falls back to by itself).
//!
//! [`place`] changes the task as the router does and answers the queue's
//! root, which goes to Node's `queue-add` as `root`. Any failure is a refusal
//! with why: nothing is queued yet.

use coc_native_core::forge_skills::node_path;
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::run_ready;
use coc_native_core::store::process_ops::{get_process_head_json, get_workspaces_json};
use serde::Deserialize;
use serde_json::json;

use crate::chat_database::ChatDatabase;
use crate::rpc::{self, Upstream};
use crate::services::sandbox_service::NoHost;

/// The workspaces of the sandboxes (`SANDBOX_WORKSPACE_PREFIX`).
pub const SANDBOX_PREFIX: &str = "sandbox-";
/// The internal query that prepares a chat's workspace.
pub const QUERY: &str = "queue-workspace";

/// What Node answers to [`QUERY`].
#[derive(Deserialize)]
#[serde(untagged)]
enum Prepared {
    /// The preparation failed: Node's message, word for word.
    Refused {
        refused: String,
    },
    Ready {
        cwd: String,
        sandbox: Option<Sandbox>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sandbox {
    id: String,
    workspace_id: String,
    root_path: String,
}

/// Change `task` as the router does before it queues it, and answer the root
/// of the queue it goes to; or why it can't be queued.
pub async fn place(chats: &ChatDatabase, node: &Upstream, task: &mut Js) -> Result<String, String> {
    let mut payload = task.prop("payload");
    let chat = task.get("processId").filter(|id| !id.is_nullish()).cloned();
    let chat = chat.unwrap_or_else(|| payload.prop("processId"));
    let owner = match chat {
        Js::Str(chat) => {
            let read =
                chats.transaction(move |database| get_process_head_json(database, &chat, true));
            let head = read.await.map_err(|error| format!("Could not read the chat: {error}"))?;
            head.as_deref().and_then(Js::parse)
        }
        _ => None,
    };
    let owner = owner.unwrap_or(Js::Undef);
    let workspace = [owner.prop("metadata").prop("workspaceId"), payload.prop("workspaceId")]
        .into_iter()
        .find(|id| !id.is_nullish())
        .unwrap_or_else(|| task.prop("repoId"));
    let workspace = match workspace {
        Js::Str(workspace) => Some(workspace),
        _ => None,
    };
    let mut cwd = None;
    if let Some(workspace) = workspace.as_deref().filter(|id| id.starts_with(SANDBOX_PREFIX)) {
        let (node_cwd, sandbox) = prepared(node, Some(workspace)).await?;
        if let Some(sandbox) = sandbox {
            let previous = [owner.prop("workingDirectory"), payload.prop("workingDirectory")]
                .into_iter()
                .find(|path| !path.is_nullish())
                .filter(|path| matches!(path, Js::Str(_)))
                .unwrap_or(Js::Undef);
            let folder = match payload.prop("folderPath") {
                folder @ Js::Str(_) => folder,
                _ => Js::Undef,
            };
            let args = Js::obj(vec![
                ("cwd", Js::str(&node_cwd)),
                (
                    "sandbox",
                    Js::obj(vec![
                        ("id", Js::str(&sandbox.id)),
                        ("rootPath", Js::str(&sandbox.root_path)),
                    ]),
                ),
                ("workingDirectory", previous),
                ("folderPath", folder),
            ]);
            let paths = run_ready("paths.execution", &args, &Js::obj(vec![]), &NoHost)
                .ok_or("the sandbox paths had to wait")?
                .map_err(|error| error.message)?;
            payload.set("workingDirectory", paths.prop("workingDirectory"));
            payload.set("folderPath", paths.prop("folderPath"));
            task.set("payload", payload);
            task.set("repoId", Js::str(&sandbox.workspace_id));
            return Ok(sandbox.root_path);
        }
        cwd = Some(node_cwd);
    }
    if let Js::Str(root) = payload.prop("workingDirectory") {
        if !root.is_empty() {
            return Ok(root);
        }
    }
    if let Js::Str(workspace) = payload.prop("workspaceId") {
        let root = match workspace.is_empty() {
            true => None,
            false => folder_of(chats, workspace).await?,
        };
        if let Some(root) = root {
            let root = match node_path::is_absolute(&root) {
                true => node_path::resolve(&root, &[&root]),
                false => node_path::resolve(&known_cwd(node, &mut cwd).await?, &[&root]),
            };
            payload.set("workingDirectory", Js::str(&root));
            task.set("payload", payload);
            return Ok(root);
        }
    }
    known_cwd(node, &mut cwd).await
}

/// The folder of the registered workspace `id`, when it has one.
async fn folder_of(chats: &ChatDatabase, id: String) -> Result<Option<String>, String> {
    let all = chats.transaction(get_workspaces_json).await;
    let all = all.map_err(|error| format!("Could not read the workspaces: {error}"))?;
    let Some(Js::Arr(all)) = Js::parse(&all) else {
        return Err("Could not read the workspaces: they are not a list".into());
    };
    let found = all.into_iter().find(|workspace| workspace.prop("id") == Js::Str(id.clone()));
    Ok(found.map(|workspace| workspace.prop("rootPath")).and_then(|root| match root {
        Js::Str(root) if !root.is_empty() => Some(root),
        _ => None,
    }))
}

/// Node's working directory, asked for once.
async fn known_cwd(node: &Upstream, cwd: &mut Option<String>) -> Result<String, String> {
    if let Some(cwd) = cwd {
        return Ok(cwd.clone());
    }
    let (asked, _) = prepared(node, None).await?;
    *cwd = Some(asked.clone());
    Ok(asked)
}

/// Ask Node to have `workspace` ready.
async fn prepared(
    node: &Upstream,
    workspace: Option<&str>,
) -> Result<(String, Option<Sandbox>), String> {
    let answer = rpc::query_as::<Prepared>(node, QUERY, &json!({ "workspaceId": workspace })).await;
    match answer.map_err(|error| format!("Could not prepare the chat's workspace: {error}"))? {
        Prepared::Refused { refused } => Err(refused),
        Prepared::Ready { cwd, sandbox } => Ok((cwd, sandbox)),
    }
}
