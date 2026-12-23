//! `coc.v1.SettingService` methods answered by this front.
//!
//! `CheckClaudeProxy` reads and writes no store and needs nothing only the
//! Node server knows, so it is answered the same from either process. The
//! account methods are in `accounts.rs`, served while this front owns the
//! `accounts` store.
//! `GetSettings` and `UpdateSettings` take each key to where it is kept:
//! `settings.rs` for the config and preference files, `setting_keys.rs` for the
//! rest. `UpdateSettings` stays Node's until this front owns the `settings`
//! store. The Node implementations are in coc's `server/rpc/setting-service.ts`
//! and `setting-keys.ts`; both take the `claude.baseUrl` rule from
//! `coc_base::claude_proxy`.

use std::sync::OnceLock;
use std::time::Duration;

use coc_api::v1::{
    CheckClaudeProxyRequest, CheckClaudeProxyResponse, GetSettingsRequest, GetSettingsResponse,
    UpdateSettingsRequest, UpdateSettingsResponse,
};
use coc_base::claude_proxy::{is_valid_base_url, INVALID_BASE_URL};

use crate::accounts::{self, Providers};
use crate::live_config::LiveConfig;

use super::setting_keys::SettingKeys;
use super::settings::{self, invalid, js_of, Context};
use super::{failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::rpc::Upstream;

pub const SERVICE: &str = "SettingService";
pub const CHECK_CLAUDE_PROXY: &str = "coc.v1.SettingService/CheckClaudeProxy";
pub const GET_SETTINGS: &str = "coc.v1.SettingService/GetSettings";
const UPDATE_SETTINGS: &str = "coc.v1.SettingService/UpdateSettings";

/// Node's `AbortSignal.timeout(5_000)` on the `/health` fetch.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let accounts = context.stores.accounts.as_ref();
    let accounts = accounts
        .map(|store| accounts::register(registry, &context.node, store, Providers::default()));
    let live = context.stores.settings.clone();
    let service = Settings { node: context.node.clone(), live, keys: SettingKeys::new(accounts) };
    let reader = service.clone();
    registry.register_unary(GET_SETTINGS, move |request| {
        let service = reader.clone();
        async move { service.get(request).await }
    });
    if context.stores.settings.is_some() {
        registry.register_unary(UPDATE_SETTINGS, move |request| {
            let service = service.clone();
            // Its own task: a client that goes away must not leave a saved
            // change that Node never hears of.
            let work = tokio::spawn(async move { service.update(request).await });
            async move { work.await.unwrap_or_else(|e| Err(failed("saving the settings", e))) }
        });
    }
    registry.register_unary(CHECK_CLAUDE_PROXY, |req: CheckClaudeProxyRequest| async move {
        Ok(check_claude_proxy(&req.base_url).await?)
    });
}

#[derive(Clone)]
struct Settings {
    node: Upstream,
    live: Option<LiveConfig>,
    keys: SettingKeys,
}

impl Settings {
    async fn get(&self, req: GetSettingsRequest) -> Result<GetSettingsResponse, Answer> {
        let scope = req.scope.as_ref();
        let context = self.context(scope, req.keys.iter()).await?;
        let (typed, keys): (Vec<String>, Vec<String>) =
            req.keys.into_iter().partition(|key| SettingKeys::has(scope, key));
        let mut answer = settings::read(&context, scope, &keys, !typed.is_empty())?;
        answer.values.extend(self.keys.read(&context, scope, &typed).await?);
        Ok(answer)
    }

    async fn update(&self, req: UpdateSettingsRequest) -> Result<UpdateSettingsResponse, Answer> {
        if req.values.is_empty() && req.remove_keys.is_empty() {
            return Err(invalid("no settings given"));
        }
        let scope = req.scope.as_ref();
        let context = self.context(scope, req.values.keys().chain(&req.remove_keys)).await?;
        let mut written: Vec<_> =
            req.values.iter().map(|(key, value)| (key.clone(), js_of(value))).collect();
        written.sort_by(|a, b| a.0.cmp(&b.0));
        let (typed, written): (Vec<_>, Vec<_>) =
            written.into_iter().partition(|(key, _)| SettingKeys::has(scope, key));
        let (cleared, removed): (Vec<_>, Vec<_>) =
            req.remove_keys.into_iter().partition(|key| SettingKeys::has(scope, key));
        if typed.is_empty() && cleared.is_empty() {
            return settings::update(&self.node, &context, scope, written, removed).await;
        }
        let set = typed.into_iter().map(|(key, value)| (key, Some(value)));
        let changes: Vec<_> = set.chain(cleared.into_iter().map(|key| (key, None))).collect();
        self.keys.write(&context, scope, &changes).await?;
        let mut answer = if written.is_empty() && removed.is_empty() {
            settings::unchanged(settings::read(&context, scope, &[], false)?)
        } else {
            settings::update(&self.node, &context, scope, written, removed).await?
        };
        let keys: Vec<String> = changes.into_iter().map(|(key, _)| key).collect();
        answer.values.extend(self.keys.read(&context, scope, &keys).await?);
        Ok(answer)
    }

    /// What Node knows, with the folder of the repo named when a key needs it.
    async fn context<'a>(
        &self,
        scope: Option<&coc_api::v1::SettingScope>,
        mut keys: impl Iterator<Item = &'a String>,
    ) -> Result<Context, Answer> {
        let needs_repo =
            keys.any(|key| settings::is_task_key(key) || SettingKeys::is_instructions(key));
        let id = scope.filter(|_| needs_repo).map_or("", |scope| scope.id.as_str());
        Ok(Context::ask(&self.node, id).await?.with_live(self.live.clone()))
    }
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
