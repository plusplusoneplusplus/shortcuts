//! Project threads that asked to be resolved (`set_thread_resolved`): once a
//! minute each request is looked at, and its thread is resolved when its turn
//! has ended, nothing waits on the user and its pull requests have merged. For
//! `node` it is coc's `server/processes/thread-auto-resolve.ts`; the rules and
//! the requests are `coc_native_core`'s, the ones Node uses. Node drops a
//! request when the user writes, resolves or reopens the thread, and hears of
//! each thread resolved here (`chat-changed`).

use std::collections::HashMap;
use std::error::Error;
use std::sync::Arc;

use coc_native_core::chat_tools::thread_resolve::{
    pull_request_verdict, verdict, ThreadResolveRequests,
};
use coc_native_core::dreams::iso_from_millis;
use coc_native_core::forge_queue::to_task_id;
use coc_native_core::project_activity::chats::ProjectChats;
use coc_native_core::ralph::json::Js;
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::shared_git::resolve_canonical_origin;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::process_ops::{get_process_head_json, update_process_json};
use futures_util::future::BoxFuture;
use serde_json::json;

use super::project_service::{items, text, with_database, Known};
use super::sandbox_reads::sandbox_record;
use super::{failed, Answer};
use crate::chat_database::ChatDatabase;
use crate::rpc::{send_event, Upstream};

/// A repo and the number of one of its pull requests.
pub type PullRequest = (String, String);

/// Reads whether a pull request is `open`, `draft`, `merged` or `closed`.
pub type ReadState =
    Arc<dyn Fn(PullRequest) -> BoxFuture<'static, Result<String, String>> + Send + Sync>;

pub struct ThreadResolves {
    chats: ChatDatabase,
    read: ReadState,
    /// Pull requests that merged or closed are read once.
    settled: tokio::sync::Mutex<HashMap<PullRequest, String>>,
}

impl ThreadResolves {
    pub fn new(chats: ChatDatabase, read: ReadState) -> Self {
        Self { chats, read, settled: Default::default() }
    }

    /// Resolves the threads whose requests are due and drops the requests that
    /// can't be met; answers how many were resolved.
    pub async fn run(&self, node: &Upstream, now: i64) -> Result<usize, Answer> {
        let due = with_database(&self.chats, move |database, data_dir| {
            let known = Known::read(database, data_dir)?;
            due(database, &known, now).map_err(unread)
        })
        .await?;
        let mut resolved = 0;
        for (chat, pull_requests) in due {
            let outcome = match pull_requests {
                Some((pull_requests, known)) => self.outcome(pull_requests, known).await,
                None => "drop",
            };
            if outcome == "wait" {
                continue;
            }
            let (id, resolve) = (chat.clone(), outcome == "resolve");
            let settle = move |database: &Database| settle(database, &id, resolve, now);
            if self.chats.transaction(settle).await.map_err(unread)? {
                resolved += 1;
                eprintln!("[coc-server] resolved thread {chat}");
                let body = json!({ "chatId": chat, "change": "updated" });
                send_event(node, "chat-changed", &body).await;
            }
        }
        Ok(resolved)
    }

    /// What a thread's pull requests lead to. The first open one decides.
    /// `states` are those of the ones that need no reading.
    async fn outcome(
        &self,
        pull_requests: Vec<PullRequest>,
        mut states: Vec<String>,
    ) -> &'static str {
        let mut settled = self.settled.lock().await;
        for pull_request in pull_requests {
            if let Some(state) = settled.get(&pull_request) {
                states.push(state.clone());
                continue;
            }
            match (self.read)(pull_request.clone()).await {
                Ok(state) if matches!(state.as_str(), "merged" | "closed") => {
                    settled.insert(pull_request, state.clone());
                    states.push(state);
                }
                Ok(_) => return "wait",
                // Not signed in, or offline: looked at again later.
                Err(error) => {
                    let (repo, number) = pull_request;
                    eprintln!("[coc-server] pull request {number} of {repo} was not read: {error}");
                    return "wait";
                }
            }
        }
        pull_request_verdict(&states.iter().map(String::as_str).collect::<Vec<_>>())
    }
}

/// A request to decide now: with the thread's pull requests, or without them
/// when it is only to be dropped.
type Due = (String, Option<Bound>);

/// The pull requests to read, and the states of those of a sandbox's own repo.
type Bound = (Vec<PullRequest>, Vec<String>);

fn due(database: &Database, known: &Known, now: i64) -> Result<Vec<Due>, Box<dyn Error>> {
    let mut due = Vec::new();
    for (chat, requested_at) in ThreadResolveRequests::new(database.clone())?.list()? {
        let head = get_process_head_json(database, &chat, true)?;
        let head = head.as_deref().and_then(Js::parse).unwrap_or(Js::Undef);
        let time = |at: &str| Js::Num(date_parse(at));
        match verdict(&Js::obj(vec![
            ("status", head.prop("status")),
            ("needsUser", Js::Bool(needs_user(&head))),
            ("endedAt", time(&text(&head, "endTime"))),
            ("requestedAt", time(&requested_at)),
            ("now", Js::Num(now as f64)),
        ])) {
            "wait" => {}
            "pullRequests" => {
                let workspace = text(&head.prop("metadata"), "workspaceId");
                let pull_requests = pull_requests(database, known, &chat, &workspace)?;
                due.push((chat, Some(pull_requests)));
            }
            _ => due.push((chat, None)),
        }
    }
    Ok(due)
}

/// Whether a thread whose turn has ended waits for an answer. A question that
/// isn't detached belongs to the ended turn, so nothing waits on it.
fn needs_user(head: &Js) -> bool {
    items(&head.prop("pendingAskUser")).iter().any(|asked| asked.prop("detached").truthy())
        || items(&head.prop("decisions")).iter().any(|card| text(card, "state") == "open")
}

/// The pull requests a chat of `workspace` opened, newest first, by a repo of
/// their origin. The repo of a sandbox may not be registered: the sandbox's
/// record then says how its pull request is. Any other one can't be read, so it
/// doesn't count.
fn pull_requests(
    database: &Database,
    known: &Known,
    chat: &str,
    workspace: &str,
) -> Result<Bound, Box<dyn Error>> {
    let task = to_task_id(chat).unwrap_or_else(|| chat.to_owned());
    let bound = ProjectChats::new(database.clone()).pull_requests_of(&task)?;
    if bound.is_empty() {
        return Ok(Bound::default());
    }
    let origins: Vec<(String, String)> = known
        .all()
        .iter()
        .filter_map(|repo| {
            let origin = resolve_canonical_origin(Some(&text(repo, "remoteUrl")), None).ok()?;
            (origin.provider != "git").then(|| (origin.origin_id, text(repo, "id")))
        })
        .collect();
    let sandbox = match workspace.strip_prefix("sandbox-") {
        Some(id) => sandbox_record(database, id)?,
        None => Js::Undef,
    };
    let repos = sandbox.prop("repos");
    let (mut to_read, mut states) = Bound::default();
    for (origin, number) in bound {
        if let Some((_, repo)) = origins.iter().find(|(id, _)| *id == origin) {
            to_read.push((repo.clone(), number));
            continue;
        }
        let opened = items(&repos).iter().filter(|repo| {
            let found = resolve_canonical_origin(Some(&text(repo, "url")), None);
            found.is_ok_and(|found| found.origin_id == origin)
        });
        let opened = opened.map(|repo| repo.prop("pullRequest"));
        let mut opened = opened.filter(|pr| pr.prop("id").js_string() == number);
        if let Some(pr) = opened.next() {
            let state = text(&pr, "state");
            states.push(if state.is_empty() { "open".to_owned() } else { state });
        }
    }
    Ok((to_read, states))
}

/// Takes the request and marks the thread; `false` when it is only dropped, or
/// was dropped while the pull requests were read.
fn settle(database: &Database, chat: &str, resolve: bool, now: i64) -> Result<bool, SqliteError> {
    if !ThreadResolveRequests::new(database.clone())?.cancel(chat)? || !resolve {
        return Ok(false);
    }
    let head = get_process_head_json(database, chat, true)?;
    let Some(head) = head.as_deref().and_then(Js::parse) else { return Ok(false) };
    let mut metadata = match head.prop("metadata") {
        metadata @ Js::Obj(_) => metadata,
        _ => Js::obj(vec![]),
    };
    let resolution = vec![("resolved", Js::Bool(true)), ("at", Js::str(iso_from_millis(now)))];
    metadata.set("threadResolution", Js::obj(resolution));
    let updates = Js::obj(vec![("metadata", metadata)]).stringify().unwrap_or_default();
    update_process_json(database, chat, &updates, &["metadata".to_owned()])?;
    Ok(true)
}

fn unread(error: impl std::fmt::Display) -> Answer {
    failed("resolving finished threads", error)
}
