//! The async transport: one `reqwest` client (rustls) per token and host.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use super::graphql::{
    finish_graphql, prepare_graphql, GraphqlError, GraphqlRequest, GraphqlResponse,
};
use super::request::{prepare, PreparedRequest, RequestDefaults, DEFAULT_BASE_URL};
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

#[derive(Clone)]
struct Limit {
    blocked_until: u64,
    resource: String,
    secondary: bool,
}

fn limits() -> &'static Mutex<HashMap<[u8; 32], Limit>> {
    static LIMITS: OnceLock<Mutex<HashMap<[u8; 32], Limit>>> = OnceLock::new();
    LIMITS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn request_resource(url: &str) -> String {
    let path = url::Url::parse(url).map(|url| url.path().to_string()).unwrap_or_default();
    if path.ends_with("/graphql") {
        "graphql".to_string()
    } else if path.contains("/search/") {
        "search".to_string()
    } else {
        "core".to_string()
    }
}

fn limit_key(request: &PreparedRequest, resource: &str) -> Option<[u8; 32]> {
    let url = url::Url::parse(&request.url).ok()?;
    let authorization = request.header("authorization").unwrap_or("");
    let token = authorization.split_once(' ').map(|(_, token)| token).unwrap_or(authorization);
    Some(scope_key(&url.origin().ascii_serialization(), token, resource))
}

fn scope_key(origin: &str, token: &str, resource: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(origin.as_bytes());
    hash.update([0]);
    hash.update(token.as_bytes());
    hash.update([0]);
    hash.update(resource.as_bytes());
    hash.finalize().into()
}

fn remember_limit(key: [u8; 32], rate_limit: Option<&RateLimit>, resource: &str, secondary: bool) {
    let now = now_ms();
    let retry_at = rate_limit.and_then(|limit| limit.retry_at_ms(now));
    let blocked_until = retry_at.unwrap_or_else(|| now.saturating_add(60_000));
    if blocked_until <= now {
        return;
    }
    let limit = Limit {
        blocked_until,
        resource: rate_limit
            .and_then(|limit| limit.resource.as_deref())
            .filter(|resource| !resource.is_empty())
            .unwrap_or(resource)
            .to_ascii_lowercase(),
        secondary,
    };
    let mut limits = limits().lock().unwrap_or_else(|e| e.into_inner());
    limits.retain(|_, limit| limit.blocked_until > now);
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

fn active_limit(keys: &[[u8; 32]]) -> Option<Limit> {
    let now = now_ms();
    let mut limits = limits().lock().unwrap_or_else(|e| e.into_inner());
    limits.retain(|_, limit| limit.blocked_until > now);
    keys.iter().filter_map(|key| limits.get(key).cloned()).max_by_key(|limit| limit.blocked_until)
}

fn request_limit_keys(request: &PreparedRequest) -> Vec<[u8; 32]> {
    let resource = request_resource(&request.url);
    [resource.as_str(), "*"]
        .into_iter()
        .filter_map(|resource| limit_key(request, resource))
        .collect()
}

fn remember_response_limit(
    request: &PreparedRequest,
    rate_limit: Option<&RateLimit>,
    secondary: bool,
) {
    let resource = rate_limit
        .and_then(|limit| limit.resource.as_deref())
        .filter(|resource| !resource.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| request_resource(&request.url));
    let secondary =
        secondary || rate_limit.is_some_and(|limit| limit.retry_after_seconds.is_some());
    let key_resource = if secondary { "*" } else { &resource };
    if let Some(key) = limit_key(request, key_resource) {
        remember_limit(key, rate_limit, &resource, secondary);
    }
}

/// Remember a limit from a direct GitHub request in this process.
pub fn remember_request_limit(
    base: &str,
    token: &str,
    resource: &str,
    rate_limit: Option<&RateLimit>,
    secondary: bool,
) {
    let origin = match url::Url::parse(base) {
        Ok(url) => url.origin().ascii_serialization(),
        Err(_) => return,
    };
    let secondary =
        secondary || rate_limit.is_some_and(|limit| limit.retry_after_seconds.is_some());
    let actual_resource = rate_limit
        .and_then(|limit| limit.resource.as_deref())
        .filter(|resource| !resource.is_empty())
        .unwrap_or(resource)
        .to_ascii_lowercase();
    let key_resource = if secondary { "*" } else { &actual_resource };
    let key = scope_key(&origin, token, key_resource);
    remember_limit(key, rate_limit, &actual_resource, secondary);
}

/// Check the in-memory limit before a direct GitHub request.
pub fn current_request_limit(base: &str, token: &str, resource: &str) -> Option<String> {
    let origin = url::Url::parse(base).ok()?.origin().ascii_serialization();
    let keys = [resource, "*"].map(|resource| scope_key(&origin, token, resource));
    active_limit(&keys).map(|limit| rate_limit_message(Some(limit.blocked_until)))
}

fn limited(request: &PreparedRequest, limit: Limit) -> GitHubError {
    let mut headers = vec![
        ("x-ratelimit-remaining".to_string(), "0".to_string()),
        ("x-ratelimit-resource".to_string(), limit.resource.clone()),
    ];
    let retry_at = limit.blocked_until;
    if limit.secondary {
        headers.push((
            "retry-after".to_string(),
            retry_at.saturating_sub(now_ms()).div_ceil(1000).to_string(),
        ));
    } else {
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
        message: rate_limit_message(Some(retry_at)),
        kind: ErrorKind::RateLimited,
        rate_limit: Some(Box::new(RateLimit {
            reset: Some(retry_at.saturating_add(999).div_euclid(1000)),
            remaining: Some(0),
            resource: Some(limit.resource),
            retry_after_seconds: limit
                .secondary
                .then(|| retry_at.saturating_sub(now_ms()).div_ceil(1000)),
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
                            remember_response_limit(
                                &request.prepared,
                                RateLimit::from_headers(&error.headers).as_ref(),
                                false,
                            );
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
        let keys = request_limit_keys(request);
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
                remember_response_limit(
                    request,
                    error.rate_limit.as_deref(),
                    error
                        .rate_limit
                        .as_ref()
                        .is_some_and(|limit| limit.retry_after_seconds.is_some()),
                );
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
