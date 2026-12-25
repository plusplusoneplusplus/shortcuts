//! The account methods of `coc.v1.SettingService`. This file maps them to
//! messages; `connect` talks to the providers, `access` checks what a token can
//! do and `sign_ins` holds the device sign-ins in progress.
//!
//! The Node implementation is coc's `server/rpc/account-settings.ts`. After a
//! change Node is told (`accounts-changed`): it points agents' Git at the
//! accounts. It is told too when a read here finds the file damaged or whole
//! again. Every method that needs the list reads it first, so a damaged file is
//! an error before anything is changed.
//!
//! Each request runs in its own task, so a client that goes away never leaves a
//! token without its account. `tests/account_sign_in.rs` covers the methods with
//! stand-in providers.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use auth::Secret;
use coc_api::v1::create_account_request::Source;
use coc_api::v1::{
    Account, AccountAccess, AccountBinding, AccountBindingScope, AccountProvider, AccountRule,
    AccountSource, AzureCliAccount, CheckAccountAccessRequest, CheckAccountAccessResponse,
    CreateAccountRequest, CreateAccountResponse, DeleteAccountRequest, DeleteAccountResponse,
    DeleteAccountSignInRequest, DeleteAccountSignInResponse, GetAccountSignInRequest,
    GetAccountSignInResponse, ListAccountsRequest, ListAccountsResponse, TokenPushState,
    TokenRepoAccess, UpdateAccountRequest, UpdateAccountResponse,
};
use coc_native_core::accounts;
use coc_native_core::providers::accounts::GitHubAuthError;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;

use crate::credentials::stored_token;
use crate::file_store::FileStore;
use crate::rpc::{self, Upstream};
use crate::services::{Answer, Code, ConnectError, Registry};
use connect::{connected, Failure};
use sign_ins::SignIns;

mod access;
mod connect;
mod sign_ins;

pub use connect::Providers;

/// Node's `accounts-changed` event (`server/front-events.ts`).
const CHANGED_EVENT: &str = "accounts-changed";
const GITHUB: &str = "github.com";

/// Serve the account methods. `providers` is what they call outside CoC.
/// Answers what the account settings (`services/setting_keys.rs`) work on.
pub fn register(
    registry: &mut Registry,
    node: &Upstream,
    store: &FileStore,
    providers: Providers,
) -> Service {
    let service = Service {
        node: node.clone(),
        store: store.clone(),
        damaged: Arc::default(),
        providers: Arc::new(providers),
        sign_ins: SignIns::default(),
    };
    macro_rules! serve {
        ($method:literal, $handler:ident) => {
            let handler = service.clone();
            registry.register_unary(concat!("coc.v1.SettingService/", $method), move |request| {
                let service = handler.clone();
                // Its own task: a client that goes away must not stop a
                // change halfway.
                let work = tokio::spawn(async move { service.$handler(request).await });
                async move { work.await.unwrap_or_else(|_| Err(internal("internal error"))) }
            });
        };
    }
    serve!("ListAccounts", list);
    serve!("CreateAccount", create);
    serve!("CheckAccountAccess", check_access);
    serve!("GetAccountSignIn", get_sign_in);
    serve!("DeleteAccountSignIn", delete_sign_in);
    serve!("UpdateAccount", update);
    serve!("DeleteAccount", delete);
    service
}

fn internal(message: &str) -> Answer {
    ConnectError::new(Code::Internal, message).into()
}

fn failed_precondition(message: &str) -> Answer {
    ConnectError::new(Code::FailedPrecondition, message).into()
}

fn invalid(message: &str) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

fn unknown_account() -> Answer {
    ConnectError::new(Code::NotFound, "Unknown account").into()
}

#[derive(Clone)]
pub struct Service {
    node: Upstream,
    store: FileStore,
    /// Whether the last read here failed.
    damaged: Arc<AtomicBool>,
    providers: Arc<Providers>,
    sign_ins: SignIns,
}

impl Service {
    /// Run `work` on the data directory, off the async threads. Declines until
    /// Node has opened the store.
    async fn blocking<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Path) -> T + Send + 'static,
    ) -> Result<T, Answer> {
        let data_dir = self.store.data_dir().ok_or(Answer::Decline)?.to_owned();
        tokio::task::spawn_blocking(move || work(Path::new(&data_dir)))
            .await
            .map_err(|_| internal("internal error"))
    }

    async fn read(&self) -> Result<ListAccountsResponse, Answer> {
        let listed = self.blocking(listed).await?;
        if self.damaged.swap(listed.is_err(), Ordering::Relaxed) != listed.is_err() {
            rpc::send_event(&self.node, CHANGED_EVENT, &serde_json::json!({})).await;
        }
        listed.map_err(|error| internal(&error))?.ok_or(Answer::Decline)
    }

    /// The list after a change here. Declining now would have Node make the
    /// change again.
    async fn read_changed(&self) -> Result<ListAccountsResponse, Answer> {
        let list = self.blocking(listed).await?;
        list.map_err(|error| internal(&error))?
            .ok_or_else(|| internal("the accounts can't be read after the change"))
    }

    /// The accounts with their rules and bindings; Declines what Node answers.
    pub async fn listing(&self) -> Result<ListAccountsResponse, Answer> {
        self.read().await
    }

    /// Replaces the rules, or answers the patterns that can't be one.
    pub async fn set_rules(&self, rules: Js) -> Result<Vec<String>, Answer> {
        let refused = self.change("setRules", vec![("rules", rules)]).await?;
        Ok(each(&refused, |pattern| Some(pattern.js_string())).unwrap_or_default())
    }

    /// Sets, or with `None` clears, what a repo or project uses on a host.
    pub async fn set_binding(
        &self,
        scope: AccountBindingScope,
        key: &str,
        host: &str,
        login: Option<&str>,
    ) -> Result<(), Answer> {
        let scope = if scope == AccountBindingScope::Project { "project" } else { "repo" };
        let (scope, key, host) = (Js::str(scope), Js::str(key), Js::str(host));
        let login = login.map_or(Js::Null, Js::str);
        let fields = vec![("scope", scope), ("key", key), ("host", host), ("login", login)];
        self.change("setBinding", fields).await?;
        Ok(())
    }

    async fn list(&self, req: ListAccountsRequest) -> Result<ListAccountsResponse, Answer> {
        let mut list = self.read().await?;
        if req.verify {
            self.verify(&list.accounts).await?;
            list = self.read_changed().await?;
        }
        if req.azure_cli {
            match self.azure_cli_accounts().await {
                Ok(held) => {
                    let account = |a: coc_native_core::providers::accounts::AzureCliAccount| {
                        AzureCliAccount {
                            upn: a.upn,
                            tenant: a.tenant,
                            subscription: a.subscription,
                            label: a.label.unwrap_or_default(),
                            is_active: a.is_active,
                        }
                    };
                    list.azure_cli_accounts = held.into_iter().map(account).collect();
                }
                Err(error) => {
                    list.azure_cli_error = format!("Could not run the Azure CLI: {error}");
                }
            }
        }
        Ok(list)
    }

    /// Asks GitHub about every GitHub account and marks the ones it refuses.
    async fn verify(&self, accounts: &[Account]) -> Result<(), Failure> {
        let store = self.token_store().await?;
        for account in accounts.iter().filter(|a| a.provider() == AccountProvider::Github) {
            // A locked secret store says nothing about the sign-in.
            let Ok(token) = stored_token(&store, &account.id).await else { continue };
            let needs_sign_in = match token {
                None => true,
                Some(token) => self
                    .github_user(&token, &account.host)
                    .await
                    .is_err_and(|error| error.status == Some(401)),
            };
            let fields = vec![("id", Js::str(&account.id)), ("value", needs_sign_in.into())];
            self.change("setNeedsSignIn", fields).await?;
        }
        Ok(())
    }

    async fn create(&self, req: CreateAccountRequest) -> Result<CreateAccountResponse, Answer> {
        self.read().await?;
        let host = |host: &str| match js_trim(host) {
            "" => GITHUB.to_owned(),
            host => host.to_lowercase(),
        };
        match req.source {
            Some(Source::GithubToken(source)) => {
                let token = Secret::new(js_trim(&source.token).to_owned());
                if token.expose().is_empty() {
                    return Err(invalid("token must be a non-empty string"));
                }
                self.add_token(&host(&source.host), token).await
            }
            Some(Source::GithubLegacyImport(_)) => {
                let token = self
                    .blocking(|data_dir| {
                        accounts::legacy_github_token(data_dir, &accounts::load(data_dir).ok()?)
                    })
                    .await?
                    .ok_or_else(|| failed_precondition("There is no old GitHub token to import, or a GitHub account is already connected."))?;
                self.add_token(GITHUB, Secret::new(token)).await
            }
            Some(Source::AzureCli(source)) => {
                let (upn, tenant) = (js_trim(&source.upn), js_trim(&source.tenant));
                if upn.is_empty() || tenant.is_empty() {
                    return Err(invalid("upn and tenant are required"));
                }
                let account = self.add_azure_account(upn, tenant).await?;
                let account = Some(connected(&account).map_err(Failure::Other)?);
                Ok(CreateAccountResponse { account, ..Default::default() })
            }
            Some(Source::GithubSignIn(source)) => {
                let sign_in = Some(self.start_github_sign_in(&host(&source.host)).await?);
                Ok(CreateAccountResponse { sign_in, ..Default::default() })
            }
            Some(Source::AzureCliSignIn(_)) => {
                let sign_in = Some(self.start_azure_sign_in());
                Ok(CreateAccountResponse { sign_in, ..Default::default() })
            }
            Some(Source::GithubCliImport(_)) => {
                let (imported, failed) = self.import_gh_accounts().await?;
                let imported: Result<_, _> = imported.iter().map(connected).collect();
                let imported = imported.map_err(Failure::Other)?;
                Ok(CreateAccountResponse { imported, failed, ..Default::default() })
            }
            None => Err(invalid("source is required")),
        }
    }

    async fn add_token(&self, host: &str, token: Secret) -> Result<CreateAccountResponse, Answer> {
        let account = self.add_github_token(host, &token, "pat").await?;
        let account = connected(&account).map_err(Failure::Other)?;
        let access = self.access(&token, host, account.scopes.clone()).await?;
        Ok(CreateAccountResponse {
            account: Some(account),
            access: Some(access),
            ..Default::default()
        })
    }

    /// What `token` can do on `host` and in this server's repos there.
    async fn access(
        &self,
        token: &Secret,
        host: &str,
        scopes: Vec<String>,
    ) -> Result<AccountAccess, Failure> {
        // Without the repos the scopes still tell.
        // `owner/name` of every repo on this server whose GitHub remote is on `host`.
        let body = serde_json::json!({ "host": host });
        let repos: Vec<String> =
            rpc::query_as(&self.node, "github-repos", &body).await.unwrap_or_default();
        let fetch = &self.providers.direct_fetch;
        let access = access::inspect(fetch, token, host, scopes, repos).await?;
        account_access(&access)
            .ok_or_else(|| Failure::Other("the token's access can't be read".into()))
    }

    async fn check_access(
        &self,
        req: CheckAccountAccessRequest,
    ) -> Result<CheckAccountAccessResponse, Answer> {
        let account = self.github_account(&req.id).await?.ok_or_else(unknown_account)?;
        let unreachable = |failure: Failure| {
            let message = format!("GitHub could not be reached: {failure}");
            Answer::from(ConnectError::new(Code::Unavailable, message))
        };
        let store = self.token_store().await.map_err(unreachable)?;
        let token = stored_token(&store, &account.id)
            .await
            .map_err(|error| unreachable(error.into()))?
            .ok_or_else(|| failed_precondition("This account has no token. Add a new one."))?;
        let user = match self.github_user(&token, &account.host).await {
            Ok(user) => user,
            Err(GitHubAuthError { status: Some(401), .. }) => {
                return Err(failed_precondition(
                    "GitHub no longer accepts this token. Add a new one.",
                ));
            }
            Err(error) => return Err(unreachable(error.into())),
        };
        let access = self.access(&token, &account.host, user.scopes).await.map_err(unreachable)?;
        Ok(CheckAccountAccessResponse { access: Some(access) })
    }

    async fn github_account(&self, id: &str) -> Result<Option<Account>, Answer> {
        let github = |a: &Account| a.id == id && a.provider() == AccountProvider::Github;
        Ok(self.read().await?.accounts.into_iter().find(github))
    }

    async fn get_sign_in(
        &self,
        req: GetAccountSignInRequest,
    ) -> Result<GetAccountSignInResponse, Answer> {
        let sign_in = self.sign_ins.get(&req.id).ok_or_else(|| self.unknown_sign_in())?;
        Ok(GetAccountSignInResponse { sign_in: Some(sign_in) })
    }

    /// Node has its own sign-ins while it owns the store.
    fn unknown_sign_in(&self) -> Answer {
        match self.store.data_dir() {
            Some(_) => ConnectError::new(Code::NotFound, "Unknown sign-in").into(),
            None => Answer::Decline,
        }
    }

    async fn delete_sign_in(
        &self,
        req: DeleteAccountSignInRequest,
    ) -> Result<DeleteAccountSignInResponse, Answer> {
        if self.sign_ins.cancel(&req.id) {
            Ok(DeleteAccountSignInResponse {})
        } else {
            Err(self.unknown_sign_in())
        }
    }

    async fn delete(&self, req: DeleteAccountRequest) -> Result<DeleteAccountResponse, Answer> {
        // The token first: if it can't be deleted, the account stays listed.
        if self.github_account(&req.id).await?.is_some() {
            let deleted = self.token_store().await?.delete(&req.id).await;
            deleted.map_err(Failure::from)?;
        }
        let removed = self.change("remove", vec![("id", Js::str(&req.id))]).await?;
        if removed.truthy() {
            Ok(DeleteAccountResponse {})
        } else {
            Err(unknown_account())
        }
    }

    async fn update(&self, req: UpdateAccountRequest) -> Result<UpdateAccountResponse, Answer> {
        let paths = req.update_mask.unwrap_or_default().paths;
        if paths.is_empty() || paths.iter().any(|path| path != "is_default" && path != "isDefault")
        {
            return Err(invalid("update_mask must be \"is_default\""));
        }
        let account = req.account.unwrap_or_default();
        if account.id.is_empty() {
            return Err(invalid("account.id is required"));
        }
        if !account.is_default {
            return Err(invalid(
                "is_default can only be set; make another account the default instead",
            ));
        }
        // Refuses a damaged file before anything is changed.
        self.read().await?;
        let changed = self.change("setDefault", vec![("id", Js::str(&account.id))]).await?;
        if !changed.truthy() {
            return Err(unknown_account());
        }
        let list = self.read_changed().await?;
        let updated = list.accounts.into_iter().find(|a| a.id == account.id);
        Ok(UpdateAccountResponse { account: Some(updated.ok_or_else(unknown_account)?) })
    }
}

/// `ListAccounts`' answer from the files, or the error of a damaged file.
/// `None`: it holds a value of a type no version wrote, which Node answers.
fn listed(data_dir: &Path) -> Result<Option<ListAccountsResponse>, String> {
    let file = accounts::load(data_dir)?;
    let op = Js::obj(vec![("op", Js::str("list")), ("file", file.clone())]);
    let accounts = accounts::run(&op)?;
    Ok(list_message(data_dir, &file, &accounts))
}

fn list_message(data_dir: &Path, file: &Js, list: &Js) -> Option<ListAccountsResponse> {
    let client_id = std::env::var(accounts::GITHUB_CLIENT_ID_ENV).ok();
    Some(ListAccountsResponse {
        accounts: each(list, account)?,
        rules: each(&file.prop("rules"), |rule| {
            Some(AccountRule { pattern: string(rule, "pattern")?, login: string(rule, "login")? })
        })?,
        bindings: each(&file.prop("bindings"), |binding| {
            let scope = match string(binding, "scope")?.as_str() {
                "repo" => AccountBindingScope::Repo,
                "project" => AccountBindingScope::Project,
                _ => return None,
            };
            Some(AccountBinding {
                scope: scope.into(),
                key: string(binding, "key")?,
                host: string(binding, "host")?,
                login: string(binding, "login")?,
            })
        })?,
        github_sign_in: accounts::github_client_id(client_id.as_deref()).is_some(),
        legacy_github_token: accounts::legacy_github_token(data_dir, file).is_some(),
        ..Default::default()
    })
}

fn account(account: &Js) -> Option<Account> {
    let provider = match string(account, "provider")?.as_str() {
        "github" => AccountProvider::Github,
        "ado" => AccountProvider::Ado,
        _ => AccountProvider::Unspecified,
    };
    let source = match string(account, "source")?.as_str() {
        "oauth" => AccountSource::Oauth,
        "pat" => AccountSource::Pat,
        "gh-cli" => AccountSource::GhCli,
        "azure-cli" => AccountSource::AzureCli,
        _ => AccountSource::Unspecified,
    };
    let scopes = match account.prop("scopes") {
        scopes if scopes.is_nullish() => Vec::new(),
        scopes => each(&scopes, |scope| match scope {
            Js::Str(scope) => Some(scope.clone()),
            _ => None,
        })?,
    };
    Some(Account {
        id: string(account, "id")?,
        provider: provider.into(),
        host: string(account, "host")?,
        login: string(account, "login")?,
        display_name: optional(account, "displayName")?,
        avatar_url: optional(account, "avatarUrl")?,
        source: source.into(),
        tenant: optional(account, "tenant")?,
        scopes,
        needs_sign_in: account.prop("needsSignIn") == Js::Bool(true),
        is_default: account.prop("isDefault") == Js::Bool(true),
    })
}

/// `accounts::run`'s `tokenAccess` answer as the message.
fn account_access(access: &Js) -> Option<AccountAccess> {
    let text = |value: &Js| match value {
        Js::Str(text) => Some(text.clone()),
        _ => None,
    };
    Some(AccountAccess {
        token_kind: string(access, "tokenKind")?,
        scopes: each(&access.prop("scopes"), text)?,
        per_repository: access.prop("perRepository") == Js::Bool(true),
        warnings: each(&access.prop("warnings"), text)?,
        repos: each(&access.prop("repos"), |entry| {
            let push = match string(entry, "push")?.as_str() {
                "can-push" => TokenPushState::CanPush,
                "read-only" => TokenPushState::ReadOnly,
                _ => TokenPushState::Unknown,
            };
            Some(TokenRepoAccess { repo: string(entry, "repo")?, push: push.into() })
        })?,
    })
}

fn each<T>(list: &Js, item: impl Fn(&Js) -> Option<T>) -> Option<Vec<T>> {
    match list {
        Js::Arr(items) => items.iter().map(item).collect(),
        _ => None,
    }
}

fn string(value: &Js, key: &str) -> Option<String> {
    match value.prop(key) {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

/// `value[key] ?? ''`.
fn optional(value: &Js, key: &str) -> Option<String> {
    if value.prop(key).is_nullish() {
        Some(String::new())
    } else {
        string(value, key)
    }
}
