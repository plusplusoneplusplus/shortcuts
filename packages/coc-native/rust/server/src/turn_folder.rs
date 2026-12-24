//! The folder a chat works in, there and ready, when no Node server runs
//! ([`crate::own_answers`]): a sandbox that was put aside comes back before a
//! message is sent to its chat, before a task of it is queued and before its
//! turn starts, or why it can't is the answer. As coc's
//! `ensureReadyForWorkspace` in `server/sandboxes/sandbox-service.ts`, asked by
//! the queries `message-prepare` and `queue-workspace` and by
//! [`crate::turn_context`].

use std::path::Path;

use coc_native_core::forge_skills::{node_fs, node_path};
use coc_native_core::llm_tools::Host;
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::engine::Refusal;
use coc_native_core::shared_runtime::SANDBOX_CLOSED;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{
    get_all_processes_json, get_workspaces_json, register_workspace_json, update_process_json,
};
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::live_config::LiveConfig;
use crate::queue_place::SANDBOX_PREFIX;
use crate::sandboxes::Sandboxes;
use crate::services::sandbox_messages::items;
use crate::services::sandbox_reads::{rule, sandbox_record};
use crate::services::sandbox_service::blocking;
use crate::services::sandbox_writes::HOSTING_OFF;
use crate::stores::Stores;

/// Gets the folders of chats ready.
#[derive(Clone)]
pub struct TurnFolders {
    chats: Option<ChatDatabase>,
    sandboxes: Option<Sandboxes>,
    settings: Option<LiveConfig>,
}

fn refusal(status: u16, message: impl Into<String>) -> Refusal {
    Refusal { status: Some(status), message: message.into() }
}

fn broken(message: impl Into<String>) -> Refusal {
    Refusal { status: None, message: message.into() }
}

fn closed() -> Refusal {
    refusal(410, SANDBOX_CLOSED)
}

/// `previous` as it is in the sandbox of `record` now; its root for `Undef`.
fn path_in(record: &Js, previous: Js) -> Result<Js, String> {
    let sandbox = Js::obj(vec![("id", record.prop("id")), ("rootPath", record.prop("rootPath"))]);
    let cwd = std::env::current_dir().unwrap_or_default();
    let cwd = Js::str(&*cwd.to_string_lossy());
    let args = vec![("cwd", cwd), ("sandbox", sandbox), ("previous", previous)];
    rule("paths.sandbox", Js::obj(args))
}

/// The record's repos with their paths as they are now, each a worktree.
fn repos_now(record: &Js) -> Result<Vec<Js>, String> {
    path_in(record, Js::Undef)?;
    let repo_now = |repo: &Js| {
        let path = path_in(record, repo.prop("path"))?;
        let git = node_path::join(&[&path.js_string(), ".git"]);
        let kind = std::fs::symlink_metadata(&git)
            .map_err(|error| node_fs::node_error(&error, "lstat", Some(&git), None))?;
        if !kind.is_file() {
            return Err("The sandbox repository is not a worktree".to_owned());
        }
        Ok(repo.spread(vec![("path", path)]))
    };
    items(&record.prop("repos")).iter().map(repo_now).collect()
}

impl TurnFolders {
    pub fn new(stores: &Stores) -> Self {
        Self {
            chats: stores.chats.clone(),
            sandboxes: stores.sandboxes.clone(),
            settings: stores.settings.clone(),
        }
    }

    /// The answer to `message-prepare`: nothing, or why the message can't be
    /// sent (coc's `prepareWorkspaceForSend`).
    pub async fn before_message(&self, workspace: &str) -> Value {
        match self.ready(workspace).await {
            Ok(_) => json!({}),
            Err(no) if no.message == SANDBOX_CLOSED => {
                json!({ "refused": no.message, "status": 410, "code": "SANDBOX_CLOSED" })
            }
            Err(no) => json!({
                "refused": format!("Could not restore this chat's sandbox: {}", no.message),
                "status": no.status.unwrap_or(500),
                "code": "SANDBOX_RESTORE_FAILED",
            }),
        }
    }

    /// The answer to `queue-workspace`: this process's folder and the sandbox
    /// behind `workspace`, or why nothing can be queued for it.
    pub async fn before_queueing(&self, workspace: &str) -> Value {
        let sandbox = match self.ready(workspace).await {
            Ok(sandbox) => sandbox,
            Err(no) => return json!({ "refused": no.message }),
        };
        let text = |record: &Js, key: &str| record.prop(key).js_string();
        json!({
            "cwd": std::env::current_dir().unwrap_or_default(),
            "sandbox": sandbox.map(|record| json!({
                "id": text(&record, "id"),
                "workspaceId": text(&record, "workspaceId"),
                "rootPath": text(&record, "rootPath"),
            })),
        })
    }

    /// Where a turn that ran in `folder` runs now. The error is the chat's.
    pub async fn before_turn(&self, workspace: &str, folder: &str) -> Result<String, String> {
        let ready = self.ready(workspace).await.map_err(|no| no.message);
        let place = ready.and_then(|sandbox| match sandbox {
            Some(record) => path_in(&record, Js::str(folder)).map(|path| path.js_string()),
            None => Ok(folder.to_owned()),
        });
        place.map_err(|message| match message == SANDBOX_CLOSED {
            true => message,
            false => format!("Could not prepare this chat's sandbox: {message}"),
        })
    }

    /// The record of the sandbox behind `workspace` with its checkout there;
    /// `None` for any other repo. Runs to its end also when nobody waits.
    async fn ready(&self, workspace: &str) -> Result<Option<Js>, Refusal> {
        let Some(id) = workspace.strip_prefix(SANDBOX_PREFIX) else { return Ok(None) };
        let (own, id, workspace) = (self.clone(), id.to_owned(), workspace.to_owned());
        let work = tokio::spawn(async move { own.brought_back(id, workspace).await });
        work.await.unwrap_or_else(|error| Err(broken(error.to_string()))).map(Some)
    }

    async fn record(&self, id: &str) -> Result<Js, Refusal> {
        let id = id.to_owned();
        self.read(move |database| sandbox_record(database, &id)).await
    }

    async fn brought_back(&self, id: String, workspace: String) -> Result<Js, Refusal> {
        let mut record = self.record(&id).await?;
        if record.prop("workspaceId") != Js::str(&workspace) {
            return Err(closed());
        }
        let status = record.prop("status");
        let root = record.prop("rootPath").js_string();
        let hosting = || {
            let config = self.settings.as_ref().and_then(LiveConfig::snapshot)?.config;
            Some(config.prop("sandboxes").prop("hostEnabled") == Js::Bool(true))
        };
        let is_there = status == Js::str("ready") && Path::new(&root).exists();
        if !is_there && !record.prop("local").truthy() && hosting() != Some(true) {
            return Err(refusal(403, HOSTING_OFF));
        }
        let engine = self.sandboxes.as_ref().and_then(Sandboxes::opened);
        let (engine, host) =
            engine.ok_or_else(|| refusal(503, "The sandboxes are still being opened"))?;
        let named = || Js::obj(vec![("id", Js::str(&id))]);
        if status == Js::str("preparing") {
            engine.call("waitForPrepared", named()).await?;
        }
        record = engine.call("ensureReady", named()).await.map_err(|no| match no.status {
            // Gone for good: no record left, or its branch is nowhere.
            Some(404 | 410) => closed(),
            _ => no,
        })?;
        let of = record.clone();
        let repos = blocking(move || repos_now(&of)).await.map_err(|error| {
            let message = "This chat's sandbox checkout is missing or inaccessible";
            refusal(410, format!("{message}: {error}"))
        })?;
        let repos = Js::Arr(repos);
        let moved = repos != record.prop("repos");
        record.set("repos", repos);
        let of = record.clone();
        let chats = self.read(move |database| moved_chats(database, &of)).await?;
        if moved {
            host.call("putRecord", vec![record.clone()]).await.map_err(|e| broken(e.message))?;
        }
        let of = record.clone();
        self.read(move |database| rebind(database, &of, &chats)).await?;
        Ok(record)
    }

    async fn read<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, String> + Send + 'static,
    ) -> Result<T, Refusal> {
        let database = self.chats.as_ref().and_then(ChatDatabase::get);
        let database = database.ok_or_else(|| broken("the chat database is not open"))?;
        blocking(move || work(&database)).await.map_err(broken)
    }
}

/// The sandbox's chats that were saved with another folder than theirs is now.
fn moved_chats(database: &Database, record: &Js) -> Result<Vec<(String, Js)>, String> {
    let filter = ProcessFilter {
        workspace_id: Some(record.prop("workspaceId").js_string()),
        exclude_conversation: true,
        ..ProcessFilter::default()
    };
    let chats = get_all_processes_json(database, &filter, true).map_err(|e| e.to_string())?;
    let chats = Js::parse(&chats).ok_or("the stored chats are not JSON")?;
    let mut moved = Vec::new();
    for chat in items(&chats) {
        let saved = chat.prop("workingDirectory");
        let folder = path_in(record, saved.clone())?;
        if folder != saved {
            moved.push((chat.prop("id").js_string(), folder));
        }
    }
    Ok(moved)
}

/// Registers the sandbox's hidden repo where it is now, and its chats too.
fn rebind(database: &Database, record: &Js, chats: &[(String, Js)]) -> Result<(), String> {
    let (id, root) = (record.prop("workspaceId"), record.prop("rootPath"));
    let all = get_workspaces_json(database).map_err(|error| error.to_string())?;
    let all = Js::parse(&all).ok_or("the saved repos are not readable")?;
    if !items(&all).iter().any(|repo| repo.prop("id") == id && repo.prop("rootPath") == root) {
        let workspace = Js::obj(vec![
            ("id", id),
            ("name", record.prop("title")),
            ("rootPath", root),
            ("virtual", Js::Bool(true)),
        ]);
        register_workspace_json(database, &workspace.stringify().unwrap_or_default())
            .map_err(|error| error.to_string())?;
    }
    for (chat, folder) in chats {
        let change = Js::obj(vec![("workingDirectory", folder.clone())]);
        let change = change.stringify().unwrap_or_default();
        update_process_json(database, chat, &change, &["workingDirectory".to_owned()])
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}
