//! N-API bindings for what a project shows across its repos
//! (`core::project_activity`): the aggregated chat list, usage,
//! notifications, group search and MCP servers, and the chats it owns.
//! `src/project-activity.ts`, `src/project-chat-feed.ts` and
//! `src/workspace-mcp.ts` wrap them. Values cross as JSON text.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use coc_native_core::project_activity::chats::{self, ProjectChats};
use coc_native_core::project_activity::feed::{ChatFeed, FeedError};
use coc_native_core::project_activity::notifications::{Change, Notifier, RemoteChange};
use coc_native_core::project_activity::{run, usage};
use coc_native_core::ralph::json::Js;
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn parse(json: &str) -> Result<Js> {
    Js::parse(json).ok_or_else(|| Error::new(Status::InvalidArg, "invalid project activity JSON"))
}

fn json(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".into())
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Runs one stateless operation (`op` names it; see
/// `project_activity::run`). Answers `null` for no value.
#[napi]
pub fn project_activity_run(op_json: String) -> Result<String> {
    run(&parse(&op_json)?).map(|value| json(&value)).map_err(Error::from_reason)
}

/// The files under a folder.
#[napi(object)]
pub struct FolderSize {
    pub count: f64,
    pub bytes: f64,
}

/// Number and total size of the files under `dir` (0 when it is missing),
/// counted on the blocking pool.
#[napi]
pub async fn project_folder_size(dir: String) -> Result<FolderSize> {
    let count = move || usage::folder_size(&PathBuf::from(dir));
    let (count, bytes) = napi::tokio::task::spawn_blocking(count)
        .await
        .map_err(|error| Error::from_reason(error.to_string()))?;
    Ok(FolderSize { count: count as f64, bytes: bytes as f64 })
}

/// What a project reads and moves in the process database.
#[napi]
pub struct NativeProjectChats {
    chats: ProjectChats,
}

#[napi]
impl NativeProjectChats {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Self {
        Self { chats: ProjectChats::new(database.database.clone()) }
    }

    /// `[chat id, snippet]` of each chat of the workspace whose messages hold
    /// every word of `query`.
    #[napi]
    pub fn search(&self, workspace_id: String, query: String) -> Result<Vec<Vec<String>>> {
        let hits = self.chats.search(&workspace_id, &query).map_err(to_napi_error)?;
        Ok(hits.into_iter().map(|(id, snippet)| vec![id, snippet]).collect())
    }

    /// `[chat id, folder id, folder name]` of each chat in a shown folder.
    #[napi]
    pub fn folders(&self, workspace_id: String) -> Result<Vec<Vec<String>>> {
        let folders = self.chats.folders(&workspace_id).map_err(to_napi_error)?;
        Ok(folders.into_iter().map(Vec::from).collect())
    }

    /// The tasks bound to a pull request of any repo, with how many.
    #[napi]
    pub fn pull_request_counts(&self, task_ids: Vec<String>) -> Result<Vec<TaskPullRequests>> {
        let counts = self.chats.pull_request_counts(&task_ids).map_err(to_napi_error)?;
        Ok(counts
            .into_iter()
            .map(|(task_id, count)| TaskPullRequests { task_id, count: count as f64 })
            .collect())
    }

    /// Moves idle chats between repos and the projects that own them (see
    /// `chats::ProjectChats::reconcile`); answers the moves made.
    #[napi]
    pub fn reconcile(
        &self,
        owners: Vec<Vec<String>>,
        registered: Vec<String>,
        pads_collection: String,
    ) -> Result<String> {
        let owners: Vec<(String, String)> = owners
            .into_iter()
            .filter_map(|pair| <[String; 2]>::try_from(pair).ok())
            .map(|[repo, project]| (repo, project))
            .collect();
        let registered: HashSet<String> = registered.into_iter().collect();
        let moves =
            self.chats.reconcile(&owners, &registered, &pads_collection).map_err(to_napi_error)?;
        Ok(json(&Js::Arr(moves.iter().map(chats::move_js).collect())))
    }
}

/// How many pull requests a task is bound to.
#[napi(object)]
pub struct TaskPullRequests {
    pub task_id: String,
    pub count: f64,
}

/// One request's aggregated chat list (see `feed::ChatFeed`).
#[napi]
pub struct NativeProjectChatFeed {
    feed: Mutex<ChatFeed>,
}

#[napi]
impl NativeProjectChatFeed {
    #[napi(constructor)]
    pub fn new(workspace_ids: Vec<String>, query_json: String) -> Result<Self> {
        Ok(Self { feed: Mutex::new(ChatFeed::new(workspace_ids, parse(&query_json)?)) })
    }

    #[napi]
    pub fn is_selected(&self, source: u32) -> bool {
        locked(&self.feed).is_selected(source as usize)
    }

    #[napi]
    pub fn fail(&self, source: u32) {
        locked(&self.feed).fail(source as usize);
    }

    #[napi]
    pub fn add_queue(&self, source: u32, queue_json: String) -> Result<()> {
        locked(&self.feed).add_queue(source as usize, &parse(&queue_json)?);
        Ok(())
    }

    #[napi]
    pub fn add_chats(&self, source: u32, heads_json: String) -> Result<String> {
        Ok(json(&locked(&self.feed).add_chats(source as usize, &parse(&heads_json)?)))
    }

    #[napi]
    pub fn add_active(&self, source: u32, chats_json: String) -> Result<()> {
        locked(&self.feed).add_active(source as usize, &parse(&chats_json)?);
        Ok(())
    }

    /// `hits`: the ids whose messages match, when there is a search.
    #[napi]
    pub fn finish(&self, source: u32, hits: Option<Vec<String>>) {
        let hits: Option<HashSet<String>> = hits.map(|hits| hits.into_iter().collect());
        locked(&self.feed).finish(source as usize, hits.as_ref());
    }

    /// The page, or `{"error": "stale" | "invalid"}` for a cursor that is not
    /// this list's.
    #[napi]
    pub fn page(&self) -> String {
        let page = locked(&self.feed).page().unwrap_or_else(|error| {
            let kind = match error {
                FeedError::Stale => "stale",
                FeedError::InvalidCursor => "invalid",
            };
            Js::obj(vec![("error", Js::str(kind))])
        });
        json(&page)
    }

    /// The workspace each chat is listed from; null when it is not listed.
    #[napi]
    pub fn owners_of(&self, ids_json: String) -> Result<String> {
        Ok(json(&locked(&self.feed).owners_of(&parse(&ids_json)?)))
    }

    /// Unread finished chats of a source. `heads_json` when they were not
    /// added.
    #[napi]
    pub fn unread(
        &self,
        source: u32,
        seen_json: String,
        heads_json: Option<String>,
    ) -> Result<u32> {
        let heads = heads_json.as_deref().map(parse).transpose()?;
        let seen = parse(&seen_json)?;
        Ok(locked(&self.feed).unread(source as usize, &seen, heads.as_ref()) as u32)
    }

    #[napi]
    pub fn counts(&self, unread: Option<f64>) -> String {
        json(&locked(&self.feed).counts(Js::opt_num(unread)))
    }
}

/// What changed in a chat that may notify.
#[napi(object)]
pub struct ProjectChatChange {
    /// `ask`, `decision`, `failed` or `finished`.
    pub change: String,
    /// The decision card that opened (local chats).
    pub decision_id: Option<String>,
}

/// What each chat looked like last (see `notifications::Notifier`).
#[napi]
#[derive(Default)]
pub struct NativeProjectNotifier {
    notifier: Mutex<Notifier>,
}

#[napi]
impl NativeProjectNotifier {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Notes a chat's state; answers what changed since the last one.
    #[napi]
    pub fn changed(
        &self,
        id: String,
        status: String,
        asks: u32,
        open_decision_ids: Vec<String>,
    ) -> Option<ProjectChatChange> {
        let change =
            locked(&self.notifier).changed(id, status, f64::from(asks), open_decision_ids)?;
        let (change, decision_id) = match change {
            Change::Ask => ("ask", None),
            Change::Decision(id) => ("decision", Some(id)),
            Change::Failed => ("failed", None),
            Change::Finished => ("finished", None),
        };
        Some(ProjectChatChange { change: change.into(), decision_id })
    }

    /// The same for a thread's chat on another server, named by `key`.
    #[napi]
    pub fn remote_changed(
        &self,
        key: String,
        status: String,
        end_time: String,
        asks: u32,
        open_decisions: u32,
    ) -> Option<ProjectChatChange> {
        let (asks, decisions) = (f64::from(asks), f64::from(open_decisions));
        let change =
            locked(&self.notifier).remote_changed(key, status, end_time, asks, decisions)?;
        let change = match change {
            RemoteChange::Ask => "ask",
            RemoteChange::Decision => "decision",
            RemoteChange::Failed => "failed",
            RemoteChange::Finished => "finished",
        };
        Some(ProjectChatChange { change: change.into(), decision_id: None })
    }
}
