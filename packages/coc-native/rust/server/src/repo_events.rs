//! Watches the GitHub and Azure DevOps repos of the schedules that start on
//! repo events, for [`crate::schedule_runs`]. For `node` this is coc's
//! `server/schedule/repo-events/repo-event-poller.ts`.
//!
//! A pass reads, for every workspace with such an active schedule, the lists
//! its triggers need (`schedules::repo_items`), compares them with the stored
//! snapshot and fires each schedule a new event matches
//! (`schedules::repo_event_watch`). Receipts keep an event from firing twice
//! across restarts, and an event that started no run is logged as a skip with
//! its reason. Node hears each workspace's status (`repo-event-status`), which
//! it shows with the skips.
//!
//! The account is the one connected for the repo, as Node's `account-context`
//! query finds it, and its token is read in this process
//! ([`crate::credentials`]). An Azure DevOps repo without a connected account
//! is not watched; the account that is active in the Azure CLI never stands in.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use coc_native_core::providers::factory::{
    parse_ado_remote, parse_github_remote, test_api, TEST_GITHUB_API,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::schedules::repo_event_store::{RepoEventStore, RepoEventStoreError};
use coc_native_core::schedules::repo_event_watch::{
    advance, is_stale, skip_record, RepoEventWatch,
};
use coc_native_core::schedules::repo_items;
use coc_native_core::transcripts::json::Json;
use serde_json::json;
use tokio::sync::oneshot;

use crate::chat_database::ChatDatabase;
use crate::credentials::{account_scope, AccountScope, Credentials};
use crate::rpc::{self, Upstream};
use crate::schedule_runs::{blocking, ScheduleRuns};

/// How long to wait between two passes.
pub const POLL_EVERY: Duration = Duration::from_secs(60);
const PRUNE_EVERY_MS: f64 = 3_600_000.0;
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const GITHUB_API: &str = "https://api.github.com";

pub struct RepoEvents {
    chats: ChatDatabase,
    now: fn() -> f64,
    credentials: Credentials,
    /// Kept, as it numbers the skips of one moment.
    store: Option<Arc<Mutex<RepoEventStore>>>,
    watch: Arc<Mutex<RepoEventWatch>>,
    /// The workspaces whose host asked to wait, and until when.
    retry_at: HashMap<String, f64>,
    pruned_at: f64,
}

/// Where a workspace's events come from, and the token to read them with.
struct Source {
    source: Js,
    repo: String,
    kinds: Vec<String>,
    token: auth::Secret,
}

impl RepoEvents {
    pub fn new(chats: ChatDatabase, now: fn() -> f64) -> Self {
        Self {
            chats,
            now,
            credentials: Credentials::default(),
            store: None,
            watch: Arc::default(),
            retry_at: HashMap::new(),
            pruned_at: 0.0,
        }
    }

    /// One pass over every workspace with a schedule that waits for events.
    pub async fn poll(&mut self, runs: &ScheduleRuns, node: &Upstream) -> Result<(), String> {
        let now = (self.now)();
        let watched = runs.watched();
        let entries = watched.iter().map(|(workspace, schedule)| {
            schedule.spread(vec![("repoId", Js::str(workspace.as_str()))])
        });
        let pass = lock(&self.watch).begin(&Js::Arr(entries.collect()), now);
        for workspace in items(&pass.prop("dropped")) {
            let workspace = workspace.js_string();
            self.retry_at.remove(&workspace);
            tell(runs, node, &workspace, vec![("state", Js::str("idle"))]).await;
            self.stored(move |store| store.retain_cursors(&workspace, &[])).await?;
        }
        for repo in items(&pass.prop("repos")) {
            let workspace = repo.prop("repoId").js_string();
            let schedules: Vec<Js> = items(&repo.prop("schedules"))
                .iter()
                .filter_map(|at| match at {
                    Js::Num(at) => watched.get(*at as usize).map(|(_, schedule)| schedule.clone()),
                    _ => None,
                })
                .collect();
            if self.retry_at.get(&workspace).is_some_and(|at| *at > (self.now)()) {
                continue;
            }
            let status = self.poll_workspace(runs, node, &workspace, &schedules).await;
            let status = status.unwrap_or_else(|error| {
                eprintln!("[coc-server] repo events of {workspace} not read: {error}");
                let reason = Js::str("Polling failed; see the server log");
                vec![("state", Js::str("error")), ("reason", reason)]
            });
            tell(runs, node, &workspace, status).await;
        }
        if now - self.pruned_at >= PRUNE_EVERY_MS {
            self.pruned_at = now;
            self.stored(move |store| store.prune(now as i64)).await?;
        }
        Ok(())
    }

    /// Read a workspace's lists and hand out their events; answers its status.
    async fn poll_workspace(
        &mut self,
        runs: &ScheduleRuns,
        node: &Upstream,
        workspace: &str,
        schedules: &[Js],
    ) -> Result<Vec<(&'static str, Js)>, String> {
        let found = self.source(node, runs.root(workspace), schedules).await?;
        let Source { source, repo, kinds, token } = match found {
            Ok(found) => found,
            Err(status) => return Ok(status),
        };
        let error = |reason: String| {
            let repo = Js::str(repo.as_str());
            vec![("state", Js::str("error")), ("repo", repo), ("reason", Js::Str(reason))]
        };
        let (id, keep) = (workspace.to_owned(), kinds.iter().map(|kind| format!("{repo}:{kind}")));
        let keep: Vec<String> = keep.collect();
        self.stored(move |store| store.retain_cursors(&id, &keep)).await?;
        for kind in &kinds {
            let events = match self.new_events(workspace, &source, &repo, kind, &token).await {
                Ok(Ok(events)) => events,
                Ok(Err(page)) => {
                    let message = page.prop("message").js_string();
                    let Js::Num(at) = page.prop("retryAt") else { return Ok(error(message)) };
                    self.retry_at.insert(workspace.to_owned(), at);
                    return Ok(error(repo_items::rate_limited_reason(&message, at)?));
                }
                Err(reason) => return Ok(error(reason)),
            };
            for event in &events {
                for schedule in schedules {
                    if let Err(reason) = self.deliver(runs, workspace, schedule, event).await {
                        return Ok(error(reason));
                    }
                }
            }
        }
        let at = iso_from_ms((self.now)())?;
        Ok(vec![("state", Js::str("ok")), ("repo", Js::Str(repo)), ("lastPolledAt", Js::Str(at))])
    }

    /// The repo behind a workspace's folder with a token for it, or the status
    /// that says why it can't be watched.
    async fn source(
        &self,
        node: &Upstream,
        root: Option<String>,
        schedules: &[Js],
    ) -> Result<Result<Source, Vec<(&'static str, Js)>>, String> {
        let unavailable = |repo: Js, reason: Js| {
            Ok(Err(vec![("state", Js::str("unavailable")), ("repo", repo), ("reason", reason)]))
        };
        let nowhere = |reason: &str| unavailable(Js::Undef, Js::str(reason));
        let Some(root) = root else { return nowhere("Workspace folder is not known yet") };
        let scope = account_scope(node, &root).await.map_err(|error| error.to_string())?;
        let Some(context) = &scope.context else {
            return nowhere("This repo has no origin remote");
        };
        let Some(source) = repo_of(&context.remote_url) else {
            return nowhere("Repo events need a github.com or Azure DevOps origin remote");
        };
        let watched = schedules.iter().flat_map(|schedule| items(&schedule.prop("events")));
        let watched = watched.map(|trigger| trigger.prop("event")).collect();
        let plan = repo_items::plan(&source, &Js::Arr(watched));
        let repo = plan.prop("repo");
        if plan.prop("unsupported").truthy() {
            return unavailable(repo, plan.prop("unsupported"));
        }
        let Some(token) = self.token(&scope, &source).await else {
            return unavailable(repo, plan.prop("signIn"));
        };
        let kinds = items(&plan.prop("kinds")).iter().map(Js::js_string).collect();
        Ok(Ok(Source { source, repo: repo.js_string(), kinds, token }))
    }

    async fn token(&self, scope: &AccountScope, source: &Js) -> Option<auth::Secret> {
        let context = scope.context.as_ref()?;
        let token = if source.prop("provider") == Js::str("github") {
            self.credentials.github(scope, context).await.map(|found| found.map(|of| of.token))
        } else {
            self.credentials.find(scope, context).await.map(|found| found.map(|of| of.token))
        };
        token.unwrap_or_else(|error| {
            eprintln!("[coc-server] no token to read repo events with: {error}");
            None
        })
    }

    /// Read one list: its new events, oldest first, or the page that says why
    /// it could not be read.
    async fn new_events(
        &self,
        workspace: &str,
        source: &Js,
        repo: &str,
        kind: &str,
        token: &auth::Secret,
    ) -> Result<Result<Vec<Js>, Js>, String> {
        let now = (self.now)();
        let (id, key) = (workspace.to_owned(), format!("{repo}:{kind}"));
        let cursor = {
            let (id, key) = (id.clone(), key.clone());
            self.stored(move |store| store.get_cursor(&id, &key)).await?
        };
        let cursor = cursor.as_deref().and_then(Js::parse).unwrap_or(Js::Undef);
        let etag = if is_stale(&cursor, now) { Js::Undef } else { cursor.prop("etag") };
        let request = repo_items::request(source, kind, &etag)?;
        let page = match send(&request, token).await {
            Some(answer) => repo_items::page(source, kind, &answer, (self.now)()),
            None => repo_items::no_answer(source),
        };
        if page.prop("status") == Js::str("rate-limited")
            || page.prop("status") == Js::str("failed")
        {
            return Ok(Err(page));
        }
        let next = advance(kind, repo, &cursor, &page, now)?;
        let cursor = json(&next.prop("cursor"))?;
        self.stored(move |store| store.put_cursor(&id, &key, &cursor, now as i64)).await?;
        Ok(Ok(items(&next.prop("events"))))
    }

    /// Fire a schedule for an event it waits for, at most once.
    async fn deliver(
        &self,
        runs: &ScheduleRuns,
        workspace: &str,
        schedule: &Js,
        event: &Js,
    ) -> Result<(), String> {
        let id = schedule.prop("id").js_string();
        let receipt = (workspace.to_owned(), id.clone(), event.prop("dedupeKey").js_string());
        let received = {
            let (workspace, id, key) = receipt.clone();
            self.stored(move |store| store.has_receipt(&workspace, &id, &key)).await?
        };
        let now = (self.now)();
        let verdict = lock(&self.watch).deliver(workspace, schedule, event, received, now)?;
        if !verdict.truthy() {
            return Ok(());
        }
        let skip = verdict.prop("skip");
        if skip.truthy() {
            return self.skip(workspace, &id, &skip).await;
        }
        let what = verdict.prop("fire").spread(vec![("event", event.clone())]);
        let (settles, settled) = oneshot::channel();
        let fired = runs.fire_event(workspace, &id, &what, settles).await;
        let guard = verdict.prop("guard");
        let guard = guard.truthy().then(|| guard.js_string());
        let refused = match &fired {
            Ok(answer) => answer.get("refused"),
            Err(_) => None,
        };
        if fired.is_err() || refused.is_some() {
            if let Some(guard) = guard {
                lock(&self.watch).release(&guard, false, (self.now)());
            }
            let reason = match refused.and_then(|refused| refused["code"].as_str()) {
                Some("rate-limited") => "cap",
                Some("queue-full") => "queue-full",
                // The schedule was removed or paused meanwhile, or not read.
                _ => {
                    if let Err(error) = fired {
                        eprintln!("[coc-server] schedule {id} not fired: {error}");
                    }
                    return Ok(());
                }
            };
            let skip = skip_record(event, reason, (self.now)())?;
            return self.skip(workspace, &id, &skip).await;
        }
        if let Some(guard) = guard {
            let (watch, now) = (Arc::clone(&self.watch), self.now);
            tokio::spawn(async move {
                // A dropped fire is over too.
                let _ = settled.await;
                lock(&watch).release(&guard, true, now());
            });
        }
        let (workspace, id, key) = receipt;
        self.stored(move |store| store.put_receipt(&workspace, &id, &key, now as i64)).await
    }

    async fn skip(&self, workspace: &str, schedule: &str, skip: &Js) -> Result<(), String> {
        let (workspace, schedule, skip) = (workspace.to_owned(), schedule.to_owned(), json(skip)?);
        let now = (self.now)() as i64;
        self.stored(move |store| store.add_skip(&workspace, &schedule, &skip, now)).await
    }

    async fn stored<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut RepoEventStore) -> Result<T, RepoEventStoreError> + Send + 'static,
    ) -> Result<T, String> {
        let store = self.store.clone().ok_or("the chat database is not open")?;
        blocking(move || work(&mut lock(&store)).map_err(|error| error.to_string())).await
    }

    /// Whether the database is open; its records are kept from then on.
    pub fn open(&mut self) -> Result<(), String> {
        if self.store.is_none() {
            let database = self.chats.get().ok_or("the chat database is not open")?;
            let store = RepoEventStore::new(database).map_err(|error| error.to_string())?;
            self.store = Some(Arc::new(Mutex::new(store)));
        }
        Ok(())
    }
}

/// The repo of an origin remote, as `schedules::repo_items` takes it.
fn repo_of(remote: &str) -> Option<Js> {
    if let Some(github) = parse_github_remote(remote) {
        let (owner, repo) = (Js::Str(github.owner), Js::Str(github.repo));
        return Some(Js::obj(vec![
            ("provider", Js::str("github")),
            ("owner", owner),
            ("repo", repo),
        ]));
    }
    let ado = parse_ado_remote(remote)?;
    Some(Js::obj(vec![
        ("provider", Js::str("ado")),
        ("orgUrl", Js::Str(ado.org_url)),
        ("project", Js::Str(ado.project)),
        ("repo", Js::Str(ado.repo)),
    ]))
}

/// Send a list request; answers `{ status, headers, body? }`, or `None` when
/// there was no answer.
async fn send(request: &Js, token: &auth::Secret) -> Option<Js> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    let client = CLIENT.get_or_init(|| {
        let client = reqwest::Client::builder()
            .user_agent(coc_native_core::github::request::default_user_agent())
            .timeout(READ_TIMEOUT);
        client.redirect(reqwest::redirect::Policy::none()).build().ok()
    });
    let mut url = request.prop("url").js_string();
    if let Some(api) = test_api(std::env::var(TEST_GITHUB_API).ok()) {
        url = url.replacen(GITHUB_API, api.trim_end_matches('/'), 1);
    }
    let mut send = client.as_ref()?.get(url).bearer_auth(token.expose());
    if let Js::Obj(headers) = request.prop("headers") {
        for (name, value) in headers {
            send = send.header(name, value.js_string());
        }
    }
    let answer = send.send().await.ok()?;
    let status = answer.status();
    // Never followed: the token would go along.
    if status.is_redirection() && status != reqwest::StatusCode::NOT_MODIFIED {
        return None;
    }
    let headers = answer.headers().iter();
    let headers = headers.map(|(name, value)| {
        (name.as_str().to_owned(), Js::Str(String::from_utf8_lossy(value.as_bytes()).into_owned()))
    });
    let headers = Js::Obj(headers.collect());
    // A body cut off while reading is answered like one that is not JSON.
    let body = if status.is_success() { answer.text().await.ok() } else { None };
    Some(Js::obj(vec![
        ("status", Js::Num(f64::from(status.as_u16()))),
        ("headers", headers),
        ("body", Js::opt_str(body.as_deref())),
    ]))
}

/// Say where a workspace's events come from.
async fn tell(
    runs: &ScheduleRuns,
    node: &Upstream,
    workspace: &str,
    status: Vec<(&'static str, Js)>,
) {
    let status = Js::obj(status);
    runs.set_event_source(workspace, status.clone());
    let status = status.stringify().unwrap_or_default();
    let body = json!({ "workspaceId": workspace, "status": status });
    rpc::send_event(node, "repo-event-status", &body).await;
}

fn items(list: &Js) -> Vec<Js> {
    match list {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

fn json(value: &Js) -> Result<Json, String> {
    let text = value.stringify();
    text.as_deref().and_then(Json::parse).ok_or_else(|| "a record is not JSON".to_owned())
}

fn lock<T>(value: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}
