//! typed-rest-client's `RestClient.processResponse` and
//! `azure-devops-node-api`'s rate-limit extraction.
//!
//! - 404 resolves with a `null` result; callers turn that into "not found".
//! - A body that is not JSON (a 203 sign-in page, an HTML proxy error)
//!   resolves with a `null` result when the status is below 300.
//! - Above 299 the error message is the body's `message`, else the raw body,
//!   else `Failed request: (<status>)`, with `statusCode`, `result` and
//!   `responseHeaders` as typed-rest-client attaches them.
//!
//! On top of that every error carries an [`ErrorKind`].

use crate::transcripts::json::Json;

use super::request::truthy;
use crate::github::request::js_to_string;

/// Why a request failed. Additive to typed-rest-client's `statusCode` and
/// `message`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorKind {
    /// 401: missing, expired or revoked token (ADO's `TF400813`).
    Unauthorized,
    /// 403: the identity lacks permission.
    Forbidden,
    /// 429.
    RateLimited,
    /// Any other status above 299.
    Http,
    /// No response: DNS, connect, TLS, timeout, refused redirect.
    Network,
    /// The server answered but its location or resource-area data does not
    /// describe the requested API (`Failed to find api location ...`).
    Location,
}

impl ErrorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorKind::Unauthorized => "unauthorized",
            ErrorKind::Forbidden => "forbidden",
            ErrorKind::RateLimited => "rate-limited",
            ErrorKind::Http => "http",
            ErrorKind::Network => "network",
            ErrorKind::Location => "location",
        }
    }

    pub fn for_status(status: u16) -> ErrorKind {
        match status {
            401 => ErrorKind::Unauthorized,
            403 => ErrorKind::Forbidden,
            429 => ErrorKind::RateLimited,
            _ => ErrorKind::Http,
        }
    }
}

/// `extractRateLimitHeaders`: Azure DevOps throttling headers.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RateLimit {
    pub resource: Option<String>,
    /// `parseFloat(x-ratelimit-delay)`.
    pub delay: Option<f64>,
    pub limit: Option<f64>,
    pub remaining: Option<f64>,
    pub reset: Option<f64>,
    /// `parseInt(retry-after)`, seconds.
    pub retry_after: Option<f64>,
}

impl RateLimit {
    pub fn from_headers(headers: &[(String, String)]) -> Option<RateLimit> {
        let value = |name: &str| header(headers, name).filter(|v| !v.is_empty());
        let limit = RateLimit {
            resource: value("x-ratelimit-resource").map(str::to_string),
            delay: value("x-ratelimit-delay").map(parse_float),
            limit: value("x-ratelimit-limit").map(parse_int),
            remaining: value("x-ratelimit-remaining").map(parse_int),
            reset: value("x-ratelimit-reset").map(parse_int),
            retry_after: value("retry-after").map(parse_int),
        };
        (limit != RateLimit::default()).then_some(limit)
    }
}

/// `parseInt(value, 10)`.
pub fn parse_int(value: &str) -> f64 {
    let trimmed = value.trim_start();
    let (sign, digits) = match trimmed.as_bytes().first() {
        Some(b'-') => (-1.0, &trimmed[1..]),
        Some(b'+') => (1.0, &trimmed[1..]),
        _ => (1.0, trimmed),
    };
    let count = digits.bytes().take_while(u8::is_ascii_digit).count();
    if count == 0 {
        return f64::NAN;
    }
    sign * digits[..count].parse::<f64>().unwrap_or(f64::NAN)
}

/// `parseFloat(value)` for decimal text.
pub fn parse_float(value: &str) -> f64 {
    let trimmed = value.trim_start();
    let bytes = trimmed.as_bytes();
    let mut end = 0;
    if matches!(bytes.first(), Some(b'-' | b'+')) {
        end = 1;
    }
    let int_digits = bytes[end..].iter().take_while(|b| b.is_ascii_digit()).count();
    end += int_digits;
    let mut frac_digits = 0;
    if bytes.get(end) == Some(&b'.') {
        frac_digits = bytes[end + 1..].iter().take_while(|b| b.is_ascii_digit()).count();
        if frac_digits > 0 || int_digits > 0 {
            end += 1 + frac_digits;
        }
    }
    if int_digits == 0 && frac_digits == 0 {
        return f64::NAN;
    }
    if matches!(bytes.get(end), Some(b'e' | b'E')) {
        let mut exp_end = end + 1;
        if matches!(bytes.get(exp_end), Some(b'-' | b'+')) {
            exp_end += 1;
        }
        let exp_digits =
            bytes[exp_end.min(bytes.len())..].iter().take_while(|b| b.is_ascii_digit()).count();
        if exp_digits > 0 {
            end = exp_end + exp_digits;
        }
    }
    trimmed[..end].parse::<f64>().unwrap_or(f64::NAN)
}

pub(crate) fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
}

/// A successful call.
#[derive(Clone, Debug, PartialEq)]
pub enum AdoResponse {
    /// typed-rest-client's `{ statusCode, result }`. `result` is `None` for
    /// 404, an empty body, or a body that is not JSON.
    Rest { status: u16, result: Option<Json>, rate_limit: Option<RateLimit> },
    /// The raw response of a stream call, whatever its status.
    Raw { status: u16, headers: Vec<(String, String)>, body: Vec<u8> },
}

/// typed-rest-client's rejection: an `Error` with `statusCode`, `result` and
/// `responseHeaders`, plus [`ErrorKind`] and the rate-limit headers.
#[derive(Clone, Debug, PartialEq)]
pub struct AdoError {
    pub message: String,
    pub kind: ErrorKind,
    /// `None` when no HTTP status applies (network, location lookup).
    pub status: Option<u16>,
    pub result: Option<Box<Json>>,
    /// Lowercase names; `Some(empty)` where typed-rest-client attaches `{}`.
    pub response_headers: Option<Vec<(String, String)>>,
    pub rate_limit: Option<Box<RateLimit>>,
}

impl AdoError {
    pub fn network(message: String) -> AdoError {
        AdoError {
            message,
            kind: ErrorKind::Network,
            status: None,
            result: None,
            response_headers: None,
            rate_limit: None,
        }
    }

    pub fn location(message: String) -> AdoError {
        AdoError { kind: ErrorKind::Location, ..AdoError::network(message) }
    }
}

impl std::fmt::Display for AdoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AdoError {}

/// `Buffer.toString('utf8')`: lossy, a BOM kept (so `JSON.parse` rejects it).
fn decode_utf8(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// `RestClient.processResponse`, then `AdoRestClient`'s rate-limit capture.
pub fn process_rest(
    status: u16,
    headers: Vec<(String, String)>,
    body: &[u8],
) -> Result<AdoResponse, AdoError> {
    let rate_limit = RateLimit::from_headers(&headers);
    if status == 404 {
        return Ok(AdoResponse::Rest { status, result: None, rate_limit: None });
    }
    let contents = decode_utf8(body);
    let parsed = if contents.is_empty() { None } else { Json::parse(&contents) };
    // `response.headers` is assigned after a successful parse (or with no
    // body); a parse failure leaves the initial `{}`.
    let headers_kept = contents.is_empty() || parsed.is_some();
    if status > 299 {
        let message = match parsed.as_ref().and_then(|obj| obj.get("message")) {
            Some(message) if truthy(Some(message)) => js_to_string(message),
            _ if !contents.is_empty() => contents,
            _ => format!("Failed request: ({status})"),
        };
        let result = parsed.filter(|value| truthy(Some(value))).map(Box::new);
        return Err(AdoError {
            message,
            kind: ErrorKind::for_status(status),
            status: Some(status),
            result,
            response_headers: Some(if headers_kept { headers } else { Vec::new() }),
            rate_limit: rate_limit.map(Box::new),
        });
    }
    // Attached only to an object (or array) result.
    let rate_limit =
        rate_limit.filter(|_| matches!(parsed, Some(Json::Obj(_)) | Some(Json::Arr(_))));
    Ok(AdoResponse::Rest { status, result: parsed, rate_limit })
}
