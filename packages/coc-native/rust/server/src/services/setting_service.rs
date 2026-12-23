//! `coc.v1.SettingService` methods answered by this front.
//!
//! `CheckClaudeProxy` reads and writes no store and needs nothing only the
//! Node server knows, so it is answered the same from either process. The
//! account methods are in `accounts.rs`, served while this front owns the
//! `accounts` store.
//! Every other method reads or writes the config file or preferences, still
//! Node's, and stays proxied. The Node implementation of `CheckClaudeProxy` is
//! `checkClaudeProxy` in coc's `server/rpc/setting-service.ts`; both take the
//! `claude.baseUrl` rule from `coc_base::claude_proxy`.

use std::sync::OnceLock;
use std::time::Duration;

use coc_api::v1::{CheckClaudeProxyRequest, CheckClaudeProxyResponse};
use coc_base::claude_proxy::{is_valid_base_url, INVALID_BASE_URL};

use crate::accounts::{self, Providers};

use super::{Code, ConnectError, Registry, ServiceContext};

pub const SERVICE: &str = "SettingService";
pub const CHECK_CLAUDE_PROXY: &str = "coc.v1.SettingService/CheckClaudeProxy";

/// Node's `AbortSignal.timeout(5_000)` on the `/health` fetch.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    if let Some(store) = &context.stores.accounts {
        accounts::register(registry, &context.node, store, Providers::default());
    }
    registry.register_unary(CHECK_CLAUDE_PROXY, |req: CheckClaudeProxyRequest| async move {
        Ok(check_claude_proxy(&req.base_url).await?)
    });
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
