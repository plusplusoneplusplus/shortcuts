//! A Microsoft sign-in for Teams that the user made in CoC.
//!
//! auth-sdk keeps the refresh credential, and
//! `teams-auth/<fingerprint>/account.json` says whose it is. Node (coc-native's
//! `src/teams/auth.ts`) reads and writes the same two, and renews tokens under
//! the lock both servers take. The account file is read for every request, so
//! a sign-in or sign-out in Node counts at once. [`browser`] makes the
//! messaging sign-in when this front owns the Teams connection, and the one to
//! the MCP server when it keeps the MCP sign-ins.

use std::path::Path;
use std::sync::Arc;

use auth::microsoft::{
    Dependencies, MicrosoftTokenProvider, MicrosoftTokenSource, OAuthOptions, ProviderOptions,
};
use auth::{Account, AuthError, ErrorCode, Refresh, Token};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

pub mod browser;

/// auth-sdk's `DEFAULT_MICROSOFT_CLIENT_ID`, which Node signs in with.
const CLIENT_ID: &str = "aebc6443-996d-45c2-90f0-388ff96faa56";
const IDENTITY_SCOPES: [&str; 3] = ["offline_access", "openid", "profile"];
const GRAPH: &str = "https://graph.microsoft.com";
/// coc's `TEAMS_MESSAGING_SCOPES`.
const MESSAGING_SCOPES: [&str; 10] = [
    "User.Read",
    "Team.ReadBasic.All",
    "Team.Create",
    "Channel.ReadBasic.All",
    "Channel.Create",
    "ChannelMessage.Read.All",
    "ChannelMessage.Send",
    "Chat.ReadBasic",
    "ChatMember.Read",
    "Files.Read",
];
/// An account file larger than this is not one of ours.
const MAX_ACCOUNT_FILE: u64 = 4096;

pub struct TeamsSignIn {
    pub options: OAuthOptions,
}

/// The account file.
#[derive(Deserialize)]
struct SignedIn {
    fingerprint: String,
    account: Account,
}

fn invalid() -> AuthError {
    AuthError::new(ErrorCode::InvalidConfiguration)
}

fn is_uuid(text: &str) -> bool {
    text.len() == 36 && uuid::Uuid::try_parse(text).is_ok()
}

impl TeamsSignIn {
    /// The one for the Teams MCP server at `url`. `data_dir` is resolved.
    pub fn mcp(data_dir: &Path, url: &str) -> Result<Self, AuthError> {
        let server = url.strip_suffix('/').unwrap_or(url);
        let parsed = Url::parse(server).map_err(|_| invalid())?;
        let mut path = parsed.path().split('/');
        let tenant = path.find(|part| *part == "tenants").and_then(|_| path.next());
        let tenant = tenant.ok_or_else(invalid)?;
        let plain = parsed.scheme() == "https"
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && !server.contains(|c: char| c.is_whitespace() || c == '?' || c == '#');
        if !plain {
            return Err(invalid());
        }
        Self::new(data_dir, "mcp", server, server, CLIENT_ID, tenant, &[".default"])
    }

    /// The Teams messaging one (Admin > Teams), for Microsoft Graph.
    pub fn messaging(
        data_dir: &Path,
        tenant: &str,
        client_id: Option<&str>,
    ) -> Result<Self, AuthError> {
        let client_id = client_id.unwrap_or(CLIENT_ID);
        Self::new(data_dir, "graph", "", GRAPH, client_id, tenant, &MESSAGING_SCOPES)
    }

    fn new(
        data_dir: &Path,
        mode: &str,
        server_url: &str,
        resource: &str,
        client_id: &str,
        tenant: &str,
        scopes: &[&str],
    ) -> Result<Self, AuthError> {
        if !is_uuid(tenant) || !is_uuid(client_id) {
            return Err(invalid());
        }
        let tenant = tenant.to_lowercase();
        let scopes = scopes.iter().map(|scope| format!("{resource}/{scope}"));
        let mut scopes: Vec<String> =
            IDENTITY_SCOPES.map(str::to_owned).into_iter().chain(scopes).collect();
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
        let host = data_dir.to_str().ok_or_else(invalid)?;
        let identity =
            Identity { host, server_url, client_id, tenant: &tenant, scopes: &scopes, mode };
        let text = serde_json::to_string(&identity).map_err(|_| invalid())?;
        let fingerprint = format!("{:x}", Sha256::digest(text));
        Ok(Self {
            options: OAuthOptions {
                namespace: format!("teams-{fingerprint}"),
                authority: format!("https://login.microsoftonline.com/{tenant}"),
                client_id: client_id.to_owned(),
                scopes,
                target: resource.to_owned(),
                resource: Some(resource.to_owned()),
                coordination_dir: data_dir.join("teams-auth").join(fingerprint),
            },
        })
    }

    /// Whose sign-in it is; `LoginRequired` when there is none.
    pub fn account(&self) -> Result<Account, AuthError> {
        let failed = |_| AuthError::new(ErrorCode::StorageFailed);
        let file = self.options.coordination_dir.join("account.json");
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
        let ours = self.options.namespace.strip_prefix("teams-") == Some(&known.fingerprint)
            && self.options.authority.ends_with(&format!("/{}", known.account.tenant))
            && is_uuid(&known.account.id);
        if !ours {
            return Err(AuthError::new(ErrorCode::AccountMismatch));
        }
        Ok(known.account)
    }

    /// A token of `account`, from [`Self::account`]. `dependencies` replace
    /// auth-sdk's network and credential store in tests.
    pub async fn token(
        &self,
        account: &Account,
        force_refresh: bool,
        dependencies: Option<&Arc<Dependencies>>,
    ) -> Result<Token, AuthError> {
        let provider = self.provider(account, dependencies)?;
        let token = provider.get_token(force_refresh, &CancellationToken::new()).await?;
        if token.target != self.options.target || token.account != *account {
            return Err(AuthError::new(ErrorCode::AccountMismatch));
        }
        Ok(token)
    }

    fn provider(
        &self,
        account: &Account,
        dependencies: Option<&Arc<Dependencies>>,
    ) -> Result<MicrosoftTokenProvider, AuthError> {
        let source =
            MicrosoftTokenSource::OAuth { options: self.options.clone(), account: account.clone() };
        let provider = ProviderOptions::new(source, Refresh::Auto);
        match dependencies {
            Some(known) => MicrosoftTokenProvider::with_dependencies(provider, known.clone()),
            None => MicrosoftTokenProvider::new(provider),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// The value is pinned on Node's side too (coc-native's
    /// `test/auth.test.ts`), so a sign-in made there is found here.
    #[test]
    fn the_messaging_sign_in_has_the_same_name_as_in_node() {
        let tenant = "11111111-1111-4111-8111-111111111111";
        let sign_in = TeamsSignIn::messaging(Path::new("/data/coc"), tenant, None).unwrap();
        let fingerprint = "dccd3ebbf34f74d7a2cdec49fcd4c53737bbc89bfa6a4bb6622f9b382d9f94ac";
        assert_eq!(sign_in.options.namespace, format!("teams-{fingerprint}"));
        for (tenant, client) in [("common", None), (tenant, Some("app"))] {
            let refused = TeamsSignIn::messaging(Path::new("/data"), tenant, client).err();
            assert_eq!(refused.unwrap().code, ErrorCode::InvalidConfiguration);
        }
    }
}
