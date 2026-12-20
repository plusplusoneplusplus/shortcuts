//! N-API bindings for MCP server OAuth token storage.
//!
//! Synchronous, like the dangerous-command guard: the TypeScript store
//! interface (`McpOAuthTokenStore`) is synchronous and its callers render
//! status inline, and each call reads one or two small files. The secret
//! lookup a store makes goes through an optional JavaScript reader (tests and
//! hosts inject one), else the native OS reader; either way the store's
//! 10-second cache sits in front of it.

use std::path::PathBuf;

use coc_native_core::mcp_oauth::{
    self as core, AuthInfo, ClaudeStore, ClaudeStoreOptions, CodexStore, CodexStoreOptions,
};
use napi::bindgen_prelude::{Env, FnArgs, FunctionRef, PromiseRaw, Result, Status};
use napi_derive::napi;

/// `(service, account) => string | undefined`.
type SecretReader = FunctionRef<FnArgs<(String, String)>, Option<String>>;

/// `McpServerAuthInfo`.
#[napi(object)]
pub struct McpOAuthAuthInfo {
    /// `authenticated`, `expired`, `not-required` or `unknown`.
    pub status: String,
    /// Wall-clock seconds at which the access token expires, when known.
    pub expires_at: Option<f64>,
    /// Whether a refresh token is stored alongside the access token.
    pub has_refresh_token: Option<bool>,
}

impl From<AuthInfo> for McpOAuthAuthInfo {
    fn from(info: AuthInfo) -> Self {
        McpOAuthAuthInfo {
            status: info.status.as_str().to_owned(),
            expires_at: info.expires_at,
            has_refresh_token: info.has_refresh_token,
        }
    }
}

/// Status plus the access token when it is still valid.
#[napi(object)]
pub struct McpOAuthCachedAuth {
    pub info: McpOAuthAuthInfo,
    pub access_token: Option<String>,
}

/// One configured header, in `Object.entries` order.
#[napi(object)]
pub struct McpServerHeader {
    pub name: String,
    pub value: String,
}

fn header_pairs(headers: Option<Vec<McpServerHeader>>) -> Vec<(String, String)> {
    headers.unwrap_or_default().into_iter().map(|h| (h.name, h.value)).collect()
}

/// The injected reader, or the OS one. A reader that throws makes the store
/// call throw the same exception; a non-string answer reads as no secret.
fn reader<'a>(
    env: &'a Env,
    injected: Option<&'a SecretReader>,
) -> impl FnMut(&str, &str) -> Result<Option<String>> + 'a {
    move |service, account| match injected {
        None => Ok(core::read_os_secret(service, account)),
        Some(function) => {
            match function.borrow_back(env)?.call((service.to_owned(), account.to_owned()).into()) {
                Ok(value) => Ok(value),
                // A thrown exception arrives as `GenericFailure` carrying the
                // thrown value; only a non-string answer is `StringExpected`.
                Err(error) if error.status == Status::StringExpected => Ok(None),
                Err(error) => Err(error),
            }
        }
    }
}

fn io_error(error: std::io::Error) -> napi::Error {
    napi::Error::new(Status::GenericFailure, error.to_string())
}

/// One generic password from the OS credential store, or `null`: the macOS
/// Keychain through `/usr/bin/security`, the Linux Secret Service by
/// `service` and `username` attributes, nothing elsewhere. Never throws.
#[napi]
pub fn read_os_secret(service: String, account: String) -> Option<String> {
    core::read_os_secret(&service, &account)
}

/// `security -w` prints binary-safe values as bare hex; decode hex that
/// decodes to a JSON object, return anything else as is.
#[napi]
pub fn decode_keychain_value(value: String) -> String {
    core::decode_keychain_value(&value)
}

/// `<name>|<first 16 hex of sha256(JSON {type, url, headers})>`, the entry
/// key Claude Code and Codex share.
#[napi]
pub fn mcp_server_store_key(
    name: String,
    kind: String,
    url: String,
    headers: Option<Vec<McpServerHeader>>,
) -> String {
    core::mcp_server_store_key(&name, &kind, &url, &header_pairs(headers))
}

/// Resolved Claude Code store inputs; path joining and environment defaults
/// stay in Node.
#[napi(object)]
pub struct ClaudeMcpOAuthStoreOptions {
    /// `<configDir>/.credentials.json`.
    pub file: String,
    /// The configured config dir, which suffixes the Keychain service.
    pub custom_config_dir: Option<String>,
    /// `process.platform`; the Keychain is read only on `darwin`.
    pub platform: String,
    /// Explicit Keychain account, used as given.
    pub username: Option<String>,
    /// `$USER`, else the OS user; used when it is a plain name.
    pub default_username: Option<String>,
}

/// Claude Code's MCP OAuth tokens: the `mcpOAuth` map of its credentials
/// Keychain item (macOS) and `.credentials.json`.
#[napi]
pub struct ClaudeMcpOAuthStore {
    inner: ClaudeStore,
    read_secret: Option<SecretReader>,
}

#[napi]
impl ClaudeMcpOAuthStore {
    #[napi(constructor)]
    pub fn new(
        options: ClaudeMcpOAuthStoreOptions,
        #[napi(ts_arg_type = "(service: string, account: string) => string | undefined | null")]
        read_secret: Option<SecretReader>,
    ) -> Self {
        ClaudeMcpOAuthStore {
            inner: ClaudeStore::new(ClaudeStoreOptions {
                file: PathBuf::from(options.file),
                custom_config_dir: options.custom_config_dir,
                platform: options.platform,
                username: options.username,
                default_username: options.default_username,
            }),
            read_secret,
        }
    }

    /// Where the tokens are, for display.
    #[napi(getter)]
    pub fn location(&self) -> String {
        self.inner.location()
    }

    /// Status for one server; stdio transports are `not-required`.
    #[napi]
    pub fn get_auth_info(
        &self,
        env: Env,
        now_ms: f64,
        server_url: Option<String>,
        transport: Option<String>,
        server_name: Option<String>,
        headers: Option<Vec<McpServerHeader>>,
    ) -> Result<McpOAuthAuthInfo> {
        self.inner
            .get_auth_info(
                server_url.as_deref(),
                transport.as_deref(),
                server_name.as_deref(),
                &header_pairs(headers),
                now_ms,
                reader(&env, self.read_secret.as_ref()),
            )
            .map(Into::into)
    }

    /// A still-valid access token, never refreshed.
    #[napi]
    pub fn get_access_token(
        &self,
        env: Env,
        now_ms: f64,
        server_url: String,
        server_name: Option<String>,
        headers: Option<Vec<McpServerHeader>>,
    ) -> Result<Option<String>> {
        self.inner.get_access_token(
            &server_url,
            server_name.as_deref(),
            &header_pairs(headers),
            now_ms,
            reader(&env, self.read_secret.as_ref()),
        )
    }

    /// Delete the server's entries from the credentials file.
    #[napi]
    pub fn clear(&self, server_url: String, server_name: Option<String>) -> Result<bool> {
        self.inner.clear(&server_url, server_name.as_deref()).map_err(io_error)
    }
}

/// Resolved Codex store inputs.
#[napi(object)]
pub struct CodexMcpOAuthStoreOptions {
    /// `$CODEX_HOME/.credentials.json`.
    pub file: String,
    /// `process.platform`; the keyring is read on `darwin` and `linux`.
    pub platform: String,
}

/// Codex's MCP OAuth tokens: the `Codex MCP Credentials` keyring and
/// `$CODEX_HOME/.credentials.json`.
#[napi]
pub struct CodexMcpOAuthStore {
    inner: CodexStore,
    read_secret: Option<SecretReader>,
}

#[napi]
impl CodexMcpOAuthStore {
    #[napi(constructor)]
    pub fn new(
        options: CodexMcpOAuthStoreOptions,
        #[napi(ts_arg_type = "(service: string, account: string) => string | undefined | null")]
        read_secret: Option<SecretReader>,
    ) -> Self {
        CodexMcpOAuthStore {
            inner: CodexStore::new(CodexStoreOptions {
                file: PathBuf::from(options.file),
                platform: options.platform,
            }),
            read_secret,
        }
    }

    #[napi(getter)]
    pub fn location(&self) -> String {
        self.inner.location()
    }

    #[napi]
    pub fn get_auth_info(
        &self,
        env: Env,
        now_ms: f64,
        server_url: Option<String>,
        transport: Option<String>,
        server_name: Option<String>,
    ) -> Result<McpOAuthAuthInfo> {
        self.inner
            .get_auth_info(
                server_url.as_deref(),
                transport.as_deref(),
                server_name.as_deref(),
                now_ms,
                reader(&env, self.read_secret.as_ref()),
            )
            .map(Into::into)
    }

    #[napi]
    pub fn get_access_token(
        &self,
        env: Env,
        now_ms: f64,
        server_url: String,
        server_name: Option<String>,
    ) -> Result<Option<String>> {
        self.inner.get_access_token(
            &server_url,
            server_name.as_deref(),
            now_ms,
            reader(&env, self.read_secret.as_ref()),
        )
    }

    #[napi]
    pub fn clear(&self, server_url: String, server_name: Option<String>) -> Result<bool> {
        self.inner.clear(&server_url, server_name.as_deref()).map_err(io_error)
    }
}

/// Status and still-valid access token for one server in the Copilot SDK's
/// `mcp-oauth-config` directory. `serverType` short-circuits stdio servers.
#[napi]
pub fn read_copilot_mcp_server_auth(
    cache_dir: String,
    now_ms: f64,
    server_url: Option<String>,
    server_type: Option<String>,
) -> McpOAuthCachedAuth {
    let auth = core::read_mcp_server_auth(
        server_url.as_deref(),
        server_type.as_deref(),
        &PathBuf::from(cache_dir),
        now_ms,
    );
    McpOAuthCachedAuth { info: auth.info.into(), access_token: auth.access_token }
}

/// Delete every metadata/token file pair for `serverUrl`; whether any went.
#[napi]
pub fn clear_copilot_mcp_server_auth(cache_dir: String, server_url: String) -> bool {
    core::clear_mcp_server_auth(&server_url, &PathBuf::from(cache_dir))
}

#[napi(object)]
#[derive(Clone)]
pub struct PendingMcpOAuth {
    pub id: String,
    pub server_name: String,
    pub server_url: String,
    pub authorization_url: Option<String>,
    pub process_id: Option<String>,
    pub workspace_id: Option<String>,
    pub status: String,
    pub created_at: f64,
    pub updated_at: f64,
    pub error: Option<String>,
    pub original_message: Option<String>,
    pub original_turn_index: Option<f64>,
}

impl From<core::PendingMcpOAuth> for PendingMcpOAuth {
    fn from(entry: core::PendingMcpOAuth) -> Self {
        PendingMcpOAuth {
            id: entry.id,
            server_name: entry.server_name,
            server_url: entry.server_url,
            authorization_url: entry.authorization_url,
            process_id: entry.process_id,
            workspace_id: entry.workspace_id,
            status: match entry.status {
                core::PendingMcpOAuthStatus::Pending => "pending",
                core::PendingMcpOAuthStatus::Completed => "completed",
                core::PendingMcpOAuthStatus::Failed => "failed",
            }
            .to_owned(),
            created_at: entry.created_at,
            updated_at: entry.updated_at,
            error: entry.error,
            original_message: entry.original_message,
            original_turn_index: entry.original_turn_index,
        }
    }
}

#[napi(object)]
pub struct RegisterMcpOAuthInput {
    pub request_id: Option<String>,
    pub server_name: String,
    pub server_url: String,
    pub authorization_url: Option<String>,
    pub process_id: Option<String>,
    pub workspace_id: Option<String>,
    pub original_message: Option<String>,
    pub original_turn_index: Option<f64>,
}

#[napi(object)]
pub struct MaintenancePassResult {
    pub dedup: MaintenanceDedupResult,
    pub refresh: MaintenanceRefreshResult,
}

#[napi(object)]
pub struct MaintenanceDedupResult {
    pub groups: u32,
    pub duplicates_removed: u32,
}

#[napi(object)]
pub struct MaintenanceRefreshResult {
    pub attempted: u32,
    pub succeeded: u32,
    pub invalidated: u32,
    pub transient_failures: u32,
}

impl From<core::MaintenancePassResult> for MaintenancePassResult {
    fn from(result: core::MaintenancePassResult) -> Self {
        MaintenancePassResult {
            dedup: MaintenanceDedupResult {
                groups: result.dedup.groups as u32,
                duplicates_removed: result.dedup.duplicates_removed as u32,
            },
            refresh: MaintenanceRefreshResult {
                attempted: result.refresh.attempted as u32,
                succeeded: result.refresh.succeeded as u32,
                invalidated: result.refresh.invalidated as u32,
                transient_failures: result.refresh.transient_failures as u32,
            },
        }
    }
}

#[napi]
pub struct McpOauthManager {
    inner: core::McpOauthManager,
}

#[napi]
impl McpOauthManager {
    #[napi(constructor)]
    pub fn new(ttl_ms: Option<f64>, now_ms: Option<f64>) -> Self {
        Self { inner: core::McpOauthManager::new(ttl_ms, now_ms.unwrap_or_else(core::now_ms)) }
    }

    #[napi]
    pub fn add_pending(
        &mut self,
        input: RegisterMcpOAuthInput,
        now_ms: Option<f64>,
    ) -> PendingMcpOAuth {
        let now = now_ms.unwrap_or_else(core::now_ms);
        self.inner
            .add_pending(
                core::RegisterMcpOAuthInput {
                    request_id: input.request_id,
                    server_name: input.server_name,
                    server_url: input.server_url,
                    authorization_url: input.authorization_url,
                    process_id: input.process_id,
                    workspace_id: input.workspace_id,
                    original_message: input.original_message,
                    original_turn_index: input.original_turn_index,
                },
                now,
            )
            .into()
    }

    #[napi]
    pub fn get_pending(&mut self, id: String, now_ms: Option<f64>) -> Option<PendingMcpOAuth> {
        self.inner.get_pending(&id, now_ms.unwrap_or_else(core::now_ms)).map(Into::into)
    }

    #[napi]
    pub fn list_pending(
        &mut self,
        status: Option<String>,
        process_id: Option<String>,
        workspace_id: Option<String>,
        now_ms: Option<f64>,
    ) -> Vec<PendingMcpOAuth> {
        let status = status.and_then(|status| match status.as_str() {
            "pending" => Some(core::PendingMcpOAuthStatus::Pending),
            "completed" => Some(core::PendingMcpOAuthStatus::Completed),
            "failed" => Some(core::PendingMcpOAuthStatus::Failed),
            _ => None,
        });
        self.inner
            .list_pending(
                status,
                process_id.as_deref(),
                workspace_id.as_deref(),
                now_ms.unwrap_or_else(core::now_ms),
            )
            .into_iter()
            .map(Into::into)
            .collect()
    }

    #[napi]
    pub fn resolve(
        &mut self,
        id: String,
        status: String,
        error: Option<String>,
        now_ms: Option<f64>,
    ) -> Option<PendingMcpOAuth> {
        let status = match status.as_str() {
            "completed" => core::PendingMcpOAuthStatus::Completed,
            "failed" => core::PendingMcpOAuthStatus::Failed,
            _ => return None,
        };
        self.inner.resolve(&id, status, error, now_ms.unwrap_or_else(core::now_ms)).map(Into::into)
    }

    #[napi]
    pub fn remove(&mut self, id: String) -> bool {
        self.inner.remove(&id)
    }

    #[napi]
    pub fn clear(&mut self) {
        self.inner.clear();
    }

    #[napi]
    pub fn sweep_expired(&mut self, now_ms: Option<f64>) {
        self.inner.sweep_expired(now_ms.unwrap_or_else(core::now_ms));
    }
}

#[napi]
pub fn aad_token_endpoint(authorization_server_url: Option<String>) -> Option<String> {
    core::aad_token_endpoint(authorization_server_url.as_deref())
}

#[napi]
pub fn compose_refresh_scope(original_scope: Option<String>) -> String {
    core::compose_refresh_scope(original_scope.as_deref())
}

#[napi]
pub fn sanitize_request_scope(scope: String) -> String {
    core::sanitize_request_scope(&scope)
}

#[napi]
pub fn run_mcp_oauth_maintenance_pass<'env>(
    env: &'env Env,
    cache_dir: String,
    now_ms: f64,
    expiry_window_seconds: f64,
    skip_server_urls: Option<Vec<String>>,
) -> Result<PromiseRaw<'env, MaintenancePassResult>> {
    let future = core::run_maintenance_pass(core::MaintenancePassOptions {
        cache_dir: PathBuf::from(cache_dir),
        skip_server_urls: skip_server_urls.unwrap_or_default(),
        expiry_window_seconds,
        now_ms,
    });
    env.spawn_future(async move { Ok(MaintenancePassResult::from(future.await)) })
}
