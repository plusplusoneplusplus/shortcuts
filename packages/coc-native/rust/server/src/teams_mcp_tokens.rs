//! Signs a chat turn that runs here in to the Microsoft Teams MCP server with
//! the account the user connected to it in CoC.
//!
//! The user signs in and out through Node (coc-native's `src/teams/auth.ts`),
//! which keeps the refresh credential with auth-sdk and, in
//! `teams-auth/<fingerprint>/account.json`, whose it is. This file reads the
//! same two and lets auth-sdk renew the token, under the lock both servers
//! take. The account file is read for every request, so signing out in Node
//! counts at once. No token crosses the internal channel, and no other
//! account is ever tried.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use auth::microsoft::{
    Dependencies, MicrosoftTokenProvider, MicrosoftTokenSource, OAuthOptions, ProviderOptions,
};
use auth::{Account, AuthError, ErrorCode, Refresh, Token};
use coc_native_core::providers::token::resolve_path;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::chat_turns::McpTokens;

/// The name CoC gives the server whose sign-in it keeps.
const SERVER_NAME: &str = "Microsoft Teams";
/// auth-sdk's `DEFAULT_MICROSOFT_CLIENT_ID`, which Node signs in with.
const CLIENT_ID: &str = "aebc6443-996d-45c2-90f0-388ff96faa56";
/// An account file larger than this is not one of ours.
const MAX_ACCOUNT_FILE: u64 = 4096;

/// The Teams servers of one turn.
pub struct TeamsMcpTokens {
    data_dir: PathBuf,
    managed: Map<String, Value>,
    dependencies: Option<Arc<Dependencies>>,
}

/// The account file.
#[derive(Deserialize)]
struct SignedIn {
    fingerprint: String,
    account: Account,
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
        let options = oauth_options(&self.data_dir, url)?;
        let account = signed_in(&options)?;
        let source =
            MicrosoftTokenSource::OAuth { options: options.clone(), account: account.clone() };
        let provider = ProviderOptions::new(source, Refresh::Auto);
        let provider = match &self.dependencies {
            Some(known) => MicrosoftTokenProvider::with_dependencies(provider, known.clone()),
            None => MicrosoftTokenProvider::new(provider),
        }?;
        let token = provider.get_token(force_refresh, &CancellationToken::new()).await?;
        if token.target != options.target || token.account != account {
            return Err(AuthError::new(ErrorCode::AccountMismatch));
        }
        Ok(token)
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

fn is_uuid(text: &str) -> bool {
    text.len() == 36 && uuid::Uuid::try_parse(text).is_ok()
}

/// The sign-in Node keeps for the server at `url`.
fn oauth_options(data_dir: &Path, url: &str) -> Result<OAuthOptions, AuthError> {
    let invalid = || AuthError::new(ErrorCode::InvalidConfiguration);
    let server = url.strip_suffix('/').unwrap_or(url);
    let parsed = Url::parse(server).map_err(|_| invalid())?;
    let mut path = parsed.path().split('/');
    let tenant = path.find(|part| *part == "tenants").and_then(|_| path.next());
    let tenant = tenant.filter(|id| is_uuid(id)).ok_or_else(invalid)?.to_lowercase();
    let plain = parsed.scheme() == "https"
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && !server.contains(|c: char| c.is_whitespace() || c == '?' || c == '#');
    if !plain {
        return Err(invalid());
    }

    let mut scopes: Vec<String> = ["offline_access", "openid", "profile"].map(str::to_owned).into();
    scopes.push(format!("{server}/.default"));
    scopes.sort();
    // Node hashes this very text, so the fields keep their order.
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Identity<'a> {
        host: &'a str,
        server_url: &'a str,
        client_id: &'a str,
        tenant: &'a str,
        scopes: &'a [String],
        mode: &'a str,
    }
    let identity = Identity {
        host: data_dir.to_str().ok_or_else(invalid)?,
        server_url: server,
        client_id: CLIENT_ID,
        tenant: &tenant,
        scopes: &scopes,
        mode: "mcp",
    };
    let text = serde_json::to_string(&identity).map_err(|_| invalid())?;
    let fingerprint = format!("{:x}", Sha256::digest(text));
    Ok(OAuthOptions {
        namespace: format!("teams-{fingerprint}"),
        authority: format!("https://login.microsoftonline.com/{tenant}"),
        client_id: CLIENT_ID.to_owned(),
        scopes,
        target: server.to_owned(),
        resource: Some(server.to_owned()),
        coordination_dir: data_dir.join("teams-auth").join(fingerprint),
    })
}

/// Whose sign-in it is.
fn signed_in(options: &OAuthOptions) -> Result<Account, AuthError> {
    let failed = |_| AuthError::new(ErrorCode::StorageFailed);
    let file = options.coordination_dir.join("account.json");
    let is_file = match std::fs::symlink_metadata(&file) {
        Ok(found) => found.is_file() && found.len() <= MAX_ACCOUNT_FILE,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(AuthError::new(ErrorCode::LoginRequired));
        }
        Err(error) => return Err(failed(error)),
    };
    if !is_file {
        return Err(AuthError::new(ErrorCode::StorageFailed));
    }
    let text = std::fs::read(&file).map_err(failed)?;
    let known: SignedIn =
        serde_json::from_slice(&text).map_err(|_| AuthError::new(ErrorCode::StorageFailed))?;
    let ours = options.namespace.strip_prefix("teams-") == Some(&known.fingerprint)
        && options.authority.ends_with(&format!("/{}", known.account.tenant))
        && is_uuid(&known.account.id);
    if !ours {
        return Err(AuthError::new(ErrorCode::AccountMismatch));
    }
    Ok(known.account)
}

#[cfg(test)]
#[path = "teams_mcp_tokens/tests.rs"]
mod tests;
