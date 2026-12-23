//! `query_pull_request`: looks up the pull requests of a repository the model
//! names (was coc's `query-pull-requests-service.ts`). The pure rules are in
//! [`super::pr_query`]; this module holds the provider calls and the paging.
//!
//! - [`GitHubSource`] and [`AdoSource`] are bound to one repository and one
//!   credential, which the caller resolved. The organization always comes
//!   from the request, never from the configured default.
//! - [`run`] answers the tool's `{ success, … }` result. Nothing is kept
//!   between calls: a cursor carries where the next page starts.
//! - Dropping the future cancels the call; no further request is sent.
//!
//! Every failure is worded by `pr_query`, so a token, a header or a provider's
//! message never reaches the model.

use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::sync::OnceCell;

use super::auto_pull_state::date_parse;
use super::out::{utf16_prefix, Out};
use super::pr_query::{
    ado_mergeability, ado_vote, encode_pr_query_cursor, is_rate_limited, latest_github_votes,
    map_ado_pull_requests, map_github_search_nodes, provider_label, status_of, summarize_checks,
    to_github_search_error, to_pr_author, to_pr_query_error, PrQueryError, QUERY_PAGE_SIZE,
};
use super::{js_number_string, path};
use crate::ado::{AdoClient, AdoClientOptions, AdoError, AdoResponse};
use crate::github::{
    request::encode_uri_component, GitHubClient, GitHubClientOptions, GitHubError, GraphqlError,
    ResponseData,
};
use crate::preferences::Val;
use crate::providers::ado::{AdoPullRequests, GIT_AREA_ID};
use crate::providers::github::{GitHubConfig, GitHubPullRequests};
use crate::providers::identity::AdoIdentityResolver;
use crate::providers::util::{iso_from_millis, join_all};
use crate::providers::{ProviderError, ProviderResult, PullRequestCheck, PullRequestsService};
use crate::transcripts::json::Json;

const PAGE_SIZE: usize = QUERY_PAGE_SIZE as usize;
/// What one call reads at most when it has to filter by CI itself.
const MAX_SCAN_PAGES: usize = 5;
const MAX_SCAN_CANDIDATES: usize = 500;
/// Provider requests in flight per call.
const MAX_CONCURRENT_REQUESTS: usize = 4;
const MAX_DESCRIPTION_CHARS: usize = 20_000;
const MAX_CHECKS: usize = 100;
const MAX_CHECK_DESCRIPTION_CHARS: usize = 500;

/// Why a provider call failed.
#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    /// Already worded, and it ends the whole call.
    Query(PrQueryError),
    /// The fields `pr_query`'s rules read off a provider's error.
    Provider(Val),
}

type Read<T> = Result<T, Failure>;

impl From<PrQueryError> for Failure {
    fn from(error: PrQueryError) -> Self {
        Failure::Query(error)
    }
}

/// A `TypeError` the mapping rules report.
impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure::Provider(probe(None, None, &message))
    }
}

impl From<ProviderError> for Failure {
    fn from(error: ProviderError) -> Self {
        let kind = match &error {
            ProviderError::Http { error_kind, .. } => Some(error_kind.as_str()),
            _ => None,
        };
        Failure::Provider(probe(error.status(), kind, &error.message()))
    }
}

impl From<GitHubError> for Failure {
    fn from(error: GitHubError) -> Self {
        Failure::Provider(probe(Some(error.status), Some(error.kind.as_str()), &error.message))
    }
}

impl From<AdoError> for Failure {
    fn from(error: AdoError) -> Self {
        Failure::Provider(probe(error.status, Some(error.kind.as_str()), &error.message))
    }
}

fn probe(status: Option<u16>, kind: Option<&str>, message: &str) -> Val {
    let text = |value: &str| Val::Str(value.to_owned());
    Val::Obj(vec![
        ("status".to_owned(), status.map_or(Val::Null, |status| Val::Num(f64::from(status)))),
        ("kind".to_owned(), kind.map_or(Val::Null, text)),
        ("message".to_owned(), text(message)),
    ])
}

fn failed_with(status: u16) -> Failure {
    Failure::Provider(probe(Some(status), None, ""))
}

fn head_unknown() -> Failure {
    "head commit unknown".to_owned().into()
}

impl Failure {
    /// The error of the whole call, as `toPrQueryError` words it.
    fn for_call(self, provider: &str, repository: bool) -> PrQueryError {
        match self {
            Failure::Query(error) => error,
            Failure::Provider(probe) => to_pr_query_error(&probe, provider, repository),
        }
    }

    /// The HTTP status, and whether it is a rate limit.
    fn info(&self) -> (Option<f64>, bool) {
        let Failure::Provider(probe) = self else { return (None, false) };
        let status = status_of(probe);
        (status, is_rate_limited(probe, status))
    }

    /// The status of a failure that concerns one pull request or one part of
    /// it. Credentials, rate limits and worded errors end the whole call.
    fn local(self, provider: &str) -> Result<Option<f64>, PrQueryError> {
        let (status, rate_limited) = self.info();
        let whole = matches!(self, Failure::Query(_))
            || rate_limited
            || matches!(status, Some(401.0 | 403.0));
        if whole {
            Err(self.for_call(provider, false))
        } else {
            Ok(status)
        }
    }
}

fn http(status: Option<f64>) -> String {
    status.map(|status| format!(" (HTTP {})", js_number_string(status))).unwrap_or_default()
}

/// One pull request as a listing or a detail read shows it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Candidate {
    pub id: i64,
    /// The summary's fields, up to `ci`.
    pub summary: Vec<(String, Out)>,
    /// Set when the listing carried it.
    pub ci: Option<Out>,
    /// The head commit: CI is read for exactly this one.
    pub head_sha: Option<String>,
}

impl Candidate {
    /// From an object of `pr_query`'s mapping rules.
    fn from_out(candidate: Out) -> Self {
        let mut found = Candidate::default();
        let Out::Obj(entries) = candidate else { return found };
        for (key, value) in entries {
            match (key.as_str(), &value) {
                ("ci", _) => found.ci = Some(value),
                ("headSha", Out::Raw(Val::Str(sha))) if !sha.is_empty() => {
                    found.head_sha = Some(sha.clone());
                }
                ("headSha", _) => {}
                (_, Out::Raw(Val::Num(id))) if key == "id" => {
                    found.id = *id as i64;
                    found.summary.push((key, value));
                }
                _ => found.summary.push((key, value)),
            }
        }
        found
    }

    fn list(candidates: Out) -> Vec<Self> {
        let Out::Arr(items) = candidates else { return Vec::new() };
        items.into_iter().map(Candidate::from_out).collect()
    }

    fn with_ci(self, ci: Out) -> Vec<(String, Out)> {
        let mut entries = self.summary;
        entries.push(("ci".to_owned(), ci));
        entries
    }
}

/// One provider page. `next` is where the following page starts.
#[derive(Clone, Debug, Default)]
pub struct Page {
    pub items: Vec<Candidate>,
    pub next: Option<String>,
}

/// One pull request, before its reviews and checks are read.
#[derive(Clone, Debug, Default)]
pub struct Detail {
    pub candidate: Candidate,
    pub description: String,
    pub mergeability: Option<Out>,
    /// `createdAt`, `updatedAt`, `mergedAt` and `closedAt`, as ISO dates.
    pub dates: Vec<(&'static str, Option<String>)>,
    /// The reviews, when the detail carried them.
    pub reviews: Option<Out>,
    /// False when the provider answered with another repository's.
    pub in_repository: bool,
}

/// What [`run`] asks of a provider, bound to one repository and credential.
pub trait Source: Sync {
    /// Fails with a [`Failure::Query`] unless the repository is visible.
    fn probe_repository(&self) -> impl Future<Output = Read<()>> + Send;
    /// The signed-in account as an `author` filter.
    fn current_user(&self) -> impl Future<Output = Read<String>> + Send;
    /// The pull requests from `after` on, newest first.
    fn list<'a>(
        &'a self,
        status: &'a str,
        author: Option<&'a str>,
        after: Option<&'a str>,
    ) -> impl Future<Output = Read<Page>> + Send + 'a;
    fn detail(&self, id: i64) -> impl Future<Output = Read<Detail>> + Send;
    fn reviews(&self, id: i64) -> impl Future<Output = Read<Out>> + Send;
    /// Every check on `head`; fails when a part of them can't be read.
    fn checks<'a>(
        &'a self,
        id: i64,
        head: &'a str,
    ) -> impl Future<Output = Read<Vec<PullRequestCheck>>> + Send + 'a;
}

// ── GitHub ──────────────────────────────────────────────────────────────────

const GITHUB_SEARCH_QUERY: &str = "
query QueryPullRequests($q: String!, $first: Int!, $after: String) {
  search(type: ISSUE, query: $q, first: $first, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number title url isDraft state merged headRefName baseRefName
        author { login ... on Node { id } ... on User { name } }
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
                contexts(first: 100) {
                  pageInfo { hasNextPage }
                  nodes {
                    __typename
                    ... on CheckRun { status conclusion }
                    ... on StatusContext { state }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}";

fn json(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

fn json_str(text: &str) -> Json {
    Json::Str(text.to_owned())
}

/// A provider value as the rules read it.
fn val(value: &impl serde::Serialize) -> Val {
    serde_json::to_string(value).ok().and_then(|text| Val::parse(&text)).unwrap_or(Val::Null)
}

pub struct GitHubSource {
    client: GitHubClient,
    adapter: GitHubPullRequests,
    owner: String,
    repo: String,
}

impl GitHubSource {
    pub fn new(config: GitHubConfig) -> ProviderResult<Self> {
        let client = GitHubClient::new(GitHubClientOptions {
            token: Some(config.token.clone()),
            base_url: config.base_url.clone(),
            ..GitHubClientOptions::default()
        });
        let client = client.map_err(ProviderError::other)?;
        let (owner, repo) = (config.owner.clone(), config.repo.clone());
        Ok(GitHubSource { client, adapter: GitHubPullRequests::new(config)?, owner, repo })
    }

    async fn get(&self, route: &str, params: &Json) -> Read<Val> {
        let response = self.client.request(route, params).await??;
        Ok(match response.data {
            ResponseData::Json(text) => Val::parse(&text).unwrap_or(Val::Null),
            _ => Val::Null,
        })
    }
}

impl Source for GitHubSource {
    async fn probe_repository(&self) -> Read<()> {
        let params = json(vec![("owner", json_str(&self.owner)), ("repo", json_str(&self.repo))]);
        let read = self.get("repos.get", &params).await;
        read.map(drop).map_err(|error| error.for_call("github", true).into())
    }

    async fn current_user(&self) -> Read<String> {
        let user = self.get("users.getAuthenticated", &json(vec![])).await?;
        let login = user.get("login").and_then(Val::as_str).filter(|login| !login.is_empty());
        login.map(str::to_owned).ok_or_else(|| "no login".to_owned().into())
    }

    async fn list(&self, status: &str, author: Option<&str>, after: Option<&str>) -> Read<Page> {
        let mut q = vec!["is:pr".to_owned(), format!("repo:{}/{}", self.owner, self.repo)];
        let state = match status {
            "open" => "is:open",
            "merged" => "is:merged",
            "closed" => "is:closed is:unmerged",
            _ => "",
        };
        q.extend(Some(state.to_owned()).filter(|state| !state.is_empty()));
        q.extend(author.map(|author| format!("author:{author}")));
        q.push("sort:updated-desc".to_owned());
        let variables = json(vec![
            ("q", Json::Str(q.join(" "))),
            ("first", Json::Num(QUERY_PAGE_SIZE)),
            ("after", after.map_or(Json::Null, json_str)),
        ]);
        let answer = self.client.graphql(GITHUB_SEARCH_QUERY, &variables).await?;
        let answer = answer.map_err(|error| {
            let probe = match error {
                GraphqlError::Request(error) => match Failure::from(error) {
                    Failure::Provider(probe) => probe,
                    Failure::Query(error) => return Failure::Query(error),
                },
                GraphqlError::Response(error) => {
                    let errors = error.errors().and_then(Json::as_array).unwrap_or_default();
                    let types = errors.iter().map(|error| {
                        let kind = error.get("type").and_then(Json::as_str);
                        Val::Str(kind.unwrap_or_default().to_owned())
                    });
                    Val::Obj(vec![("errorTypes".to_owned(), Val::Arr(types.collect()))])
                }
            };
            Failure::Query(to_github_search_error(&probe))
        })?;
        let data = answer.data.map_or(Val::Null, |data| Val::from_json(&data));
        let nodes = path(Some(&data), &["search", "nodes"]).unwrap_or(&Val::Undef);
        // A partial rollup leaves `ci` unset; it is read from the same head.
        let items = Candidate::list(map_github_search_nodes(nodes)?);
        let page = |key| path(Some(&data), &["search", "pageInfo", key]);
        let more = page("hasNextPage").is_some_and(Val::truthy);
        let next = page("endCursor").and_then(Val::as_str).filter(|next| more && !next.is_empty());
        Ok(Page { items, next: next.map(str::to_owned) })
    }

    async fn detail(&self, id: i64) -> Read<Detail> {
        let pr = self.adapter.get_pull_request(&self.repo, &id.into(), false).await?;
        let lifecycle = match pr.status.as_str() {
            status @ ("merged" | "closed") => status,
            _ => "open",
        };
        let summary = vec![
            ("id", Out::Num(id as f64)),
            ("title", Out::str(&pr.title)),
            ("url", Out::str(&pr.url)),
            ("author", to_pr_author(Some(&val(&pr.author)))),
            ("lifecycle", Out::str(lifecycle)),
            ("isDraft", Out::Bool(pr.is_draft || pr.status == "draft")),
            ("sourceBranch", Out::str(&pr.source_branch)),
            ("targetBranch", Out::str(&pr.target_branch)),
        ];
        Ok(Detail {
            candidate: Candidate {
                id,
                summary: summary.into_iter().map(|(key, value)| (key.to_owned(), value)).collect(),
                ci: None,
                head_sha: pr.head_sha.filter(|sha| !sha.is_empty()),
            },
            description: pr.description,
            mergeability: pr.mergeability.as_ref().map(|state| Out::Raw(val(state))),
            dates: vec![
                ("createdAt", Some(pr.created_at)),
                ("updatedAt", Some(pr.updated_at)),
                ("mergedAt", pr.merged_at),
                ("closedAt", pr.closed_at),
            ],
            reviews: None,
            // GitHub looks the number up in this repository only.
            in_repository: true,
        })
    }

    async fn reviews(&self, id: i64) -> Read<Out> {
        let reviewers = self.adapter.get_reviewers(&self.repo, &id.into(), None).await?;
        Ok(latest_github_votes(&val(&reviewers))?)
    }

    async fn checks(&self, id: i64, head: &str) -> Read<Vec<PullRequestCheck>> {
        // Naming the head makes the adapter fail instead of skipping a source.
        Ok(self.adapter.get_checks(&self.repo, &id.into(), Some(head), None).await?)
    }
}

// ── Azure DevOps ────────────────────────────────────────────────────────────

/// The repository a request names on Azure DevOps.
#[derive(Clone, Debug)]
pub struct AdoRepo {
    /// `https://dev.azure.com/<organization>`.
    pub org_url: String,
    pub project: String,
    pub repo: String,
}

impl AdoRepo {
    pub fn new(organization: &str, project: &str, repo: &str) -> Self {
        AdoRepo {
            org_url: format!("https://dev.azure.com/{}", encode_uri_component(organization)),
            project: project.to_owned(),
            repo: repo.to_owned(),
        }
    }
}

pub struct AdoSource {
    at: AdoRepo,
    web_url: String,
    token: String,
    web: AdoClient,
    git: OnceCell<AdoClient>,
    adapter: AdoPullRequests,
    identity: AdoIdentityResolver,
    /// The ids of the repository and its project, once probed.
    probed: OnceCell<(Option<String>, Option<String>)>,
}

fn ado_client(base_url: String, token: &str) -> Read<AdoClient> {
    let options =
        AdoClientOptions { base_url, token: Some(token.to_owned()), ..AdoClientOptions::default() };
    Ok(AdoClient::new(options)?)
}

fn same_name(a: Option<&str>, b: Option<&str>) -> bool {
    matches!((a, b), (Some(a), Some(b)) if !a.is_empty() && a.to_lowercase() == b.to_lowercase())
}

impl AdoSource {
    pub fn new(at: AdoRepo, token: String, identity: AdoIdentityResolver) -> Result<Self, Failure> {
        let (project, repo) = (Some(at.project.clone()), Some(at.repo.clone()));
        let adapter = AdoPullRequests::new(&at.org_url, token.clone(), project, repo, None)?;
        Ok(AdoSource {
            web_url: format!(
                "{}/{}/_git/{}",
                at.org_url,
                encode_uri_component(&at.project),
                encode_uri_component(&at.repo)
            ),
            web: ado_client(at.org_url.clone(), &token)?,
            git: OnceCell::new(),
            probed: OnceCell::new(),
            at,
            token,
            adapter,
            identity,
        })
    }

    /// One call of the Git area; `None` where the server answers 404.
    async fn call(&self, method: &str, params: Vec<(&str, Json)>) -> Read<Option<Val>> {
        let connect = || async {
            let url = self.web.resource_area_url(GIT_AREA_ID).await?;
            ado_client(url, &self.token)
        };
        let git = self.git.get_or_try_init(connect).await?;
        let mut params = params;
        params.insert(0, ("project", json_str(&self.at.project)));
        match git.request(method, &json(params), None).await?? {
            AdoResponse::Rest { result, .. } => {
                Ok(result.map(|result| Val::from_json(&result)).filter(Val::truthy))
            }
            AdoResponse::Raw { .. } => Ok(None),
        }
    }
}

impl Source for AdoSource {
    async fn probe_repository(&self) -> Read<()> {
        let repository =
            self.call("git.getRepository", vec![("repositoryId", json_str(&self.at.repo))]);
        let repository = repository.await.and_then(|found| found.ok_or_else(|| failed_with(404)));
        let repository = repository.map_err(|error| error.for_call("ado", true))?;
        let id =
            |keys: &[&str]| path(Some(&repository), keys).and_then(Val::as_str).map(str::to_owned);
        // Only the first probe's answer is kept; every call probes once.
        self.probed.set((id(&["id"]), id(&["project", "id"]))).ok();
        Ok(())
    }

    async fn current_user(&self) -> Read<String> {
        let id = self.identity.get_or_resolve_ado_user_id(&self.at.org_url, &self.token, None);
        id.await?.filter(|id| !id.is_empty()).ok_or_else(|| "no identity".to_owned().into())
    }

    async fn list(&self, status: &str, author: Option<&str>, after: Option<&str>) -> Read<Page> {
        // `pr_query` accepts only digits within the safe integers here.
        let skip = after.map_or(0.0, |after| after.parse().unwrap_or(0.0));
        let status = match status {
            "open" => 1.0,
            "merged" => 3.0,
            "closed" => 2.0,
            _ => 4.0,
        };
        let mut criteria = vec![("status", Json::Num(status))];
        criteria.extend(author.map(|author| ("creatorId", json_str(author))));
        let params = vec![
            ("repositoryId", json_str(&self.at.repo)),
            ("searchCriteria", json(criteria)),
            ("$skip", Json::Num(skip)),
            ("$top", Json::Num(QUERY_PAGE_SIZE)),
        ];
        let found = self.call("git.getPullRequests", params).await?;
        let prs = found.as_ref().and_then(|found| found.get("value")).filter(|prs| prs.truthy());
        let prs = prs.ok_or_else(|| failed_with(404))?;
        let items = Candidate::list(map_ado_pull_requests(prs, &self.web_url)?);
        let read = if let Val::Arr(prs) = prs { prs.len() } else { 0 };
        let next = (read >= PAGE_SIZE).then(|| js_number_string(skip + read as f64));
        Ok(Page { items, next })
    }

    async fn detail(&self, id: i64) -> Read<Detail> {
        // The number is looked up in the whole organization.
        let params = vec![("pullRequestId", Json::Num(id as f64))];
        let pr = self.call("git.getPullRequestById", params).await?;
        let pr = pr.filter(|pr| matches!(pr.get("pullRequestId"), Some(Val::Num(_))));
        let pr = pr.ok_or_else(|| failed_with(404))?;
        let text = |keys: &[&str]| path(Some(&pr), keys).and_then(Val::as_str);
        let (probed_id, probed_project) = self.probed.get().cloned().unwrap_or_default();
        let in_repository = (same_name(text(&["repository", "name"]), Some(&self.at.repo))
            || same_name(text(&["repository", "id"]), probed_id.as_deref()))
            && (same_name(text(&["repository", "project", "name"]), Some(&self.at.project))
                || same_name(text(&["repository", "project", "id"]), probed_project.as_deref()));
        let candidates = map_ado_pull_requests(&Val::Arr(vec![pr.clone()]), &self.web_url)?;
        let candidate = Candidate::list(candidates).pop().unwrap_or_default();
        let lifecycle = candidate.summary.iter().find(|(key, _)| key == "lifecycle");
        let ended = |wanted: &str| {
            let is = lifecycle.is_some_and(|(_, state)| *state == Out::str(wanted));
            text(&["closedDate"]).filter(|_| is).map(str::to_owned)
        };
        let reviewers = match pr.get("reviewers") {
            Some(Val::Arr(reviewers)) => reviewers.as_slice(),
            _ => &[],
        };
        let reviews = reviewers.iter().map(|reviewer| {
            let of = |key: &str| reviewer.get(key).cloned().unwrap_or(Val::Undef);
            let author = Val::Obj(vec![
                ("id".to_owned(), of("id")),
                ("login".to_owned(), of("uniqueName")),
                ("displayName".to_owned(), of("displayName")),
            ]);
            Out::obj(vec![
                ("reviewer", to_pr_author(Some(&author))),
                ("vote", Out::str(ado_vote(&of("vote")))),
                ("isRequired", Out::Bool(of("isRequired") == Val::Bool(true))),
            ])
        });
        Ok(Detail {
            reviews: Some(Out::Arr(reviews.collect())),
            description: text(&["description"]).unwrap_or_default().to_owned(),
            mergeability: Some(ado_mergeability(pr.get("mergeStatus").unwrap_or(&Val::Undef))),
            dates: vec![
                ("createdAt", text(&["creationDate"]).map(str::to_owned)),
                ("mergedAt", ended("merged")),
                ("closedAt", ended("closed")),
            ],
            candidate,
            in_repository,
        })
    }

    /// The detail always carries them.
    async fn reviews(&self, _id: i64) -> Read<Out> {
        Ok(Out::Arr(Vec::new()))
    }

    async fn checks(&self, id: i64, head: &str) -> Read<Vec<PullRequestCheck>> {
        Ok(self.adapter.get_checks(&self.at.repo, &id.into(), Some(head), None).await?)
    }
}

// ── the tool's answer ───────────────────────────────────────────────────────

/// Answers a request [`super::pr_query::parse_pr_query_request`] accepted.
pub async fn run(request: &Val, source: &impl Source) -> Result<Out, PrQueryError> {
    let provider = match path(Some(request), &["identity", "provider"]).and_then(Val::as_str) {
        Some("ado") => "ado",
        _ => "github",
    };
    let probed = source.probe_repository().await;
    probed.map_err(|error| error.for_call(provider, true))?;
    let call = Call { provider, source };
    if request.get("mode").and_then(Val::as_str) == Some("get") {
        call.get(request).await
    } else {
        call.query(request).await
    }
}

fn unavailable(reason: String) -> Out {
    Out::obj(vec![("state", Out::str("unavailable")), ("reason", Out::str(&reason))])
}

fn state_of(ci: &Out) -> Option<&Out> {
    let Out::Obj(entries) = ci else { return None };
    entries.iter().find(|(key, _)| key == "state").map(|(_, state)| state)
}

fn summary_of(checks: &[PullRequestCheck]) -> Out {
    summarize_checks(checks.iter().map(|check| check.status.as_str()))
}

/// An ISO date, unless it is unknown: Azure DevOps sends the epoch for that.
fn iso_date(date: Option<&str>) -> Option<Out> {
    let time = date.map(date_parse).filter(|time| *time > 0.0)?;
    Some(Out::str(&iso_from_millis(time as i64)))
}

fn check_out(check: &PullRequestCheck) -> Out {
    let mut entries = vec![("name", Out::str(&check.name)), ("status", Out::str(&check.status))];
    let text = |value: &Option<String>, max| {
        value
            .as_deref()
            .filter(|text| !text.is_empty())
            .map(|text| Out::Str(utf16_prefix(text, max)))
    };
    let optional = [
        ("group", text(&check.group, usize::MAX)),
        ("description", text(&check.description, MAX_CHECK_DESCRIPTION_CHARS)),
        ("detailsUrl", text(&check.details_url, usize::MAX)),
        ("startedAt", iso_date(check.started_at.as_deref())),
        ("completedAt", iso_date(check.completed_at.as_deref())),
    ];
    entries.extend(optional.into_iter().filter_map(|(key, value)| Some((key, value?))));
    Out::obj(entries)
}

fn refused(id: i64, code: &str, message: String) -> Out {
    let error = Out::obj(vec![("code", Out::str(code)), ("message", Out::str(&message))]);
    Out::obj(vec![("id", Out::Num(id as f64)), ("ok", Out::Bool(false)), ("error", error)])
}

struct Call<'a, S> {
    provider: &'static str,
    source: &'a S,
}

impl<S: Source> Call<'_, S> {
    fn answer(&self, mode: &str, request: &Val, rest: Vec<(&str, Out)>) -> Out {
        let repository = path(Some(request), &["identity", "repository"]);
        let mut entries = vec![
            ("success", Out::Bool(true)),
            ("mode", Out::str(mode)),
            ("provider", Out::str(self.provider)),
            ("repository", Out::Raw(repository.cloned().unwrap_or(Val::Undef))),
        ];
        entries.extend(rest);
        Out::obj(entries)
    }

    /// A listed pull request's CI. Credentials and rate limits end the call;
    /// any other failure is this pull request's alone.
    async fn ci(&self, candidate: &Candidate) -> Result<Out, PrQueryError> {
        if let Some(ci) = &candidate.ci {
            return Ok(ci.clone());
        }
        let checks = match &candidate.head_sha {
            Some(head) => self.source.checks(candidate.id, head).await,
            None => Err(head_unknown()),
        };
        checks.map(|checks| summary_of(&checks)).or_else(|error| {
            let (status, rate_limited) = error.info();
            let error = error.for_call(self.provider, false);
            if error.code == "auth-failed" || rate_limited {
                return Err(error);
            }
            Ok(unavailable(format!("CI status could not be read{}.", http(status))))
        })
    }

    /// Query mode. The provider filters by status and author; CI is filtered
    /// here, in the provider's order. When the scan's budget runs out first,
    /// the matches so far come with `scan.truncated` and a cursor that resumes
    /// after the last pull request that was looked at.
    async fn query(&self, request: &Val) -> Result<Out, PrQueryError> {
        let filters = request.get("filters").unwrap_or(&Val::Undef);
        let filter = |key: &str| filters.get(key).and_then(Val::as_str);
        let (status, wanted_ci) = (filter("status").unwrap_or("open"), filter("ci"));
        let limit = match request.get("limit") {
            Some(Val::Num(limit)) => *limit as usize,
            _ => 0,
        };
        let me = match filter("author") {
            Some("me") => Some(self.source.current_user().await.map_err(|_| {
                let label = provider_label(self.provider);
                let message = format!("{label} could not resolve \"me\" to the signed-in account.");
                PrQueryError { code: "auth-failed", message }
            })?),
            _ => None,
        };
        let author = me.as_deref().or(filter("author"));

        let position = request.get("position");
        let start = |key| path(position, &[key]);
        let mut after = start("after").and_then(Val::as_str).map(str::to_owned);
        let mut offset = match start("offset") {
            Some(Val::Num(offset)) => *offset as usize,
            _ => 0,
        };
        let mut items = Vec::new();
        let (mut pages, mut scanned, mut excluded) = (0, 0, 0);
        let mut truncated = false;
        let next: Option<(Option<String>, usize)> = 'scan: loop {
            if pages >= MAX_SCAN_PAGES || scanned >= MAX_SCAN_CANDIDATES {
                truncated = true;
                break Some((after, offset));
            }
            let page = self.source.list(status, author, after.as_deref()).await;
            let page = page.map_err(|error| error.for_call(self.provider, false))?;
            pages += 1;
            let mut index = offset;
            while index < page.items.len() {
                if scanned >= MAX_SCAN_CANDIDATES {
                    truncated = true;
                    break 'scan Some((after, index));
                }
                // Without a CI filter each one is returned: look up only as
                // many as still fit.
                let fits = if wanted_ci.is_some() { usize::MAX } else { limit - items.len() };
                let width = MAX_CONCURRENT_REQUESTS.min(fits).min(MAX_SCAN_CANDIDATES - scanned);
                let chunk = &page.items[index..page.items.len().min(index + width)];
                let cis = join_all(chunk.iter().map(|candidate| self.ci(candidate)).collect());
                for (candidate, ci) in chunk.iter().zip(cis.await?) {
                    index += 1;
                    scanned += 1;
                    if let Some(wanted) = wanted_ci {
                        let state = state_of(&ci);
                        if state == Some(&Out::str("unavailable")) {
                            excluded += 1;
                            continue;
                        }
                        if state != Some(&Out::str(wanted)) {
                            continue;
                        }
                    }
                    items.push(Out::Obj(candidate.clone().with_ci(ci)));
                    if items.len() == limit {
                        break 'scan if index < page.items.len() {
                            Some((after, index))
                        } else {
                            page.next.map(|next| (Some(next), 0))
                        };
                    }
                }
            }
            offset = 0;
            if page.next.is_none() {
                break None;
            }
            after = page.next;
        };

        let raw = |key: &str| Out::Raw(filters.get(key).cloned().unwrap_or(Val::Undef));
        let shown = vec![
            ("status", raw("status")),
            ("author", raw("author")),
            ("resolvedAuthor", me.map_or(Out::Raw(Val::Undef), |me| Out::str(&me))),
            ("ci", raw("ci")),
        ];
        let mut rest = vec![("filters", Out::obj(shown)), ("items", Out::Arr(items))];
        if let Some((after, offset)) = next {
            let position = Val::Obj(vec![
                ("after".to_owned(), after.map_or(Val::Undef, Val::Str)),
                ("offset".to_owned(), Val::Num(offset as f64)),
            ]);
            let identity = request.get("identity").unwrap_or(&Val::Undef);
            let cursor = encode_pr_query_cursor(identity, filters, &position);
            rest.push(("nextCursor", Out::str(&cursor)));
        }
        let scan = vec![
            ("truncated", Out::Bool(truncated)),
            ("candidatesScanned", Out::Num(scanned as f64)),
        ];
        rest.push(("scan", Out::obj(scan)));
        rest.push(("ciUnavailableExcluded", Out::Num(f64::from(excluded))));
        Ok(self.answer("query", request, rest))
    }

    /// Get mode. Each id is read once, by at most four workers with one
    /// request each; the answers come in the order of the request. A failure
    /// of the whole call stops the others.
    async fn get(&self, request: &Val) -> Result<Out, PrQueryError> {
        let ids: Vec<i64> = match request.get("ids") {
            Some(Val::Arr(ids)) => ids
                .iter()
                .filter_map(|id| if let Val::Num(id) = id { Some(*id as i64) } else { None })
                .collect(),
            _ => Vec::new(),
        };
        let mut unique: Vec<i64> = Vec::new();
        for id in &ids {
            if !unique.contains(id) {
                unique.push(*id);
            }
        }
        let next = AtomicUsize::new(0);
        let worker = || async {
            let mut done = Vec::new();
            while let Some(id) = unique.get(next.fetch_add(1, Ordering::Relaxed)) {
                done.push((*id, self.one(*id).await?));
            }
            Ok(done)
        };
        let workers = unique.len().min(MAX_CONCURRENT_REQUESTS);
        let done = join_all((0..workers).map(|_| worker()).collect()).await?.concat();
        let of = |id: &i64| done.iter().find(|(found, _)| found == id).map(|(_, out)| out.clone());
        let results = ids.iter().filter_map(of).collect();
        Ok(self.answer("get", request, vec![("results", Out::Arr(results))]))
    }

    async fn one(&self, id: i64) -> Result<Out, PrQueryError> {
        let label = provider_label(self.provider);
        let detail = match self.source.detail(id).await {
            Ok(detail) => detail,
            Err(error) => {
                return Ok(match error.local(self.provider)? {
                    Some(404.0) => refused(
                        id,
                        "not-found",
                        format!("{label} pull request {id} was not found in this repository."),
                    ),
                    status => refused(
                        id,
                        "provider-error",
                        format!("{label} pull request {id} could not be read{}.", http(status)),
                    ),
                })
            }
        };
        if !detail.in_repository {
            let message = format!("{label} pull request {id} belongs to a different repository.");
            return Ok(refused(id, "wrong-repository", message));
        }

        let mut missing: Vec<(&str, String)> = Vec::new();
        let reviews = match detail.reviews {
            Some(reviews) => Ok(reviews),
            None => self.source.reviews(id).await,
        };
        let reviews = match reviews {
            Ok(reviews) => reviews,
            Err(error) => {
                let status = error.local(self.provider)?;
                missing.push(("reviews", format!("reviews could not be read{}", http(status))));
                Out::Null
            }
        };
        let checks = match &detail.candidate.head_sha {
            Some(head) => match self.source.checks(id, head).await {
                Ok(checks) => Some(checks),
                Err(error) => {
                    let status = error.local(self.provider)?;
                    missing.push(("checks", format!("checks could not be read{}", http(status))));
                    None
                }
            },
            None => {
                let reason = "checks could not be read (head commit unknown)";
                missing.push(("checks", reason.to_owned()));
                None
            }
        };

        let ci = match &checks {
            Some(checks) => summary_of(checks),
            None => unavailable("CI status could not be read.".to_owned()),
        };
        let long = detail.description.encode_utf16().count() > MAX_DESCRIPTION_CHARS;
        let description = Out::Str(utf16_prefix(&detail.description, MAX_DESCRIPTION_CHARS));
        let mergeability = detail.mergeability;
        let shown = |checks: &Vec<PullRequestCheck>| {
            Out::Arr(checks.iter().take(MAX_CHECKS).map(check_out).collect())
        };
        let mut rest = vec![
            ("description", description),
            ("descriptionTruncated", Out::Bool(long)),
            (
                "mergeability",
                mergeability.unwrap_or_else(|| Out::obj(vec![("state", Out::str("unknown"))])),
            ),
            ("reviews", reviews),
            ("checks", checks.as_ref().map_or(Out::Null, shown)),
        ];
        if checks.is_some_and(|checks| checks.len() > MAX_CHECKS) {
            rest.push(("checksTruncated", Out::Bool(true)));
        }
        for (key, date) in &detail.dates {
            rest.extend(iso_date(date.as_deref()).map(|date| (*key, date)));
        }
        if !missing.is_empty() {
            let (parts, reasons): (Vec<_>, Vec<_>) = missing.into_iter().unzip();
            rest.push(("unavailable", Out::Arr(parts.into_iter().map(Out::str).collect())));
            rest.push(("reason", Out::str(&format!("{}.", reasons.join("; ")))));
        }
        let mut entries = detail.candidate.with_ci(ci);
        entries.extend(rest.into_iter().map(|(key, value)| (key.to_owned(), value)));
        Ok(Out::obj(vec![
            ("id", Out::Num(id as f64)),
            ("ok", Out::Bool(true)),
            ("pullRequest", Out::Obj(entries)),
        ]))
    }
}

#[cfg(test)]
#[path = "query_pull_requests_tests.rs"]
mod tests;
