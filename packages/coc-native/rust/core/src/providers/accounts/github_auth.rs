//! GitHub sign-in over the OAuth device flow, and token checks, with plain
//! REST calls (no gh CLI). The device flow needs only a client id: the user
//! approves a short code on GitHub, so it works the same on a remote server.

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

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

/// Scopes CoC asks for: clone/push/PRs, org membership, workflow files.
pub const DEFAULT_GITHUB_SCOPES: [&str; 3] = ["repo", "read:org", "workflow"];

const TIMEOUT: Duration = Duration::from_secs(15);

/// The real transport: `reqwest` (rustls) with the 15 s timeout the sign-in
/// calls always had.
pub fn reqwest_fetch() -> AccountsFetch {
    let client = reqwest::Client::builder().timeout(TIMEOUT).build().ok();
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
pub struct GitHubDeviceCode {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    /// Seconds until the code expires.
    pub expires_in: i64,
    /// Minimum seconds between polls.
    pub interval: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum GitHubDevicePoll {
    Pending {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        interval: Option<i64>,
    },
    Approved {
        token: String,
        scopes: Vec<String>,
    },
    Expired,
    Denied,
    Error {
        message: String,
    },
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

/// `Number(value)` for a JSON value, with NaN as `None`.
fn js_number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse().ok()
            }
        }
        Value::Bool(b) => Some(f64::from(u8::from(*b))),
        Value::Null => Some(0.0),
        _ => None,
    }
}

/// `Number(value) || fallback`.
fn number_or(value: Option<&Value>, fallback: i64) -> i64 {
    match js_number(value) {
        Some(n) if n != 0.0 && n.is_finite() => n as i64,
        _ => fallback,
    }
}

fn form_encode(form: &[(&str, String)]) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in form {
        ser.append_pair(k, v);
    }
    ser.finish()
}

async fn post_form(
    fetch: &AccountsFetch,
    url: String,
    form: &[(&str, String)],
) -> Result<Map<String, Value>, GitHubAuthError> {
    let response = fetch(FetchRequest {
        url,
        method: "POST".into(),
        headers: vec![
            ("Accept".into(), "application/json".into()),
            ("Content-Type".into(), "application/x-www-form-urlencoded".into()),
        ],
        body: Some(form_encode(form)),
    })
    .await
    .map_err(|m| GitHubAuthError::new(m, None))?;
    let body = match serde_json::from_str::<Value>(&response.body) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    };
    if !response.ok() && !body.get("error").is_some_and(Value::is_string) {
        return Err(GitHubAuthError::new(
            format!("GitHub sign-in request failed (HTTP {}).", response.status),
            Some(response.status),
        ));
    }
    Ok(body)
}

fn text_of(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(other.to_string()),
    }
}

#[derive(Clone, Default)]
pub struct StartDeviceFlowOptions {
    pub client_id: String,
    /// Default `github.com`.
    pub host: Option<String>,
    /// Default [`DEFAULT_GITHUB_SCOPES`].
    pub scopes: Option<Vec<String>>,
    /// Default [`reqwest_fetch`].
    pub fetch: Option<AccountsFetch>,
}

/// Start a device-flow sign-in.
pub async fn start_github_device_flow(
    options: StartDeviceFlowOptions,
) -> Result<GitHubDeviceCode, GitHubAuthError> {
    let host = options.host.unwrap_or_else(|| "github.com".into());
    let fetch = options.fetch.unwrap_or_else(reqwest_fetch);
    let scopes = options
        .scopes
        .unwrap_or_else(|| DEFAULT_GITHUB_SCOPES.iter().map(|s| s.to_string()).collect());
    let body = post_form(
        &fetch,
        format!("https://{host}/login/device/code"),
        &[("client_id", options.client_id), ("scope", scopes.join(" "))],
    )
    .await?;
    if body.get("error").is_some_and(Value::is_string) {
        // `device_flow_disabled` / `incorrect_client_credentials`: the OAuth App is not set up.
        let detail = text_of(body.get("error_description").filter(|v| !v.is_null()))
            .or_else(|| text_of(body.get("error")))
            .unwrap_or_default();
        return Err(GitHubAuthError::new(format!("GitHub refused the sign-in: {detail}"), None));
    }
    let str_field = |k: &str| body.get(k).and_then(Value::as_str).map(str::to_string);
    let (Some(device_code), Some(user_code), Some(verification_uri)) =
        (str_field("device_code"), str_field("user_code"), str_field("verification_uri"))
    else {
        return Err(GitHubAuthError::new("GitHub returned an invalid device code response.", None));
    };
    Ok(GitHubDeviceCode {
        device_code,
        user_code,
        verification_uri,
        expires_in: number_or(body.get("expires_in"), 900),
        interval: number_or(body.get("interval"), 5),
    })
}

#[derive(Clone, Default)]
pub struct PollDeviceFlowOptions {
    pub client_id: String,
    pub device_code: String,
    pub host: Option<String>,
    pub fetch: Option<AccountsFetch>,
}

/// Ask once whether the user approved the code. Callers wait `interval`
/// seconds between polls.
pub async fn poll_github_device_flow(options: PollDeviceFlowOptions) -> GitHubDevicePoll {
    let host = options.host.unwrap_or_else(|| "github.com".into());
    let fetch = options.fetch.unwrap_or_else(reqwest_fetch);
    let body = match post_form(
        &fetch,
        format!("https://{host}/login/oauth/access_token"),
        &[
            ("client_id", options.client_id),
            ("device_code", options.device_code),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code".into()),
        ],
    )
    .await
    {
        Ok(body) => body,
        Err(error) => return GitHubDevicePoll::Error { message: error.message },
    };
    if let Some(token) = body.get("access_token").and_then(Value::as_str).filter(|t| !t.is_empty())
    {
        let scopes = body
            .get("scope")
            .and_then(Value::as_str)
            .map(|s| s.split([' ', ',']).filter(|p| !p.is_empty()).map(str::to_string).collect())
            .unwrap_or_default();
        return GitHubDevicePoll::Approved { token: token.to_string(), scopes };
    }
    match body.get("error").and_then(Value::as_str) {
        Some("authorization_pending") => GitHubDevicePoll::Pending { interval: None },
        Some("slow_down") => GitHubDevicePoll::Pending {
            interval: Some(number_or(body.get("interval"), 0)).filter(|n| *n != 0),
        },
        Some("expired_token") => GitHubDevicePoll::Expired,
        Some("access_denied") => GitHubDevicePoll::Denied,
        _ => GitHubDevicePoll::Error {
            message: text_of(body.get("error_description").filter(|v| !v.is_null()))
                .or_else(|| text_of(body.get("error").filter(|v| !v.is_null())))
                .unwrap_or_else(|| "Unknown response".into()),
        },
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

    fn form(request: &FetchRequest) -> HashMap<String, String> {
        url::form_urlencoded::parse(request.body.as_deref().unwrap().as_bytes())
            .into_owned()
            .collect()
    }

    #[tokio::test]
    async fn starts_with_client_id_and_scopes() {
        let (fetch, calls) = fake(
            200,
            json!({ "device_code": "dc", "user_code": "ABCD-1234", "verification_uri": "https://github.com/login/device", "expires_in": 899, "interval": 5 }),
            &[],
        );
        let code = start_github_device_flow(StartDeviceFlowOptions {
            client_id: "cid".into(),
            fetch: Some(fetch),
            ..Default::default()
        })
        .await
        .unwrap();
        assert_eq!(
            code,
            GitHubDeviceCode {
                device_code: "dc".into(),
                user_code: "ABCD-1234".into(),
                verification_uri: "https://github.com/login/device".into(),
                expires_in: 899,
                interval: 5
            }
        );
        let calls = calls.lock();
        assert_eq!(calls[0].url, "https://github.com/login/device/code");
        assert_eq!(form(&calls[0])["client_id"], "cid");
        assert_eq!(form(&calls[0])["scope"], "repo read:org workflow");
    }

    #[tokio::test]
    async fn enterprise_host_and_disabled_flow() {
        let (fetch, calls) = fake(
            400,
            json!({ "error": "device_flow_disabled", "error_description": "Device Flow must be explicitly enabled" }),
            &[],
        );
        let error = start_github_device_flow(StartDeviceFlowOptions {
            client_id: "cid".into(),
            host: Some("ghe.test".into()),
            fetch: Some(fetch),
            ..Default::default()
        })
        .await
        .unwrap_err();
        assert!(error.message.contains("Device Flow must be explicitly enabled"));
        assert_eq!(calls.lock()[0].url, "https://ghe.test/login/device/code");
    }

    #[tokio::test]
    async fn poll_states() {
        let cases = [
            (
                json!({ "error": "authorization_pending" }),
                GitHubDevicePoll::Pending { interval: None },
            ),
            (
                json!({ "error": "slow_down", "interval": 10 }),
                GitHubDevicePoll::Pending { interval: Some(10) },
            ),
            (json!({ "error": "expired_token" }), GitHubDevicePoll::Expired),
            (json!({ "error": "access_denied" }), GitHubDevicePoll::Denied),
            (
                json!({ "access_token": "gho_x", "scope": "repo,read:org" }),
                GitHubDevicePoll::Approved {
                    token: "gho_x".into(),
                    scopes: vec!["repo".into(), "read:org".into()],
                },
            ),
            (
                json!({ "error": "weird", "error_description": "odd" }),
                GitHubDevicePoll::Error { message: "odd".into() },
            ),
        ];
        for (body, expected) in cases {
            let (fetch, calls) = fake(200, body.clone(), &[]);
            let got = poll_github_device_flow(PollDeviceFlowOptions {
                client_id: "cid".into(),
                device_code: "dc".into(),
                fetch: Some(fetch),
                ..Default::default()
            })
            .await;
            assert_eq!(got, expected, "{body}");
            assert_eq!(
                form(&calls.lock()[0])["grant_type"],
                "urn:ietf:params:oauth:grant-type:device_code"
            );
        }
    }

    #[tokio::test]
    async fn poll_network_failure_is_an_error_state() {
        let fetch: AccountsFetch = Arc::new(|_| Box::pin(async { Err("offline".to_string()) }));
        let got = poll_github_device_flow(PollDeviceFlowOptions {
            client_id: "cid".into(),
            device_code: "dc".into(),
            fetch: Some(fetch),
            ..Default::default()
        })
        .await;
        assert_eq!(got, GitHubDevicePoll::Error { message: "offline".into() });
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
