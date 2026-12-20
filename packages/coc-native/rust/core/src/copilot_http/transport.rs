//! The endpoint policy, the Copilot CLI header profile, and one bounded JSON
//! request.

use coc_base::CancellationToken;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;

use super::error::{safe_request_id, Code, DirectError};

/// The CLI's user-initiated profile, as verified against the service.
pub const COPILOT_HTTP_PROFILE: [(&str, &str); 9] = [
    ("Accept", "application/json"),
    ("Content-Type", "application/json"),
    ("Copilot-Integration-Id", "copilot-developer-cli"),
    ("Editor-Version", "copilot/1.0.78"),
    ("User-Agent", "copilot/1.0.78"),
    ("Openai-Intent", "conversation-agent"),
    ("X-GitHub-Api-Version", "2026-07-01"),
    ("X-Initiator", "user"),
    ("X-Interaction-Type", "conversation-user"),
];
pub const MAX_DIRECT_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
pub const DEFAULT_ENDPOINT: &str = "https://api.githubcopilot.com";

/// `allowedCopilotEndpoint`: HTTPS on a Copilot API host, nothing else in the URL.
pub fn allowed_endpoint(url: &url::Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path() == "/"
        && matches!(
            url.host_str(),
            Some("api.githubcopilot.com" | "api.enterprise.githubcopilot.com")
        )
}

/// The endpoint's origin (`new URL(endpoint).origin`), when it is allowed.
/// `trusted` is an embedder's own policy that already approved it.
pub fn endpoint_origin(endpoint: Option<&str>, trusted: bool) -> Result<String, DirectError> {
    let url = url::Url::parse(endpoint.unwrap_or(DEFAULT_ENDPOINT))
        .map_err(|_| DirectError::new(Code::UnsupportedHost, "Invalid Copilot HTTP endpoint."))?;
    if !trusted && !allowed_endpoint(&url) {
        return Err(DirectError::new(Code::UnsupportedHost, "Unsupported Copilot HTTP endpoint."));
    }
    Ok(url.origin().ascii_serialization())
}

/// Why a request produced no JSON: a [`DirectError`], or the caller's cancel.
#[derive(Debug, PartialEq)]
pub enum Failure {
    Error(DirectError),
    Cancelled,
}

impl From<DirectError> for Failure {
    fn from(error: DirectError) -> Self {
        Failure::Error(error)
    }
}

pub struct JsonResponse {
    pub data: Value,
    pub request_id: Option<String>,
}

fn headers(token: &str) -> Result<HeaderMap, DirectError> {
    let mut map = HeaderMap::new();
    for (name, value) in COPILOT_HTTP_PROFILE {
        let name =
            HeaderName::from_bytes(name.to_ascii_lowercase().as_bytes()).expect("header name");
        map.insert(name, HeaderValue::from_static(value));
    }
    let mut auth =
        HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| DirectError::upstream())?;
    auth.set_sensitive(true);
    map.insert(reqwest::header::AUTHORIZATION, auth);
    let id = uuid::Uuid::new_v4().to_string();
    map.insert(
        HeaderName::from_static("x-interaction-id"),
        HeaderValue::from_str(&id).expect("uuid"),
    );
    Ok(map)
}

/// `fetch` joins repeated headers with `, `.
fn header(response: &reqwest::Response, name: &str) -> Option<String> {
    let values: Vec<&str> =
        response.headers().get_all(name).iter().filter_map(|v| v.to_str().ok()).collect();
    (!values.is_empty()).then(|| values.join(", "))
}

async fn or_cancel<T>(
    cancel: &CancellationToken,
    work: impl std::future::Future<Output = T>,
) -> Result<T, Failure> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(Failure::Cancelled),
        value = work => Ok(value),
    }
}

fn status_error(status: u16, data: Option<&Value>, retry_after: Option<&str>) -> DirectError {
    let upstream =
        data.and_then(|d| d.get("error")).and_then(|e| e.get("code")).and_then(Value::as_str);
    let code = if status == 401 {
        Code::AuthFailed
    } else if matches!(upstream, Some("unsupported_api_for_model" | "model_not_found")) {
        Code::UnsupportedModel
    } else if status == 403 || upstream == Some("model_policy_denied") {
        Code::PolicyDenied
    } else if status == 429 || matches!(upstream, Some("quota_exceeded" | "rate_limit_exceeded")) {
        Code::RateLimited
    } else {
        Code::UpstreamFailed
    };
    let guidance = match retry_after {
        Some(r)
            if code == Code::RateLimited
                && (1..=8).contains(&r.len())
                && r.bytes().all(|b| b.is_ascii_digit()) =>
        {
            format!(" Retry after {r} seconds.")
        }
        _ => String::new(),
    };
    DirectError::new(code, format!("Copilot HTTP request failed ({status}).{guidance}"))
}

/// `requestJson`: GET (no body) or POST one JSON body with the CLI profile;
/// no redirects, at most [`MAX_DIRECT_RESPONSE_BYTES`] of body, and the HTTP
/// status decides the error even when the error JSON is malformed.
pub async fn request_json(
    http: &reqwest::Client,
    url: &str,
    token: &str,
    body: Option<String>,
    cancel: &CancellationToken,
) -> Result<JsonResponse, Failure> {
    if cancel.is_cancelled() {
        return Err(Failure::Cancelled);
    }
    let headers = headers(token)?;
    let request = match body {
        None => http.get(url),
        Some(body) => http.post(url).body(body),
    }
    .headers(headers);
    let mut response =
        or_cancel(cancel, request.send()).await?.map_err(|_| DirectError::upstream())?;
    let status = response.status().as_u16();
    // `redirect: 'error'` rejects every redirect status before any body.
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
        return Err(DirectError::upstream().into());
    }
    let request_id = safe_request_id(
        header(&response, "x-github-request-id")
            .or_else(|| header(&response, "x-request-id"))
            .as_deref(),
    );
    let with_id = |mut error: DirectError| {
        error.request_id = request_id.clone();
        Failure::Error(error)
    };
    if matches!(status, 101 | 103 | 204 | 205 | 304) {
        return Err(with_id(DirectError::invalid("Copilot returned no response body.")));
    }
    let mut bytes = Vec::new();
    loop {
        let chunk =
            or_cancel(cancel, response.chunk()).await?.map_err(|_| DirectError::upstream())?;
        let Some(chunk) = chunk else { break };
        if bytes.len() + chunk.len() > MAX_DIRECT_RESPONSE_BYTES {
            return Err(with_id(DirectError::invalid(
                "Copilot response exceeds the buffer limit.",
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    let text = String::from_utf8_lossy(&bytes);
    let data: Option<Value> = serde_json::from_str(&replace_lone_surrogates(&text)).ok();
    if !(200..300).contains(&status) {
        let retry = header(&response, "retry-after");
        return Err(with_id(status_error(status, data.as_ref(), retry.as_deref())));
    }
    match data {
        Some(data) => Ok(JsonResponse { data, request_id }),
        None => Err(with_id(DirectError::invalid("Copilot returned invalid JSON."))),
    }
}

/// `JSON.parse` accepts `\\uD800`-style escapes of unpaired surrogates and
/// `serde_json` does not. Turn each unpaired one into `\\uFFFD` (what it
/// becomes once the text is written as UTF-8 anyway) so both accept the same
/// documents.
pub(crate) fn replace_lone_surrogates(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains("\\u") {
        return std::borrow::Cow::Borrowed(text);
    }
    fn unit_at(bytes: &[u8], i: usize) -> Option<u16> {
        // `\\uXXXX` starting at `i`.
        if bytes.get(i) != Some(&b'\\') || bytes.get(i + 1) != Some(&b'u') {
            return None;
        }
        let hex = std::str::from_utf8(bytes.get(i + 2..i + 6)?).ok()?;
        u16::from_str_radix(hex, 16).ok()
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let (mut i, mut in_string) = (0, false);
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                in_string = !in_string;
                i += 1;
            }
            b'\\' if in_string => match unit_at(bytes, i) {
                Some(0xD800..=0xDBFF) if matches!(unit_at(bytes, i + 6), Some(0xDC00..=0xDFFF)) => {
                    i += 12;
                }
                Some(0xD800..=0xDFFF) => {
                    out.push_str(&text[copied..i]);
                    out.push_str("\\ufffd");
                    i += 6;
                    copied = i;
                }
                // Any other escape is two characters (`\\u` ones are skipped whole).
                Some(_) => i += 6,
                None => i += 2,
            },
            _ => i += 1,
        }
    }
    if copied == 0 {
        return std::borrow::Cow::Borrowed(text);
    }
    out.push_str(&text[copied..]);
    std::borrow::Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn endpoint_policy() {
        assert_eq!(endpoint_origin(None, false).unwrap(), "https://api.githubcopilot.com");
        assert_eq!(
            endpoint_origin(Some("https://api.enterprise.githubcopilot.com/"), false).unwrap(),
            "https://api.enterprise.githubcopilot.com"
        );
        for bad in [
            "http://api.githubcopilot.com",
            "https://api.githubcopilot.com:8443",
            "https://u:p@api.githubcopilot.com",
            "https://api.githubcopilot.com/v1",
            "https://api.githubcopilot.com/?a=1",
            "https://api.githubcopilot.com/#x",
            "https://example.com",
        ] {
            assert_eq!(
                endpoint_origin(Some(bad), false).unwrap_err().message,
                "Unsupported Copilot HTTP endpoint.",
                "{bad}"
            );
        }
        assert_eq!(
            endpoint_origin(Some("not a url"), false).unwrap_err().message,
            "Invalid Copilot HTTP endpoint."
        );
        assert_eq!(
            endpoint_origin(Some("http://127.0.0.1:9"), true).unwrap(),
            "http://127.0.0.1:9"
        );
    }

    #[test]
    fn lone_surrogates_become_replacement_characters() {
        let fix = |s: &str| replace_lone_surrogates(s).into_owned();
        assert_eq!(fix(r#"{"a":"x\ud800y"}"#), r#"{"a":"x\ufffdy"}"#);
        assert_eq!(fix(r#"{"a":"\udc00"}"#), r#"{"a":"\ufffd"}"#);
        assert_eq!(fix(r#"{"a":"\ud83d\ude00\ud800"}"#), r#"{"a":"\ud83d\ude00\ufffd"}"#);
        // An escaped backslash before `u` is not an escape.
        assert_eq!(fix(r#"{"a":"\\ud800"}"#), r#"{"a":"\\ud800"}"#);
        // Keys too, and nothing outside strings.
        assert_eq!(fix(r#"{"\ud800":1}"#), r#"{"\ufffd":1}"#);
        assert_eq!(fix(r#"{"a":"plain é"}"#), r#"{"a":"plain é"}"#);
        let parsed: Value = serde_json::from_str(&fix(r#"{"a":"x\ud800"}"#)).unwrap();
        assert_eq!(parsed["a"], "x\u{fffd}");
    }

    #[test]
    fn status_categories() {
        let code = |status, data: Value, retry| status_error(status, Some(&data), retry);
        assert_eq!(code(401, json!({}), None).code, Code::AuthFailed);
        assert_eq!(
            code(400, json!({"error": {"code": "model_not_found"}}), None).code,
            Code::UnsupportedModel
        );
        assert_eq!(
            code(400, json!({"error": {"code": "unsupported_api_for_model"}}), None).code,
            Code::UnsupportedModel
        );
        assert_eq!(code(403, json!({}), None).code, Code::PolicyDenied);
        assert_eq!(
            code(400, json!({"error": {"code": "model_policy_denied"}}), None).code,
            Code::PolicyDenied
        );
        assert_eq!(
            code(429, json!({}), Some("12")).message,
            "Copilot HTTP request failed (429). Retry after 12 seconds."
        );
        assert_eq!(
            code(400, json!({"error": {"code": "quota_exceeded"}}), None).code,
            Code::RateLimited
        );
        assert_eq!(
            code(400, json!({"error": {"code": "rate_limit_exceeded"}}), Some("x")).message,
            "Copilot HTTP request failed (400)."
        );
        assert_eq!(
            code(429, json!({}), Some("123456789")).message,
            "Copilot HTTP request failed (429)."
        );
        assert_eq!(code(500, json!("bad"), None).code, Code::UpstreamFailed);
        assert_eq!(
            status_error(503, None, Some("5")).message,
            "Copilot HTTP request failed (503)."
        );
        // A 401 wins over any upstream code.
        assert_eq!(
            code(401, json!({"error": {"code": "model_not_found"}}), None).code,
            Code::AuthFailed
        );
    }
}
