//! The account methods of `coc.v1.SettingService` that only need the account
//! list: `ListAccounts` and `UpdateAccount`. The others check a token with its
//! provider, sign in or delete a token, all still Node's; so do `ListAccounts`
//! with `verify` or `azure_cli`, which are declined.
//!
//! The Node implementation is coc's `server/rpc/account-settings.ts`. After a
//! change Node is told (`accounts-changed`): it points agents' Git at the
//! accounts. It must also see a file become damaged or whole again, so those
//! reads are declined too, and Node words the error.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use coc_api::v1::{
    Account, AccountBinding, AccountBindingScope, AccountProvider, AccountRule, AccountSource,
    ListAccountsRequest, ListAccountsResponse, UpdateAccountRequest, UpdateAccountResponse,
};
use coc_native_core::accounts;
use coc_native_core::ralph::json::Js;

use crate::file_store::FileStore;
use crate::rpc::Upstream;
use crate::services::{Answer, Code, ConnectError, Registry};

pub const LIST: &str = "coc.v1.SettingService/ListAccounts";
pub const UPDATE: &str = "coc.v1.SettingService/UpdateAccount";

/// Node's `accounts-changed` event (`server/front-events.ts`).
const CHANGED_EVENT: &str = "accounts-changed";

pub fn register(registry: &mut Registry, node: &Upstream, store: &FileStore) {
    let service =
        Service { node: node.clone(), store: store.clone(), damaged: Arc::new(false.into()) };
    let list = service.clone();
    registry.register_unary(LIST, move |request| {
        let service = list.clone();
        async move { service.list(request).await }
    });
    registry.register_unary(UPDATE, move |request| {
        let service = service.clone();
        async move { service.update(request).await }
    });
}

fn invalid(message: &str) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

fn unknown_account() -> Answer {
    ConnectError::new(Code::NotFound, "Unknown account").into()
}

#[derive(Clone)]
struct Service {
    node: Upstream,
    store: FileStore,
    /// Whether the last read here failed.
    damaged: Arc<AtomicBool>,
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
            .map_err(|_| ConnectError::new(Code::Internal, "internal error").into())
    }

    async fn read(&self) -> Result<ListAccountsResponse, Answer> {
        let listed = self.blocking(listed).await?;
        if self.damaged.swap(listed.is_none(), Ordering::Relaxed) {
            return Err(Answer::Decline);
        }
        listed.ok_or(Answer::Decline)
    }

    async fn list(&self, req: ListAccountsRequest) -> Result<ListAccountsResponse, Answer> {
        if req.verify || req.azure_cli {
            return Err(Answer::Decline);
        }
        self.read().await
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
        // Declines a damaged file before anything is changed.
        self.read().await?;
        let id = Js::str(&account.id);
        let changed = self
            .blocking(move |data_dir| {
                let op = Js::obj(vec![("op", Js::str("setDefault")), ("id", id)]);
                accounts::change(data_dir, &op)
            })
            .await?
            .map_err(|message| ConnectError::new(Code::Internal, message))?;
        crate::rpc::send_event(&self.node, CHANGED_EVENT, &serde_json::json!({})).await;
        if !changed.truthy() {
            return Err(unknown_account());
        }
        // Declining now would have Node make the change again.
        let list = self.blocking(listed).await?.ok_or_else(|| {
            ConnectError::new(Code::Internal, "the accounts can't be read after the change")
        })?;
        let updated = list.accounts.into_iter().find(|a| a.id == account.id);
        Ok(UpdateAccountResponse { account: Some(updated.ok_or_else(unknown_account)?) })
    }
}

/// `ListAccounts`' answer from the files, or `None` for one that only Node can
/// answer: a damaged file, or a value of a type no version wrote.
fn listed(data_dir: &Path) -> Option<ListAccountsResponse> {
    let file = accounts::load(data_dir).ok()?;
    let op = Js::obj(vec![("op", Js::str("list")), ("file", file.clone())]);
    let accounts = accounts::run(&op).ok()?;
    let client_id = std::env::var(accounts::GITHUB_CLIENT_ID_ENV).ok();
    Some(ListAccountsResponse {
        accounts: each(&accounts, account)?,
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
        legacy_github_token: accounts::legacy_github_token_offered(data_dir, &file),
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
