//! Whether a proxy for an agent's requests (`claude.baseUrl`,
//! `codex.baseUrl`) answers at its `/health` address: no credential, no
//! redirects followed, 5 s, the same texts as coc's `agents/proxy-check.ts`.

use std::sync::OnceLock;
use std::time::Duration;

/// Node's `AbortSignal.timeout(5_000)`.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

/// What is wrong with a proxy, for the user.
#[derive(Debug, PartialEq)]
pub enum Problem {
    /// Nothing answered.
    Unreachable(String),
    /// Something else answered.
    NotAProxy(String),
}

impl Problem {
    pub fn into_text(self) -> String {
        match self {
            Problem::Unreachable(text) | Problem::NotAProxy(text) => text,
        }
    }
}

/// Try the proxy at `base_url`, an address its setting allows.
pub async fn check(base_url: &str) -> Result<(), Problem> {
    let unreachable = || {
        Problem::Unreachable(format!(
            "Nothing answered at {base_url}. Check that the proxy is running."
        ))
    };
    let url = format!("{}/health", base_url.trim_end_matches('/'));
    let client = client().map_err(|_| unreachable())?;
    // The body is never read: Node cancels it, dropping the response does too.
    let response = client.get(url).send().await.map_err(|_| unreachable())?;
    let status = response.status();
    if !status.is_success() {
        return Err(Problem::NotAProxy(format!(
            "{base_url} answered with HTTP {}, so it may not be a proxy.",
            status.as_u16()
        )));
    }
    Ok(())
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
