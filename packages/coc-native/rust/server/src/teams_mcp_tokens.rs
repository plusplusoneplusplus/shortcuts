//! Signs a chat turn that runs here in to the Microsoft Teams MCP server with
//! the account the user connected to it in CoC.
//!
//! The sign-in is Node's ([`TeamsSignIn`]). No token crosses the internal
//! channel, and no other account is ever tried.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use auth::microsoft::Dependencies;
use auth::{AuthError, ErrorCode, Token};
use coc_native_core::providers::token::resolve_path;
use serde_json::{json, Map, Value};

use crate::chat_turns::McpTokens;
use crate::teams_sign_in::TeamsSignIn;

/// The name CoC gives the server whose sign-in it keeps.
const SERVER_NAME: &str = "Microsoft Teams";

/// The Teams servers of one turn.
pub struct TeamsMcpTokens {
    data_dir: PathBuf,
    managed: Map<String, Value>,
    dependencies: Option<Arc<Dependencies>>,
}

impl TeamsMcpTokens {
    /// `servers` are the MCP servers the turn uses, by name.
    pub fn new(data_dir: &Path, servers: &Map<String, Value>) -> Self {
        let teams = servers.iter().filter(|(name, server)| {
            *name == SERVER_NAME && matches!(server["type"].as_str(), Some("http" | "sse"))
        });
        let managed = teams.filter_map(|(name, server)| {
            server["url"].as_str().map(|url| (name.clone(), url.into()))
        });
        Self {
            data_dir: resolve_path(data_dir).into(),
            managed: managed.collect(),
            dependencies: None,
        }
    }

    /// [`Self::new`] with another credential store and network, for tests.
    pub fn with_dependencies(mut self, dependencies: Arc<Dependencies>) -> Self {
        self.dependencies = Some(dependencies);
        self
    }

    /// Node's `managedMcpAuthServers`: the servers to ask [`Self::answer`]
    /// about, name to address. The provider signs in to all others itself.
    pub fn managed(&self) -> &Map<String, Value> {
        &self.managed
    }

    async fn token(&self, url: &str, force_refresh: bool) -> Result<Token, AuthError> {
        let sign_in = TeamsSignIn::mcp(&self.data_dir, url)?;
        sign_in.token(&sign_in.account()?, force_refresh, self.dependencies.as_ref()).await
    }
}

#[async_trait]
impl McpTokens for TeamsMcpTokens {
    async fn answer(&self, request: &Value) -> Result<Value, String> {
        let name = request["serverName"].as_str().unwrap_or_default();
        let url = self.managed.get(name).filter(|url| **url == request["serverUrl"]);
        let Some(url) = url.and_then(Value::as_str).filter(|_| request["reason"] != "upscope")
        else {
            return Ok(json!({ "kind": "cancelled" }));
        };
        let token = self.token(url, request["reason"] != "initial").await.map_err(message)?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        Ok(json!({
            "kind": "token",
            "accessToken": token.access_token.expose(),
            "tokenType": token.token_type,
            "expiresIn": token.expires_at.saturating_sub(now as u64) / 1000,
        }))
    }
}

/// For the user.
fn message(error: AuthError) -> String {
    match error.code {
        ErrorCode::LoginRequired | ErrorCode::InteractionRequired => {
            format!("CoC is not signed in to {SERVER_NAME}. Sign in to that MCP server, then try again.")
        }
        code => format!("CoC could not sign in to {SERVER_NAME}: {code:?}."),
    }
}

#[cfg(test)]
#[path = "teams_mcp_tokens/tests.rs"]
mod tests;
