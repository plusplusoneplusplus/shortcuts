//! `@octokit/graphql` on top of the REST transport: `octokit.graphql(query,
//! variables)` as `@octokit/core` wires it (`POST {baseUrl}/graphql` through
//! the same request defaults and auth).
//!
//! - [`prepare_graphql`] builds Octokit's request options the way
//!   `graphql()` does: `query` first, then the caller's keys in order, with
//!   `method`, `baseUrl`, `url`, `headers`, `request`, `mediaType` and
//!   `operationName` kept as options and every other key moved into a
//!   `variables` object (created where the first variable appears). `query`,
//!   `method` and `url` cannot be variable names. A GitHub Enterprise base URL
//!   ending in `/api/v3` posts to `/api/graphql`. The options then go through
//!   [`prepare`] as a `POST`, so headers and the JSON body match a REST call.
//! - HTTP failures are `RequestError`s ([`GitHubError`]) as for REST calls. A
//!   response whose JSON body has a truthy `errors` member is a
//!   [`GraphqlResponseError`] with Octokit's message; otherwise the result is
//!   the body's `data` member.

use super::request::{prepare, PreparedRequest, RequestDefaults};
use super::response::{GitHubError, GitHubResponse, ResponseData};
use crate::transcripts::json::Json;

/// Keys `graphql()` keeps as request options instead of variables.
const NON_VARIABLE_OPTIONS: &[&str] =
    &["method", "baseUrl", "url", "headers", "request", "query", "mediaType", "operationName"];
/// Keys `graphql()` refuses as variable names.
const FORBIDDEN_VARIABLE_OPTIONS: &[&str] = &["query", "method", "url"];

/// One GraphQL call, ready for the wire.
#[derive(Clone, Debug, PartialEq)]
pub struct GraphqlRequest {
    /// The options `graphql()` hands to `request` (`query`, `variables`, ...):
    /// what `GraphqlResponseError.request` carries.
    pub options: Json,
    pub prepared: PreparedRequest,
}

/// `GraphqlResponseError`: the server answered, but with `errors`.
#[derive(Clone, Debug, PartialEq)]
pub struct GraphqlResponseError {
    /// `Request failed due to following response errors:\n - <message>...`
    pub message: String,
    /// The request options ([`GraphqlRequest::options`]).
    pub request: Json,
    /// The response headers.
    pub headers: Vec<(String, String)>,
    /// The whole response body (`{ data, errors, ... }`).
    pub response: Json,
}

impl GraphqlResponseError {
    /// `response.errors`.
    pub fn errors(&self) -> Option<&Json> {
        self.response.get("errors")
    }

    /// `response.data`.
    pub fn data(&self) -> Option<&Json> {
        self.response.get("data")
    }
}

impl std::fmt::Display for GraphqlResponseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for GraphqlResponseError {}

/// Why a GraphQL call failed.
#[derive(Clone, Debug, PartialEq)]
pub enum GraphqlError {
    /// No response, or an HTTP status Octokit throws on.
    Request(GitHubError),
    /// A response with `errors`.
    Response(GraphqlResponseError),
}

/// A successful GraphQL call: the HTTP response and its `data` member
/// (`None` where JavaScript would read `undefined`).
#[derive(Clone, Debug, PartialEq)]
pub struct GraphqlResponse {
    pub response: GitHubResponse,
    pub data: Option<Json>,
}

/// Build the request `octokit.graphql(query, options)` sends. `options` is
/// an object, or `null` for none. `Err` is a caller mistake, with Octokit's
/// message for a forbidden variable name.
pub fn prepare_graphql(
    query: &str,
    options: &Json,
    defaults: &RequestDefaults,
) -> Result<GraphqlRequest, String> {
    let entries: &[(String, Json)] = match options {
        Json::Obj(entries) => entries,
        Json::Null => &[],
        _ => return Err("GitHub GraphQL options must be an object".to_string()),
    };
    if let Some((key, _)) =
        entries.iter().find(|(key, _)| FORBIDDEN_VARIABLE_OPTIONS.contains(&key.as_str()))
    {
        return Err(format!("[@octokit/graphql] \"{key}\" cannot be used as variable name"));
    }

    // `Object.assign({ query }, options)`, then split into options and variables.
    let mut request_options: Vec<(String, Json)> =
        vec![("query".to_string(), Json::Str(query.to_string()))];
    for (key, value) in entries {
        let slot = if NON_VARIABLE_OPTIONS.contains(&key.as_str()) {
            &mut request_options
        } else {
            let index = match request_options.iter().position(|(k, _)| k == "variables") {
                Some(index) => index,
                None => {
                    request_options.push(("variables".to_string(), Json::Obj(Vec::new())));
                    request_options.len() - 1
                }
            };
            match &mut request_options[index].1 {
                Json::Obj(variables) => variables,
                _ => unreachable!("variables is always an object"),
            }
        };
        match slot.iter_mut().find(|(k, _)| k == key) {
            Some(existing) => existing.1 = value.clone(),
            None => slot.push((key.clone(), value.clone())),
        }
    }

    let base_url = match options.get("baseUrl") {
        Some(Json::Str(base)) if !base.is_empty() => base.as_str(),
        _ => defaults.base_url.as_str(),
    };
    let route = match ghes_graphql_url(base_url) {
        Some(url) => {
            request_options.push(("url".to_string(), Json::Str(url.clone())));
            format!("POST {url}")
        }
        None => "POST /graphql".to_string(),
    };
    let options = Json::Obj(request_options);
    let prepared = prepare(&route, &options, defaults)?;
    Ok(GraphqlRequest { options, prepared })
}

/// `baseUrl.replace(/\/api\/v3\/?$/, "/api/graphql")` when it matches.
fn ghes_graphql_url(base_url: &str) -> Option<String> {
    let trimmed = base_url.strip_suffix('/').unwrap_or(base_url);
    trimmed.strip_suffix("/api/v3").map(|root| format!("{root}/api/graphql"))
}

/// JavaScript truthiness of a JSON value.
fn truthy(value: &Json) -> bool {
    match value {
        Json::Null => false,
        Json::Bool(b) => *b,
        Json::Num(n) => *n != 0.0 && !n.is_nan(),
        Json::Str(s) => !s.is_empty(),
        Json::Arr(_) | Json::Obj(_) => true,
    }
}

/// `_buildMessageForResponseErrors`.
pub fn graphql_error_message(errors: &Json) -> String {
    let lines: Vec<String> = match errors {
        Json::Arr(items) => items
            .iter()
            .map(|error| match error.get("message") {
                Some(message) => format!(" - {}", super::request::js_to_string(message)),
                None => " - undefined".to_string(),
            })
            .collect(),
        _ => Vec::new(),
    };
    format!("Request failed due to following response errors:\n{}", lines.join("\n"))
}

/// What `graphql()` does with a response `request` resolved: throw on
/// `errors`, else return `data.data`.
pub fn finish_graphql(
    request: &GraphqlRequest,
    response: GitHubResponse,
) -> Result<GraphqlResponse, GraphqlResponseError> {
    let body = match &response.data {
        ResponseData::Json(text) => Json::parse(text),
        _ => None,
    };
    let Some(body) = body else {
        // A string or empty body has no `errors` or `data` member.
        return Ok(GraphqlResponse { response, data: None });
    };
    if body.get("errors").is_some_and(truthy) {
        return Err(GraphqlResponseError {
            message: graphql_error_message(body.get("errors").expect("checked")),
            request: request.options.clone(),
            headers: response.headers,
            response: body,
        });
    }
    let data = body.get("data").cloned();
    Ok(GraphqlResponse { response, data })
}
