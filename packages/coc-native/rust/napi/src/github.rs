//! N-API bindings for the GitHub REST client: one `GitHubRestClient` per
//! token and host. Requests run on napi's tokio runtime, not a libuv worker,
//! so slow network calls never hold the threads filesystem work needs.
//!
//! HTTP failures resolve (`ok: false`) rather than reject, so the TypeScript
//! wrapper can throw an Octokit-shaped `RequestError` carrying status,
//! response and rate limit. Only caller mistakes (unknown route, parameters
//! that are not a JSON object) reject, with `InvalidArg`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::github::{
    GitHubClient as CoreClient, GitHubClientOptions, GitHubError, GitHubResponse, GraphqlError,
    Json, PreparedRequest, RateLimit, ResponseData,
};
use napi::bindgen_prelude::{Buffer, Error, Result, Status};
use napi_derive::napi;

/// How a `GitHubRestClient` talks to GitHub.
#[napi(object)]
pub struct GitHubRestClientOptions {
    /// The access token, from the caller's account resolution. Omit for
    /// unauthenticated requests.
    pub token: Option<String>,
    /// Defaults to `https://api.github.com`; `https://<host>/api/v3` for
    /// GitHub Enterprise Server.
    pub base_url: Option<String>,
    /// Defaults to `coc-native/<version>`.
    pub user_agent: Option<String>,
    /// Whole-request deadline in milliseconds. Default: none, as Octokit.
    pub timeout_ms: Option<u32>,
}

/// The request as sent (`prepare`), or as a failed request carries it, with
/// the token redacted.
#[napi(object)]
pub struct GitHubRestRequest {
    pub method: String,
    pub url: String,
    /// Lowercase header names.
    pub headers: HashMap<String, String>,
    pub body: Option<String>,
}

/// GitHub's rate-limit headers on a failed response.
#[napi(object)]
pub struct GitHubRestRateLimit {
    pub limit: Option<f64>,
    pub remaining: Option<f64>,
    /// Epoch seconds when the window resets.
    pub reset: Option<f64>,
    pub used: Option<f64>,
    pub resource: Option<String>,
    pub retry_after_seconds: Option<f64>,
}

/// Why a request failed, alongside Octokit's `status` and `message`.
#[napi(object)]
pub struct GitHubRestError {
    /// Octokit's `RequestError.message`.
    pub message: String,
    /// `unauthorized`, `forbidden`, `not-found`, `rate-limited`,
    /// `not-modified`, `http` or `network` (no response; status 500).
    pub kind: String,
    /// The request with its token redacted.
    pub request: GitHubRestRequest,
    pub rate_limit: Option<GitHubRestRateLimit>,
}

/// One response, or one failure.
#[napi(object)]
pub struct GitHubRestResult {
    /// `false` for every status Octokit throws on (304, 400 and up) and for
    /// network failures.
    pub ok: bool,
    /// HTTP status; 500 for a network failure, as Octokit reports it.
    pub status: u32,
    /// Whether a response arrived (`false` only for network failures).
    pub has_response: bool,
    /// The final URL after redirects.
    pub url: String,
    /// Lowercase names; repeated headers joined with `", "`.
    pub headers: HashMap<String, String>,
    /// `empty`, `json` (in `text`, valid JSON), `text`, or `binary` (in
    /// `bytes`).
    pub data_kind: String,
    pub text: Option<String>,
    pub bytes: Option<Buffer>,
    pub error: Option<GitHubRestError>,
}

/// `GraphqlResponseError`: the server answered with an `errors` member.
#[napi(object)]
pub struct GitHubGraphqlResponseError {
    /// `Request failed due to following response errors:\n - <message>...`
    pub message: String,
    /// The request options `graphql()` passed on (`query`, `variables`, ...),
    /// as JSON text.
    pub request: String,
    /// The response headers, lowercase names.
    pub headers: HashMap<String, String>,
    /// The whole response body (`{ data, errors }`), as JSON text.
    pub response: String,
}

/// One `octokit.graphql` call: its `data`, an HTTP failure, or GraphQL errors.
#[napi(object)]
pub struct GitHubGraphqlResult {
    pub ok: bool,
    /// The body's `data` member as JSON text; absent where JavaScript would
    /// read `undefined` (no such member, or a body that is not JSON).
    pub data: Option<String>,
    /// The failed HTTP request (`ok: false`), as `request` reports it.
    pub http_error: Option<GitHubRestResult>,
    /// The response carried `errors`.
    pub graphql_error: Option<GitHubGraphqlResponseError>,
}

fn request_dto(request: &PreparedRequest) -> GitHubRestRequest {
    GitHubRestRequest {
        method: request.method.clone(),
        url: request.url.clone(),
        headers: request.headers.iter().cloned().collect(),
        body: request.body.clone(),
    }
}

fn rate_limit_dto(limit: &RateLimit) -> GitHubRestRateLimit {
    let number = |value: Option<u64>| value.map(|v| v as f64);
    GitHubRestRateLimit {
        limit: number(limit.limit),
        remaining: number(limit.remaining),
        reset: number(limit.reset),
        used: number(limit.used),
        resource: limit.resource.clone(),
        retry_after_seconds: number(limit.retry_after_seconds),
    }
}

fn response_result(
    response: Option<GitHubResponse>,
    error: Option<GitHubRestError>,
    status: u16,
) -> GitHubRestResult {
    let ok = error.is_none();
    let Some(response) = response else {
        return GitHubRestResult {
            ok,
            status: status as u32,
            has_response: false,
            url: String::new(),
            headers: HashMap::new(),
            data_kind: "empty".to_string(),
            text: None,
            bytes: None,
            error,
        };
    };
    let (data_kind, text, bytes) = match response.data {
        ResponseData::Empty => ("empty", None, None),
        ResponseData::Json(text) => ("json", Some(text), None),
        ResponseData::Text(text) => ("text", Some(text), None),
        ResponseData::Binary(bytes) => ("binary", None, Some(Buffer::from(bytes))),
    };
    GitHubRestResult {
        ok,
        status: response.status as u32,
        has_response: true,
        url: response.url,
        headers: response.headers.into_iter().collect(),
        data_kind: data_kind.to_string(),
        text,
        bytes,
        error,
    }
}

fn error_result(error: GitHubError) -> GitHubRestResult {
    let dto = GitHubRestError {
        message: error.message,
        kind: error.kind.as_str().to_string(),
        request: request_dto(&error.request),
        rate_limit: error.rate_limit.as_deref().map(rate_limit_dto),
    };
    response_result(error.response.map(|r| *r), Some(dto), error.status)
}

fn parse_params(params: Option<String>) -> Result<Json> {
    match params {
        None => Ok(Json::Null),
        Some(text) => Json::parse(&text).ok_or_else(|| {
            Error::new(
                Status::InvalidArg,
                "GitHub request parameters are not valid JSON".to_string(),
            )
        }),
    }
}

/// A GitHub REST client with Octokit's request and error semantics. Tokens
/// are the caller's; nothing is cached or persisted.
#[napi]
pub struct GitHubRestClient {
    inner: Arc<CoreClient>,
}

#[napi]
impl GitHubRestClient {
    #[napi(constructor)]
    pub fn new(options: GitHubRestClientOptions) -> Result<Self> {
        let inner = CoreClient::new(GitHubClientOptions {
            token: options.token,
            base_url: options.base_url,
            user_agent: options.user_agent,
            timeout: options
                .timeout_ms
                .filter(|ms| *ms > 0)
                .map(|ms| Duration::from_millis(ms.into())),
        })
        .map_err(|message| Error::new(Status::GenericFailure, message))?;
        Ok(Self { inner: Arc::new(inner) })
    }

    /// The request Octokit would send for `route` (an Octokit method name such
    /// as `pulls.list`, or `"METHOD /path/{var}"`) and `params` (JSON object
    /// text), with the token redacted. Sends nothing.
    #[napi]
    pub fn prepare(&self, route: String, params: Option<String>) -> Result<GitHubRestRequest> {
        let params = parse_params(params)?;
        let request =
            self.inner.prepare(&route, &params).map_err(|m| Error::new(Status::InvalidArg, m))?;
        Ok(request_dto(&request.redacted()))
    }

    /// The request `octokit.graphql(query, options)` would send, with the
    /// token redacted. Sends nothing.
    #[napi]
    pub fn prepare_graphql(
        &self,
        query: String,
        options: Option<String>,
    ) -> Result<GitHubRestRequest> {
        let options = parse_params(options)?;
        let request = self
            .inner
            .prepare_graphql(&query, &options)
            .map_err(|m| Error::new(Status::InvalidArg, m))?;
        Ok(request_dto(&request.prepared.redacted()))
    }

    /// `octokit.graphql(query, options)`: `POST {baseUrl}/graphql` with
    /// `{ query, variables }`. HTTP failures and GraphQL `errors` resolve with
    /// `ok: false`; a forbidden variable name (`query`, `method`, `url`)
    /// rejects with Octokit's message.
    #[napi]
    pub async fn graphql(
        &self,
        query: String,
        options: Option<String>,
    ) -> Result<GitHubGraphqlResult> {
        let options = parse_params(options)?;
        let inner = Arc::clone(&self.inner);
        let outcome =
            inner.graphql(&query, &options).await.map_err(|m| Error::new(Status::InvalidArg, m))?;
        Ok(match outcome {
            Ok(response) => GitHubGraphqlResult {
                ok: true,
                data: response.data.map(|data| data.stringify()),
                http_error: None,
                graphql_error: None,
            },
            Err(GraphqlError::Request(error)) => GitHubGraphqlResult {
                ok: false,
                data: None,
                http_error: Some(error_result(error)),
                graphql_error: None,
            },
            Err(GraphqlError::Response(error)) => GitHubGraphqlResult {
                ok: false,
                data: None,
                http_error: None,
                graphql_error: Some(GitHubGraphqlResponseError {
                    message: error.message,
                    request: error.request.stringify(),
                    headers: error.headers.into_iter().collect(),
                    response: error.response.stringify(),
                }),
            },
        })
    }

    /// Send one request. HTTP and network failures resolve with `ok: false`.
    #[napi]
    pub async fn request(&self, route: String, params: Option<String>) -> Result<GitHubRestResult> {
        let params = parse_params(params)?;
        let inner = Arc::clone(&self.inner);
        let outcome =
            inner.request(&route, &params).await.map_err(|m| Error::new(Status::InvalidArg, m))?;
        Ok(match outcome {
            Ok(response) => response_result(Some(response), None, 0),
            Err(error) => error_result(error),
        })
    }
}
