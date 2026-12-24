//! Remote URL parsing and the reuse cache behind the provider factory.
//!
//! [`ProviderServices`] picks a service for a remote and reuses it per remote
//! and credential.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use regex::Regex;

use super::ado::AdoCurrentUserId;
use super::dispatch::Service;
use super::error::ProviderResult;
use super::github::GitHubConfig;
use super::identity::AdoIdentityResolver;
use super::token::{AdoCliAccount, AdoTokenResolver, ResolveAdoAccessTokenOptions};
use super::types::ProviderType;

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("static pattern"))
}

/// Detect the provider from a git remote URL; `None` for unknown hosts.
pub fn detect_provider_type(remote_url: &str) -> Option<ProviderType> {
    static GH: OnceLock<Regex> = OnceLock::new();
    static ADO: OnceLock<Regex> = OnceLock::new();
    if re(&GH, r"(?i)github\.com").is_match(remote_url) {
        return Some(ProviderType::GitHub);
    }
    if re(&ADO, r"(?i)dev\.azure\.com|visualstudio\.com").is_match(remote_url) {
        return Some(ProviderType::Ado);
    }
    None
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitHubRemote {
    pub owner: String,
    pub repo: String,
}

/// `https://github.com/owner/repo(.git)` or `git@github.com:owner/repo(.git)`.
pub fn parse_github_remote(url: &str) -> Option<GitHubRemote> {
    static HTTPS: OnceLock<Regex> = OnceLock::new();
    static SSH: OnceLock<Regex> = OnceLock::new();
    let pick =
        |c: regex::Captures| GitHubRemote { owner: c[1].to_string(), repo: c[2].to_string() };
    if let Some(c) = re(&HTTPS, r"github\.com[/:]([^/]+)/([^/.]+?)(?:\.git)?\s*$").captures(url) {
        return Some(pick(c));
    }
    re(&SSH, r"git@github\.com:([^/]+)/([^/.]+?)(?:\.git)?\s*$").captures(url).map(pick)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdoRemote {
    pub org_url: String,
    pub project: String,
    pub repo: String,
}

/// `dev.azure.com` and `visualstudio.com` remotes (with or without a
/// collection segment), reading the repo rather than a `_optimized`/`_full`
/// ref view.
pub fn parse_ado_remote(url: &str) -> Option<AdoRemote> {
    static VIEW: OnceLock<Regex> = OnceLock::new();
    static DEV: OnceLock<Regex> = OnceLock::new();
    static VS_COLLECTION: OnceLock<Regex> = OnceLock::new();
    static VS: OnceLock<Regex> = OnceLock::new();
    let url = re(&VIEW, r"(?i)(/_git)/_(?:optimized|full)(/[^/?#])").replace(url, "$1$2");
    let url = url.as_ref();
    if let Some(c) = re(&DEV, r"https://dev\.azure\.com/([^/]+)/([^/]+)/_git/([^/]+)").captures(url)
    {
        return Some(AdoRemote {
            org_url: format!("https://dev.azure.com/{}", &c[1]),
            project: c[2].to_string(),
            repo: c[3].to_string(),
        });
    }
    let vs = |c: regex::Captures| AdoRemote {
        org_url: format!("https://{}.visualstudio.com", &c[1]),
        project: c[2].to_string(),
        repo: c[3].to_string(),
    };
    if let Some(c) =
        re(&VS_COLLECTION, r"https://([^.]+)\.visualstudio\.com/[^/]+/([^/]+)/_git/([^/]+)")
            .captures(url)
    {
        return Some(vs(c));
    }
    re(&VS, r"https://([^.]+)\.visualstudio\.com/([^/]+)/_git/([^/]+)").captures(url).map(vs)
}

/// How many built services stay reachable. A service holds its HTTP client,
/// so reuse keeps the keep-alive connection warm.
pub const MAX_REUSED_SERVICES: usize = 64;

/// Least-recently-used map from a lowercase key to a shared service. A new
/// token makes a new key, so a renewed token builds a new service.
pub struct ServiceCache<T> {
    max: usize,
    entries: Mutex<VecDeque<(String, Arc<T>)>>,
}

impl<T> Default for ServiceCache<T> {
    fn default() -> Self {
        Self::new(MAX_REUSED_SERVICES)
    }
}

impl<T> ServiceCache<T> {
    pub fn new(max: usize) -> Self {
        Self { max, entries: Mutex::new(VecDeque::new()) }
    }

    /// The cached service for `key`, or the one `build` makes. Either way it
    /// becomes the most recently used.
    pub fn get_or_insert_with(&self, key: &str, build: impl FnOnce() -> T) -> Arc<T> {
        let mut entries = self.entries.lock().unwrap();
        let service = match entries.iter().position(|(k, _)| k == key) {
            Some(i) => entries.remove(i).unwrap().1,
            None => Arc::new(build()),
        };
        entries.push_back((key.to_string(), service.clone()));
        while entries.len() > self.max {
            entries.pop_front();
        }
        service
    }

    /// Like [`Self::get_or_insert_with`], but a build that yields `None` is not cached.
    pub fn get_or_insert_with_fallible(
        &self,
        key: &str,
        build: impl FnOnce() -> Option<T>,
    ) -> Option<Arc<T>> {
        let mut entries = self.entries.lock().unwrap();
        let service = match entries.iter().position(|(k, _)| k == key) {
            Some(i) => entries.remove(i).unwrap().1,
            None => Arc::new(build()?),
        };
        entries.push_back((key.to_string(), service.clone()));
        while entries.len() > self.max {
            entries.pop_front();
        }
        Some(service)
    }

    pub fn clear(&self) {
        self.entries.lock().unwrap().clear();
    }

    pub fn len(&self) -> usize {
        self.entries.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Key for a GitHub service: remote and token.
pub fn github_service_key(owner: &str, repo: &str, token: &str) -> String {
    format!("github|{owner}/{repo}|{token}").to_lowercase()
}

/// Key for an ADO service: remote, then the token as given (tokens are
/// case-sensitive).
pub fn ado_service_key(org_url: &str, project: &str, repo: &str, token: &str) -> String {
    format!("{}|{token}", format!("ado|{org_url}|{project}|{repo}").to_lowercase())
}

/// Provider credentials the factory reads (the `providers` part of
/// `<dataDir>/providers.json`).
#[derive(Clone, Debug, Default)]
pub struct Credentials {
    pub github_token: Option<String>,
    pub ado_org_url: Option<String>,
}

/// Credentials a caller already picked for this remote.
#[derive(Clone, Debug, Default)]
pub struct ServiceOptions {
    pub data_dir: Option<PathBuf>,
    /// GitHub token of the chosen account; wins over the configured one.
    pub github_token: Option<String>,
    /// Azure CLI account to ask tokens for; `None` = the active `az` account.
    pub ado_account: Option<AdoCliAccount>,
}

pub enum CreateOutcome {
    Service(Arc<Service>),
    /// An ADO remote with no organization to talk to.
    NoAdoCredentials,
    /// Unknown host, unparsable remote or no token.
    None,
}

/// Services per remote and token, for a caller that has the credential.
#[derive(Default)]
pub struct RemoteServices {
    cache: ServiceCache<Service>,
    pub identity: AdoIdentityResolver,
}

impl RemoteServices {
    pub fn reset(&self) {
        self.cache.clear();
    }

    /// `None`: not a GitHub repository URL.
    pub fn github(&self, remote_url: &str, token: String) -> ProviderResult<Option<Arc<Service>>> {
        let Some(GitHubRemote { owner, repo }) = parse_github_remote(remote_url) else {
            return Ok(None);
        };
        let key = github_service_key(&owner, &repo, &token);
        let base_url = test_api(std::env::var(TEST_GITHUB_API).ok());
        self.reuse(&key, || Service::github(GitHubConfig { token, owner, repo, base_url }))
            .map(Some)
    }

    /// `org_url` is the configured organization, which wins over the remote's.
    /// `None`: neither names one.
    pub fn ado(
        &self,
        remote_url: &str,
        org_url: Option<String>,
        token: String,
    ) -> ProviderResult<Option<Arc<Service>>> {
        let parsed = parse_ado_remote(remote_url);
        let Some(org_url) = org_url.or_else(|| parsed.as_ref().map(|p| p.org_url.clone())) else {
            return Ok(None);
        };
        let project = parsed.as_ref().map(|p| p.project.clone());
        let repo = parsed.map(|p| p.repo);
        let key = ado_service_key(
            &org_url,
            project.as_deref().unwrap_or(""),
            repo.as_deref().unwrap_or(""),
            &token,
        );
        let identity = self.identity.clone();
        self.reuse(&key, || {
            let (org, bearer) = (org_url.clone(), token.clone());
            // Only listing "my" PRs and auto-complete need it.
            let current_user = AdoCurrentUserId::lazy(move || {
                let (identity, org, token) = (identity.clone(), org.clone(), bearer.clone());
                async move {
                    identity.get_or_resolve_ado_user_id(&org, &token, None).await.ok().flatten()
                }
            });
            Service::ado(&org_url, token, project, repo, Some(current_user))
        })
        .map(Some)
    }

    fn reuse(
        &self,
        key: &str,
        build: impl FnOnce() -> ProviderResult<Service>,
    ) -> ProviderResult<Arc<Service>> {
        let mut error = None;
        let service = self.cache.get_or_insert_with_fallible(key, || match build() {
            Ok(s) => Some(s),
            Err(e) => {
                error = Some(e);
                None
            }
        });
        match (service, error) {
            (Some(s), _) => Ok(s),
            (None, Some(e)) => Err(e),
            (None, None) => unreachable!("build reports an error when it yields nothing"),
        }
    }
}

/// Where tests put a fake GitHub API.
pub const TEST_GITHUB_API: &str = "COC_TEST_GITHUB_API";

/// The fake API a test's variable names. Requests carry tokens, so only a
/// server on this machine is accepted.
pub fn test_api(url: Option<String>) -> Option<String> {
    let url = url?;
    let port = url.strip_prefix("http://127.0.0.1:")?;
    port.parse::<u16>().ok()?;
    Some(url)
}

/// Maps a git remote URL to a service. Services are reused per remote and
/// token (a renewed token builds a new one).
pub struct ProviderServices {
    remotes: RemoteServices,
    pub tokens: AdoTokenResolver,
}

impl ProviderServices {
    pub fn new(tokens: AdoTokenResolver) -> Self {
        Self { remotes: RemoteServices::default(), tokens }
    }

    pub fn identity(&self) -> &AdoIdentityResolver {
        &self.remotes.identity
    }

    pub fn reset(&self) {
        self.remotes.reset();
    }

    pub async fn create_pull_requests_service(
        &self,
        remote_url: &str,
        credentials: &Credentials,
        options: &ServiceOptions,
    ) -> ProviderResult<CreateOutcome> {
        match detect_provider_type(remote_url) {
            Some(ProviderType::GitHub) => {
                let Some(token) = options
                    .github_token
                    .clone()
                    .filter(|t| !t.is_empty())
                    .or_else(|| credentials.github_token.clone().filter(|t| !t.is_empty()))
                else {
                    return Ok(CreateOutcome::None);
                };
                let service = self.remotes.github(remote_url, token)?;
                Ok(service.map_or(CreateOutcome::None, CreateOutcome::Service))
            }
            Some(ProviderType::Ado) => {
                let org_url = credentials.ado_org_url.clone();
                if org_url.is_none() && parse_ado_remote(remote_url).is_none() {
                    return Ok(CreateOutcome::NoAdoCredentials);
                }
                let bearer = self
                    .tokens
                    .resolve_value(&ResolveAdoAccessTokenOptions {
                        data_dir: options.data_dir.clone(),
                        account: options.ado_account.clone(),
                    })
                    .await?;
                let service = self.remotes.ado(remote_url, org_url, bearer)?;
                Ok(service.map_or(CreateOutcome::NoAdoCredentials, CreateOutcome::Service))
            }
            None => Ok(CreateOutcome::None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_test_github_api_is_only_on_this_machine() {
        let accepted = |url: &str| test_api(Some(url.to_owned())).is_some();
        assert!(accepted("http://127.0.0.1:4000"));
        for url in [
            "https://example.com",
            "http://127.0.0.1",
            "http://127.0.0.1:80@example.com",
            "http://127.0.0.1.example.com:80",
            "http://127.0.0.1:80/x",
        ] {
            assert!(!accepted(url), "{url}");
        }
        assert_eq!(test_api(None), None);
    }

    #[test]
    fn detects_providers() {
        assert_eq!(
            detect_provider_type("https://github.com/org/repo.git"),
            Some(ProviderType::GitHub)
        );
        assert_eq!(detect_provider_type("git@github.com:org/repo.git"), Some(ProviderType::GitHub));
        assert_eq!(
            detect_provider_type("https://dev.azure.com/org/proj/_git/repo"),
            Some(ProviderType::Ado)
        );
        assert_eq!(
            detect_provider_type("https://org.visualstudio.com/proj/_git/repo"),
            Some(ProviderType::Ado)
        );
        assert_eq!(detect_provider_type("https://gitlab.com/org/repo.git"), None);
        assert_eq!(detect_provider_type(""), None);
    }

    #[test]
    fn parses_github_remotes() {
        for url in [
            "https://github.com/myorg/myrepo.git",
            "https://github.com/myorg/myrepo",
            "git@github.com:myorg/myrepo.git",
            "git@github.com:myorg/myrepo",
        ] {
            assert_eq!(
                parse_github_remote(url),
                Some(GitHubRemote { owner: "myorg".into(), repo: "myrepo".into() }),
                "{url}"
            );
        }
        assert_eq!(parse_github_remote("https://gitlab.com/org/repo.git"), None);
        assert_eq!(parse_github_remote("https://github.com/"), None);
    }

    fn ado(org_url: &str, project: &str, repo: &str) -> Option<AdoRemote> {
        Some(AdoRemote { org_url: org_url.into(), project: project.into(), repo: repo.into() })
    }

    #[test]
    fn parses_ado_remotes() {
        assert_eq!(
            parse_ado_remote("https://dev.azure.com/myorg/myproject/_git/myrepo"),
            ado("https://dev.azure.com/myorg", "myproject", "myrepo")
        );
        assert_eq!(
            parse_ado_remote("https://myorg.visualstudio.com/myproject/_git/myrepo"),
            ado("https://myorg.visualstudio.com", "myproject", "myrepo")
        );
        for collection in ["DefaultCollection", "MyCollection"] {
            assert_eq!(
                parse_ado_remote(&format!(
                    "https://myorg.visualstudio.com/{collection}/myproject/_git/myrepo"
                )),
                ado("https://myorg.visualstudio.com", "myproject", "myrepo")
            );
        }
        assert_eq!(parse_ado_remote("https://github.com/org/repo.git"), None);
    }

    #[test]
    fn ado_ref_views_read_the_repo() {
        for (url, org, project, repo) in [
            ("https://msazure.visualstudio.com/DefaultCollection/One/_git/_optimized/Storage-XStore", "https://msazure.visualstudio.com", "One", "Storage-XStore"),
            ("https://dev.azure.com/myorg/myproject/_git/_full/myrepo", "https://dev.azure.com/myorg", "myproject", "myrepo"),
            ("https://myorg.visualstudio.com/myproject/_git/_Optimized/myrepo", "https://myorg.visualstudio.com", "myproject", "myrepo"),
        ] {
            assert_eq!(parse_ado_remote(url), ado(org, project, repo), "{url}");
        }
    }

    #[test]
    fn cache_reuses_and_evicts_least_recently_used() {
        let cache = ServiceCache::new(2);
        let a = cache.get_or_insert_with("a", || 1);
        cache.get_or_insert_with("b", || 2);
        assert!(Arc::ptr_eq(&a, &cache.get_or_insert_with("a", || 99)));
        cache.get_or_insert_with("c", || 3);
        assert_eq!(cache.len(), 2);
        assert_eq!(*cache.get_or_insert_with("b", || 20), 20);
        assert_eq!(*cache.get_or_insert_with("a", || 10), 10);
    }

    #[test]
    fn service_keys_lowercase_all_but_the_ado_token() {
        assert_eq!(github_service_key("Org", "Repo", "Tok"), "github|org/repo|tok");
        assert_eq!(
            ado_service_key("https://dev.azure.com/Org", "P", "R", "TokEn"),
            "ado|https://dev.azure.com/org|p|r|TokEn"
        );
    }
}
