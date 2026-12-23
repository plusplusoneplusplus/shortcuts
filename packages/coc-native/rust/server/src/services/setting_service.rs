//! `coc.v1.SettingService` methods answered by this front.
//!
//! Only `CheckClaudeProxy`: it reads and writes no store and needs nothing
//! only the Node server knows, so it is answered the same from either
//! process. Every other `SettingService` method reads or writes the config
//! file, preferences or accounts, all still Node's, and stays proxied.
//! The Node implementation is `checkClaudeProxy` in coc's
//! `server/rpc/setting-service.ts`.

use std::sync::OnceLock;
use std::time::Duration;

use coc_api::v1::{CheckClaudeProxyRequest, CheckClaudeProxyResponse};
use coc_base::claude_proxy::{is_valid_base_url, INVALID_BASE_URL};
use serde_json::{Map, Value};

use super::{json_field, Code, ConnectError, JsonCodec, Registry};

pub const SERVICE: &str = "SettingService";
pub const CHECK_CLAUDE_PROXY: &str = "coc.v1.SettingService/CheckClaudeProxy";

/// Node's `AbortSignal.timeout(5_000)` on the `/health` fetch.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

pub fn register(registry: &mut Registry) {
    registry.register_unary(
        CHECK_CLAUDE_PROXY,
        JsonCodec { decode: decode_check_request, encode: |_: &CheckClaudeProxyResponse| empty() },
        |req: CheckClaudeProxyRequest| async move { check_claude_proxy(&req.base_url).await },
    );
}

fn empty() -> Value {
    Value::Object(Map::new())
}

/// `{"baseUrl": "..."}` (or `base_url`; `null` or absent is empty). Anything
/// connect-es would refuse with its own words goes to Node.
fn decode_check_request(body: &Value) -> Option<CheckClaudeProxyRequest> {
    let base_url = match json_field(body, "baseUrl", "base_url")? {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        _ => return None,
    };
    Some(CheckClaudeProxyRequest { base_url })
}

/// Try the proxy's `/health` address: no credential, no redirects followed,
/// 5 s, the same texts and codes as Node.
pub async fn check_claude_proxy(base_url: &str) -> Result<CheckClaudeProxyResponse, ConnectError> {
    if base_url.is_empty() {
        return Err(ConnectError::new(Code::InvalidArgument, "Enter the proxy address first."));
    }
    if !is_valid_base_url(base_url) {
        return Err(ConnectError::new(Code::InvalidArgument, INVALID_BASE_URL));
    }
    let url = format!("{}/health", base_url.trim_end_matches('/'));
    let unreachable = || {
        ConnectError::new(
            Code::Unavailable,
            format!("Nothing answered at {base_url}. Check that the proxy is running."),
        )
    };
    let client = client().map_err(|_| unreachable())?;
    // The body is never read: Node cancels it, dropping the response does too.
    let response = client.get(url).send().await.map_err(|_| unreachable())?;
    let status = response.status();
    if !status.is_success() {
        return Err(ConnectError::new(
            Code::FailedPrecondition,
            format!(
                "{base_url} answered with HTTP {}, so it may not be a Claude proxy.",
                status.as_u16()
            ),
        ));
    }
    Ok(CheckClaudeProxyResponse {})
}

/// One client for every check. Like Node's `fetch`: no proxy from the
/// environment, redirects answered as they are (`redirect: 'manual'`).
fn client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(HEALTH_TIMEOUT)
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(text: &str) -> Option<CheckClaudeProxyRequest> {
        decode_check_request(&serde_json::from_str(text).unwrap())
    }

    #[test]
    fn decodes_like_connect_es() {
        assert_eq!(decode(r#"{"baseUrl":"https://h"}"#).unwrap().base_url, "https://h");
        assert_eq!(decode(r#"{"base_url":"https://h","x":[1]}"#).unwrap().base_url, "https://h");
        assert_eq!(decode(r#"{"baseUrl":null}"#).unwrap().base_url, "");
        assert_eq!(decode("{}").unwrap().base_url, "");
        assert!(decode(r#"{"baseUrl":5}"#).is_none());
        assert!(decode("[]").is_none());
    }

    #[tokio::test]
    async fn refuses_before_any_request() {
        let error = check_claude_proxy("").await.unwrap_err();
        assert_eq!(
            error,
            ConnectError::new(Code::InvalidArgument, "Enter the proxy address first.")
        );
        let error = check_claude_proxy("http://example.com").await.unwrap_err();
        assert_eq!(error, ConnectError::new(Code::InvalidArgument, INVALID_BASE_URL));
    }
}
