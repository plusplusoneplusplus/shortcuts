//! MCP server OAuth token storage, as the agent runtimes write it.
//!
//! Each runtime (Copilot SDK, Claude Code, Codex) runs the browser sign-in
//! itself and persists tokens in its own format and place. This module reads
//! those stores, reports status, hands out still-valid access tokens and
//! deletes a server's credentials to force a fresh sign-in. It never starts a
//! sign-in. Copilot cache maintenance and pending OAuth state are also native.
//!
//! Everything here is pinned to the TypeScript it replaced, byte for byte on
//! the files it rewrites: JSON is handled as [`Json`](crate::transcripts::json::Json)
//! so key order and number printing match `JSON.parse` / `JSON.stringify`,
//! and field reads follow JavaScript truthiness and coercion where the
//! TypeScript relied on them. A non-string access token is the one deliberate
//! tightening: it reads as absent rather than being handed to the caller.
//!
//! Secret lookups go through a caller-supplied reader so tests and hosts can
//! inject one; [`read_os_secret`] is the real one.

mod claude;
mod codex;
mod copilot;
mod maintenance;
mod manager;
mod os_secret;
mod secret_cache;
mod shared;

pub use claude::{ClaudeStore, ClaudeStoreOptions, CLAUDE_KEYCHAIN_SERVICE};
pub use codex::{CodexStore, CodexStoreOptions, CODEX_KEYRING_SERVICE};
pub use copilot::{clear_mcp_server_auth, read_mcp_server_auth};
pub use maintenance::{
    aad_token_endpoint, compose_refresh_scope, run_maintenance_pass, sanitize_request_scope,
    MaintenancePassOptions, MaintenancePassResult,
};
pub use manager::{McpOauthManager, PendingMcpOAuth, PendingMcpOAuthStatus, RegisterMcpOAuthInput};
pub use os_secret::{decode_keychain_value, read_os_secret};
pub use secret_cache::{SecretCache, SECRET_CACHE_TTL_MS};
pub use shared::{
    auth_info_from_token, mcp_server_store_key, pick_best, read_json_object, write_json_object,
    AuthInfo, AuthStatus, CachedAuth, TokenCandidate,
};

/// Milliseconds since the Unix epoch, like `Date.now()`.
pub fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}
