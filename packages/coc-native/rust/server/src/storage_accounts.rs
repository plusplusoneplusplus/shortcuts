//! The cloud storage accounts people connected to share artifacts with, in
//! `<dataDir>/storage-accounts.json`. Their credentials are auth-sdk's
//! ([`microsoft`]). OneDrive is the only provider so far.
//!
//! Against a mock, everything is kept in `<dataDir>/onedrive-mock/` instead.

use std::collections::HashMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use auth::microsoft::SignInResult;
use auth::{Account, AuthError, ErrorCode};
use coc_native_core::cloud_storage::{Audience, CloudStorage, Storage, StorageError};
use coc_native_core::settings_files::write_atomic;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

pub mod microsoft;

use microsoft::{sign_in_failed, App, Microsoft};

const ACCOUNTS_FILE: &str = "storage-accounts.json";
/// How long a finished sign-in can still be asked for.
const KEPT: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageAccount {
    pub id: String,
    pub provider: String,
    pub login: String,
    pub name: String,
    /// Who its links can be for; the first one is the default.
    pub audiences: Vec<Audience>,
    /// Microsoft's names for it.
    pub account: Account,
}

#[derive(Default, Serialize, Deserialize)]
struct List {
    accounts: Vec<StorageAccount>,
}

#[derive(Clone, Debug)]
pub enum SignInState {
    Waiting { user_code: String, page: String, expires_at: u64 },
    Done(StorageAccount),
    Failed(String),
}

struct SignIn {
    state: SignInState,
    cancel: CancellationToken,
    ended: Option<Instant>,
}

/// The accounts of one data folder.
pub struct StorageAccounts {
    file: PathBuf,
    microsoft: Microsoft,
    /// The accounts in use, with their tokens.
    drives: Mutex<HashMap<String, Storage>>,
    /// Those in progress live in this process: when it ends they are gone.
    sign_ins: Mutex<HashMap<String, SignIn>>,
    changing: Mutex<()>,
}

impl StorageAccounts {
    /// Where everything about sharing with `app` is kept.
    pub fn folder(app: &App, data_dir: &Path) -> PathBuf {
        if app.is_mock() {
            data_dir.join("onedrive-mock")
        } else {
            data_dir.to_owned()
        }
    }

    pub async fn open(app: App, folder: &Path) -> Result<Self, String> {
        let microsoft = Microsoft::open(app, folder)
            .await
            .map_err(|error| format!("Can't keep storage accounts here ({:?})", error.code))?;
        Ok(Self {
            file: folder.join(ACCOUNTS_FILE),
            microsoft,
            drives: Mutex::default(),
            sign_ins: Mutex::default(),
            changing: Mutex::default(),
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
    pub fn storage(&self, account: &StorageAccount) -> Result<Storage, StorageError> {
        let mut drives = self.drives.lock();
        if let Some(drive) = drives.get(&account.id) {
            return Ok(drive.clone());
        }
        let drive: Storage = Arc::new(self.microsoft.drive(&account.id, account.account.clone())?);
        drives.insert(account.id.clone(), drive.clone());
        Ok(drive)
    }

    /// Signs out and forgets the account. What it shared stays shared.
    pub async fn disconnect(&self, account: &StorageAccount) -> Result<(), String> {
        let forgotten = self.microsoft.forget(account.account.clone()).await;
        forgotten.map_err(|error| format!("Can't sign out ({:?})", error.code))?;
        self.drives.lock().remove(&account.id);
        self.change(|accounts| accounts.retain(|known| known.id != account.id))
    }

    /// Asks Microsoft for a code, and waits in the background until the person
    /// entered it. Answers the sign-in's id.
    pub async fn start_sign_in(self: &Arc<Self>) -> Result<String, String> {
        let failed = |error: AuthError| sign_in_failed(&error);
        let flow = self.microsoft.sign_in().map_err(failed)?;
        let asked = flow.begin_device().await.map_err(failed)?;
        let state = SignInState::Waiting {
            user_code: asked.user_code.unwrap_or_default(),
            page: self.microsoft.app.page(asked.verification_uri.unwrap_or_default()),
            expires_at: asked.expires_at,
        };
        let (id, cancel) = (uuid::Uuid::new_v4().to_string(), CancellationToken::new());
        {
            let mut sign_ins = self.sign_ins.lock();
            sign_ins.retain(|_, one| one.ended.is_none_or(|ended| ended.elapsed() <= KEPT));
            sign_ins.insert(id.clone(), SignIn { state, cancel: cancel.clone(), ended: None });
        }
        let (accounts, sign_in) = (self.clone(), id.clone());
        tokio::spawn(async move {
            let waiting = flow.wait();
            tokio::pin!(waiting);
            // Awaited to its end also when cancelled: it may just have stored
            // the credential.
            let signed_in = tokio::select! {
                signed_in = &mut waiting => signed_in,
                () = cancel.cancelled() => {
                    flow.cancel();
                    waiting.await
                }
            };
            let done = match signed_in {
                Ok(signed_in) => accounts.connect(signed_in, &cancel).await,
                Err(error) => Err(sign_in_failed(&error)),
            };
            if let Some(entry) = accounts.sign_ins.lock().get_mut(&sign_in) {
                entry.state = done.map_or_else(SignInState::Failed, SignInState::Done);
                entry.ended = Some(Instant::now());
            }
        });
        Ok(id)
    }

    /// Lists who signed in. When that fails, the new credential goes again.
    async fn connect(
        &self,
        signed_in: SignInResult,
        cancel: &CancellationToken,
    ) -> Result<StorageAccount, String> {
        let account = signed_in.account;
        let id = format!("onedrive.{}.{}", account.tenant, account.id);
        let connected = match self.look_up(&id, &account).await {
            _ if cancel.is_cancelled() => {
                Err(sign_in_failed(&AuthError::new(ErrorCode::Cancelled)))
            }
            Ok(found) => self
                .change(|accounts| match accounts.iter_mut().find(|known| known.id == id) {
                    Some(known) => *known = found.clone(),
                    None => accounts.push(found.clone()),
                })
                .map(|()| found),
            Err(error) => Err(error.message),
        };
        // It may hold a token of the sign-in before.
        self.drives.lock().remove(&id);
        if connected.is_err() && self.find(&id).is_ok_and(|known| known.is_none()) {
            let forgotten = self.microsoft.forget(account).await;
            forgotten.map_err(|error| sign_in_failed(&error))?;
        }
        connected
    }

    async fn look_up(&self, id: &str, account: &Account) -> Result<StorageAccount, StorageError> {
        let drive = self.microsoft.drive(id, account.clone())?;
        let (owner, audiences) = (drive.owner().await?, drive.audiences().await?);
        Ok(StorageAccount {
            id: id.to_owned(),
            provider: drive.provider().to_owned(),
            login: owner.login,
            name: owner.name,
            audiences,
            account: account.clone(),
        })
    }

    pub fn sign_in(&self, id: &str) -> Option<SignInState> {
        self.sign_ins.lock().get(id).map(|sign_in| sign_in.state.clone())
    }

    /// False when there is no such sign-in.
    pub fn cancel_sign_in(&self, id: &str) -> bool {
        self.sign_ins.lock().remove(id).map(|sign_in| sign_in.cancel.cancel()).is_some()
    }
}
