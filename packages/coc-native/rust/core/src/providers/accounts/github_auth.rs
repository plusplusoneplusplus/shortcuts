//! GitHub token checks with plain REST calls (no gh CLI). Sign-in, renewal and
//! token storage live in auth-sdk.

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::providers::ProviderError;

/// One outgoing request. Header names are sent as given.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FetchRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FetchResponse {
    pub status: u16,
    /// Lower-case header names.
    pub headers: HashMap<String, String>,
    pub body: String,
}

impl FetchResponse {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// The HTTP call these functions make; injectable for tests. A transport
/// failure is the `Err` message.
pub type AccountsFetch = Arc<
    dyn Fn(FetchRequest) -> Pin<Box<dyn Future<Output = Result<FetchResponse, String>> + Send>>
        + Send
        + Sync,
>;

const TIMEOUT: Duration = Duration::from_secs(15);

/// The real transport: `reqwest` (rustls) with the 15 s timeout the sign-in
/// calls always had.
pub fn reqwest_fetch() -> AccountsFetch {
    fetch_with(reqwest::Client::builder().timeout(TIMEOUT))
}

/// [`reqwest_fetch`] whose callers set the time limit.
pub fn untimed_fetch() -> AccountsFetch {
    fetch_with(reqwest::Client::builder())
}

/// [`reqwest_fetch`] that follows no redirect, so a token never goes to
/// another host, and gives up after 10 s.
pub fn direct_fetch() -> AccountsFetch {
    let timeout = Duration::from_secs(10);
    let direct = reqwest::redirect::Policy::none();
    fetch_with(reqwest::Client::builder().timeout(timeout).redirect(direct))
}

fn fetch_with(client: reqwest::ClientBuilder) -> AccountsFetch {
    // GitHub refuses requests that name no user agent.
    let client = client.user_agent(crate::github::request::default_user_agent()).build().ok();
    Arc::new(move |request: FetchRequest| {
        let client = client.clone();
        Box::pin(async move {
            let client = client.ok_or_else(|| "HTTP client unavailable".to_string())?;
            let method = reqwest::Method::from_bytes(request.method.as_bytes())
                .map_err(|e| e.to_string())?;
            let mut builder = client.request(method, &request.url);
            for (name, value) in &request.headers {
                builder = builder.header(name.as_str(), value.as_str());
            }
            if let Some(body) = request.body {
                builder = builder.body(body);
            }
            let response = builder.send().await.map_err(|e| {
                let mut message = e.to_string();
                let mut source = std::error::Error::source(&e);
                while let Some(cause) = source {
                    message = cause.to_string();
                    source = cause.source();
                }
                message
            })?;
            let status = response.status().as_u16();
            let headers = response
                .headers()
                .iter()
                .filter_map(|(k, v)| {
                    Some((k.as_str().to_lowercase(), v.to_str().ok()?.to_string()))
                })
                .collect();
            let body = response.text().await.map_err(|e| e.to_string())?;
            Ok(FetchResponse { status, headers, body })
        })
    })
}

pub fn github_api_base(host: &str) -> String {
    if host == "github.com" {
        "https://api.github.com".to_string()
    } else {
        format!("https://{host}/api/v3")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubAccountUser {
    pub login: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    pub scopes: Vec<String>,
}

/// `GitHubAuthError`: a sign-in failure, with the HTTP status when it has one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitHubAuthError {
    pub message: String,
    pub status: Option<u16>,
}

impl GitHubAuthError {
    fn new(message: impl Into<String>, status: Option<u16>) -> Self {
        GitHubAuthError { message: message.into(), status }
    }
}

impl fmt::Display for GitHubAuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for GitHubAuthError {}

impl From<GitHubAuthError> for ProviderError {
    fn from(error: GitHubAuthError) -> Self {
        match error.status {
            Some(status) => ProviderError::Http {
                status,
                message: error.message,
                error_kind: match status {
                    401 => "unauthorized",
                    403 => "forbidden",
                    404 => "not-found",
                    _ => "http",
                }
                .to_string(),
            },
            None => ProviderError::Other { message: error.message },
        }
    }
}

#[derive(Clone, Default)]
pub struct FetchUserOptions {
    pub token: String,
    pub host: Option<String>,
    pub fetch: Option<AccountsFetch>,
}

/// Who a token belongs to. A revoked or bad token fails with status 401.
pub async fn fetch_github_user(
    options: FetchUserOptions,
) -> Result<GitHubAccountUser, GitHubAuthError> {
    let host = options.host.unwrap_or_else(|| "github.com".into());
    let fetch = options.fetch.unwrap_or_else(reqwest_fetch);
    let response = fetch(FetchRequest {
        url: format!("{}/user", github_api_base(&host)),
        method: "GET".into(),
        headers: vec![
            ("Accept".into(), "application/vnd.github+json".into()),
            ("Authorization".into(), format!("Bearer {}", options.token)),
            ("X-GitHub-Api-Version".into(), "2022-11-28".into()),
        ],
        body: None,
    })
    .await
    .map_err(|m| GitHubAuthError::new(m, None))?;
    if !response.ok() {
        return Err(GitHubAuthError::new(
            if response.status == 401 {
                "The GitHub token is invalid or was revoked.".to_string()
            } else {
                format!("GitHub /user failed (HTTP {}).", response.status)
            },
            Some(response.status),
        ));
    }
    let body: Value = serde_json::from_str(&response.body)
        .map_err(|e| GitHubAuthError::new(e.to_string(), None))?;
    let Some(login) = body.get("login").and_then(Value::as_str) else {
        return Err(GitHubAuthError::new("GitHub /user returned no login.", None));
    };
    let scopes = response
        .headers
        .get("x-oauth-scopes")
        .map(|s| {
            s.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect()
        })
        .unwrap_or_default();
    Ok(GitHubAccountUser {
        login: login.to_string(),
        name: body
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| !n.is_empty())
            .map(str::to_string),
        avatar_url: body.get("avatar_url").and_then(Value::as_str).map(str::to_string),
        scopes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;
    use serde_json::json;

    type Calls = Arc<Mutex<Vec<FetchRequest>>>;

    fn fake(status: u16, body: Value, headers: &[(&str, &str)]) -> (AccountsFetch, Calls) {
        let calls: Calls = Default::default();
        let seen = calls.clone();
        let response = FetchResponse {
            status,
            headers: headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            body: body.to_string(),
        };
        let fetch: AccountsFetch = Arc::new(move |request| {
            seen.lock().push(request);
            let response = response.clone();
            Box::pin(async move { Ok(response) })
        });
        (fetch, calls)
    }

    #[tokio::test]
    async fn reads_user() {
        let (fetch, calls) = fake(
            200,
            json!({ "login": "octo", "name": "Octo Cat", "avatar_url": "https://a/x.png" }),
            &[("x-oauth-scopes", "repo, workflow")],
        );
        let user = fetch_github_user(FetchUserOptions {
            token: "t".into(),
            fetch: Some(fetch),
            ..Default::default()
        })
        .await
        .unwrap();
        assert_eq!(
            user,
            GitHubAccountUser {
                login: "octo".into(),
                name: Some("Octo Cat".into()),
                avatar_url: Some("https://a/x.png".into()),
                scopes: vec!["repo".into(), "workflow".into()]
            }
        );
        let calls = calls.lock();
        assert_eq!(calls[0].url, "https://api.github.com/user");
        assert!(calls[0].headers.contains(&("Authorization".into(), "Bearer t".into())));
    }

    #[tokio::test]
    async fn revoked_token_is_401() {
        let (fetch, calls) = fake(401, json!({}), &[]);
        let error = fetch_github_user(FetchUserOptions {
            token: "t".into(),
            host: Some("ghe.test".into()),
            fetch: Some(fetch),
        })
        .await
        .unwrap_err();
        assert_eq!(error.status, Some(401));
        assert_eq!(error.message, "The GitHub token is invalid or was revoked.");
        assert_eq!(calls.lock()[0].url, "https://ghe.test/api/v3/user");
        assert_eq!(ProviderError::from(error).status(), Some(401));
    }

    #[test]
    fn api_bases() {
        assert_eq!(github_api_base("github.com"), "https://api.github.com");
        assert_eq!(github_api_base("ghe.test"), "https://ghe.test/api/v3");
    }

    #[tokio::test]
    async fn reqwest_fetch_talks_http() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap();
            let text = String::from_utf8_lossy(&buf[..n]).to_lowercase();
            assert!(text.starts_with("post /x "));
            assert!(text.contains("a=b"));
            let body = r#"{"ok":true}"#;
            write!(stream, "HTTP/1.1 201 Created\r\nX-OAuth-Scopes: repo\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let response = reqwest_fetch()(FetchRequest {
            url: format!("http://127.0.0.1:{port}/x"),
            method: "POST".into(),
            headers: vec![("Content-Type".into(), "application/x-www-form-urlencoded".into())],
            body: Some("a=b".into()),
        })
        .await
        .unwrap();
        server.join().unwrap();
        assert_eq!(response.status, 201);
        assert_eq!(response.headers["x-oauth-scopes"], "repo");
        assert_eq!(response.body, r#"{"ok":true}"#);
    }
}
