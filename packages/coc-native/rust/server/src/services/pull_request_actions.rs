//! What `PullRequestService` does with GitHub and Azure DevOps, and the caches
//! of what it read: the provider half of coc's `repos/pr-routes.ts`. The
//! provider clients, the patch and file rules and the cache rules are
//! `coc_native_core`'s, which Node runs through the addon.
//!
//! Every provider read and write of a repo is made here, so a write can drop
//! the reads it changes. Node says on each call which repo an id is and which
//! account it uses ([`pull_request_scope`]); tokens come from
//! [`Credentials`] only when a provider is asked.
//!
//! Node's own caches are not used then, so its list refresher asks for a fresh
//! list with the channel operation `pull_requests/refresh-list`, and what waits
//! for a pull request's checks reads them with `pull_requests/checks`. They
//! answer `false` and `null` when Node has to read it.

use std::future::Future;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_api::v1::PullRequestAccessError;
use coc_native_core::accounts;
use coc_native_core::forge_git::local_patch::{
    load_local_patch, LocalPatchOptions, LocalPatchSource,
};
use coc_native_core::forge_git::{repo::RepoGit, safe_directory};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::git::diff::diff_no_index_with_context;
use coc_native_core::git::patch::{parse_patch, process_patch, PatchResult};
use coc_native_core::git::GitCommandOptions;
use coc_native_core::git_file_content::{
    build_provider_content, load_changed_file_content, resolve_content_path, ChangeSource,
    ContentError, FileContent,
};
use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::providers::accounts::{resolve_account, AccountResolution};
use coc_native_core::providers::dispatch::Service;
use coc_native_core::providers::factory::{detect_provider_type, RemoteServices};
use coc_native_core::providers::{
    CheckLog, Comment, CommentThread, CreateReviewThreadInput, Id, MergePullRequestInput,
    MergePullRequestResult, ProviderError, ProviderResult, ProviderType, PullRequest,
    PullRequestCheck, PullRequestCommit, PullRequestsService, Reviewer, SearchCriteria,
    SubmitReviewInput, SubmittedReview, Viewer,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repos::rules;
use coc_native_core::server_git::auto_pull_state::date_parse;
use coc_native_core::shared_git::pull_requests::{sort_created_desc, PullRequestSortFacts};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::task::{spawn_blocking, JoinSet};

use super::pull_request_cache::{now_ms, Cache, Lifetime};
use super::{node_query_failed, Answer, Code, ConnectError};
use crate::credentials::{configured_ado_org, AccountScope, CredentialError, Credentials};
use crate::internal::{ChannelError, ErrorCode};
use crate::rpc::{self, RpcError, Upstream};

const MINUTE_MS: f64 = 60_000.0;
const LIST_LIFE: Lifetime = Lifetime::ms(60.0 * MINUTE_MS);
const THREADS_LIFE: Lifetime = Lifetime::ms(10.0 * MINUTE_MS);
const COMMITS_LIFE: Lifetime = Lifetime::ms(30.0 * MINUTE_MS);
const REVIEWERS_LIFE: Lifetime = Lifetime::ms(30.0 * MINUTE_MS);
const VIEWER_LIFE: Lifetime = Lifetime::ms(10.0 * MINUTE_MS);
/// What is keyed by commit never changes.
const FOREVER: Lifetime = Lifetime::ms(f64::INFINITY);

/// Pull requests a list read asks the provider for.
const LIST_FETCH_TOP: i64 = 100;
/// How long a list read waits for diff stats before it answers without the rest.
const DIFF_STATS_WAIT: Duration = Duration::from_millis(1500);
/// Pull requests whose diffs are read at once.
const DIFF_STATS_AT_ONCE: usize = 4;
/// The newest pull requests of a list that get diff stats.
const DIFF_STATS_MAX: usize = 30;
/// `git diff -U<n>` that shows a whole file.
const WHOLE_FILE: u32 = 99_999;

/// Calls a [`PullRequestsService`] method on whichever provider `$service` is.
macro_rules! provider {
    ($service:expr, $method:ident($($arg:expr),*)) => {
        match &*$service {
            Service::GitHub(service) => service.$method($($arg),*).await,
            Service::Ado(service) => service.$method($($arg),*).await,
        }
    };
}

/// Why an action failed.
#[derive(Clone, Debug)]
pub enum Failure {
    /// Node answers this call.
    Decline,
    /// An answer with an HTTP-like status (Node's `PullRequestRouteError`).
    Status {
        status: u16,
        message: String,
        access: Option<Box<PullRequestAccessError>>,
    },
    /// The Node server could not be asked; its answer.
    Query(ConnectError),
    Provider(ProviderError),
    Other(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure::Other(message)
    }
}

impl From<ProviderError> for Failure {
    fn from(error: ProviderError) -> Self {
        Failure::Provider(error)
    }
}

impl From<CredentialError> for Failure {
    fn from(error: CredentialError) -> Self {
        let message = error.to_string();
        match error {
            CredentialError::NotSignedIn { host, login, .. } => {
                let reason = "account-not-signed-in".to_owned();
                let access = PullRequestAccessError { reason, host, login, ..Default::default() };
                Failure::Status { status: 401, message, access: Some(Box::new(access)) }
            }
            CredentialError::Auth { code, .. } => {
                Failure::Provider(ProviderError::Auth { message, code })
            }
            _ => Failure::Other(message),
        }
    }
}

impl Failure {
    pub fn status(status: u16, message: impl Into<String>) -> Self {
        Failure::Status { status, message: message.into(), access: None }
    }

    pub fn message(&self) -> String {
        match self {
            Failure::Decline => String::new(),
            Failure::Query(error) => error.message.clone(),
            Failure::Status { message, .. } | Failure::Other(message) => message.clone(),
            Failure::Provider(error) => error.message(),
        }
    }

    /// The failure with the status that `repos::rules` gives a provider error
    /// of a read, or of a write.
    fn of_provider(self, write: bool) -> Self {
        if matches!(
            self,
            Failure::Decline
                | Failure::Query(_)
                | Failure::Status { .. }
                | Failure::Provider(ProviderError::RateLimited { .. })
        ) {
            return self;
        }
        let error = match &self {
            Failure::Provider(error) => Some(error),
            _ => None,
        };
        let auth_code = error.and_then(|error| match error {
            ProviderError::Auth { code, .. } => Some(code.as_str()),
            _ => None,
        });
        let precondition = matches!(
            error,
            Some(ProviderError::Precondition { .. } | ProviderError::AutoMergeRefused { .. })
        );
        let message = self.message();
        let status = rules::run(&Js::obj(vec![
            ("op", Js::str("errorStatus")),
            ("write", Js::Bool(write)),
            ("isError", Js::Bool(true)),
            ("message", Js::str(message.as_str())),
            ("authCode", auth_code.map_or(Js::Undef, Js::str)),
            ("precondition", Js::Bool(precondition)),
            ("status", Js::opt_num(error.and_then(ProviderError::status).map(f64::from))),
        ]));
        match status {
            Ok(Js::Num(status)) => Failure::status(status as u16, message),
            _ => self,
        }
    }
}

/// `toConnectError` in coc's `rpc/pull-request-service.ts`.
impl From<Failure> for Answer {
    fn from(failure: Failure) -> Self {
        let message = failure.message();
        let (code, access) = match failure {
            Failure::Decline => return Answer::Decline,
            Failure::Query(error) => return error.into(),
            Failure::Provider(ProviderError::RateLimited { .. }) => (Code::ResourceExhausted, None),
            Failure::Status { status, access, .. } => {
                let code = match status {
                    400 | 422 => Code::InvalidArgument,
                    401 => Code::Unauthenticated,
                    403 => Code::PermissionDenied,
                    404 => Code::NotFound,
                    405 | 409 => Code::FailedPrecondition,
                    501 => Code::Unimplemented,
                    502 | 503 => Code::Unavailable,
                    _ => Code::Internal,
                };
                (code, access)
            }
            Failure::Provider(_) | Failure::Other(_) => {
                let text = message.to_lowercase();
                let has = |words: &[&str]| words.iter().any(|word| text.contains(word));
                let code = if has(&["not found", "404"]) {
                    Code::NotFound
                } else if has(&["unauthorized", "unauthorised", "401", "authentication"]) {
                    Code::Unauthenticated
                } else {
                    Code::Internal
                };
                (code, None)
            }
        };
        let error = ConnectError::new(code, message);
        Answer::Error(match access {
            Some(access) => error.with_detail(&*access),
            None => error,
        })
    }
}

type Outcome<T> = Result<T, Failure>;
type ReadCache<T> = Arc<Cache<T, Failure>>;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stats {
    pub additions: u32,
    pub deletions: u32,
    pub changed_files: u32,
}

#[derive(Clone)]
pub struct Row {
    pub pr: PullRequest,
    pub stats: Option<Stats>,
}

/// One list as the provider gave it, newest first; diff stats fill in later.
struct List {
    rows: Arc<Mutex<Vec<Row>>>,
    fetched_at: f64,
}

/// What [`Actions::list`] is asked for.
pub struct ListQuery {
    pub status: &'static str,
    pub mine: bool,
    pub top: u64,
    pub skip: u64,
    pub force: bool,
}

pub struct FileDiff {
    pub diff: String,
    /// Why only the hunks are here, when the whole file was asked for.
    pub unavailable: Option<&'static str>,
}

/// The cached reads that a write changes.
#[derive(Clone, Copy, PartialEq)]
enum Changes {
    Threads,
    All,
}

/// Keys start with the repo's storage origin, which its clones share.
#[derive(Default)]
struct Caches {
    lists: ReadCache<List>,
    details: ReadCache<PullRequest>,
    threads: ReadCache<Vec<CommentThread>>,
    commits: ReadCache<Vec<PullRequestCommit>>,
    reviewers: ReadCache<Vec<Reviewer>>,
    checks: ReadCache<Vec<PullRequestCheck>>,
    viewers: ReadCache<Viewer>,
    /// By pull request and its base and head commits.
    diffs: ReadCache<String>,
    stats: ReadCache<Stats>,
    files: ReadCache<FileContent>,
}

impl Caches {
    fn new() -> Self {
        Self {
            diffs: Arc::new(Cache::bounded(30)),
            stats: Arc::new(Cache::bounded(2000)),
            files: Arc::new(Cache::bounded(100)),
            ..Self::default()
        }
    }

    fn drop_changed(&self, key: &str, changes: Changes) {
        self.threads.invalidate(key);
        if changes == Changes::All {
            self.commits.invalidate(key);
            self.reviewers.invalidate(key);
            self.checks.invalidate(key);
            self.details.invalidate(key);
        }
    }
}

/// A registered repo as pull request calls need it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestScope {
    #[serde(flatten)]
    pub accounts: AccountScope,
    pub local_path: String,
    /// The repo's origin, shared by every clone of it: what caches are keyed by.
    pub storage_origin_id: String,
}

/// What `pull_requests/checks` asks for.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChecksAsk {
    repo_id: String,
    scope: PullRequestScope,
    number: String,
}

/// The repo `repo_id` for a pull request call; `None` when none is registered.
/// Asked on every call, like [`crate::credentials::account_scope`].
pub async fn pull_request_scope(
    node: &Upstream,
    repo_id: &str,
) -> Result<Option<PullRequestScope>, RpcError> {
    let body = serde_json::json!({ "repoId": repo_id });
    rpc::query_as(node, "pull-request-scope", &body).await
}

/// A registered repo.
pub struct Repo {
    id: String,
    remote_url: String,
    scope: PullRequestScope,
}

impl Repo {
    fn origin(&self) -> &str {
        &self.scope.storage_origin_id
    }

    fn key(&self, number: &str) -> String {
        format!("{}|{number}", self.origin())
    }
}

#[derive(Clone)]
pub struct Actions {
    node: Upstream,
    credentials: Credentials,
    remotes: Arc<RemoteServices>,
    caches: Arc<Caches>,
}

impl Actions {
    pub fn new(node: Upstream) -> Self {
        Self {
            node,
            credentials: Credentials::default(),
            remotes: Arc::default(),
            caches: Arc::new(Caches::new()),
        }
    }

    /// The repo that `id` names now. Without a connected account, an Azure
    /// DevOps repo uses the Azure CLI's active one, which only Node may do:
    /// every call about such a repo is Node's.
    async fn repo(&self, id: &str) -> Outcome<Arc<Repo>> {
        let scope = pull_request_scope(&self.node, id).await;
        let scope =
            scope.map_err(|error| match node_query_failed("asking Node for the repo", error) {
                Answer::Error(error) => Failure::Query(error),
                _ => Failure::Decline,
            })?;
        let scope = scope.ok_or_else(|| Failure::status(404, format!("Repo {id} not found")))?;
        self.repo_in(id, scope).await
    }

    async fn repo_in(&self, id: &str, scope: PullRequestScope) -> Outcome<Arc<Repo>> {
        let context = scope.accounts.context.clone().unwrap_or_default();
        let remote_url = context.remote_url.clone();
        if detect_provider_type(&remote_url) == Some(ProviderType::Ado) {
            let data_dir = scope.accounts.data_dir.clone();
            // A damaged file is reported when the token is needed.
            let file = blocking(move || Ok(accounts::read(&data_dir).ok())).await?;
            let none =
                |file| matches!(resolve_account(&file, &context), AccountResolution::None { .. });
            if file.is_some_and(none) {
                return Err(Failure::Decline);
            }
        }
        Ok(Arc::new(Repo { id: id.to_owned(), remote_url, scope }))
    }

    /// The provider of `repo`, signed in as the account it uses.
    async fn service(&self, repo: &Repo) -> Outcome<Arc<Service>> {
        let accounts = &repo.scope.accounts;
        let context = accounts.context.clone().unwrap_or_default();
        let provider = detect_provider_type(&repo.remote_url);
        let service = match provider {
            Some(ProviderType::GitHub) => {
                match self.credentials.github(accounts, &context).await? {
                    Some(found) => {
                        self.remotes.github(&repo.remote_url, found.token.expose().to_owned())?
                    }
                    None => None,
                }
            }
            Some(ProviderType::Ado) => {
                let found = self.credentials.find(accounts, &context).await?;
                let token = found.ok_or(Failure::Decline)?.token.expose().to_owned();
                let data_dir = accounts.data_dir.clone();
                let org_url = blocking(move || Ok(configured_ado_org(&data_dir))).await?;
                match self.remotes.ado(&repo.remote_url, org_url, token)? {
                    Some(service) => Some(service),
                    None => return Err(no_access("no-ado-credentials", None, repo)),
                }
            }
            None => None,
        };
        service.ok_or_else(|| no_access("unconfigured", provider, repo))
    }

    // ── Reads ───────────────────────────────────────────────────────────────

    /// One page of the repo's pull requests, newest first, and when they were
    /// read.
    pub async fn list(&self, repo_id: &str, query: &ListQuery) -> Outcome<(Vec<Row>, f64)> {
        let repo = self.repo(repo_id).await?;
        let scope = if query.mine { "mine" } else { "all" };
        let key = list_key(&repo, query.status, scope);
        let lists = &self.caches.lists;
        if query.force {
            lists.bypass(&key);
        }
        let list = match (!query.force).then(|| lists.fresh(&key)).flatten() {
            Some(list) => list,
            None => {
                let load = self.clone().load_list(repo, query.status, scope, query.force);
                lists
                    .load(&key, None, |_| LIST_LIFE, load)
                    .await
                    .map_err(|error| error.of_provider(false))?
            }
        };
        let rows = list.rows.lock().unwrap_or_else(|e| e.into_inner());
        let page = rules::run(&Js::obj(vec![
            ("op", Js::str("listPage")),
            ("prs", Js::Arr(vec![Js::Null; rows.len()])),
            ("top", Js::Num(query.top as f64)),
            ("skip", Js::Num(query.skip as f64)),
        ]))?;
        let Js::Arr(page) = page else { return Err("no list page".to_owned().into()) };
        let page = page.iter().filter_map(|at| rows.get(at.to_number() as usize).cloned());
        Ok((page.collect(), list.fetched_at))
    }

    /// Reads the open pull requests of a repo again and keeps them for
    /// [`Self::list`]; false when Node answers for the repo.
    pub async fn refresh_list(&self, repo_id: &str) -> Result<bool, ChannelError> {
        let refresh = async {
            let repo = self.repo(repo_id).await?;
            let (status, scope) = ("open", "mine");
            let key = list_key(&repo, status, scope);
            let load = self.clone().load_list(repo, status, scope, false);
            self.caches.lists.load(&key, None, |_| LIST_LIFE, load).await
        };
        match refresh.await {
            Ok(_) => Ok(true),
            Err(Failure::Decline) => Ok(false),
            Err(error) => Err(ChannelError::new(ErrorCode::Internal, error.message())),
        }
    }

    /// A pull request with the state of its checks now, past every cache, as
    /// Node's `prChecksSnapshot`; null when Node answers for the repo. Node
    /// gives the scope, since a sandbox's repo is not a registered one.
    pub async fn current_checks(&self, body: Value) -> Result<Value, ChannelError> {
        let ask: ChecksAsk = serde_json::from_value(body)
            .map_err(|error| ChannelError::new(ErrorCode::InvalidArgument, error.to_string()))?;
        match self.read_current_checks(ask).await {
            Ok(snapshot) => Ok(snapshot),
            Err(Failure::Decline) => Ok(Value::Null),
            Err(error) => Err(ChannelError::new(ErrorCode::Internal, error.message())),
        }
    }

    async fn read_current_checks(&self, ask: ChecksAsk) -> Outcome<Value> {
        let repo = self.repo_in(&ask.repo_id, ask.scope).await?;
        self.checks_in(&repo, &ask.number).await
    }

    /// [`Self::current_checks`] of a registered repo.
    pub async fn checks_of(&self, repo_id: &str, number: &str) -> Outcome<Value> {
        self.checks_in(&*self.repo(repo_id).await?, number).await
    }

    async fn checks_in(&self, repo: &Repo, number: &str) -> Outcome<Value> {
        let (service, number) = (self.service(repo).await?, id(number));
        let first = provider!(service, get_pull_request(&repo.id, &number, true))?;
        let (current, checks) = if matches!(first.status.as_str(), "merged" | "closed") {
            (first.clone(), Vec::new())
        } else {
            let head = first.head_sha.as_deref().filter(|sha| !sha.is_empty());
            let checks = match head {
                Some(_) => provider!(service, get_checks(&repo.id, &number, head, None))?,
                None => Vec::new(),
            };
            // The head or base may have moved while the checks were read.
            (provider!(service, get_pull_request(&repo.id, &number, true))?, checks)
        };
        let facts = |pr: PullRequest| js(&PullRequest { raw: None, ..pr });
        let op = Js::obj(vec![
            ("op", Js::str("checksSnapshot")),
            ("first", facts(first)?),
            ("current", facts(current)?),
        ]);
        let read = rules::run(&op)?;
        let checks = if read.prop("stable").truthy() { js(&checks)? } else { Js::Arr(vec![]) };
        let snapshot = read.prop("snapshot").stringify();
        let (snapshot, checks) = (snapshot.unwrap_or_default(), checks.stringify());
        let parse = |json: &str| serde_json::from_str::<Value>(json).map_err(|e| e.to_string());
        let mut snapshot = parse(&snapshot)?;
        snapshot["checks"] = parse(&checks.unwrap_or_default())?;
        Ok(snapshot)
    }

    async fn load_list(
        self,
        repo: Arc<Repo>,
        status: &'static str,
        scope: &'static str,
        force: bool,
    ) -> Outcome<List> {
        let service = self.service(&repo).await?;
        let criteria = SearchCriteria {
            status: Some(status.to_owned()),
            top: Some(LIST_FETCH_TOP),
            scope: Some(scope.to_owned()),
            ..Default::default()
        };
        let prs = provider!(service, list_pull_requests(&repo.id, Some(&criteria)))?;
        let fetched_at = now_ms();
        let facts: Vec<_> = prs
            .iter()
            .map(|pr| PullRequestSortFacts {
                created_at_ms: date_parse(&pr.created_at),
                number: pr.number as f64,
            })
            .collect();
        let rows = sort_created_desc(&facts).into_iter().map(|at| {
            let pr = PullRequest { raw: None, ..prs[at as usize].clone() };
            Row { pr, stats: None }
        });
        let rows = Arc::new(Mutex::new(rows.collect::<Vec<_>>()));
        // Diff stats take a diff per pull request, so the list answers after a
        // short wait and the rest are kept for the next read of it.
        let filled = self.clone().fill_stats(Arc::clone(&rows), repo, service, force);
        let _ = tokio::time::timeout(DIFF_STATS_WAIT, tokio::spawn(filled)).await;
        Ok(List { rows, fetched_at })
    }

    /// Adds diff stats to the newest rows, a few at a time.
    async fn fill_stats(
        self,
        rows: Arc<Mutex<Vec<Row>>>,
        repo: Arc<Repo>,
        service: Arc<Service>,
        force: bool,
    ) {
        let newest: Vec<_> = {
            let rows = rows.lock().unwrap_or_else(|e| e.into_inner());
            rows.iter().take(DIFF_STATS_MAX).map(|row| row.pr.clone()).collect()
        };
        let mut running = JoinSet::new();
        for (at, pr) in newest.into_iter().enumerate() {
            if running.len() >= DIFF_STATS_AT_ONCE {
                running.join_next().await;
            }
            let (actions, rows) = (self.clone(), Arc::clone(&rows));
            let (repo, service) = (Arc::clone(&repo), Arc::clone(&service));
            running.spawn(async move {
                match actions.stats(&repo, &pr, service, force).await {
                    Ok(stats) => {
                        rows.lock().unwrap_or_else(|e| e.into_inner())[at].stats = Some(stats);
                    }
                    Err(error) => eprintln!(
                        "[pr-list] failed to load diff stats for repo={} pr={}: {}",
                        repo.id,
                        pr.number,
                        error.message()
                    ),
                }
            });
        }
        while running.join_next().await.is_some() {}
    }

    async fn stats(
        &self,
        repo: &Arc<Repo>,
        pr: &PullRequest,
        service: Arc<Service>,
        force: bool,
    ) -> Outcome<Stats> {
        let number = pr.number.to_string();
        let commits = commits_of(pr);
        let key = commits.as_ref().map(|commits| commits.key(repo, &number));
        if force {
            if let Some(key) = &key {
                self.caches.stats.invalidate(key);
                self.caches.diffs.invalidate(key);
            }
        }
        if let Some(stats) = key.as_ref().and_then(|key| self.caches.stats.fresh(key)) {
            return Ok(*stats);
        }
        let raw = self.raw_diff(repo, &number, commits.as_ref(), service).await?;
        let summary = patch(repo, &number, raw).await?.summary;
        let stats = Stats {
            additions: summary.additions,
            deletions: summary.deletions,
            changed_files: summary.files_changed,
        };
        if let Some(key) = key {
            self.caches.stats.put(&key, Arc::new(stats), FOREVER);
        }
        Ok(stats)
    }

    /// One pull request with its detail fields.
    pub async fn get(
        &self,
        repo_id: &str,
        number: &str,
        force: bool,
    ) -> Outcome<(Arc<Repo>, Arc<PullRequest>)> {
        let repo = self.repo(repo_id).await?;
        let pr = self.detail(&repo, number, force).await.map_err(|e| e.of_provider(false))?;
        Ok((repo, pr))
    }

    async fn detail(
        &self,
        repo: &Arc<Repo>,
        number: &str,
        force: bool,
    ) -> Outcome<Arc<PullRequest>> {
        let (key, caches) = (repo.key(number), &self.caches);
        if force {
            caches.details.bypass(&key);
        }
        let (actions, repo, number) = (self.clone(), Arc::clone(repo), number.to_owned());
        let load = async move {
            let service = actions.service(&repo).await?;
            read_detail(&service, &repo, &number).await
        };
        let result = caches.details.read_through(&key, None, force, detail_life, load).await;
        if force && result.is_ok() {
            caches.threads.forget(&key);
            caches.commits.forget(&key);
            caches.reviewers.forget(&key);
            caches.checks.forget(&key);
        }
        result
    }

    pub async fn threads(&self, repo_id: &str, number: &str) -> Outcome<Arc<Vec<CommentThread>>> {
        let repo = self.repo(repo_id).await?;
        let (key, cache) = (repo.key(number), &self.caches.threads);
        if let Some(threads) = cache.fresh(&key) {
            return Ok(threads);
        }
        let (actions, number) = (self.clone(), id(number));
        let load = async move {
            let service = actions.service(&repo).await?;
            Ok(provider!(service, get_threads(&repo.id, &number))?)
        };
        cache.load(&key, None, |_| THREADS_LIFE, load).await
    }

    pub async fn commits(
        &self,
        repo_id: &str,
        number: &str,
    ) -> Outcome<Arc<Vec<PullRequestCommit>>> {
        let repo = self.repo(repo_id).await?;
        let (key, cache) = (repo.key(number), &self.caches.commits);
        if let Some(commits) = cache.fresh(&key) {
            return Ok(commits);
        }
        let (actions, number) = (self.clone(), id(number));
        let load = async move {
            let service = actions.service(&repo).await?;
            Ok(provider!(service, get_commits(&repo.id, &number))?)
        };
        cache.load(&key, None, |_| COMMITS_LIFE, load).await
    }

    /// The pull requests that contain a commit, newest first.
    pub async fn for_commit(&self, repo_id: &str, sha: &str) -> Outcome<Vec<PullRequest>> {
        let repo = self.repo(repo_id).await?;
        let service = self.service(&repo).await?;
        provider!(service, list_pull_requests_for_commit(&repo.id, sha))
            .map_err(|error| Failure::from(error).of_provider(false))
    }

    pub async fn reviewers(
        &self,
        repo_id: &str,
        number: &str,
        force: bool,
    ) -> Outcome<(Arc<Repo>, Arc<Vec<Reviewer>>)> {
        let repo = self.repo(repo_id).await?;
        let (key, cache) = (repo.key(number), &self.caches.reviewers);
        if force {
            cache.bypass(&key);
        }
        let (actions, of, number) = (self.clone(), Arc::clone(&repo), id(number));
        let load = async move {
            let service = actions.service(&of).await?;
            Ok(provider!(service, get_reviewers(&of.id, &number, None))?)
        };
        let reviewers = cache.read_through(&key, None, force, |_| REVIEWERS_LIFE, load).await?;
        Ok((repo, reviewers))
    }

    pub async fn checks(
        &self,
        repo_id: &str,
        number: &str,
        force: bool,
    ) -> Outcome<Arc<Vec<PullRequestCheck>>> {
        let repo = self.repo(repo_id).await?;
        let (key, cache) = (repo.key(number), &self.caches.checks);
        if force {
            cache.bypass(&key);
        }
        // The pull request decides how long its checks stay, and which head
        // commit they belong to.
        let detail = self.detail(&repo, number, false).await.ok();
        let status = detail.as_ref().map(|pr| pr.status.clone());
        let settled = matches!(status.as_deref(), Some("merged" | "closed"));
        let head = detail.and_then(|pr| pr.head_sha.clone()).filter(|sha| !sha.is_empty());
        let life = move |checks: &Vec<PullRequestCheck>| {
            let facts = |check: &PullRequestCheck| Js::str(check.status.as_str());
            Lifetime::from_rule(vec![
                ("op", Js::str("checksLifetime")),
                ("status", Js::opt_str(status.as_deref())),
                ("checks", Js::Arr(checks.iter().map(facts).collect())),
            ])
        };
        let (actions, number) = (self.clone(), id(number));
        let load = async move {
            let service = actions.service(&repo).await?;
            Ok(provider!(service, get_checks(&repo.id, &number, None, None))?)
        };
        cache.read_through(&key, head.filter(|_| !settled), force, life, load).await
    }

    /// The account the server uses for `repo`; `None` when that is not known.
    pub async fn viewer(&self, repo: &Repo) -> Option<Arc<Viewer>> {
        let cache = &self.caches.viewers;
        if let Some(viewer) = cache.fresh(repo.origin()) {
            return Some(viewer);
        }
        let service = self.service(repo).await.ok()?;
        let viewer = Arc::new(provider!(service, get_viewer()).ok()??);
        cache.put(repo.origin(), Arc::clone(&viewer), VIEWER_LIFE);
        Some(viewer)
    }

    /// The last lines of one check's log.
    pub async fn check_log(
        &self,
        repo_id: &str,
        number: &str,
        check_id: &str,
        tail: usize,
    ) -> Outcome<CheckLog> {
        let repo = self.repo(repo_id).await?;
        let (service, number) = (self.service(&repo).await?, id(number));
        // The log is found by the provider's own fields, so the checks are
        // read again.
        let checks = provider!(service, get_checks(&repo.id, &number, None, None))
            .map_err(|error| Failure::from(error).of_provider(false))?;
        let check = checks.iter().find(|check| check.id == check_id);
        let check =
            check.ok_or_else(|| Failure::status(404, format!("Check {check_id} not found")))?;
        provider!(service, get_check_log(&repo.id, &number, check, tail))
            .map_err(|error| Failure::from(error).of_provider(true))
    }

    // ── Diffs and files ─────────────────────────────────────────────────────

    /// The raw diff, read once per base and head commit.
    async fn raw_diff(
        &self,
        repo: &Arc<Repo>,
        number: &str,
        commits: Option<&Commits>,
        service: Arc<Service>,
    ) -> Outcome<Arc<String>> {
        let (of, pr) = (Arc::clone(repo), id(number));
        let load = async move { Ok(provider!(service, get_diff(&of.id, &pr))?) };
        match commits {
            Some(commits) => {
                let (key, diffs) = (commits.key(repo, number), &self.caches.diffs);
                match diffs.fresh(&key) {
                    Some(diff) => Ok(diff),
                    None => diffs.load(&key, None, |_| FOREVER, load).await,
                }
            }
            None => load.await.map(Arc::new),
        }
    }

    /// [`Self::raw_diff`] at the commits the cached detail names.
    async fn current_diff(
        &self,
        repo: &Arc<Repo>,
        number: &str,
        service: Arc<Service>,
    ) -> Outcome<Arc<String>> {
        let detail = self.detail(repo, number, false).await.ok();
        let commits = detail.as_deref().and_then(commits_of);
        self.raw_diff(repo, number, commits.as_ref(), service).await
    }

    /// The whole pull request's diff.
    pub async fn diff(&self, repo_id: &str, number: &str) -> Outcome<String> {
        let repo = self.repo(repo_id).await?;
        let read = async {
            let service = self.service(&repo).await?;
            let raw = self.current_diff(&repo, number, service).await?;
            Ok(patch(&repo, number, raw).await?.content.raw)
        };
        read.await.map_err(|error: Failure| error.of_provider(false))
    }

    /// One file's diff, with the whole file around it for `full_context`.
    pub async fn file_diff(
        &self,
        repo_id: &str,
        number: &str,
        path: &str,
        full_context: bool,
    ) -> Outcome<FileDiff> {
        let repo = self.repo(repo_id).await?;
        self.read_file_diff(&repo, number, path, full_context)
            .await
            .map_err(|error| error.of_provider(false))
    }

    async fn read_file_diff(
        &self,
        repo: &Arc<Repo>,
        number: &str,
        path: &str,
        full_context: bool,
    ) -> Outcome<FileDiff> {
        let service = self.service(repo).await?;
        let mut unavailable = None;
        if full_context {
            match self.whole_file_diff(repo, number, path, &service).await {
                Ok(diff) => return Ok(FileDiff { diff, unavailable: None }),
                Err(reason) => unavailable = Some(reason),
            }
        }
        let raw = self.current_diff(repo, number, service).await?;
        let files = patch(repo, number, raw).await?.files;
        let file = files.into_iter().find(|file| file.path == path);
        Ok(FileDiff { diff: file.map(|file| file.raw).unwrap_or_default(), unavailable })
    }

    /// The diff from the clone's own objects, else from the file's two sides;
    /// an error is the reason why there is none.
    async fn whole_file_diff(
        &self,
        repo: &Arc<Repo>,
        number: &str,
        path: &str,
        service: &Arc<Service>,
    ) -> Result<String, &'static str> {
        let pr = read_detail(service, repo, number).await.map_err(|error| {
            eprintln!("[pr-full-context] no detail for pr={number}: {}", error.message());
            "pr-detail-unavailable"
        })?;
        let pr = Arc::new(pr);
        self.caches.details.put(&repo.key(number), Arc::clone(&pr), detail_life(&pr));
        let root = &repo.scope.local_path;
        if root.is_empty() {
            return Err("missing-local-path");
        }
        let sha = |sha: &Option<String>| sha.clone().filter(|sha| !sha.is_empty());
        let (Some(base), Some(head)) = (sha(&pr.base_sha), sha(&pr.head_sha)) else {
            return Err("missing-pr-shas");
        };
        let source =
            LocalPatchSource::Revision { mode: "comparison".into(), base, head: Some(head) };
        let options = LocalPatchOptions { context_lines: Some(WHOLE_FILE), max_lines: None };
        let file = path.to_owned();
        let local = with_repo(root, move |repo| {
            let never = Arc::new(AtomicBool::new(false));
            Ok(load_local_patch(repo, &source, Some(&file), options, never)?)
        });
        match local.await {
            Ok(PatchResult { content, .. }) if !content.raw.is_empty() => return Ok(content.raw),
            Ok(_) => return Err("git-diff-failed"),
            Err(error) if !is_missing_commit(&error.message()) => {
                eprintln!("[pr-full-context] git diff failed: {}", error.message());
                return Err("git-diff-failed");
            }
            Err(_) => {}
        }
        let sides = async {
            let content = self.file_sides(repo, number, path, &pr, service).await?;
            if content.binary || content.too_large {
                return Ok(String::new());
            }
            let path = path.trim_start_matches('/').to_owned();
            blocking(move || {
                let label = |side: &str, exists: bool| match exists {
                    true => format!("{side}/{path}"),
                    false => "/dev/null".to_owned(),
                };
                let diff = diff_no_index_with_context(
                    &content.base.content,
                    &content.head.content,
                    &label("a", content.base.exists),
                    &label("b", content.head.exists),
                    Some(WHOLE_FILE),
                    &GitCommandOptions::default(),
                );
                diff.map_err(|error| Failure::Other(error.to_string()))
            })
            .await
        };
        match sides.await {
            Ok(diff) if !diff.is_empty() => Ok(diff),
            Ok(_) => Err("file-content-unavailable"),
            Err(error) => {
                eprintln!("[pr-full-context] no file sides for pr={number}: {}", error.message());
                Err("file-content-unavailable")
            }
        }
    }

    /// Both full texts of one file.
    pub async fn file_content(
        &self,
        repo_id: &str,
        number: &str,
        path: &str,
    ) -> Outcome<FileContent> {
        let repo = self.repo(repo_id).await?;
        let read = async {
            if repo.scope.local_path.is_empty() {
                return Err(Failure::Other("The selected clone has no local path".into()));
            }
            let service = self.service(&repo).await?;
            let pr = self.detail(&repo, number, false).await?;
            self.file_sides(&repo, number, path, &pr, &service).await
        };
        read.await.map_err(|error| error.of_provider(false))
    }

    /// From the clone's own objects when it has both commits, else from the
    /// provider.
    async fn file_sides(
        &self,
        repo: &Arc<Repo>,
        number: &str,
        request_path: &str,
        pr: &PullRequest,
        service: &Arc<Service>,
    ) -> Outcome<FileContent> {
        let commits = commits_of(pr).ok_or_else(|| {
            Failure::Other("Pull request base and head SHAs are required".to_owned())
        })?;
        let root = repo.scope.local_path.clone();
        let path = resolve_content_path(paths(), &root, request_path).map_err(content_failure)?;
        let key = format!("{}|{}|{path}", repo.key(number), commits.head);
        if let Some(content) = self.caches.files.fresh(&key) {
            return Ok(FileContent { path: request_path.to_owned(), ..(*content).clone() });
        }
        let (request, file) = (request_path.to_owned(), path.clone());
        let Commits { base, head } = commits.clone();
        let local = with_repo(&root, move |repo| {
            let source = ChangeSource::PullRequest;
            load_changed_file_content(paths(), repo, &request, &file, &base, &head, source)
                .map_err(content_failure)
        });
        let content = match local.await? {
            Some(content) => content,
            None => {
                let raw = self.raw_diff(repo, number, Some(&commits), Arc::clone(service)).await;
                let raw = raw.map_err(|error| {
                    if matches!(error, Failure::Provider(ProviderError::RateLimited { .. })) {
                        return error;
                    }
                    let message = error.message();
                    Failure::Other(format!("Pull request file metadata is unavailable: {message}"))
                })?;
                provider_sides(repo, request_path, &path, &commits, raw, service).await?
            }
        };
        self.caches.files.put(&key, Arc::new(content.clone()), FOREVER);
        Ok(content)
    }

    // ── Writes ──────────────────────────────────────────────────────────────

    /// One provider write, then the cached reads it changes dropped. It runs
    /// to its end even when the caller has left.
    async fn write<T: Send + 'static, F>(
        &self,
        repo_id: &str,
        number: &str,
        changes: Changes,
        run: impl FnOnce(Arc<Service>, String, Id) -> F + Send + 'static,
    ) -> Outcome<(Arc<Repo>, T)>
    where
        F: Future<Output = Outcome<T>> + Send + 'static,
    {
        let repo = self.repo(repo_id).await?;
        let service = self.service(&repo).await?;
        let (caches, of) = (Arc::clone(&self.caches), Arc::clone(&repo));
        let number = number.to_owned();
        let write = tokio::spawn(async move {
            let written = run(service, of.id.clone(), id(&number)).await;
            caches.drop_changed(&of.key(&number), changes);
            written
        });
        let written = write.await.map_err(|_| Failure::Other("the write stopped".into()))?;
        Ok((repo, written.map_err(|error| error.of_provider(true))?))
    }

    pub async fn set_auto_merge(
        &self,
        repo_id: &str,
        number: &str,
        enabled: bool,
        merge_method: Option<String>,
    ) -> Outcome<()> {
        let write =
            self.write(repo_id, number, Changes::All, move |service, repo, pr| async move {
                Ok(provider!(
                    service,
                    set_auto_merge(&repo, &pr, enabled, merge_method.as_deref())
                )?)
            });
        write.await.map(|(_, done)| done)
    }

    pub async fn submit_review(
        &self,
        repo_id: &str,
        number: &str,
        input: SubmitReviewInput,
    ) -> Outcome<SubmittedReview> {
        let write =
            self.write(repo_id, number, Changes::All, move |service, repo, pr| async move {
                Ok(provider!(service, submit_review(&repo, &pr, &input))?)
            });
        write.await.map(|(_, review)| review)
    }

    pub async fn create_review_thread(
        &self,
        repo_id: &str,
        number: &str,
        input: CreateReviewThreadInput,
    ) -> Outcome<CommentThread> {
        let write =
            self.write(repo_id, number, Changes::Threads, move |service, repo, pr| async move {
                Ok(provider!(service, create_review_thread(&repo, &pr, &input))?)
            });
        write.await.map(|(_, thread)| thread)
    }

    pub async fn reply_to_thread(
        &self,
        repo_id: &str,
        number: &str,
        thread: String,
        body: String,
    ) -> Outcome<Comment> {
        let write =
            self.write(repo_id, number, Changes::Threads, move |service, repo, pr| async move {
                Ok(provider!(service, reply_to_thread(&repo, &pr, &thread, &body))?)
            });
        write.await.map(|(_, comment)| comment)
    }

    /// Providers that can only resolve and reopen (GitHub) take `active` and
    /// `resolved`.
    pub async fn set_thread_status(
        &self,
        repo_id: &str,
        number: &str,
        thread: String,
        status: String,
    ) -> Outcome<()> {
        let write =
            self.write(repo_id, number, Changes::Threads, move |service, repo, pr| async move {
                if service.capabilities().set_thread_status {
                    return Ok(provider!(
                        service,
                        set_thread_status(&repo, &pr, &thread, &status)
                    )?);
                }
                if status != "active" && status != "resolved" {
                    return Err(ProviderError::precondition(format!("This repository's threads can only be resolved or reopened, not set to {status}")).into());
                }
                let resolved = status == "resolved";
                Ok(provider!(service, set_thread_resolved(&repo, &pr, &thread, resolved))?)
            });
        write.await.map(|(_, done)| done)
    }

    pub async fn set_reviewer_required(
        &self,
        repo_id: &str,
        number: &str,
        reviewer: String,
        required: bool,
    ) -> Outcome<(Arc<Repo>, Reviewer)> {
        self.write(repo_id, number, Changes::All, move |service, repo, pr| async move {
            if !service.capabilities().set_reviewer_required {
                let message = "Changing reviewers is not supported for this repository";
                return Err(Failure::status(501, message));
            }
            Ok(provider!(service, set_reviewer_required(&repo, &pr, &reviewer, required))?)
        })
        .await
    }

    /// Merges now, unless the pull request's fresh detail says it can't be.
    pub async fn merge(
        &self,
        repo_id: &str,
        number: &str,
        input: MergePullRequestInput,
    ) -> Outcome<MergePullRequestResult> {
        let (_, pr) = self.get(repo_id, number, true).await?;
        let mergeability = pr.mergeability.as_ref().map(|mergeability| mergeability.state.as_str());
        let refusal = rules::run(&Js::obj(vec![
            ("op", Js::str("mergeRefusal")),
            ("prId", Js::str(number)),
            ("expectedHeadSha", Js::opt_str(input.expected_head_sha.as_deref())),
            (
                "pr",
                Js::obj(vec![
                    ("status", Js::str(pr.status.as_str())),
                    ("isDraft", Js::Bool(pr.is_draft)),
                    ("headSha", Js::opt_str(pr.head_sha.as_deref())),
                    ("mergeState", Js::opt_str(mergeability)),
                ]),
            ),
        ]))?;
        if let Js::Str(refusal) = refusal {
            return Err(Failure::status(409, refusal));
        }
        let caches = Arc::clone(&self.caches);
        let write =
            self.write(repo_id, number, Changes::All, move |service, repo, pr| async move {
                let merged = provider!(service, merge_pull_request(&repo, &pr, &input))?;
                caches.lists.clear();
                Ok(merged)
            });
        write.await.map(|(_, result)| result)
    }
}

fn list_key(repo: &Repo, status: &str, scope: &str) -> String {
    format!("{}|{status}|{scope}", repo.origin())
}

/// The base and head a pull request's diff is of.
#[derive(Clone)]
struct Commits {
    base: String,
    head: String,
}

impl Commits {
    fn key(&self, repo: &Repo, number: &str) -> String {
        format!("{}|{}..{}", repo.key(number), self.base, self.head)
    }
}

fn commits_of(pr: &PullRequest) -> Option<Commits> {
    let sha = |sha: &Option<String>| {
        sha.as_deref().map(js_trim).filter(|sha| !sha.is_empty()).map(str::to_owned)
    };
    Some(Commits { base: sha(&pr.base_sha)?, head: sha(&pr.head_sha)? })
}

/// As the rules in `repos::rules` read it.
fn js(value: &impl Serialize) -> Outcome<Js> {
    let json = serde_json::to_string(value).map_err(|error| error.to_string())?;
    Ok(Js::parse(&json).ok_or_else(|| "not JSON".to_owned())?)
}

fn id(number: &str) -> Id {
    Id::Str(number.to_owned())
}

fn detail_life(pr: &PullRequest) -> Lifetime {
    let status = Js::str(pr.status.as_str());
    Lifetime::from_rule(vec![("op", Js::str("detailLifetime")), ("status", status)])
}

async fn read_detail(service: &Service, repo: &Repo, number: &str) -> Outcome<PullRequest> {
    let pr: ProviderResult<PullRequest> =
        provider!(service, get_pull_request(&repo.id, &id(number), false));
    Ok(PullRequest { raw: None, ..pr? })
}

fn no_access(reason: &str, detected: Option<ProviderType>, repo: &Repo) -> Failure {
    let detected = detected.map(|provider| match provider {
        ProviderType::GitHub => "github",
        ProviderType::Ado => "ado",
    });
    let remote_url = if reason == "unconfigured" { repo.remote_url.clone() } else { String::new() };
    let access = PullRequestAccessError {
        reason: reason.to_owned(),
        detected: detected.unwrap_or_default().to_owned(),
        remote_url,
        ..Default::default()
    };
    Failure::Status { status: 401, message: reason.to_owned(), access: Some(Box::new(access)) }
}

async fn blocking<T: Send + 'static>(
    run: impl FnOnce() -> Outcome<T> + Send + 'static,
) -> Outcome<T> {
    spawn_blocking(run).await.map_err(|_| Failure::Other("the read stopped".into()))?
}

async fn with_repo<T: Send + 'static>(
    root: &str,
    run: impl FnOnce(&RepoGit) -> Outcome<T> + Send + 'static,
) -> Outcome<T> {
    let safe_directory = safe_directory::entry_for(root).await;
    let root = root.to_owned();
    blocking(move || run(&RepoGit::open(root, safe_directory))).await
}

fn paths() -> NodePath<'static> {
    NodePath::new(cfg!(windows), "")
}

/// The provider's diff split into files.
async fn patch(repo: &Repo, number: &str, raw: Arc<String>) -> Outcome<PatchResult> {
    if !repo.scope.local_path.is_empty() {
        let data_dir = repo.scope.accounts.data_dir.clone();
        let (remote_url, number) = (repo.remote_url.clone(), number.to_owned());
        // Refuses a repo whose patches Node could not name.
        blocking(move || {
            let org = configured_ado_org(&data_dir);
            Ok(rules::run(&Js::obj(vec![
                ("op", Js::str("patchSource")),
                ("remoteUrl", Js::Str(remote_url)),
                ("prId", Js::Str(number)),
                ("adoOrgUrl", Js::opt_str(org.as_deref())),
            ]))?)
        })
        .await?;
    }
    blocking(move || Ok(process_patch(raw.to_string(), None))).await
}

fn is_missing_commit(message: &str) -> bool {
    let op = Js::obj(vec![("op", Js::str("missingCommit")), ("message", Js::str(message))]);
    matches!(rules::run(&op), Ok(Js::Bool(true)))
}

fn content_failure(error: ContentError) -> Failure {
    Failure::Other(match error {
        ContentError::NotFound(resource) => format!("{resource} not found"),
        ContentError::BadRequest(message) | ContentError::Failed(message) => message,
    })
}

/// Both sides of a changed file, read through the provider.
async fn provider_sides(
    repo: &Repo,
    request_path: &str,
    path: &str,
    commits: &Commits,
    diff: Arc<String>,
    service: &Service,
) -> Outcome<FileContent> {
    let files = blocking(move || Ok(parse_patch(&diff))).await?;
    let file = files.into_iter().find(|file| file.path == path);
    let file = file.ok_or_else(|| Failure::Other("Changed pull-request file not found".into()))?;
    let read = |path: String, sha: String, exists: bool| async move {
        if !exists {
            return Ok(None);
        }
        let bytes = provider!(service, get_file_bytes(&repo.id, &path, &sha));
        bytes.map(Some).map_err(|error| {
            if matches!(error, ProviderError::RateLimited { .. }) {
                return Failure::Provider(error);
            }
            let message = error.message();
            Failure::Other(format!("Pull request file content is unavailable: {message}"))
        })
    };
    let old_path = file.original_path.clone().unwrap_or_else(|| path.to_owned());
    let (base, head) = tokio::try_join!(
        read(old_path, commits.base.clone(), file.status != "added"),
        read(path.to_owned(), commits.head.clone(), file.status != "deleted"),
    )?;
    let (base, head) = (base.as_deref(), head.as_deref());
    Ok(build_provider_content(paths(), request_path, &commits.base, &commits.head, base, head))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_limits_are_resource_exhausted_for_reads_and_writes() {
        for write in [false, true] {
            let failure = Failure::Provider(ProviderError::RateLimited {
                message: "GitHub's request limit for this account is used up. Try again later."
                    .into(),
                retry_at: None,
            });
            let Answer::Error(error) = Answer::from(failure.of_provider(write)) else {
                panic!("expected an error");
            };
            assert_eq!(error.code, Code::ResourceExhausted);
            assert_eq!(
                error.message,
                "GitHub's request limit for this account is used up. Try again later."
            );
        }
    }
}
