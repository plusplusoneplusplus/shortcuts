//! The async transport: one `reqwest` client (rustls) per token and host.

use std::time::Duration;

use super::graphql::{
    finish_graphql, prepare_graphql, GraphqlError, GraphqlRequest, GraphqlResponse,
};
use super::request::{prepare, PreparedRequest, RequestDefaults, DEFAULT_BASE_URL};
use super::response::{finish, network_error, GitHubError, GitHubResponse};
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
            Ok(response) => finish_graphql(&request, response).map_err(GraphqlError::Response),
            Err(error) => Err(GraphqlError::Request(error)),
        })
    }

    /// Send a prepared request and apply Octokit's status rules.
    pub async fn send(&self, request: &PreparedRequest) -> Result<GitHubResponse, GitHubError> {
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
        finish(request, status, url, headers, bytes)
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
