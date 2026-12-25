//! Connecting accounts and checking them with their providers: a pasted
//! GitHub token, GitHub's device sign-in, the GitHub CLI's accounts, and the
//! accounts the Azure CLI holds. A GitHub token goes from the provider straight
//! to auth-sdk's store; no answer, event or log holds one.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use auth::github::{
    self, GitHubCredentialOptions, GitHubCredentialSource, GitHubDeviceSignIn,
    GitHubDeviceSignInOptions, GitHubToken, GitHubTokenStore,
};
use auth::oauth::{HttpTransport, ReqwestTransport};
use auth::{AuthError, ErrorCode, Secret, SystemClock};
use coc_api::v1::{Account, AccountImportFailure, AccountProvider, AccountSignIn};
use coc_native_core::accounts::{self, GhAccount};
use coc_native_core::providers::accounts::{
    account_id, direct_fetch, fetch_github_user, list_azure_cli_accounts,
    parse_az_device_code_message, reqwest_fetch, AccountProvider as Provider, AccountsFetch,
    AzRunner, AzureCliAccount, FetchUserOptions, GitHubAccountUser, GitHubAuthError, ADO_HOST,
};
use coc_native_core::providers::ProviderError;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::iso_from_ms;
use tokio_util::sync::CancellationToken;

use super::Service;
use crate::azure_cli::{self, AzLogin};
use crate::credentials::token_store;
use crate::rpc;
use crate::services::{Answer, Code, ConnectError};

/// What a GitHub sign-in asks for.
const GITHUB_SCOPES: [&str; 3] = ["repo", "read:org", "workflow"];
const GH_TIMEOUT_MS: u32 = 10_000;
/// How long the Azure CLI's device code works.
const AZURE_CODE_MS: i64 = 15 * 60_000;

/// What the account methods call outside this process; tests replace it.
#[derive(Clone)]
pub struct Providers {
    pub fetch: AccountsFetch,
    /// Like `fetch`, but follows no redirect.
    pub direct_fetch: AccountsFetch,
    pub device_http: Arc<dyn HttpTransport>,
    /// The GitHub OAuth App to sign in with.
    pub client_id: Option<String>,
    pub az: AzRunner,
    pub az_login: AzLogin,
}

impl Default for Providers {
    fn default() -> Self {
        let configured = std::env::var(accounts::GITHUB_CLIENT_ID_ENV).ok();
        Self {
            fetch: reqwest_fetch(),
            direct_fetch: direct_fetch(),
            device_http: Arc::new(ReqwestTransport),
            client_id: accounts::github_client_id(configured.as_deref()),
            az: azure_cli::runner(),
            az_login: azure_cli::login(),
        }
    }
}

/// Why an account was not connected or checked.
#[derive(Debug)]
pub enum Failure {
    GitHub(GitHubAuthError),
    Other(String),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::GitHub(error) => error.fmt(f),
            Failure::Other(message) => f.write_str(message),
        }
    }
}

impl From<GitHubAuthError> for Failure {
    fn from(error: GitHubAuthError) -> Self {
        Failure::GitHub(error)
    }
}

impl From<AuthError> for Failure {
    fn from(error: AuthError) -> Self {
        Failure::Other(error.to_string())
    }
}

impl From<ProviderError> for Failure {
    fn from(error: ProviderError) -> Self {
        Failure::Other(error.to_string())
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure::Other(message)
    }
}

/// GitHub refusing a token is the caller's error; GitHub failing is not.
impl From<Failure> for Answer {
    fn from(failure: Failure) -> Self {
        let code = match &failure {
            Failure::GitHub(error) if error.status == Some(401) => Code::InvalidArgument,
            Failure::GitHub(_) => Code::Unavailable,
            Failure::Other(_) => Code::Internal,
        };
        ConnectError::new(code, failure.to_string()).into()
    }
}

fn now_ms() -> i64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    i64::try_from(now.as_millis()).unwrap_or(i64::MAX)
}

fn op(name: &str, fields: Vec<(&str, Js)>) -> Js {
    Js::obj([vec![("op", Js::str(name))], fields].concat())
}

impl Service {
    pub(super) async fn token_store(&self) -> Result<GitHubTokenStore, Failure> {
        // Where the GitHub tokens are.
        let body = serde_json::json!({});
        let scope =
            rpc::query_as(&self.node, "github-token-store", &body).await.map_err(|error| {
                Failure::Other(format!("cannot tell where the GitHub tokens are: {error}"))
            })?;
        Ok(token_store(&scope)?)
    }

    /// Runs one change on the account list and tells Node, whatever came of it.
    pub(super) async fn change(&self, name: &str, fields: Vec<(&str, Js)>) -> Result<Js, Failure> {
        let op = op(name, fields);
        let changed = self.blocking(move |data_dir| accounts::change(data_dir, &op)).await;
        rpc::send_event(&self.node, super::CHANGED_EVENT, &serde_json::json!({})).await;
        match changed {
            Ok(result) => Ok(result?),
            Err(_) => Err(Failure::Other("the accounts can't be changed".into())),
        }
    }

    pub(super) async fn github_user(
        &self,
        token: &Secret,
        host: &str,
    ) -> Result<GitHubAccountUser, GitHubAuthError> {
        fetch_github_user(FetchUserOptions {
            token: token.expose().to_owned(),
            host: Some(host.to_owned()),
            fetch: Some(self.providers.fetch.clone()),
        })
        .await
    }

    /// Adds a token the person or another tool gave.
    pub(super) async fn add_github_token(
        &self,
        host: &str,
        token: &Secret,
        source: &str,
    ) -> Result<Js, Failure> {
        self.connect_github(host, token, source, || GitHubToken::plain(host, token.clone())).await
    }

    /// Checks a token with GitHub, keeps it, then saves the account it is for.
    async fn connect_github(
        &self,
        host: &str,
        token: &Secret,
        source: &str,
        keep: impl FnOnce() -> Result<GitHubToken, AuthError>,
    ) -> Result<Js, Failure> {
        let user = self.github_user(token, host).await?;
        let id = account_id(Provider::Github, host, &user.login, None);
        let kept = keep()?;
        self.token_store().await?.save(&id, &kept).await?;
        let granted: Vec<String> = kept
            .scopes
            .as_deref()
            .unwrap_or_default()
            .split([',', ' '])
            .filter(|scope| !scope.is_empty())
            .map(str::to_owned)
            .collect();
        let scopes = if granted.is_empty() { user.scopes } else { granted };
        let mut account = vec![
            ("id", Js::Str(id)),
            ("provider", Js::str("github")),
            ("host", Js::str(host)),
            ("login", Js::Str(user.login)),
        ];
        // A refresh must clear what the account no longer has.
        let mut cleared = Vec::new();
        for (key, value) in [("displayName", user.name), ("avatarUrl", user.avatar_url)] {
            match value {
                Some(value) => account.push((key, Js::Str(value))),
                None => cleared.push(Js::str(key)),
            }
        }
        account.push(("source", Js::str(source)));
        account.push(("scopes", Js::Arr(scopes.into_iter().map(Js::Str).collect())));
        self.save(account, cleared).await
    }

    async fn save(&self, mut account: Vec<(&str, Js)>, cleared: Vec<Js>) -> Result<Js, Failure> {
        account.push(("addedAt", Js::Str(iso_from_ms(now_ms() as f64)?)));
        self.change("save", vec![("account", Js::obj(account)), ("cleared", Js::Arr(cleared))])
            .await
    }

    /// Copies every sign-in of the GitHub CLI: each token is read once and
    /// checked with GitHub. CoC never runs `gh` afterwards.
    pub(super) async fn import_gh_accounts(
        &self,
    ) -> Result<(Vec<Js>, Vec<AccountImportFailure>), Failure> {
        let listed = tokio::task::spawn_blocking(|| {
            accounts::gh_config_dir()
                .map_or_else(|| Ok(Vec::new()), |dir| accounts::gh_accounts(&dir))
        });
        let (mut imported, mut failed) = (Vec::new(), Vec::new());
        let listed = listed.await.map_err(|error| Failure::Other(error.to_string()))?;
        let listed =
            listed.map_err(|message| Failure::GitHub(GitHubAuthError { message, status: None }))?;
        for GhAccount { host, login } in listed {
            match self.import_gh_account(&host, &login).await {
                Ok(account) => imported.push(account),
                Err(failure) => {
                    let error = match failure {
                        Failure::GitHub(error) => error.message,
                        _ => "Could not read its token from the GitHub CLI sign-in.".into(),
                    };
                    failed.push(AccountImportFailure { host, login, error });
                }
            }
        }
        Ok((imported, failed))
    }

    async fn import_gh_account(&self, host: &str, login: &str) -> Result<Js, Failure> {
        let account = github::GitHubAccount { host: host.to_owned(), login: login.to_owned() };
        let options = GitHubCredentialOptions {
            source: GitHubCredentialSource::GhCli { account },
            timeout_ms: GH_TIMEOUT_MS,
        };
        let found = github::read_credential(options, &CancellationToken::new()).await?;
        self.add_github_token(host, &found.token, "gh-cli").await
    }

    /// Starts GitHub's device sign-in; it completes in the background.
    pub(super) async fn start_github_sign_in(&self, host: &str) -> Result<AccountSignIn, Failure> {
        let not_started =
            |message: String| Failure::GitHub(GitHubAuthError { message, status: None });
        let Some(client_id) = self.providers.client_id.clone() else {
            return Err(not_started("GitHub sign-in is not set up: CoC has no GitHub OAuth App client id (set COC_GITHUB_CLIENT_ID).".into()));
        };
        let options = GitHubDeviceSignInOptions {
            host: host.to_owned(),
            client_id,
            scopes: GITHUB_SCOPES.map(str::to_owned).into(),
        };
        let http = Arc::clone(&self.providers.device_http);
        let flow = GitHubDeviceSignIn::with_transport(options, http, Arc::new(SystemClock))?;
        let started = flow.begin().await.map_err(|error| {
            not_started(format!("Could not start the GitHub sign-in on {host}. Check that this server can reach it, and that the OAuth App's client id is right and has device flow on. ({error})"))
        })?;
        let (id, cancel) = self.sign_ins.start(AccountProvider::Github, host);
        let code = &started.code;
        let expires_at = i64::try_from(code.expires_at).unwrap_or(i64::MAX);
        self.sign_ins.waiting(&id, &code.user_code, &code.verification_uri, expires_at);
        let (service, host, waiting) = (self.clone(), host.to_owned(), id.clone());
        tokio::spawn(async move {
            let finished = async {
                let grant = flow.wait(&started, &cancel).await.map_err(|error| {
                    Failure::Other(match error.code {
                        ErrorCode::TokenExpired => "The code expired. Start again.".into(),
                        ErrorCode::AccessDenied => "Sign-in was denied on GitHub.".into(),
                        ErrorCode::Cancelled => "Sign-in was cancelled.".into(),
                        _ => error.to_string(),
                    })
                })?;
                let token = grant.access_token.clone();
                service.connect_github(&host, &token, "oauth", || Ok(grant)).await
            };
            service.end_sign_in(&waiting, finished.await);
        });
        Ok(self.sign_ins.get(&id).unwrap_or_default())
    }

    fn end_sign_in(&self, id: &str, result: Result<Js, Failure>) {
        let account = result.map_err(|failure| failure.to_string());
        self.sign_ins.end(id, account.and_then(|account| connected(&account)));
    }

    pub(super) async fn azure_cli_accounts(&self) -> Result<Vec<AzureCliAccount>, ProviderError> {
        list_azure_cli_accounts(&self.providers.az).await
    }

    /// Connects an account the Azure CLI already holds.
    pub(super) async fn add_azure_account(&self, upn: &str, tenant: &str) -> Result<Js, Failure> {
        let held = azure_accounts(&self.azure_cli_accounts().await?)?;
        let fields = vec![("accounts", held), ("upn", Js::str(upn)), ("tenant", Js::str(tenant))];
        let Some(found) = pick("azureAccount", fields)? else {
            return Err(Failure::Other(format!(
                "The Azure CLI has no account {upn} in tenant {tenant}. Run az login first."
            )));
        };
        let account = vec![
            ("id", Js::Str(account_id(Provider::Ado, ADO_HOST, &found.upn, Some(&found.tenant)))),
            ("provider", Js::str("ado")),
            ("host", Js::str(ADO_HOST)),
            ("login", Js::str(&found.upn)),
            ("tenant", Js::str(&found.tenant)),
            ("subscription", Js::str(&found.subscription)),
            ("displayName", Js::str(&found.upn)),
            ("source", Js::str("azure-cli")),
        ];
        self.save(account, Vec::new()).await
    }

    /// Runs `az login`, then connects the account it added.
    pub(super) fn start_azure_sign_in(&self) -> AccountSignIn {
        let (id, cancel) = self.sign_ins.start(AccountProvider::Ado, ADO_HOST);
        let before = {
            let service = self.clone();
            tokio::spawn(async move { service.azure_cli_accounts().await.unwrap_or_default() })
        };
        let (sign_ins, waiting) = (self.sign_ins.clone(), id.clone());
        let output = std::sync::Mutex::new(Some(String::new()));
        let login = (self.providers.az_login)(
            Box::new(move |text| {
                let mut output = output.lock().unwrap_or_else(|e| e.into_inner());
                let Some(so_far) = output.as_mut() else { return };
                so_far.push_str(text);
                if let Some(code) = parse_az_device_code_message(so_far) {
                    let expires_at = now_ms() + AZURE_CODE_MS;
                    let uri = &code.verification_uri;
                    sign_ins.waiting(&waiting, &code.user_code, uri, expires_at);
                    *output = None;
                }
            }),
            cancel,
        );
        let (service, started) = (self.clone(), id.clone());
        tokio::spawn(async move {
            let finished = async {
                login.await?;
                let before = before.await.unwrap_or_default();
                let after = service.azure_cli_accounts().await?;
                let fields =
                    vec![("before", azure_accounts(&before)?), ("after", azure_accounts(&after)?)];
                match pick("newAzureAccount", fields)? {
                    Some(added) => service.add_azure_account(&added.upn, &added.tenant).await,
                    None => Err(Failure::Other("az login finished but listed no account.".into())),
                }
            };
            service.end_sign_in(&started, finished.await);
        });
        self.sign_ins.get(&id).unwrap_or_default()
    }
}

fn azure_accounts(accounts: &[AzureCliAccount]) -> Result<Js, Failure> {
    let value = serde_json::to_value(accounts).map_err(|error| error.to_string())?;
    Ok(Js::from_value(&value))
}

/// The Azure CLI account that one of the core's rules picks.
fn pick(rule: &str, fields: Vec<(&str, Js)>) -> Result<Option<AzureCliAccount>, Failure> {
    let picked = accounts::run(&op(rule, fields))?;
    Ok(serde_json::from_str(&picked.to_json()).map_err(|error| error.to_string())?)
}

/// The answer for an account that was just saved.
pub(super) fn connected(account: &Js) -> Result<Account, String> {
    super::account(account).ok_or_else(|| "the account can't be read after the change".to_owned())
}
