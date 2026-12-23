//! The device-code sign-ins in progress. They live in this process: when it
//! ends, a sign-in that nobody approved yet is gone.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use coc_api::v1::{Account, AccountProvider, AccountSignIn, AccountSignInState};
use tokio_util::sync::CancellationToken;

/// How long a finished sign-in can still be asked for.
const KEPT: Duration = Duration::from_secs(30 * 60);

struct Entry {
    sign_in: AccountSignIn,
    cancel: CancellationToken,
    ended: Option<Instant>,
}

#[derive(Clone, Default)]
pub struct SignIns(Arc<Mutex<HashMap<String, Entry>>>);

impl SignIns {
    fn entries(&self) -> MutexGuard<'_, HashMap<String, Entry>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Adds a sign-in that is starting; answers its id and what cancels it.
    pub fn start(&self, provider: AccountProvider, host: &str) -> (String, CancellationToken) {
        let (id, cancel) = (uuid::Uuid::new_v4().to_string(), CancellationToken::new());
        let sign_in = AccountSignIn {
            id: id.clone(),
            provider: provider.into(),
            host: host.to_owned(),
            state: AccountSignInState::Starting.into(),
            ..Default::default()
        };
        let mut entries = self.entries();
        entries.retain(|_, entry| entry.ended.is_none_or(|ended| ended.elapsed() <= KEPT));
        entries.insert(id.clone(), Entry { sign_in, cancel: cancel.clone(), ended: None });
        (id, cancel)
    }

    /// The person must enter `user_code` at `verification_uri`.
    pub fn waiting(&self, id: &str, user_code: &str, verification_uri: &str, expires_at: i64) {
        if let Some(entry) = self.entries().get_mut(id).filter(|entry| entry.ended.is_none()) {
            entry.sign_in.state = AccountSignInState::Waiting.into();
            entry.sign_in.user_code = user_code.to_owned();
            entry.sign_in.verification_uri = verification_uri.to_owned();
            entry.sign_in.expires_at = expires_at;
        }
    }

    pub fn end(&self, id: &str, result: Result<Account, String>) {
        let mut entries = self.entries();
        let Some(entry) = entries.get_mut(id) else { return };
        entry.ended = Some(Instant::now());
        let (id, provider, host) =
            (id.to_owned(), entry.sign_in.provider, std::mem::take(&mut entry.sign_in.host));
        entry.sign_in = AccountSignIn { id, provider, host, ..Default::default() };
        match result {
            Ok(account) => {
                entry.sign_in.state = AccountSignInState::Done.into();
                entry.sign_in.account = Some(account);
            }
            Err(error) => {
                entry.sign_in.state = AccountSignInState::Failed.into();
                entry.sign_in.error = error;
            }
        }
    }

    pub fn get(&self, id: &str) -> Option<AccountSignIn> {
        self.entries().get(id).map(|entry| entry.sign_in.clone())
    }

    /// Cancels a sign-in; false when there is none.
    pub fn cancel(&self, id: &str) -> bool {
        self.entries().get(id).map(|entry| entry.cancel.cancel()).is_some()
    }
}
