//! The async transport: one `reqwest` client (rustls) per token and host.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use super::graphql::{
    finish_graphql, prepare_graphql, GraphqlError, GraphqlRequest, GraphqlResponse,
};
use super::request::{
    authorization_header, prepare, PreparedRequest, RequestDefaults, DEFAULT_BASE_URL,
};
use super::response::{
    finish, network_error, rate_limit_message, ErrorKind, GitHubError, GitHubResponse, RateLimit,
    ResponseData,
};
use crate::transcripts::json::Json;

/// How a [`GitHubClient`] talks to GitHub.
#[derive(Clone, Debug, Default)]
pub struct GitHubClientOptions {
    /// The access token. `None` sends unauthenticated requests.
    pub token: Option<String>,
    /// Defaults to `https://api.github.com`.
    pub base_url: Option<String>,
    /// Defaults to `coc-native/<version>`.
    pub user_agent: Option<String>,
    /// Whole-request deadline. Octokit has none, so neither does the default.
    pub timeout: Option<Duration>,
}

/// A GitHub REST client. Cheap to share: clone the `Arc` around it.
pub struct GitHubClient {
    http: reqwest::Client,
    defaults: RequestDefaults,
}

#[derive(Clone, Copy)]
struct Limit {
    retry_at: Option<u64>,
    blocked_until: u64,
}

fn limits() -> &'static Mutex<HashMap<[u8; 32], Limit>> {
    static LIMITS: OnceLock<Mutex<HashMap<[u8; 32], Limit>>> = OnceLock::new();
    LIMITS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn limit_key(request: &PreparedRequest) -> Option<[u8; 32]> {
    let url = url::Url::parse(&request.url).ok()?;
    Some(scope_key(
        &url.origin().ascii_serialization(),
        request.header("authorization").unwrap_or(""),
    ))
}

fn scope_key(origin: &str, scope: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(origin.as_bytes());
    hash.update([0]);
    hash.update(scope.as_bytes());
    hash.finalize().into()
}

fn limit_dir() -> Option<PathBuf> {
    std::env::var_os("COC_GITHUB_RATE_LIMIT_DIR").map(PathBuf::from).or_else(|| {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(|home| PathBuf::from(home).join(".coc").join("github-request-limits"))
    })
}

fn key_prefix(key: &[u8; 32]) -> String {
    let mut hex = String::with_capacity(65);
    for byte in key {
        write!(&mut hex, "{byte:02x}").expect("writing to a string cannot fail");
    }
    hex.push('.');
    hex
}

fn account_alias(key: &[u8; 32]) -> Option<[u8; 32]> {
    let file = limit_dir()?.join(format!("alias.{}", key_prefix(key).trim_end_matches('.')));
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => {
            eprintln!("Cannot read GitHub account limit mapping: {error}");
            return None;
        }
    };
    if text.len() != 64 || !text.is_ascii() {
        eprintln!("Invalid GitHub account limit mapping");
        return None;
    }
    let mut result = [0; 32];
    for (index, byte) in result.iter_mut().enumerate() {
        let Ok(value) = u8::from_str_radix(&text[index * 2..index * 2 + 2], 16) else {
            eprintln!("Invalid GitHub account limit mapping");
            return None;
        };
        *byte = value;
    }
    Some(result)
}

fn limit_keys(request: &PreparedRequest) -> Vec<[u8; 32]> {
    let Some(token) = limit_key(request) else { return Vec::new() };
    let mut keys = vec![token];
    if let Some(account) = account_alias(&token) {
        if account != token {
            keys.push(account);
        }
    }
    keys
}

fn ensure_limit_dir() -> std::io::Result<PathBuf> {
    let Some(dir) = limit_dir() else {
        return Err(std::io::Error::other("the home directory is not available"));
    };
    let mut directory = std::fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(&dir)?;
    Ok(dir)
}

/// Associate a connected GitHub account with its token without storing either.
/// `base` is the account's API origin, including a port for a stand-in server.
pub fn register_rate_limit_account(base: &str, token: &str, login: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    let origin =
        url::Url::parse(base).map_err(std::io::Error::other)?.origin().ascii_serialization();
    let token_key = scope_key(&origin, &authorization_header(token));
    let account_key = scope_key(&origin, &format!("account:{}", login.to_lowercase()));
    let dir = ensure_limit_dir()?;
    let path = dir.join(format!("alias.{}", key_prefix(&token_key).trim_end_matches('.')));
    let account = key_prefix(&account_key);
    let account = account.trim_end_matches('.');
    match std::fs::read_to_string(&path) {
        Ok(previous) if previous == account => return Ok(()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let mut file = tempfile::NamedTempFile::new_in(&dir)?;
    file.write_all(account.as_bytes())?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

/// Record a limit seen by a GitHub caller that does not use this transport.
pub fn record_rate_limit(
    base: &str,
    token: &str,
    rate_limit: Option<&RateLimit>,
) -> std::io::Result<()> {
    let origin =
        url::Url::parse(base).map_err(std::io::Error::other)?.origin().ascii_serialization();
    let key = scope_key(&origin, &authorization_header(token));
    remember_limits(std::iter::once(key).chain(account_alias(&key)), rate_limit);
    Ok(())
}

fn shared_limit(key: &[u8; 32], now: u64) -> Option<Limit> {
    let dir = limit_dir()?;
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => {
            eprintln!("Cannot read GitHub request limits: {error}");
            return None;
        }
    };
    let prefix = key_prefix(key);
    let mut latest: Option<Limit> = None;
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                eprintln!("Cannot read GitHub request limit entry: {error}");
                continue;
            }
        };
        let name = entry.file_name();
        let Some(name) = name.to_str().and_then(|name| name.strip_prefix(&prefix)) else {
            continue;
        };
        let Some((until, retry)) = name.split_once('.') else { continue };
        let (Ok(blocked_until), Ok(retry_at)) = (until.parse::<u64>(), retry.parse::<u64>()) else {
            continue;
        };
        if blocked_until <= now {
            if let Err(error) = std::fs::remove_file(entry.path()) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("Cannot remove expired GitHub request limit: {error}");
                }
            }
        } else if latest.is_none_or(|limit| blocked_until > limit.blocked_until) {
            latest = Some(Limit { blocked_until, retry_at: (retry_at != 0).then_some(retry_at) });
        }
    }
    latest
}

fn save_shared_limit(key: &[u8; 32], limit: Limit) -> std::io::Result<()> {
    let dir = ensure_limit_dir()?;
    let path = dir.join(format!(
        "{}{}.{}",
        key_prefix(key),
        limit.blocked_until,
        limit.retry_at.unwrap_or(0)
    ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(path) {
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}

fn remember_limits(keys: impl IntoIterator<Item = [u8; 32]>, rate_limit: Option<&RateLimit>) {
    let now = now_ms();
    let retry_at = rate_limit.and_then(|limit| limit.retry_at_ms(now));
    let blocked_until = retry_at.unwrap_or_else(|| now.saturating_add(60_000));
    if blocked_until <= now {
        return;
    }
    let limit = Limit { retry_at, blocked_until };
    let mut limits = limits().lock().unwrap_or_else(|e| e.into_inner());
    limits.retain(|_, limit| limit.blocked_until > now);
    for key in keys {
        if let Err(error) = save_shared_limit(&key, limit) {
            eprintln!("Cannot share GitHub request limit between processes: {error}");
        }
        if limits.len() >= 256 && !limits.contains_key(&key) {
            if let Some(oldest) =
                limits.iter().min_by_key(|(_, limit)| limit.blocked_until).map(|(key, _)| *key)
            {
                limits.remove(&oldest);
            }
        }
        if limits.get(&key).is_none_or(|previous| previous.blocked_until < blocked_until) {
            limits.insert(key, limit);
        }
    }
}

fn active_limit(keys: &[[u8; 32]]) -> Option<Limit> {
    let now = now_ms();
    let local = {
        let mut limits = limits().lock().unwrap_or_else(|e| e.into_inner());
        limits.retain(|_, limit| limit.blocked_until > now);
        keys.iter()
            .filter_map(|key| limits.get(key).copied())
            .max_by_key(|limit| limit.blocked_until)
    };
    let shared = keys
        .iter()
        .filter_map(|key| shared_limit(key, now))
        .max_by_key(|limit| limit.blocked_until);
    [local, shared].into_iter().flatten().max_by_key(|limit| limit.blocked_until)
}

/// Check the shared limit before a caller outside this transport sends a request.
pub fn active_rate_limit(base: &str, token: &str) -> std::io::Result<Option<String>> {
    let origin =
        url::Url::parse(base).map_err(std::io::Error::other)?.origin().ascii_serialization();
    let key = scope_key(&origin, &authorization_header(token));
    let keys: Vec<_> = std::iter::once(key).chain(account_alias(&key)).collect();
    Ok(active_limit(&keys).map(|limit| rate_limit_message(limit.retry_at)))
}

fn limited(request: &PreparedRequest, limit: Limit) -> GitHubError {
    let mut headers = vec![("x-ratelimit-remaining".to_string(), "0".to_string())];
    if let Some(retry_at) = limit.retry_at {
        headers.push((
            "x-ratelimit-reset".to_string(),
            retry_at.saturating_add(999).div_euclid(1000).to_string(),
        ));
    }
    let response = GitHubResponse {
        status: 429,
        url: request.url.clone(),
        headers,
        data: ResponseData::Empty,
    };
    GitHubError {
        status: 429,
        message: rate_limit_message(limit.retry_at),
        kind: ErrorKind::RateLimited,
        rate_limit: Some(Box::new(RateLimit {
            reset: limit.retry_at.map(|ms| ms.saturating_add(999).div_euclid(1000)),
            remaining: Some(0),
            ..RateLimit::default()
        })),
        response: Some(Box::new(response)),
        request: Box::new(request.redacted()),
    }
}

impl GitHubClient {
    pub fn new(options: GitHubClientOptions) -> Result<Self, String> {
        let mut builder = reqwest::Client::builder();
        if let Some(timeout) = options.timeout {
            builder = builder.timeout(timeout);
        }
        let http = builder.build().map_err(|error| format!("GitHub HTTP client: {error}"))?;
        let mut defaults = RequestDefaults {
            base_url: options.base_url.unwrap_or_else(|| DEFAULT_BASE_URL.to_string()),
            token: options.token,
            ..RequestDefaults::default()
        };
        if let Some(user_agent) = options.user_agent {
            defaults.user_agent = user_agent;
        }
        Ok(Self { http, defaults })
    }

    pub fn defaults(&self) -> &RequestDefaults {
        &self.defaults
    }

    /// The request Octokit would send; see [`prepare`].
    pub fn prepare(&self, route: &str, params: &Json) -> Result<PreparedRequest, String> {
        prepare(route, params, &self.defaults)
    }

    /// Send one request. `Err(String)` is a caller mistake (unknown route,
    /// non-object parameters); a [`GitHubError`] is Octokit's `RequestError`.
    pub async fn request(
        &self,
        route: &str,
        params: &Json,
    ) -> Result<Result<GitHubResponse, GitHubError>, String> {
        let prepared = self.prepare(route, params)?;
        Ok(self.send(&prepared).await)
    }

    /// The request `octokit.graphql(query, options)` would send; see
    /// [`prepare_graphql`].
    pub fn prepare_graphql(&self, query: &str, options: &Json) -> Result<GraphqlRequest, String> {
        prepare_graphql(query, options, &self.defaults)
    }

    /// `octokit.graphql(query, options)`: `Err(String)` is a caller mistake
    /// (forbidden variable name, non-object options).
    pub async fn graphql(
        &self,
        query: &str,
        options: &Json,
    ) -> Result<Result<GraphqlResponse, GraphqlError>, String> {
        let request = self.prepare_graphql(query, options)?;
        Ok(match self.send(&request.prepared).await {
            Ok(response) => {
                let result = finish_graphql(&request, response);
                if let Err(error) = &result {
                    if let Some(Json::Arr(errors)) = error.errors() {
                        if errors.iter().any(|entry| matches!(entry.get("type"), Some(Json::Str(value)) if value == "RATE_LIMITED")) {
                            remember_limits(limit_keys(&request.prepared), RateLimit::from_headers(&error.headers).as_ref());
                        }
                    }
                }
                result.map_err(GraphqlError::Response)
            }
            Err(error) => Err(GraphqlError::Request(error)),
        })
    }

    /// Send a prepared request and apply Octokit's status rules.
    pub async fn send(&self, request: &PreparedRequest) -> Result<GitHubResponse, GitHubError> {
        let keys = limit_keys(request);
        if let Some(limit) = active_limit(&keys) {
            return Err(limited(request, limit));
        }
        let method = reqwest::Method::from_bytes(request.method.as_bytes())
            .map_err(|error| network_error(request, error.to_string()))?;
        let mut builder = self.http.request(method, &request.url);
        for (name, value) in &request.headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        if let Some(body) = &request.body {
            builder = builder.body(body.clone());
        }
        let response =
            builder.send().await.map_err(|error| network_error(request, cause_message(&error)))?;
        let status = response.status().as_u16();
        let url = response.url().to_string();
        let mut headers: Vec<(String, String)> = Vec::new();
        for (name, value) in response.headers() {
            let value = String::from_utf8_lossy(value.as_bytes()).into_owned();
            match headers.iter_mut().find(|(n, _)| n == name.as_str()) {
                Some(slot) => {
                    slot.1.push_str(", ");
                    slot.1.push_str(&value);
                }
                None => headers.push((name.as_str().to_string(), value)),
            }
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|error| network_error(request, cause_message(&error)))?
            .to_vec();
        let result = finish(request, status, url, headers, bytes);
        if let Err(error) = &result {
            if error.kind == ErrorKind::RateLimited {
                remember_limits(keys, error.rate_limit.as_deref());
            }
        }
        result
    }
}

/// The innermost cause, as Octokit reports `fetch failed`'s `cause.message`.
fn cause_message(error: &reqwest::Error) -> String {
    let mut message = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        message = cause.to_string();
        source = cause.source();
    }
    message
}
