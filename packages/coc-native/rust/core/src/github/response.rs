//! `@octokit/request`'s response handling: body decoding by content type,
//! `RequestError` status rules and messages. On top of that, every error gets
//! an [`ErrorKind`] and the rate-limit headers, which Octokit leaves to
//! plugins CoC never installed; message and status stay exactly Octokit's.

use super::request::PreparedRequest;
use crate::transcripts::json::Json;

/// A decoded response body, as `getResponseData` would return it.
#[derive(Clone, Debug, PartialEq)]
pub enum ResponseData {
    /// 204 / 205: Octokit's `data` is `""`.
    Empty,
    /// `application/json` or `application/scim+json` that parses; the raw text.
    Json(String),
    /// No content type, `text/*`, `charset=utf-8`, or JSON that did not parse.
    Text(String),
    /// Anything else: an `ArrayBuffer` in Octokit.
    Binary(Vec<u8>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct GitHubResponse {
    pub status: u16,
    /// The final URL, after redirects.
    pub url: String,
    /// Lowercase names; repeated headers joined with `", "` as `fetch` does.
    pub headers: Vec<(String, String)>,
    pub data: ResponseData,
}

impl GitHubResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }
}

/// Why a request failed. Additive to Octokit's `status` and `message`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorKind {
    /// 401: missing, expired or revoked token.
    Unauthorized,
    /// 403 that is not a rate limit: missing scope or SSO authorization.
    Forbidden,
    /// 404: missing, or invisible to this token.
    NotFound,
    /// 429, or 403 with `x-ratelimit-remaining: 0`, `retry-after`, or a
    /// rate-limit message (primary and secondary limits).
    RateLimited,
    /// 304, which Octokit throws as `Not modified`.
    NotModified,
    /// Any other status of 400 or more.
    Http,
    /// No response: DNS, connect, TLS, timeout. Octokit reports status 500.
    Network,
}

impl ErrorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorKind::Unauthorized => "unauthorized",
            ErrorKind::Forbidden => "forbidden",
            ErrorKind::NotFound => "not-found",
            ErrorKind::RateLimited => "rate-limited",
            ErrorKind::NotModified => "not-modified",
            ErrorKind::Http => "http",
            ErrorKind::Network => "network",
        }
    }
}

/// GitHub's rate-limit headers, when the response carried any.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RateLimit {
    pub limit: Option<u64>,
    pub remaining: Option<u64>,
    /// Epoch seconds when the window resets.
    pub reset: Option<u64>,
    pub used: Option<u64>,
    pub resource: Option<String>,
    /// `retry-after`, in seconds (secondary limits and 429s).
    pub retry_after_seconds: Option<u64>,
}

impl RateLimit {
    pub fn from_headers(headers: &[(String, String)]) -> Option<RateLimit> {
        let number = |name: &str| header(headers, name).and_then(|v| v.trim().parse::<u64>().ok());
        let limit = RateLimit {
            limit: number("x-ratelimit-limit"),
            remaining: number("x-ratelimit-remaining"),
            reset: number("x-ratelimit-reset"),
            used: number("x-ratelimit-used"),
            resource: header(headers, "x-ratelimit-resource").map(str::to_string),
            retry_after_seconds: number("retry-after"),
        };
        (limit != RateLimit::default()).then_some(limit)
    }

    /// Deadline in milliseconds since the epoch. A secondary limit's
    /// `retry-after` takes precedence over the primary window's reset.
    pub fn retry_at_ms(&self, now_ms: u64) -> Option<u64> {
        let deadline = self
            .retry_after_seconds
            .and_then(|seconds| seconds.checked_mul(1000)?.checked_add(now_ms))
            .or_else(|| self.reset.and_then(|seconds| seconds.checked_mul(1000)))?;
        Some(deadline.min(now_ms.saturating_add(65 * 60_000)))
    }
}

/// A safe, shared explanation for GitHub limits. Apps find the time by the
/// words before it and show it in the user's time zone (coc-shared's
/// `localLimitTimes`, and the same in the phone apps).
pub fn rate_limit_message(retry_at_ms: Option<u64>) -> String {
    let prefix = "GitHub's request limit for this account is used up";
    let rounded = retry_at_ms.and_then(|ms| ms.checked_add(59_999)).map(|ms| ms / 60_000 * 60_000);
    let time = rounded
        .and_then(|ms| i64::try_from(ms).ok())
        .and_then(|ms| jiff::Timestamp::from_millisecond(ms).ok());
    match time {
        Some(time) => format!("{prefix} until {}.", time.strftime("%Y-%m-%dT%H:%M:%SZ")),
        None => format!("{prefix}. Try again later."),
    }
}

/// Git only exposes stderr here, so no reset time is available.
pub fn git_rate_limit_message(url: &str, error: &str) -> Option<String> {
    let url = url.to_ascii_lowercase();
    let github = ["https://github.com/", "http://github.com/", "git@github.com:"]
        .iter()
        .any(|prefix| url.starts_with(prefix));
    let error = error.to_ascii_lowercase();
    (github
        && (error.contains("rate limit")
            || error.contains("too many requests")
            || error.contains("returned error: 429")))
    .then(|| rate_limit_message(None))
}

/// Octokit's `RequestError`, plus [`ErrorKind`] and [`RateLimit`].
#[derive(Clone, Debug, PartialEq)]
pub struct GitHubError {
    /// HTTP status; 500 for a network failure, as Octokit reports it.
    pub status: u16,
    pub message: String,
    pub kind: ErrorKind,
    /// The response, when one arrived.
    pub response: Option<Box<GitHubResponse>>,
    /// The request with its token redacted.
    pub request: Box<PreparedRequest>,
    pub rate_limit: Option<Box<RateLimit>>,
}

impl std::fmt::Display for GitHubError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for GitHubError {}

pub(crate) fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
}

/// `TextDecoder('utf-8').decode`: lossy, and a leading BOM is dropped.
fn decode_text(bytes: Vec<u8>) -> String {
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).map(<[u8]>::to_vec).unwrap_or(bytes);
    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    }
}

/// `type/subtype` lowercased and the `charset` parameter, from a
/// `content-type` header.
fn parse_content_type(value: &str) -> (String, Option<String>) {
    let mut parts = value.split(';');
    let mime = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    let charset = parts.find_map(|param| {
        let (name, value) = param.split_once('=')?;
        name.trim()
            .eq_ignore_ascii_case("charset")
            .then(|| value.trim().trim_matches('"').to_string())
    });
    (mime, charset)
}

/// `getResponseData`.
pub fn decode_body(content_type: Option<&str>, bytes: Vec<u8>) -> ResponseData {
    let Some(content_type) = content_type else {
        return ResponseData::Text(decode_text(bytes));
    };
    let (mime, charset) = parse_content_type(content_type);
    if mime == "application/json" || mime == "application/scim+json" {
        let text = decode_text(bytes);
        return if Json::parse(&text).is_some() {
            ResponseData::Json(text)
        } else {
            ResponseData::Text(text)
        };
    }
    if mime.starts_with("text/") || charset.is_some_and(|c| c.eq_ignore_ascii_case("utf-8")) {
        return ResponseData::Text(decode_text(bytes));
    }
    ResponseData::Binary(bytes)
}

/// `toErrorMessage(data)`.
pub fn error_message(data: &ResponseData) -> String {
    let value = match data {
        ResponseData::Empty => return String::new(),
        ResponseData::Text(text) => return text.clone(),
        ResponseData::Binary(_) => return "Unknown error".to_string(),
        ResponseData::Json(text) => Json::parse(text).unwrap_or(Json::Null),
    };
    match &value {
        Json::Str(text) => text.clone(),
        Json::Obj(_) if value.get("message").is_some() => {
            let message = super::request::js_to_string(value.get("message").expect("checked"));
            let suffix = match value.get("documentation_url") {
                Some(url) => format!(" - {}", super::request::js_to_string(url)),
                None => String::new(),
            };
            match value.get("errors") {
                Some(Json::Arr(errors)) => {
                    let errors: Vec<String> = errors.iter().map(Json::stringify).collect();
                    format!("{message}: {}{suffix}", errors.join(", "))
                }
                _ => format!("{message}{suffix}"),
            }
        }
        other => format!("Unknown error: {}", other.stringify()),
    }
}

/// The [`ErrorKind`] for a failed response.
pub fn classify_error(status: u16, headers: &[(String, String)], message: &str) -> ErrorKind {
    match status {
        304 => ErrorKind::NotModified,
        401 => ErrorKind::Unauthorized,
        404 => ErrorKind::NotFound,
        429 => ErrorKind::RateLimited,
        403 => {
            let exhausted = header(headers, "x-ratelimit-remaining").map(str::trim) == Some("0");
            let retry_after = header(headers, "retry-after").is_some();
            if exhausted || retry_after || message.to_ascii_lowercase().contains("rate limit") {
                ErrorKind::RateLimited
            } else {
                ErrorKind::Forbidden
            }
        }
        _ => ErrorKind::Http,
    }
}

/// `fetchWrapper` after the response arrived: 204/205 resolve empty, 304 and
/// every status of 400 or more throw, everything else resolves decoded.
pub fn finish(
    request: &PreparedRequest,
    status: u16,
    url: String,
    headers: Vec<(String, String)>,
    bytes: Vec<u8>,
) -> Result<GitHubResponse, GitHubError> {
    if status == 204 || status == 205 {
        return Ok(GitHubResponse { status, url, headers, data: ResponseData::Empty });
    }
    let data = decode_body(header(&headers, "content-type"), bytes);
    let response = GitHubResponse { status, url, headers, data };
    if request.method == "HEAD" {
        // Octokit uses `statusText` here; CoC sends no HEAD requests.
        if status < 400 {
            return Ok(GitHubResponse { data: ResponseData::Empty, ..response });
        }
    } else if status != 304 && status < 400 {
        return Ok(response);
    }
    let message =
        if status == 304 { "Not modified".to_string() } else { error_message(&response.data) };
    let kind = classify_error(status, &response.headers, &message);
    let rate_limit = RateLimit::from_headers(&response.headers).map(Box::new);
    Err(GitHubError {
        status,
        message,
        kind,
        response: Some(Box::new(response)),
        request: Box::new(request.redacted()),
        rate_limit,
    })
}

/// A request that got no response, as Octokit reports it: status 500 and the
/// innermost cause's message.
pub fn network_error(request: &PreparedRequest, message: String) -> GitHubError {
    GitHubError {
        status: 500,
        message,
        kind: ErrorKind::Network,
        response: None,
        request: Box::new(request.redacted()),
        rate_limit: None,
    }
}
