//! CoC's plugin store with the connected accounts: what ExtensionService and
//! `coc plugin` run its operations on.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use coc_native_core::plugins::github::{http_get, HttpAnswer, PluginHost, RepoToken};
use coc_native_core::plugins::state::read_state;
use coc_native_core::plugins::store::{self, PluginStore};
use coc_native_core::plugins::{PluginError, PluginErrorKind};
use coc_native_core::providers::accounts::AccountContext;
use coc_native_core::providers::util::iso_from_millis;
use coc_native_core::transcripts::json::Json;
use serde_json::Value;

use super::git_run::now_ms;
use crate::credentials::{AccountScope, CredentialError, Credentials};

/// The store of a folder, which keeps the previews it read.
fn store_at(root: &str) -> Arc<PluginStore> {
    static STORES: LazyLock<Mutex<HashMap<String, Arc<PluginStore>>>> = LazyLock::new(Mutex::default);
    let mut stores = STORES.lock().unwrap_or_else(PoisonError::into_inner);
    let store = stores.entry(root.to_owned()).or_insert_with(|| Arc::new(PluginStore::new(root)));
    Arc::clone(store)
}

/// The plugin store, and what its operations need to run.
#[derive(Clone)]
pub struct Plugins {
    pub root: String,
    pub scope: AccountScope,
    /// The working and home directories, for the path of a local plugin.
    pub cwd: String,
    pub home: String,
}

impl Plugins {
    pub fn state(&self) -> Json {
        read_state(&self.root)
    }

    /// Run a store operation on this thread, which must not be the runtime's.
    pub fn run_here(
        &self,
        runtime: &tokio::runtime::Handle,
        op: &str,
        args: &Value,
    ) -> Result<Json, PluginError> {
        let args = Json::parse(&args.to_string()).expect("JSON text parses");
        let host = GitHub { runtime, scope: &self.scope };
        let context = store::Context {
            host: &host,
            cwd: &self.cwd,
            home: &self.home,
            now: &iso_from_millis(now_ms()),
        };
        store_at(&self.root).run(op, &args, &context)
    }
}

/// Reads GitHub with the connected account of each repo. A chosen account that
/// is not signed in is [`PluginErrorKind::Host`].
struct GitHub<'a> {
    runtime: &'a tokio::runtime::Handle,
    scope: &'a AccountScope,
}

impl PluginHost for GitHub<'_> {
    fn token(&self, remote_url: &str) -> Result<RepoToken, PluginError> {
        let context = AccountContext { remote_url: remote_url.to_owned(), ..Default::default() };
        let credentials = Credentials::default();
        match self.runtime.block_on(credentials.find(self.scope, &context)) {
            Ok(None) => Ok(RepoToken::default()),
            Ok(Some(found)) => Ok(RepoToken {
                token: Some(found.token.expose().to_owned()),
                login: Some(found.account.login),
            }),
            Err(error @ CredentialError::NotSignedIn { .. }) => {
                Err(PluginError { kind: PluginErrorKind::Host(0), message: error.to_string() })
            }
            Err(error) => Err(PluginError::other(error.to_string())),
        }
    }

    fn get(&self, url: &str, headers: &[(&str, String)]) -> Result<HttpAnswer, PluginError> {
        self.runtime.block_on(http_get(url, headers))
    }
}
