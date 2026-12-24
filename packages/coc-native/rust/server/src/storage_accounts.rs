//! The cloud storage accounts people connected to share artifacts with, in
//! `<dataDir>/storage-accounts.json`. Connecting and the credentials are the
//! provider's ([`provider`]): [`microsoft`] and [`buckets`].
//!
//! Against a mock, everything is kept in `<dataDir>/storage-mock/` instead.

use std::collections::HashMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use coc_native_core::cloud_storage::buckets::Service;
use coc_native_core::cloud_storage::{Audience, Storage, StorageError, StorageErrorKind, Stored};
use coc_native_core::settings_files::write_atomic;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

pub mod buckets;
pub mod microsoft;
pub mod provider;

use provider::{Form, Provider, SignInPage, SignedIn, StorageApp};

const ACCOUNTS_FILE: &str = "storage-accounts.json";
/// How long a finished sign-in can still be asked for.
const KEPT: Duration = Duration::from_secs(30 * 60);

/// The providers that this server is set up for, which buckets always are. With a mock among them, only
/// the mocks.
pub fn apps() -> Vec<Arc<dyn StorageApp>> {
    let app = microsoft::App::from_env().map(|app| Arc::new(app) as Arc<dyn StorageApp>);
    let buckets = [Service::S3, Service::Azure, Service::Google]
        .map(|service| Arc::new(buckets::App::new(service)) as Arc<dyn StorageApp>);
    let mut apps: Vec<_> = app.into_iter().chain(buckets).collect();
    let has_mock = has_mock(&apps);
    apps.retain(|app| app.is_mock() == has_mock);
    apps
}

fn has_mock(apps: &[Arc<dyn StorageApp>]) -> bool {
    apps.iter().any(|app| app.is_mock())
}

/// Where everything about sharing with `apps` is kept.
pub fn folder(apps: &[Arc<dyn StorageApp>], data_dir: &Path) -> PathBuf {
    if has_mock(apps) {
        data_dir.join("storage-mock")
    } else {
        data_dir.to_owned()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageAccount {
    pub id: String,
    pub provider: String,
    pub login: String,
    pub name: String,
    /// Who its links can be for; the first one is the default.
    pub audiences: Vec<Audience>,
    /// Its links end by themselves.
    #[serde(default)]
    pub links_expire: bool,
    /// What the provider finds its credential with.
    pub credential: Value,
}

#[derive(Default, Serialize, Deserialize)]
struct List {
    accounts: Vec<StorageAccount>,
}

#[derive(Clone, Debug)]
pub enum SignInState {
    /// Without a `user_code`, for the code that the page shows.
    Waiting {
        user_code: Option<String>,
        page: String,
        expires_at: u64,
    },
    Done(StorageAccount),
    Failed(String),
}

struct SignIn {
    provider: &'static str,
    state: SignInState,
    /// Takes the code that the provider's page shows, once.
    code: Option<oneshot::Sender<String>>,
    cancel: CancellationToken,
    ended: Option<Instant>,
}

/// The accounts of one data folder.
pub struct StorageAccounts {
    file: PathBuf,
    providers: Vec<Arc<dyn Provider>>,
    /// The accounts in use, with their tokens.
    storages: tokio::sync::Mutex<HashMap<String, Storage>>,
    /// Those in progress live in this process: when it ends they are gone.
    sign_ins: Mutex<HashMap<String, SignIn>>,
    changing: Mutex<()>,
}

impl StorageAccounts {
    pub async fn open(apps: &[Arc<dyn StorageApp>], folder: &Path) -> Result<Self, String> {
        let mut providers = Vec::new();
        for app in apps {
            providers.push(app.open(folder).await?);
        }
        Ok(Self {
            file: folder.join(ACCOUNTS_FILE),
            providers,
            storages: tokio::sync::Mutex::default(),
            sign_ins: Mutex::default(),
            changing: Mutex::default(),
        })
    }

    pub fn providers(&self) -> &[Arc<dyn Provider>] {
        &self.providers
    }

    /// The provider of an account, which this server may not have any more.
    fn provider_of(&self, account: &StorageAccount) -> Stored<&Arc<dyn Provider>> {
        let known = self.providers.iter().find(|provider| provider.id() == account.provider);
        known.ok_or_else(|| {
            let why = format!("This server isn't set up for {} any more", account.provider);
            StorageError::new(StorageErrorKind::Unavailable, why)
        })
    }

    pub fn list(&self) -> Result<Vec<StorageAccount>, String> {
        let failed = |why: String| format!("Can't read {ACCOUNTS_FILE}: {why}");
        match std::fs::read(&self.file) {
            Ok(text) => serde_json::from_slice::<List>(&text)
                .map(|list| list.accounts)
                .map_err(|error| failed(error.to_string())),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(failed(error.to_string())),
        }
    }

    pub fn find(&self, id: &str) -> Result<Option<StorageAccount>, String> {
        Ok(self.list()?.into_iter().find(|account| account.id == id))
    }

    fn change(&self, edit: impl FnOnce(&mut Vec<StorageAccount>)) -> Result<(), String> {
        let _changing = self.changing.lock();
        let mut list = List { accounts: self.list()? };
        edit(&mut list.accounts);
        let text = serde_json::to_string_pretty(&list).map_err(|error| error.to_string())?;
        write_atomic(&self.file.to_string_lossy(), &text)
    }

    /// The storage of a connected account.
    pub async fn storage(&self, account: &StorageAccount) -> Stored<Storage> {
        let mut storages = self.storages.lock().await;
        if let Some(storage) = storages.get(&account.id) {
            return Ok(storage.clone());
        }
        let provider = self.provider_of(account)?;
        let storage = provider.storage(&account.id, &account.credential).await?;
        storages.insert(account.id.clone(), storage.clone());
        Ok(storage)
    }

    /// Signs out and forgets the account. What it shared stays shared.
    pub async fn disconnect(&self, account: &StorageAccount) -> Result<(), String> {
        let provider = self.provider_of(account).map_err(|error| error.message)?;
        provider.forget(&account.credential).await?;
        self.storages.lock().await.remove(&account.id);
        self.change(|accounts| accounts.retain(|known| known.id != account.id))
    }

    /// Starts signing in at `provider`, and waits in the background until the
    /// person did. Answers the sign-in's id.
    pub async fn start_sign_in(
        self: &Arc<Self>,
        provider: &Arc<dyn Provider>,
        page: &dyn SignInPage,
    ) -> Result<String, String> {
        let asked = page.sign_in().await?;
        let (code, entered) = oneshot::channel();
        let code = asked.user_code.is_none().then_some(code);
        let state = SignInState::Waiting {
            user_code: asked.user_code,
            page: asked.page,
            expires_at: asked.expires_at,
        };
        let (id, cancel) = (uuid::Uuid::new_v4().to_string(), CancellationToken::new());
        {
            let mut sign_ins = self.sign_ins.lock();
            sign_ins.retain(|_, one| one.ended.is_none_or(|ended| ended.elapsed() <= KEPT));
            let (provider, cancel) = (provider.id(), cancel.clone());
            sign_ins.insert(id.clone(), SignIn { provider, state, code, cancel, ended: None });
        }
        let (accounts, provider, sign_in) = (self.clone(), provider.clone(), id.clone());
        tokio::spawn(async move {
            let done = match asked.waiting.finish(entered, &cancel).await {
                Ok(signed_in) => accounts.connect(provider.as_ref(), signed_in, &cancel).await,
                Err(error) => Err(error),
            };
            if let Some(entry) = accounts.sign_ins.lock().get_mut(&sign_in) {
                entry.state = done.map_or_else(SignInState::Failed, SignInState::Done);
                entry.ended = Some(Instant::now());
            }
        });
        Ok(id)
    }

    /// Connects the account that `answers` to the provider's `form` open.
    pub async fn create(
        &self,
        provider: &dyn Provider,
        form: &dyn Form,
        answers: &HashMap<String, String>,
        links_expire: bool,
    ) -> Stored<StorageAccount> {
        let signed_in = form.connect(answers, links_expire).await?;
        let connected = self.connect(provider, signed_in, &CancellationToken::new()).await;
        connected.map_err(|why| StorageError::new(StorageErrorKind::Unavailable, why))
    }

    /// Lists who signed in. When that fails, the new credential goes again.
    async fn connect(
        &self,
        provider: &dyn Provider,
        signed_in: SignedIn,
        cancel: &CancellationToken,
    ) -> Result<StorageAccount, String> {
        let credential = signed_in.credential;
        let id = format!("{}.{}", provider.id(), signed_in.id);
        let connected = match look_up(provider, &id, &credential).await {
            _ if cancel.is_cancelled() => Err("The sign-in was cancelled".to_owned()),
            Ok(found) => self
                .change(|accounts| match accounts.iter_mut().find(|known| known.id == id) {
                    Some(known) => *known = found.clone(),
                    None => accounts.push(found.clone()),
                })
                .map(|()| found),
            Err(error) => Err(error.message),
        };
        // It may hold a token of the sign-in before.
        self.storages.lock().await.remove(&id);
        if connected.is_err() && self.find(&id).is_ok_and(|known| known.is_none()) {
            provider.forget(&credential).await?;
        }
        connected
    }

    /// Its provider's id, and how far it is.
    pub fn sign_in(&self, id: &str) -> Option<(&'static str, SignInState)> {
        self.sign_ins.lock().get(id).map(|sign_in| (sign_in.provider, sign_in.state.clone()))
    }

    /// Enters the code that the provider's page showed. False when there is no
    /// sign-in that waits for one.
    pub fn answer_sign_in(&self, id: &str, code: String) -> bool {
        let taker = self.sign_ins.lock().get_mut(id).and_then(|sign_in| sign_in.code.take());
        taker.is_some_and(|taker| taker.send(code).is_ok())
    }

    /// False when there is no such sign-in.
    pub fn cancel_sign_in(&self, id: &str) -> bool {
        self.sign_ins.lock().remove(id).map(|sign_in| sign_in.cancel.cancel()).is_some()
    }
}

async fn look_up(provider: &dyn Provider, id: &str, credential: &Value) -> Stored<StorageAccount> {
    let storage = provider.storage(id, credential).await?;
    let (owner, audiences) = (storage.owner().await?, storage.audiences().await?);
    Ok(StorageAccount {
        id: id.to_owned(),
        provider: provider.id().to_owned(),
        login: owner.login,
        name: owner.name,
        audiences,
        links_expire: storage.links_expire(),
        credential: credential.clone(),
    })
}
