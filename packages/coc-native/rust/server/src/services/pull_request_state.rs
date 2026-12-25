//! The `PullRequestService` calls about what this server keeps of a pull
//! request: the chat bound to it, its review progress, and a repo's recently
//! opened ones, as coc's `server/repos/pr-routes.ts` and `pr-chat-bindings.ts`
//! do. They are rows of the chat database, so Node answers while it owns that.
//!
//! The rows belong to the repo's origin, which every clone shares. A repo
//! registered without a remote gets the one its checkout has. Node hears of an
//! archived chat (`chat-changed`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use coc_api::v1::{
    update_recent_pull_requests_request::Change, GetReviewProgressRequest,
    GetReviewProgressResponse, ListPullRequestChatsRequest, ListPullRequestChatsResponse,
    ListRecentPullRequestsRequest, ListRecentPullRequestsResponse, PullRequestChat,
    RecentPullRequest, ReviewProgress, UpdatePullRequestChatRequest, UpdatePullRequestChatResponse,
    UpdateRecentPullRequestsRequest, UpdateRecentPullRequestsResponse, UpdateReviewProgressRequest,
    UpdateReviewProgressResponse,
};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::forge_queue::{to_queue_process_id, to_task_id};
use coc_native_core::ralph::json::Js;
use coc_native_core::repos::pr_review_state::{
    validate_recent_opened_input, validate_review_progress_input, PrReviewState, StorageScope,
};
use coc_native_core::schedules::js_trim;
use coc_native_core::shared_git::resolve_canonical_origin;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::chat_bindings::{BoundTo, ChatBinding, ChatBindings};
use coc_native_core::store::process::set_processes_archived;
use coc_native_core::store::process_ops::{get_process_head_json, update_workspace_json};
use coc_native_core::transcripts::json::Json;
use serde_json::json;

use super::git_service::time;
use super::project_service::{text, with_database, Known};
use super::pull_request_service::{invalid, positive, required};
use super::{failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::Read;
use crate::rpc::{send_event, Upstream};

/// How long a checkout without a remote is remembered as having none.
const NO_REMOTE_LIFE: Duration = Duration::from_secs(10 * 60);

pub(super) fn register(registry: &mut Registry, node: &Upstream, chats: &ChatDatabase) {
    let state = State { node: node.clone(), chats: chats.clone(), remotes: Arc::default() };
    let of = state.clone();
    registry.register_unary("coc.v1.PullRequestService/ListPullRequestChats", move |req| {
        of.clone().chats(req)
    });
    let of = state.clone();
    registry.register_unary("coc.v1.PullRequestService/UpdatePullRequestChat", move |req| {
        of.clone().update_chat(req)
    });
    let of = state.clone();
    registry.register_unary("coc.v1.PullRequestService/GetReviewProgress", move |req| {
        of.clone().progress(req)
    });
    let of = state.clone();
    registry.register_unary("coc.v1.PullRequestService/UpdateReviewProgress", move |req| {
        of.clone().save_progress(req)
    });
    let of = state.clone();
    registry.register_unary("coc.v1.PullRequestService/ListRecentPullRequests", move |req| {
        of.clone().recent(req)
    });
    registry.register_unary("coc.v1.PullRequestService/UpdateRecentPullRequests", move |req| {
        state.clone().update_recent(req)
    });
}

/// The remotes found in checkouts, by folder, and when each was looked for.
#[derive(Default)]
pub(crate) struct Remotes(Mutex<HashMap<String, (Option<String>, Instant)>>);

impl Remotes {
    fn of(&self, root: &str) -> Option<String> {
        let known = || self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((url, at)) = known().get(root) {
            if url.is_some() || at.elapsed() < NO_REMOTE_LIFE {
                return url.clone();
            }
        }
        let url = RepoGit::open(root, None).detect_remote_url();
        let url = url.map(|url| js_trim(&url).to_owned()).filter(|url| !url.is_empty());
        known().insert(root.to_owned(), (url.clone(), Instant::now()));
        url
    }
}

#[derive(Clone)]
struct State {
    node: Upstream,
    chats: ChatDatabase,
    remotes: Arc<Remotes>,
}

/// The origin of one registered repo, and what its rows are read with.
struct Origin<'a> {
    database: &'a Database,
    known: Known,
    remotes: &'a Remotes,
    repo_id: String,
    id: String,
}

impl State {
    /// Runs `work` for a registered repo, on a blocking thread.
    async fn run<T: Send + 'static>(
        &self,
        repo_id: String,
        work: impl FnOnce(&Origin) -> Read<T> + Send + 'static,
    ) -> Read<T> {
        let remotes = Arc::clone(&self.remotes);
        with_database(&self.chats, move |database, data_dir: PathBuf| {
            let known = Known::read(database, data_dir)?;
            let repo = known.get(&repo_id).ok_or_else(|| {
                ConnectError::new(Code::NotFound, format!("Repo {repo_id} not found"))
            })?;
            let id = origin_id(database, &remotes, repo)?;
            work(&Origin { database, known, remotes: &remotes, repo_id, id })
        })
        .await
    }

    async fn chats(
        self,
        req: ListPullRequestChatsRequest,
    ) -> Result<ListPullRequestChatsResponse, Answer> {
        required(&req.repo_id, "repo_id")?;
        self.run(req.repo_id, move |origin| {
            let bindings = origin.bindings()?;
            let found = match req.chat_id.is_empty() {
                true => bindings.list(&origin.id),
                false => bindings.list_by_task(&origin.id, &bare(&req.chat_id)),
            };
            let found = found.map_err(chats_failed)?;
            let mut chats: Vec<_> = found.iter().filter_map(chat).collect();
            chats.retain(|chat| req.number == 0 || chat.number == req.number);
            chats.sort_by_key(|chat| chat.number);
            Ok(ListPullRequestChatsResponse { chats })
        })
        .await
    }

    async fn update_chat(
        self,
        req: UpdatePullRequestChatRequest,
    ) -> Result<UpdatePullRequestChatResponse, Answer> {
        required(&req.repo_id, "repo_id")?;
        if req.archive_bound_chat && !req.chat_id.is_empty() {
            return Err(invalid("archive_bound_chat unbinds; leave chat_id empty"));
        }
        let number = positive(req.number)?;
        let archived = self
            .run(req.repo_id, move |origin| {
                let bindings = origin.bindings()?;
                if req.archive_bound_chat {
                    return archive_bound_chat(origin.database, &bindings, &origin.id, &number, chats_failed);
                }
                let now = iso_from_millis(now_millis());
                match req.chat_id.is_empty() {
                    true => bindings.unbind(&origin.id, &number).map(|_| ()),
                    false => bindings.bind(&origin.id, &number, &bare(&req.chat_id), &now),
                }
                .map_err(chats_failed)?;
                Ok(None)
            })
            .await?;
        let Some((task_id, chat_id)) = archived else {
            return Ok(UpdatePullRequestChatResponse::default());
        };
        let body = json!({ "chatId": chat_id, "change": "updated" });
        send_event(&self.node, "chat-changed", &body).await;
        Ok(UpdatePullRequestChatResponse { archived_chat_id: task_id })
    }

    async fn progress(
        self,
        req: GetReviewProgressRequest,
    ) -> Result<GetReviewProgressResponse, Answer> {
        required(&req.repo_id, "repo_id")?;
        let number = positive(req.number)?;
        required(&req.head_sha, "head_sha")?;
        self.run(req.repo_id, move |origin| {
            let repo = &origin.repo_id;
            let read = origin.state()?.read_review_progress(
                repo,
                repo,
                &number,
                &req.head_sha,
                origin.scope(),
            );
            let progress = Some(progress_of(repo, req.number, &read.map_err(progress_failed)?)?);
            Ok(GetReviewProgressResponse { progress })
        })
        .await
    }

    async fn save_progress(
        self,
        req: UpdateReviewProgressRequest,
    ) -> Result<UpdateReviewProgressResponse, Answer> {
        let progress = req.progress.ok_or_else(|| invalid("progress is required"))?;
        required(&progress.repo_id, "progress.repo_id")?;
        let number = positive(progress.number)?;
        required(&progress.head_sha, "progress.head_sha")?;
        let files = |files: Vec<String>| Json::Arr(files.into_iter().map(Json::Str).collect());
        let mut input = vec![
            ("headSha".to_owned(), Json::Str(progress.head_sha)),
            ("reviewedFiles".to_owned(), files(progress.reviewed_files)),
            ("visitedFiles".to_owned(), files(progress.visited_files)),
        ];
        if !progress.last_selected_file.is_empty() {
            input.push(("lastSelectedFile".to_owned(), Json::Str(progress.last_selected_file)));
        }
        let input = validate_review_progress_input(&Json::Obj(input)).map_err(invalid)?;
        self.run(progress.repo_id, move |origin| {
            let repo = &origin.repo_id;
            let saved = origin.state()?.write_review_progress(
                repo,
                repo,
                &number,
                &input,
                None,
                now_millis() as f64,
                origin.scope(),
            );
            let saved = saved.map_err(progress_failed)?;
            let progress = Some(progress_of(repo, progress.number, &saved)?);
            Ok(UpdateReviewProgressResponse { progress })
        })
        .await
    }

    async fn recent(
        self,
        req: ListRecentPullRequestsRequest,
    ) -> Result<ListRecentPullRequestsResponse, Answer> {
        required(&req.repo_id, "repo_id")?;
        self.run(req.repo_id, |origin| {
            let repo = &origin.repo_id;
            let listed = origin.state()?.list_recent_opened(repo, repo, origin.scope());
            let pull_requests = recent_of(repo, listed.map_err(recent_failed)?)?;
            Ok(ListRecentPullRequestsResponse { pull_requests })
        })
        .await
    }

    async fn update_recent(
        self,
        req: UpdateRecentPullRequestsRequest,
    ) -> Result<UpdateRecentPullRequestsResponse, Answer> {
        required(&req.repo_id, "repo_id")?;
        let change = req.change.ok_or_else(|| invalid("add or remove is required"))?;
        let entry = match &change {
            Change::Add(opened) => {
                let mut input = vec![
                    ("number".to_owned(), Json::Num(opened.number.into())),
                    ("title".to_owned(), Json::Str(opened.title.clone())),
                ];
                if !opened.url.is_empty() {
                    input.push(("webUrl".to_owned(), Json::Str(opened.url.clone())));
                }
                Some(validate_recent_opened_input(&Json::Obj(input)).map_err(invalid)?)
            }
            Change::Remove(number) if *number <= 0 => {
                return Err(invalid("number must be a positive integer"));
            }
            Change::Remove(_) => None,
        };
        self.run(req.repo_id, move |origin| {
            let (state, repo, scope) = (origin.state()?, &origin.repo_id, origin.scope());
            let listed = match (&entry, change) {
                (Some(entry), _) => {
                    let now = now_millis() as f64;
                    state.record_recent_opened(repo, repo, entry, None, now, scope)
                }
                (None, Change::Remove(number)) => {
                    state.remove_recent_opened(repo, repo, number.into(), scope)
                }
                (None, Change::Add(_)) => unreachable!("an added pull request has an entry"),
            };
            let pull_requests = recent_of(repo, listed.map_err(recent_failed)?)?;
            Ok(UpdateRecentPullRequestsResponse { pull_requests })
        })
        .await
    }
}

impl Origin<'_> {
    fn scope(&self) -> StorageScope<'_> {
        StorageScope::Origin(Some(&self.id))
    }

    fn state(&self) -> Read<PrReviewState> {
        PrReviewState::new(self.database.clone())
            .map_err(|error| failed("opening the pull request state", error))
    }

    /// The bindings, after moving in the rows that were kept under the id of a
    /// clone, before origins were used.
    fn bindings(&self) -> Read<ChatBindings> {
        let mut clones = Vec::new();
        for repo in self.known.all() {
            if origin_id(self.database, self.remotes, repo)? == self.id {
                clones.push(text(repo, "id"));
            }
        }
        let bindings = ChatBindings::new(self.database.clone(), BoundTo::PullRequest);
        bindings.migrate(&self.id, &clones).map_err(chats_failed)?;
        Ok(bindings)
    }
}

/// The chat a binding's id names: a queued chat is kept as `queue_<task id>`.
pub(super) fn bound_chat(database: &Database, task_id: &str) -> Result<Option<String>, SqliteError> {
    for id in [task_id.to_owned(), to_queue_process_id(task_id)] {
        if get_process_head_json(database, &id, true)?.is_some() {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// Unbinds the chat of `key` in `scope` and archives it; answers its bound id
/// and its own, or nothing when the chat was deleted.
pub(super) fn archive_bound_chat(
    database: &Database,
    bindings: &ChatBindings,
    scope: &str,
    key: &str,
    chat_failed: fn(SqliteError) -> Answer,
) -> Read<Option<(String, String)>> {
    let bound = bindings.get(scope, key).map_err(chat_failed)?;
    let task_id =
        bound.ok_or_else(|| ConnectError::new(Code::NotFound, "Binding not found"))?.task_id;
    let chat = bound_chat(database, &task_id).map_err(chat_failed)?;
    let write = || {
        if let Some(id) = &chat {
            set_processes_archived(database, std::slice::from_ref(id), true)?;
        }
        bindings.unbind(scope, key)
    };
    database.transaction(write).map_err(chat_failed)?;
    Ok(chat.map(|id| (task_id, id)))
}

/// A registered repo's remote, empty for none (`resolveWorkspaceRemoteUrl`).
/// One that only the checkout names is saved.
pub(crate) fn remote_of(database: &Database, remotes: &Remotes, repo: &Js) -> Read<String> {
    let mut remote = js_trim(&text(repo, "remoteUrl")).to_owned();
    let root = text(repo, "rootPath");
    if remote.is_empty() && !js_trim(&root).is_empty() {
        if let Some(found) = remotes.of(js_trim(&root)) {
            let updates = json!({ "remoteUrl": found }).to_string();
            update_workspace_json(database, &text(repo, "id"), &updates, &["remoteUrl".to_owned()])
                .map_err(|error| failed("saving the repo's remote", error))?;
            remote = found;
        }
    }
    Ok(remote)
}

/// A registered repo's origin (`resolveWorkspaceOriginId`).
pub(super) fn origin_id(database: &Database, remotes: &Remotes, repo: &Js) -> Read<String> {
    let (id, remote) = (text(repo, "id"), remote_of(database, remotes, repo)?);
    resolve_canonical_origin(Some(&remote), Some(&id))
        .map(|origin| origin.origin_id)
        .map_err(|error| failed("finding the repo's origin", error))
}

/// Bindings hold a chat's id without `queue_`.
pub(super) fn bare(chat_id: &str) -> String {
    to_task_id(chat_id).unwrap_or_else(|| chat_id.to_owned())
}

fn chat(binding: &ChatBinding) -> Option<PullRequestChat> {
    let digits = binding.key.bytes().all(|byte| byte.is_ascii_digit());
    let number = digits.then(|| binding.key.parse().ok()).flatten()?;
    let created_at = time(&binding.created_at);
    Some(PullRequestChat { number, chat_id: binding.task_id.clone(), created_at })
}

fn chats_failed(error: impl std::fmt::Display) -> Answer {
    failed("the pull request's chat", error)
}

fn progress_failed(error: impl std::fmt::Display) -> Answer {
    failed("the review progress", error)
}

fn recent_failed(error: impl std::fmt::Display) -> Answer {
    failed("the recently opened pull requests", error)
}

fn field(record: &Json, key: &str) -> String {
    record.get(key).and_then(Json::as_str).unwrap_or_default().to_owned()
}

fn progress_of(repo_id: &str, number: i32, record: &str) -> Read<ReviewProgress> {
    let record = Json::parse(record).ok_or_else(|| progress_failed("not JSON"))?;
    let files = |key: &str| {
        let files = record.get(key).and_then(Json::as_array).unwrap_or_default();
        files.iter().filter_map(Json::as_str).map(str::to_owned).collect()
    };
    Ok(ReviewProgress {
        repo_id: repo_id.to_owned(),
        number,
        head_sha: field(&record, "headSha"),
        reviewed_files: files("reviewedFiles"),
        visited_files: files("visitedFiles"),
        last_selected_file: field(&record, "lastSelectedFile"),
        updated_at: time(&field(&record, "updatedAt")),
    })
}

fn recent_of(repo_id: &str, records: Vec<String>) -> Read<Vec<RecentPullRequest>> {
    let entry = |record: String| {
        let record = Json::parse(&record).ok_or_else(|| recent_failed("not JSON"))?;
        let number = match record.get("number") {
            Some(Json::Num(number)) => *number as i32,
            _ => 0,
        };
        let opened_in = Some(field(&record, "repoId")).filter(|id| !id.is_empty());
        Ok(RecentPullRequest {
            repo_id: opened_in.unwrap_or_else(|| repo_id.to_owned()),
            number,
            title: field(&record, "title"),
            url: field(&record, "webUrl"),
            opened_at: time(&field(&record, "openedAt")),
        })
    };
    records.into_iter().map(entry).collect()
}
