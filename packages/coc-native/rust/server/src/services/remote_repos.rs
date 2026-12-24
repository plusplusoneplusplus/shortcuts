//! `ProjectService.ListRemoteRepos`: what a connected GitHub or Azure DevOps
//! account can reach, for the "Add context" pickers. A second copy of coc's
//! `server/workspaces/remote-repo-listing.ts`; what is made of a provider's
//! answer is `coc_native_core::project_activity`'s, which Node runs too.
//!
//! An Azure DevOps listing that names no account, and for whose organization
//! none is connected, uses the Azure CLI's active account.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use coc_api::v1::list_remote_repos_request::Source;
use coc_api::v1::{
    AdoRepoQuery, ContextKind, GitHubRepoQuery, ListRemoteReposRequest, ListRemoteReposResponse,
    RemoteEntry,
};
use coc_api_core::paging;
use coc_native_core::github::{
    classify_error, request::encode_uri_component, response::rate_limit_message, ErrorKind,
    RateLimit,
};
use coc_native_core::project_activity;
use coc_native_core::providers::accounts::{
    github_api_base, untimed_fetch, AccountContext, AccountsFetch, FetchRequest, ADO_HOST,
};
use coc_native_core::providers::factory::{test_api, TEST_GITHUB_API};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;

use super::pull_request_cache::{Cache, Lifetime};
use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::credentials::{
    github_token, named_account, picked_account, read_accounts, CredentialError, Credentials,
};
use crate::rpc::{self, Upstream};

pub const LIST_REMOTE_REPOS: &str = "coc.v1.ProjectService/ListRemoteRepos";

const ADO: &str = "https://dev.azure.com";
/// Where Azure DevOps lists a person's organizations.
const ADO_PROFILES: &str = "https://app.vssps.visualstudio.com";
const ADO_VERSION: &str = "api-version=7.1";
/// Where tests put a fake Azure DevOps, for both of its hosts.
const TEST_ADO_API: &str = "COC_TEST_ADO_API";
const MAX_GITHUB_REPOS: u32 = 100;
const TIMEOUT: Duration = Duration::from_secs(15);
/// Listing every repo of a very large Azure DevOps project can take a while.
const ADO_REPOS_TIMEOUT: Duration = Duration::from_secs(90);
const ADO_REPOS_LIFE: Lifetime = Lifetime::ms(5.0 * 60_000.0);

pub fn register(registry: &mut Registry, node: &Upstream, chats: &ChatDatabase) {
    let listing = Listing::new(node.clone(), untimed_fetch(), Credentials::default());
    let chats = chats.clone();
    registry.register_unary(LIST_REMOTE_REPOS, move |request| {
        let (listing, data_dir) = (listing.clone(), chats.data_dir());
        async move { listing.list(&data_dir.ok_or(Answer::Decline)?, request).await }
    });
}

/// Why a provider gave no list.
#[derive(Clone, Debug, PartialEq)]
enum Failure {
    /// Its answer, or none in time (504).
    Status {
        status: u16,
        message: String,
    },
    RateLimited(String),
    Other(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure::Other(message)
    }
}

impl From<Failure> for Answer {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Status { status, message } => {
                let code = match status {
                    400 => Code::InvalidArgument,
                    409 => Code::FailedPrecondition,
                    504 => Code::DeadlineExceeded,
                    _ => Code::Unavailable,
                };
                ConnectError::new(code, message).into()
            }
            Failure::RateLimited(message) => {
                ConnectError::new(Code::ResourceExhausted, message).into()
            }
            Failure::Other(message) => failed("listing the remote repos", message),
        }
    }
}

fn no_credential(error: CredentialError) -> Answer {
    match error {
        CredentialError::NotSignedIn { .. } => {
            ConnectError::new(Code::FailedPrecondition, error.to_string()).into()
        }
        error => failed("getting the account's token", error),
    }
}

fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

fn rule(name: &str, input: Vec<(&str, Js)>) -> Result<Js, Failure> {
    let op = [vec![("op", Js::str(name))], input].concat();
    project_activity::run(&Js::obj(op)).map_err(Failure::Other)
}

fn items(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => Vec::new(),
    }
}

fn entries(kind: ContextKind, repos: &[Js]) -> Vec<RemoteEntry> {
    let text = |repo: &Js, key: &str| match repo.get(key) {
        Some(Js::Str(text)) => text.clone(),
        _ => String::new(),
    };
    let entry = |repo: &Js| RemoteEntry {
        kind: kind.into(),
        name: text(repo, "name"),
        url: text(repo, "url"),
        web_url: text(repo, "webUrl"),
        default_branch: text(repo, "defaultBranch"),
        private: repo.prop("private") == Js::Bool(true),
    };
    repos.iter().map(entry).collect()
}

fn named(names: &Js) -> Vec<RemoteEntry> {
    let names = items(names.clone());
    let entry =
        |name: &Js| RemoteEntry { kind: ContextKind::Ado.into(), name: name.js_string(), ..Default::default() };
    names.iter().map(entry).collect()
}

/// `value` as a name that can stand in an Azure DevOps address.
fn ado_name<'a>(label: &str, value: &'a str) -> Result<&'a str, Answer> {
    let name = js_trim(value);
    let fits = (1..=128).contains(&name.encode_utf16().count());
    if !fits || name.contains(['/', '\\', '?', '#', '%', '*', ':', '|', '"', '<', '>']) {
        return Err(invalid(format!("{label} is required")));
    }
    Ok(name)
}

/// The address a request goes to: the provider's, or a test's fake one.
fn target(url: &str) -> String {
    let fakes = [
        (github_api_base("github.com"), TEST_GITHUB_API),
        (ADO.to_owned(), TEST_ADO_API),
        (ADO_PROFILES.to_owned(), TEST_ADO_API),
    ];
    let fake = fakes.iter().find_map(|(real, fake)| {
        let path = url.strip_prefix(real.as_str()).filter(|path| path.starts_with('/'))?;
        Some(test_api(std::env::var(fake).ok())? + path)
    });
    fake.unwrap_or_else(|| url.to_owned())
}

fn github_resource(url: &str) -> &'static str {
    let path = url.split('?').next().unwrap_or_default();
    if path.ends_with("/graphql") {
        "graphql"
    } else if path.contains("/search/") {
        "search"
    } else {
        "core"
    }
}

/// An Azure DevOps account's token, and which account it is.
struct AdoAccess {
    account: String,
    token: auth::Secret,
}

#[derive(Clone)]
struct Listing {
    node: Upstream,
    fetch: AccountsFetch,
    credentials: Credentials,
    /// Every repo of a project, by account, organization and project: paging
    /// and searching ask again and again.
    ado_repos: Arc<Cache<Vec<Js>, Failure>>,
}

impl Listing {
    fn new(node: Upstream, fetch: AccountsFetch, credentials: Credentials) -> Self {
        Self { node, fetch, credentials, ado_repos: Arc::new(Cache::bounded(50)) }
    }

    async fn list(
        &self,
        data_dir: &Path,
        request: ListRemoteReposRequest,
    ) -> Result<ListRemoteReposResponse, Answer> {
        let login = request.login.as_str();
        let entries = match request.source {
            Some(Source::Github(query)) => self.github(data_dir, login, &query).await?,
            Some(Source::Ado(query)) => return self.ado(data_dir, login, &query).await,
            Some(Source::AdoOrgs(_)) => self.ado_organizations(data_dir, login).await?,
            Some(Source::AdoProjects(query)) => {
                self.ado_projects(data_dir, login, &query.org).await?
            }
            None => return Err(invalid("source is required")),
        };
        Ok(ListRemoteReposResponse { entries, ..Default::default() })
    }

    /// The JSON at `url`. An error never holds the token.
    async fn get(
        &self,
        url: &str,
        token: &auth::Secret,
        limit: Duration,
        github: bool,
    ) -> Result<Js, Failure> {
        let host = url.split('/').nth(2).unwrap_or_default();
        if github {
            if let Some(message) = coc_native_core::github::client::current_request_limit(
                &target(url),
                token.expose(),
                github_resource(url),
            ) {
                return Err(Failure::RateLimited(message));
            }
        }
        let request = FetchRequest {
            url: target(url),
            method: "GET".into(),
            headers: vec![
                ("Authorization".into(), format!("Bearer {}", token.expose())),
                ("Accept".into(), "application/json".into()),
            ],
            body: None,
        };
        let Ok(response) = tokio::time::timeout(limit, (self.fetch)(request)).await else {
            let message = format!("{host} did not answer within {}s", limit.as_secs());
            return Err(Failure::Status { status: 504, message });
        };
        let response =
            response.map_err(|error| Failure::Other(format!("asking {host}: {error}")))?;
        if !response.ok() {
            let headers: Vec<_> =
                response.headers.iter().map(|(key, value)| (key.clone(), value.clone())).collect();
            if github
                && classify_error(response.status, &headers, &response.body)
                    == ErrorKind::RateLimited
            {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64;
                let limit = RateLimit::from_headers(&headers);
                let retry_at = limit.as_ref().and_then(|limit| limit.retry_at_ms(now));
                coc_native_core::github::client::remember_request_limit(
                    &target(url),
                    token.expose(),
                    github_resource(url),
                    limit.as_ref(),
                    limit.as_ref().is_some_and(|limit| limit.retry_after_seconds.is_some()),
                );
                return Err(Failure::RateLimited(rate_limit_message(retry_at)));
            }
            let detail = String::from_utf16_lossy(
                &response.body.encode_utf16().take(200).collect::<Vec<_>>(),
            );
            let detail = if detail.is_empty() { detail } else { format!(": {detail}") };
            let message = format!("{} from {host}{detail}", response.status);
            return Err(Failure::Status { status: response.status, message });
        }
        Js::parse(&response.body)
            .ok_or_else(|| Failure::Other(format!("the answer from {host} is not JSON")))
    }

    // ---------------------------------------------------------------- GitHub

    /// The repos of the account, the last pushed first, whose `owner/repo`
    /// holds the query. A query that is an exact `owner/repo` also finds a repo
    /// the account reaches but does not belong to.
    async fn github(
        &self,
        data_dir: &Path,
        login: &str,
        request: &GitHubRepoQuery,
    ) -> Result<Vec<RemoteEntry>, Answer> {
        let host = if request.host.is_empty() { "github.com" } else { &request.host };
        let host = host.to_lowercase();
        let file = read_accounts(data_dir).await.map_err(no_credential)?;
        // The picker lists by account, not by repo: no rule or binding applies.
        let default = || file.defaults.get(&host).map(String::as_str);
        let login = Some(login).filter(|login| !login.is_empty()).or_else(default);
        let Some(login) = login.filter(|login| !login.is_empty()) else {
            let message = format!("Connect a {host} account under Settings > Accounts first");
            return Err(ConnectError::new(Code::FailedPrecondition, message).into());
        };
        let account = named_account(&file, &host, login).map_err(no_credential)?;
        let store = rpc::query_as::<crate::credentials::TokenStoreScope>(&self.node, "github-token-store", &serde_json::json!({})).await;
        let store =
            store.map_err(|error| node_query_failed("asking Node for the token store", error))?;
        let token = github_token(&store, &account).await.map_err(no_credential)?;

        let base = github_api_base(&host);
        let query = js_trim(&request.query).to_lowercase();
        let url = format!("{base}/user/repos?per_page={MAX_GITHUB_REPOS}&sort=pushed");
        let list = self.get(&url, &token, TIMEOUT, true).await?;
        let of = |exact: Js| {
            let input = vec![("list", list.clone()), ("query", Js::str(&query)), ("exact", exact)];
            rule("githubRepos", input)
        };
        let mut found = of(Js::Undef)?;
        if found.prop("lookUp").truthy() {
            match self.get(&format!("{base}/repos/{query}"), &token, TIMEOUT, true).await {
                Ok(exact) => found = of(exact)?,
                Err(Failure::Status { status: 404, .. }) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(entries(ContextKind::Github, &items(found.prop("repos"))))
    }

    // ---------------------------------------------------------- Azure DevOps

    async fn ado_access(
        &self,
        data_dir: &Path,
        login: &str,
        org: &str,
    ) -> Result<AdoAccess, Answer> {
        let file = read_accounts(data_dir).await.map_err(no_credential)?;
        let account = if login.is_empty() {
            let remote_url = format!("{ADO}/{org}");
            let context = AccountContext { remote_url, ..Default::default() };
            picked_account(&file, &context).map_err(no_credential)?
        } else {
            Some(named_account(&file, ADO_HOST, login).map_err(no_credential)?)
        };
        let token = self.credentials.ado_token(data_dir, account.as_ref()).await;
        let token = token.map_err(no_credential)?;
        let account = account.map_or_else(
            || {
                // `az account set` can change who that is.
                let mut hash = DefaultHasher::new();
                token.expose().hash(&mut hash);
                format!("active {}", hash.finish())
            },
            |account| account.id,
        );
        Ok(AdoAccess { account, token })
    }

    async fn ado_organizations(
        &self,
        data_dir: &Path,
        login: &str,
    ) -> Result<Vec<RemoteEntry>, Answer> {
        let access = self.ado_access(data_dir, login, "").await?;
        let url = format!("{ADO_PROFILES}/_apis/profile/profiles/me?{ADO_VERSION}");
        let me = self.get(&url, &access.token, TIMEOUT, false).await?.prop("id");
        if !me.truthy() {
            return Ok(Vec::new());
        }
        let member = encode_uri_component(&me.js_string());
        let url = format!("{ADO_PROFILES}/_apis/accounts?memberId={member}&{ADO_VERSION}");
        let json = self.get(&url, &access.token, TIMEOUT, false).await?;
        Ok(named(&rule("adoNames", vec![("json", json), ("key", Js::str("accountName"))])?))
    }

    async fn ado_projects(
        &self,
        data_dir: &Path,
        login: &str,
        org: &str,
    ) -> Result<Vec<RemoteEntry>, Answer> {
        let org = ado_name("org", org)?;
        let access = self.ado_access(data_dir, login, org).await?;
        let org = encode_uri_component(org);
        let url = format!("{ADO}/{org}/_apis/projects?$top=500&{ADO_VERSION}");
        let json = self.get(&url, &access.token, TIMEOUT, false).await?;
        Ok(named(&rule("adoNames", vec![("json", json), ("key", Js::str("name"))])?))
    }

    /// One page of a project's repos whose name holds the query, exact and
    /// prefix matches first. Azure DevOps has no paging or filter for repos, so
    /// the whole list is read once and kept for a few minutes.
    async fn ado(
        &self,
        data_dir: &Path,
        login: &str,
        request: &AdoRepoQuery,
    ) -> Result<ListRemoteReposResponse, Answer> {
        let (org, project) = (ado_name("org", &request.org)?, ado_name("project", &request.project)?);
        let offset = paging::parse_offset_token(&request.page_token.clone().into_bytes())
            .ok_or_else(|| invalid("page_token is not valid"))?;
        let access = self.ado_access(data_dir, login, org).await?;
        // The account is in the key, so another one never sees this one's list.
        let key = [&access.account, &org.to_lowercase(), &project.to_lowercase()]
            .map(String::as_str)
            .join("\n");
        let all = match self.ado_repos.fresh(&key) {
            Some(all) => all,
            None => {
                let (org, project) = (encode_uri_component(org), encode_uri_component(project));
                let url = format!("{ADO}/{org}/{project}/_apis/git/repositories?{ADO_VERSION}");
                let listing = self.clone();
                let read = async move {
                    let json = listing.get(&url, &access.token, ADO_REPOS_TIMEOUT, false).await?;
                    Ok(items(rule("adoRepos", vec![("json", json)])?))
                };
                self.ado_repos.load(&key, None, |_| ADO_REPOS_LIFE, read).await?
            }
        };
        let query = js_trim(&request.query).to_lowercase();
        let input = vec![("repos", Js::Arr(all.to_vec())), ("query", Js::Str(query))];
        let matches = items(rule("rankRepos", input)?);
        let total = matches.len();
        let size = usize::try_from(request.page_size).ok().filter(|size| *size > 0);
        let window =
            paging::offset_page(total as u64, offset, size.unwrap_or(total).max(1) as u64);
        Ok(ListRemoteReposResponse {
            entries: entries(
                ContextKind::Ado,
                &matches[window.start as usize..window.end as usize],
            ),
            next_page_token: if window.more { window.end.to_string() } else { String::new() },
            total_count: i32::try_from(total).unwrap_or(i32::MAX),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use coc_api::v1::{AdoOrgsQuery, AdoProjectsQuery};
    use coc_native_core::providers::accounts::FetchResponse;
    use coc_native_core::providers::token::AccessToken;
    use hyper::header::HeaderValue;
    use std::sync::Mutex;

    type Calls = Arc<Mutex<Vec<String>>>;

    /// A provider that answers `(part of the address, status, body)`, and the
    /// `token address` of every call.
    fn provider(answers: &'static [(&str, u16, &str)]) -> (AccountsFetch, Calls) {
        let calls = Calls::default();
        let seen = Arc::clone(&calls);
        let fetch: AccountsFetch = Arc::new(move |request| {
            let token = request.headers[0].1.strip_prefix("Bearer ").unwrap().to_owned();
            seen.lock().unwrap().push(format!("{token} {}", request.url));
            let found = answers.iter().find(|(part, ..)| request.url.contains(part)).copied();
            Box::pin(async move {
                match found {
                    Some((_, 0, _)) => std::future::pending().await,
                    Some((_, 1, error)) => Err(error.to_owned()),
                    Some((_, status, body)) => {
                        Ok(FetchResponse { status, body: body.to_owned(), ..Default::default() })
                    }
                    None => Ok(FetchResponse { status: 404, ..Default::default() }),
                }
            })
        });
        (fetch, calls)
    }

    /// A listing whose Azure DevOps tokens are `token-of-<user>`.
    fn listing(fetch: AccountsFetch) -> Listing {
        let tokens = Credentials::with_ado_tokens(Arc::new(|request| {
            Box::pin(async move {
                let user = request.account.map_or("active".to_owned(), |account| account.upn);
                Ok(AccessToken {
                    access_token: format!("token-of-{user}"),
                    expires_at: i64::MAX / 4000,
                    account_id: user,
                })
            })
        }));
        let node = Upstream {
            addr: "127.0.0.1:9".parse().unwrap(),
            secret: HeaderValue::from_static("s"),
        };
        Listing::new(node, fetch, tokens)
    }

    fn accounts(text: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("accounts.json"), text).unwrap();
        dir
    }

    const TWO_ADO: &str = r#"{"version":1,"accounts":[
        {"id":"a","provider":"ado","host":"dev.azure.com","login":"ann","tenant":"t","subscription":"s","source":"azure-cli","addedAt":""},
        {"id":"b","provider":"ado","host":"dev.azure.com","login":"bob","tenant":"t","subscription":"s","source":"azure-cli","addedAt":""},
        {"id":"c","provider":"ado","host":"dev.azure.com","login":"cat","source":"azure-cli","addedAt":""}
    ],"defaults":{"dev.azure.com":"ann"}}"#;

    fn ado(login: &str, page_size: i32, page_token: &str, query: &str) -> ListRemoteReposRequest {
        ListRemoteReposRequest {
            login: login.into(),
            source: Some(Source::Ado(AdoRepoQuery {
                org: " Contoso ".into(),
                project: "My Web".into(),
                query: query.into(),
                page_size,
                page_token: page_token.into(),
            })),
        }
    }

    fn code(answer: Result<ListRemoteReposResponse, Answer>) -> Code {
        match answer {
            Err(Answer::Error(error)) => error.code,
            other => panic!("not an error: {other:?}"),
        }
    }

    #[tokio::test]
    async fn github_limits_return_a_safe_resource_exhausted_error() {
        for (status, headers) in [
            (403, vec![("x-ratelimit-remaining", "0"), ("x-ratelimit-reset", "1893456000")]),
            (429, vec![("retry-after", "120")]),
        ] {
            let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let count = calls.clone();
            let fetch: AccountsFetch = Arc::new(move |_| {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let headers = headers
                    .iter()
                    .map(|(key, value)| (key.to_string(), value.to_string()))
                    .collect();
                Box::pin(async move {
                    Ok(FetchResponse {
                        status,
                        headers,
                        body: "API rate limit for user ID 12345".into(),
                    })
                })
            });
            let listing = listing(fetch);
            let url = format!("http://127.0.0.1:{status}/repos");
            let fixture = tempfile::tempdir().unwrap();
            let token = auth::Secret::new(fixture.path().display().to_string());
            let failure = listing.get(&url, &token, TIMEOUT, true).await.unwrap_err();
            let Answer::Error(error) = Answer::from(failure) else { panic!("expected an error") };
            assert_eq!(error.code, Code::ResourceExhausted);
            assert!(error.message.starts_with("GitHub's request limit"));
            assert!(!error.message.contains("12345"));
            let failure = listing.get(&url, &token, TIMEOUT, true).await.unwrap_err();
            assert!(matches!(failure, Failure::RateLimited(_)));
            assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn a_project_is_listed_once_per_account_and_paged_here() {
        let (fetch, calls) = provider(&[(
            "/_apis/git/repositories",
            200,
            r#"{"value":[{"name":"old-web","remoteUrl":"https://x@dev.azure.com/c/w/_git/old-web"},
                {"name":"web-api","remoteUrl":"u"},{"name":"web","remoteUrl":"u","defaultBranch":"refs/heads/dev"}]}"#,
        )]);
        let (listing, dir) = (listing(fetch), accounts(TWO_ADO));
        let names = |page: &ListRemoteReposResponse| -> Vec<String> {
            page.entries.iter().map(|entry| entry.name.clone()).collect()
        };
        let first = listing.list(dir.path(), ado("", 2, "", "")).await.unwrap();
        assert_eq!(names(&first), ["old-web", "web"]);
        assert_eq!((first.total_count, first.next_page_token.as_str()), (3, "2"));
        assert_eq!(first.entries[0].url, "https://dev.azure.com/c/w/_git/old-web");
        assert_eq!((&*first.entries[0].default_branch, &*first.entries[1].default_branch), ("", "dev"));
        let last = listing.list(dir.path(), ado("ANN", 2, "2", "")).await.unwrap();
        assert_eq!((names(&last), last.next_page_token.as_str()), (vec!["web-api".to_owned()], ""));
        let found = listing.list(dir.path(), ado("", 0, "", " WEB")).await.unwrap();
        assert_eq!(names(&found), ["web", "web-api", "old-web"]);
        let address = "https://dev.azure.com/Contoso/My%20Web/_apis/git/repositories?api-version=7.1";
        assert_eq!(*calls.lock().unwrap(), [format!("token-of-ann {address}")]);
        // Another account does not see that list.
        listing.list(dir.path(), ado("bob", 0, "", "")).await.unwrap();
        assert_eq!(calls.lock().unwrap()[1..], [format!("token-of-bob {address}")]);
    }

    #[tokio::test]
    async fn no_other_account_stands_in() {
        let (fetch, calls) = provider(&[]);
        let listing = listing(fetch);
        let dir = accounts(TWO_ADO);
        for login in ["cat", "dan"] {
            let answer = listing.list(dir.path(), ado(login, 0, "", "")).await;
            assert_eq!(code(answer), Code::FailedPrecondition, "{login}");
        }
        let github = |login: &str| ListRemoteReposRequest {
            login: login.into(),
            source: Some(Source::Github(GitHubRepoQuery::default())),
        };
        for login in ["", "ann"] {
            let answer = listing.list(dir.path(), github(login)).await;
            assert_eq!(code(answer), Code::FailedPrecondition, "{login}");
        }
        let damaged = accounts("{");
        assert_eq!(code(listing.list(damaged.path(), github("")).await), Code::Internal);
        assert_eq!(code(listing.list(damaged.path(), ado("", 0, "", "")).await), Code::Internal);
        assert_eq!(*calls.lock().unwrap(), [""; 0]);
        // With no account at all it is the Azure CLI's active one.
        let none = tempfile::tempdir().unwrap();
        let answer = listing.list(none.path(), ado("", 0, "", "")).await;
        assert_eq!(code(answer), Code::Unavailable, "the provider has no answer");
        let calls = calls.lock().unwrap();
        assert!(calls.len() == 1 && calls[0].contains("token-of-active"), "{calls:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn provider_failures_are_errors_and_never_kept() {
        let dir = accounts(TWO_ADO);
        for (answer, expected) in [
            (("/repositories", 0, ""), Code::DeadlineExceeded),
            (("/repositories", 1, "refused"), Code::Internal),
            (("/repositories", 200, "<html>"), Code::Internal),
            (("/repositories", 401, "no"), Code::Unavailable),
        ] {
            let (fetch, calls) = provider(Box::leak(Box::new([answer])));
            let listing = listing(fetch);
            for _ in 0..2 {
                assert_eq!(code(listing.list(dir.path(), ado("", 0, "", "")).await), expected);
            }
            assert_eq!(calls.lock().unwrap().len(), 2);
        }
    }

    #[tokio::test]
    async fn bad_input_is_refused_before_a_token_is_asked_for() {
        let (fetch, calls) = provider(&[("profiles/me", 200, "{}")]);
        let (listing, dir) = (listing(fetch), accounts(TWO_ADO));
        let projects = |org: &str| ListRemoteReposRequest {
            login: "cat".into(),
            source: Some(Source::AdoProjects(AdoProjectsQuery { org: org.into() })),
        };
        let long = "x".repeat(129);
        for org in ["", " ", "a/b", "a?b", long.as_str()] {
            let answer = listing.list(dir.path(), projects(org)).await;
            assert_eq!(code(answer), Code::InvalidArgument, "{org}");
        }
        let answer = listing.list(dir.path(), ado("cat", 0, "x", "")).await;
        assert_eq!(code(answer), Code::InvalidArgument);
        let answer = listing.list(dir.path(), ListRemoteReposRequest::default()).await;
        assert_eq!(code(answer), Code::InvalidArgument);
        assert_eq!(*calls.lock().unwrap(), [""; 0]);
        // A profile without an id has no organizations.
        let source = Some(Source::AdoOrgs(AdoOrgsQuery {}));
        let answer = listing.list(dir.path(), ListRemoteReposRequest { login: "ann".into(), source });
        assert_eq!(answer.await, Ok(ListRemoteReposResponse::default()));
    }
}
