//! The transport the GitHub adapters share: Octokit-style calls on
//! [`GitHubClient`] with failures turned into [`ProviderError`], the one way
//! to run GraphQL (`github-graphql.ts`), and lenient readers for the JSON the
//! adapters map.

use serde_json::Value;

use crate::github::{
    response::rate_limit_message, ErrorKind, GitHubClient, GitHubClientOptions, GitHubError,
    GitHubResponse, GraphqlError, Json, ResponseData,
};
use crate::providers::error::{ProviderError, ProviderResult};

/// `githubApiBase`: the REST base URL of a GitHub host.
pub fn github_api_base(host: &str) -> String {
    if host == "github.com" {
        "https://api.github.com".to_string()
    } else {
        format!("https://{host}/api/v3")
    }
}

pub(crate) struct Api {
    client: GitHubClient,
}

pub(crate) fn http_error(error: GitHubError) -> ProviderError {
    if error.kind == ErrorKind::RateLimited {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let retry_at = error.rate_limit.as_ref().and_then(|limit| limit.retry_at_ms(now));
        return ProviderError::RateLimited { message: rate_limit_message(retry_at), retry_at };
    }
    ProviderError::Http {
        status: error.status,
        message: error.message,
        error_kind: error.kind.as_str().to_string(),
    }
}

/// GitHub's messages from an `errors` array, joined with `; `.
pub(crate) fn graphql_errors_message(errors: &[Value]) -> String {
    errors
        .iter()
        .map(|e| e.get("message").and_then(Value::as_str).map(str::trim).unwrap_or(""))
        .filter(|m| !m.is_empty())
        .collect::<Vec<_>>()
        .join("; ")
}

pub(crate) fn json_to_value(json: &Json) -> Value {
    match json {
        Json::Null => Value::Null,
        Json::Bool(b) => Value::Bool(*b),
        Json::Num(n) => {
            if n.fract() == 0.0 && n.abs() < 9.0e15 {
                Value::from(*n as i64)
            } else {
                serde_json::Number::from_f64(*n).map(Value::Number).unwrap_or(Value::Null)
            }
        }
        Json::Str(s) => Value::String(s.clone()),
        Json::Arr(items) => Value::Array(items.iter().map(json_to_value).collect()),
        Json::Obj(entries) => {
            Value::Object(entries.iter().map(|(k, v)| (k.clone(), json_to_value(v))).collect())
        }
    }
}

/// An object whose `None` entries are dropped, as Octokit drops `undefined`.
pub(crate) fn obj(entries: Vec<(&str, Option<Json>)>) -> Json {
    Json::Obj(entries.into_iter().filter_map(|(k, v)| v.map(|v| (k.to_string(), v))).collect())
}

pub(crate) fn jstr(s: &str) -> Json {
    Json::Str(s.to_string())
}

pub(crate) fn jnum(n: i64) -> Json {
    Json::Num(n as f64)
}

pub(crate) fn jstrs(items: &[String]) -> Json {
    Json::Arr(items.iter().map(|s| jstr(s)).collect())
}

/// Octokit's `response.data` as JSON.
pub(crate) fn data_value(response: &GitHubResponse) -> Value {
    match &response.data {
        ResponseData::Json(text) => serde_json::from_str(text).unwrap_or(Value::Null),
        ResponseData::Empty => Value::String(String::new()),
        ResponseData::Text(text) => Value::String(text.clone()),
        ResponseData::Binary(_) => Value::Null,
    }
}

/// `response.data` as text, whatever the content type made of it.
pub(crate) fn data_text(response: &GitHubResponse) -> String {
    match &response.data {
        ResponseData::Json(text) | ResponseData::Text(text) => text.clone(),
        ResponseData::Empty => String::new(),
        ResponseData::Binary(bytes) => String::from_utf8_lossy(bytes).into_owned(),
    }
}

impl Api {
    pub fn new(options: GitHubClientOptions) -> ProviderResult<Self> {
        GitHubClient::new(options).map(|client| Self { client }).map_err(ProviderError::other)
    }

    pub fn from_client(client: GitHubClient) -> Self {
        Self { client }
    }

    pub async fn request(&self, route: &str, params: Json) -> ProviderResult<GitHubResponse> {
        match self.client.request(route, &params).await {
            Ok(Ok(response)) => Ok(response),
            Ok(Err(error)) => Err(http_error(error)),
            Err(message) => Err(ProviderError::other(message)),
        }
    }

    /// The response's JSON `data`.
    pub async fn json(&self, route: &str, params: Json) -> ProviderResult<Value> {
        Ok(data_value(&self.request(route, params).await?))
    }

    /// Run one GraphQL query or mutation and resolve its `data`. A response
    /// with `errors` (even with HTTP 200) is [`ProviderError::Graphql`] with
    /// GitHub's own text; HTTP failures stay [`ProviderError::Http`].
    pub async fn graphql(&self, query: &str, variables: Json) -> ProviderResult<Value> {
        match self.client.graphql(query, &variables).await {
            Err(message) => Err(ProviderError::other(message)),
            Ok(Ok(response)) => {
                Ok(response.data.as_ref().map(json_to_value).unwrap_or(Value::Null))
            }
            Ok(Err(GraphqlError::Request(error))) => Err(http_error(error)),
            Ok(Err(GraphqlError::Response(error))) => {
                let errors: Vec<Value> = match error.errors().map(json_to_value) {
                    Some(Value::Array(items)) => items,
                    _ => Vec::new(),
                };
                if errors
                    .iter()
                    .any(|entry| entry.get("type").and_then(Value::as_str) == Some("RATE_LIMITED"))
                {
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis() as u64;
                    let retry_at = crate::github::RateLimit::from_headers(&error.headers)
                        .and_then(|limit| limit.retry_at_ms(now));
                    return Err(ProviderError::RateLimited {
                        message: rate_limit_message(retry_at),
                        retry_at,
                    });
                }
                let message = Some(graphql_errors_message(&errors))
                    .filter(|m| !m.is_empty())
                    .unwrap_or(error.message);
                Err(ProviderError::Graphql { message, errors })
            }
        }
    }
}

// ── lenient readers: `x?.y` on parsed JSON ──────────────────

/// `v[key]` when present and not null.
pub(crate) fn field<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.get(key).filter(|x| !x.is_null())
}

pub(crate) fn fstr<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    field(v, key).and_then(Value::as_str)
}

/// A JavaScript-truthy string field: present and non-empty.
pub(crate) fn ftruthy<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    fstr(v, key).filter(|s| !s.is_empty())
}

pub(crate) fn fi64(v: &Value, key: &str) -> Option<i64> {
    field(v, key).and_then(|x| x.as_i64().or_else(|| x.as_f64().map(|f| f as i64)))
}

pub(crate) fn fbool(v: &Value, key: &str) -> Option<bool> {
    field(v, key).and_then(Value::as_bool)
}

/// `String(value)` for a number or string id.
pub(crate) fn id_string(v: &Value) -> Option<String> {
    match v {
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) => Some(s.clone()),
        _ => None,
    }
}

pub(crate) fn array_of<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}
