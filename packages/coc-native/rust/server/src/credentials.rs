//! The connected account a repo uses and its token, read in this process.
//!
//! No token crosses the internal channel. The Node server says which repo a
//! folder is and where its token store is ([`account_scope`], asked on every
//! call and never kept); this module reads `accounts.json`, applies the
//! resolver's rules and gets the token itself: a GitHub token from auth-sdk's
//! store, which locks each record across processes, an Azure DevOps one from
//! the Azure CLI for exactly the chosen account.
//!
//! A chosen account that has no token here is an error, and so is an
//! `accounts.json` that can't be read. `None` means that no account is
//! connected for the remote; only then may Git use the machine's credentials.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use auth::github::{GitHubTokenStore, GitHubTokenStoreOptions};
use auth::microsoft::{
    AzureCliOptions, AzureCliSelection, MicrosoftTokenProvider, MicrosoftTokenSource,
    ProviderOptions,
};
use auth::{Account, AuthError, ErrorCode, Refresh, Secret};
use base64::Engine;
use coc_native_core::accounts;
use coc_native_core::providers::accounts::{
    parse_account_remote, resolve_account, AccountContext, AccountProvider, AccountResolution,
    AccountsFile, ConnectedAccount,
};
use coc_native_core::providers::token::{
    AccessToken, AdoCliAccount, AdoTokenResolver, ResolveAdoAccessTokenOptions, TokenFetcher,
    TokenRequest,
};
use coc_native_core::providers::ProviderError;
use coc_native_core::ralph::json::Js;
use serde::Deserialize;
use tokio_util::sync::CancellationToken;

use crate::rpc::{self, RpcError, Upstream};

/// What the Node server answers for a repo folder.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountScope {
    pub data_dir: PathBuf,
    pub token_store: TokenStoreScope,
    /// `None`: the folder has no `origin` remote.
    pub context: Option<AccountContext>,
}

/// Which connected account the repo in folder `root` uses, and where the GitHub
/// tokens are. Never a token. Ask on every use: repos and projects are Node's.
pub async fn account_scope(node: &Upstream, root: &str) -> Result<AccountScope, RpcError> {
    rpc::query_as(node, "account-context", &serde_json::json!({ "root": root })).await
}

/// The options Node opens the GitHub token store with. Both processes must use
/// the same ones, or they would not see each other's tokens and locks.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenStoreScope {
    pub namespace: String,
    pub file: PathBuf,
    pub coordination_directory: PathBuf,
    pub os_store: bool,
}

impl TokenStoreScope {
    /// Where the tokens of `data_dir` are, for a command that runs without the
    /// server: coc's `server/accounts/github-tokens.ts`, with the folder of
    /// the locks made. `COC_SECRET_STORE=file` keeps tokens out of the
    /// system's own secret store, and so does Linux without a desktop.
    pub fn of(data_dir: &Path) -> std::io::Result<Self> {
        let set = |name: &str| std::env::var_os(name).is_some_and(|value| !value.is_empty());
        let coordination_directory = data_dir.join("auth").join("github").join("locks");
        let mut folders = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut folders, 0o700);
        folders.recursive(true).create(&coordination_directory)?;
        let desktop =
            cfg!(any(target_os = "macos", windows)) || set("DISPLAY") || set("WAYLAND_DISPLAY");
        Ok(Self {
            namespace: data_dir.to_string_lossy().into_owned(),
            file: data_dir.join("accounts-secrets.json"),
            coordination_directory,
            os_store: desktop
                && std::env::var_os("COC_SECRET_STORE").is_none_or(|store| store != "file"),
        })
    }
}

/// Why there is no credential. The text goes to the person as it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CredentialError {
    /// The chosen account is not connected, or its token is missing or ended.
    NotSignedIn { host: String, login: String, reason: String },
    /// `accounts.json`, the token store or the Azure CLI failed.
    Failed(String),
    /// The Azure CLI has no token for the account; `code` is auth-sdk's.
    Auth { message: String, code: String },
    /// The Node server did not say which account the repo uses.
    Unavailable,
}

impl std::fmt::Display for CredentialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CredentialError::NotSignedIn { host, login, reason } => write!(
                f,
                "This repo uses the {host} account \"{login}\" ({reason}), which is not signed in on this server. Sign in under Settings > Accounts."
            ),
            CredentialError::Failed(message) | CredentialError::Auth { message, .. } => {
                f.write_str(message)
            }
            CredentialError::Unavailable => f.write_str("the CoC server is not reachable"),
        }
    }
}

impl std::error::Error for CredentialError {}

fn not_signed_in(account: &ConnectedAccount, reason: &str) -> CredentialError {
    CredentialError::NotSignedIn {
        host: account.host.clone(),
        login: account.login.clone(),
        reason: reason.to_owned(),
    }
}

/// A connected account and a token of it that works now. `Secret` has no
/// `Debug`, so neither has this.
pub struct Credential {
    pub account: ConnectedAccount,
    pub token: Secret,
}

impl Credential {
    /// The `GIT_CONFIG_*` environment that makes one Git process send this
    /// credential to the https host of `remote_url`; empty for other URLs. Never
    /// put it in arguments or a config file.
    pub fn git_env(&self, remote_url: &str) -> Vec<(String, String)> {
        let Some(key) = accounts::header_key(remote_url) else { return Vec::new() };
        vec![
            ("GIT_CONFIG_COUNT".into(), "1".into()),
            ("GIT_CONFIG_KEY_0".into(), key),
            ("GIT_CONFIG_VALUE_0".into(), self.header()),
        ]
    }

    /// The HTTP header that signs a Git request in. It holds the token.
    pub fn header(&self) -> String {
        match self.account.provider {
            AccountProvider::Github => {
                let pair = format!("x-access-token:{}", self.token.expose());
                let pair = base64::engine::general_purpose::STANDARD.encode(pair);
                format!("Authorization: Basic {pair}")
            }
            AccountProvider::Ado => format!("Authorization: Bearer {}", self.token.expose()),
        }
    }
}

/// A GitHub token for API requests.
pub struct GitHubCredential {
    /// The remote's host.
    pub host: String,
    /// `None` for the old token of `providers.json`, whose owner is not known.
    pub login: Option<String>,
    pub token: Secret,
}

/// Finds credentials; cheap to clone. Holds Azure DevOps tokens until they near
/// their end, in memory only.
#[derive(Clone)]
pub struct Credentials {
    ado: AdoTokenResolver,
}

impl Default for Credentials {
    fn default() -> Self {
        Self::with_ado_tokens(azure_cli_tokens())
    }
}

impl Credentials {
    /// Azure DevOps tokens come from `fetcher` (tests).
    pub fn with_ado_tokens(fetcher: TokenFetcher) -> Self {
        Self { ado: AdoTokenResolver::new(fetcher) }
    }

    /// The environment for a network Git command in `repo_root`: empty when no
    /// account is connected for its remote.
    pub async fn git_env_for_root(
        &self,
        node: &Upstream,
        repo_root: &str,
    ) -> Result<Vec<(String, String)>, CredentialError> {
        let scope = account_scope(node, repo_root).await.map_err(|error| match error {
            RpcError::Transport(_) | RpcError::Timeout(_) => CredentialError::Unavailable,
            error => CredentialError::Failed(format!(
                "cannot tell which account this repo uses: {error}"
            )),
        })?;
        let Some(context) = &scope.context else { return Ok(Vec::new()) };
        let credential = self.find(&scope, context).await?;
        Ok(credential.map(|found| found.git_env(&context.remote_url)).unwrap_or_default())
    }

    /// The credential of the account the resolver picks for `context`.
    pub async fn find(
        &self,
        scope: &AccountScope,
        context: &AccountContext,
    ) -> Result<Option<Credential>, CredentialError> {
        let file = read_accounts(&scope.data_dir).await?;
        let Some(account) = picked_account(&file, context)? else { return Ok(None) };
        let token = match account.provider {
            AccountProvider::Github => github_token(&scope.token_store, &account).await?,
            AccountProvider::Ado => self.ado_token(&scope.data_dir, &account).await?,
        };
        Ok(Some(Credential { account, token }))
    }

    /// The GitHub token for API requests about the remote of `context`: the
    /// one of the account the resolver picks, else for github.com the old token
    /// of `providers.json` (`githubCredentialFor` in coc's
    /// `accounts-service.ts`). The old token stands in only when no account is
    /// picked: every error of [`Self::find`] stays an error. Git commands never
    /// use it.
    pub async fn github(
        &self,
        scope: &AccountScope,
        context: &AccountContext,
    ) -> Result<Option<GitHubCredential>, CredentialError> {
        let remote = parse_account_remote(&context.remote_url)
            .filter(|remote| remote.provider == AccountProvider::Github);
        let Some(host) = remote.map(|remote| remote.host) else { return Ok(None) };
        if let Some(Credential { account, token }) = self.find(scope, context).await? {
            return Ok(Some(GitHubCredential { host, login: Some(account.login), token }));
        }
        if host != "github.com" {
            return Ok(None);
        }
        let data_dir = scope.data_dir.clone();
        let token = tokio::task::spawn_blocking(move || accounts::old_github_token(&data_dir))
            .await
            .map_err(|_| CredentialError::Failed("reading providers.json failed".into()))?;
        Ok(token.map(|token| GitHubCredential { host, login: None, token: Secret::new(token) }))
    }

    pub async fn ado_token(
        &self,
        data_dir: &Path,
        account: &ConnectedAccount,
    ) -> Result<Secret, CredentialError> {
        let options = ResolveAdoAccessTokenOptions {
            data_dir: Some(data_dir.to_owned()),
            account: Some(azure_cli_account(account)?),
        };
        self.resolve_ado(&options).await
    }

    /// A token of the account `az account set` points at. Only sandbox clones
    /// may use it, for a remote that no connected account is picked for.
    pub async fn active_ado_token(&self, data_dir: &Path) -> Result<Secret, CredentialError> {
        let data_dir = Some(data_dir.to_owned());
        self.resolve_ado(&ResolveAdoAccessTokenOptions { data_dir, account: None }).await
    }

    async fn resolve_ado(
        &self,
        options: &ResolveAdoAccessTokenOptions,
    ) -> Result<Secret, CredentialError> {
        let token = self.ado.resolve_value(options).await;
        token.map(Secret::new).map_err(|error| match error {
            ProviderError::Auth { message, code } => CredentialError::Auth { message, code },
            error => CredentialError::Failed(error.to_string()),
        })
    }
}

fn azure_cli_account(account: &ConnectedAccount) -> Result<AdoCliAccount, CredentialError> {
    let filled = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
    // Without both, `az` would answer for whichever account is active.
    match (filled(&account.tenant), filled(&account.subscription)) {
        (Some(tenant), Some(subscription)) => {
            Ok(AdoCliAccount { upn: account.login.clone(), tenant, subscription })
        }
        _ => Err(not_signed_in(account, "its Azure CLI account is not known")),
    }
}

/// The GitHub account the resolver picks for `context` and its token, for a
/// command that runs without the server. `None` for no account, and for an
/// Azure DevOps one: Git keeps the machine's own helpers there.
pub async fn github_sign_in(
    data_dir: &Path,
    context: &AccountContext,
) -> Result<Option<Credential>, CredentialError> {
    let file = read_accounts(data_dir).await?;
    let Some(account) = picked_account(&file, context)? else { return Ok(None) };
    match account.provider {
        AccountProvider::Ado => azure_cli_account(&account).map(|_| None),
        AccountProvider::Github => {
            let scope = TokenStoreScope::of(data_dir)
                .map_err(|error| CredentialError::Failed(error.to_string()))?;
            let token = github_token(&scope, &account).await?;
            Ok(Some(Credential { account, token }))
        }
    }
}

/// `env` with the chosen account as the only sign-in for its host: when the
/// host refuses the token, Git would ask the computer's credential helper or a
/// password prompt next. Without an account (`env` is empty) both stay.
pub fn with_no_other_sign_in(mut env: Vec<(String, String)>) -> Vec<(String, String)> {
    let url = env.iter().find_map(|(name, key)| {
        let url = key.strip_prefix("http.").filter(|_| name == "GIT_CONFIG_KEY_0")?;
        url.strip_suffix("/.extraheader").map(str::to_owned)
    });
    if let Some(url) = url {
        env.retain(|(name, _)| name != "GIT_CONFIG_COUNT");
        env.extend(
            [
                ("GIT_CONFIG_COUNT", "2"),
                // An empty helper drops the ones configured before it.
                ("GIT_CONFIG_KEY_1", &format!("credential.{url}.helper")),
                ("GIT_CONFIG_VALUE_1", ""),
                ("GIT_ASKPASS", ""),
            ]
            .map(|(name, value)| (name.to_owned(), value.to_owned())),
        );
    }
    env
}

/// The Azure DevOps organization that `providers.json` names.
pub fn configured_ado_org(data_dir: &Path) -> Option<String> {
    let bytes = std::fs::read(data_dir.join("providers.json")).ok()?;
    let config = Js::parse(&String::from_utf8_lossy(&bytes))?;
    match config.prop("providers").prop("ado").prop("orgUrl") {
        Js::Str(url) => Some(url),
        _ => None,
    }
}

/// The connected accounts, read now.
pub async fn read_accounts(data_dir: &Path) -> Result<AccountsFile, CredentialError> {
    let data_dir = data_dir.to_owned();
    tokio::task::spawn_blocking(move || accounts::read(&data_dir))
        .await
        .map_err(|_| CredentialError::Failed("reading the accounts failed".into()))?
        .map_err(CredentialError::Failed)
}

/// The account the resolver picks for `context`; `None` when it picks none.
pub fn picked_account(
    file: &AccountsFile,
    context: &AccountContext,
) -> Result<Option<ConnectedAccount>, CredentialError> {
    match resolve_account(file, context) {
        AccountResolution::None { .. } => Ok(None),
        AccountResolution::Missing { host, login, reason } => {
            let reason = format!("{reason:?}").to_lowercase();
            Err(CredentialError::NotSignedIn { host, login, reason })
        }
        AccountResolution::Account { account, .. } => Ok(Some(account)),
    }
}

/// Exactly the account `login` on `host`.
pub fn named_account(
    file: &AccountsFile,
    host: &str,
    login: &str,
) -> Result<ConnectedAccount, CredentialError> {
    let lower = login.to_lowercase();
    let named = |own: &&ConnectedAccount| own.host == host && own.login.to_lowercase() == lower;
    file.accounts.iter().find(named).cloned().ok_or_else(|| CredentialError::NotSignedIn {
        host: host.to_owned(),
        login: login.to_owned(),
        reason: "not connected".to_owned(),
    })
}

pub async fn github_token(
    scope: &TokenStoreScope,
    account: &ConnectedAccount,
) -> Result<Secret, CredentialError> {
    let failed = |error: AuthError| CredentialError::Failed(error.to_string());
    let store = token_store(scope).map_err(failed)?;
    stored_token(&store, &account.id)
        .await
        .map_err(failed)?
        .ok_or_else(|| not_signed_in(account, "its token is missing or has ended"))
}

pub fn token_store(scope: &TokenStoreScope) -> Result<GitHubTokenStore, AuthError> {
    GitHubTokenStore::new(GitHubTokenStoreOptions {
        namespace: scope.namespace.clone(),
        file: scope.file.clone(),
        coordination_dir: scope.coordination_directory.clone(),
        os_store: scope.os_store,
    })
}

/// An account's token, renewed when due. `None` when there is none, or it ended
/// and only signing in again helps; an error, such as a locked secret store,
/// says nothing about the sign-in.
pub async fn stored_token(store: &GitHubTokenStore, id: &str) -> Result<Option<Secret>, AuthError> {
    match store.token(id).await.map_err(|failed| failed.error) {
        Ok(token) => Ok(Some(token.access_token)),
        Err(error)
            if matches!(error.code, ErrorCode::LoginRequired | ErrorCode::InteractionRequired) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

/// Tokens from the Azure CLI, through one auth-sdk provider per lifetime the
/// resolver names. Nothing here ends a lifetime, so none is disposed.
fn azure_cli_tokens() -> TokenFetcher {
    let providers: Arc<Mutex<HashMap<String, Arc<MicrosoftTokenProvider>>>> = Arc::default();
    Arc::new(move |request| {
        let providers = Arc::clone(&providers);
        Box::pin(async move {
            let provider = {
                let mut providers = providers.lock().unwrap_or_else(|e| e.into_inner());
                match providers.get(&request.namespace) {
                    Some(provider) => Arc::clone(provider),
                    None => {
                        let provider = Arc::new(azure_cli_provider(&request)?);
                        providers.insert(request.namespace.clone(), Arc::clone(&provider));
                        provider
                    }
                }
            };
            let cancel = CancellationToken::new();
            let token = provider.get_token(false, &cancel).await.map_err(provider_error)?;
            Ok(AccessToken {
                access_token: token.access_token.expose().to_owned(),
                expires_at: i64::try_from(token.expires_at).unwrap_or(i64::MAX),
                account_id: token.account.id,
            })
        })
    })
}

fn azure_cli_provider(request: &TokenRequest) -> Result<MicrosoftTokenProvider, ProviderError> {
    let selection = match request.account.clone() {
        Some(account) => AzureCliSelection::Explicit {
            account: Account { id: account.upn, tenant: account.tenant },
            subscription: account.subscription,
        },
        None => AzureCliSelection::ActiveAccount,
    };
    let source = MicrosoftTokenSource::AzureCli(AzureCliOptions {
        namespace: request.namespace.clone(),
        resource: request.resource.clone(),
        selection,
    });
    let mut options = ProviderOptions::new(source, Refresh::Auto);
    options.expiry_margin_seconds = request.expiry_margin_seconds;
    MicrosoftTokenProvider::new(options).map_err(provider_error)
}

fn provider_error(error: AuthError) -> ProviderError {
    ProviderError::Auth { message: error.to_string(), code: format!("{:?}", error.code) }
}
