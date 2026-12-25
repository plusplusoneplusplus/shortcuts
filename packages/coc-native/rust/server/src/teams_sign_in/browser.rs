//! Signing in to Teams in a browser: auth-sdk opens Microsoft's page and
//! stores the credential, and the account file says whose it is once all of it
//! worked. A sign-in that failed or was cancelled leaves neither.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use auth::microsoft::{Dependencies, MicrosoftOAuthSignIn, SignInResult};
use auth::{Account, AuthError, ErrorCode};
use coc_native_core::private_folder;
use coc_native_core::settings_files::write_atomic;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::TeamsSignIn;

/// How long the user has.
const TIME_LIMIT: Duration = Duration::from_secs(120);

/// A sign-in that waits for the user.
pub struct BrowserSignIn {
    /// Microsoft's page.
    pub address: String,
    sign_in: TeamsSignIn,
    flow: MicrosoftOAuthSignIn,
    dependencies: Option<Arc<Dependencies>>,
}

fn storage_denied<E>(_: E) -> AuthError {
    AuthError::new(ErrorCode::StorageDenied)
}

fn storage_failed<E>(_: E) -> AuthError {
    AuthError::new(ErrorCode::StorageFailed)
}

impl BrowserSignIn {
    /// Asks Microsoft for the page. An account that is signed in already is
    /// the only one that may sign in again. `dependencies` replace auth-sdk's
    /// network and credential store in tests.
    pub async fn begin(
        sign_in: TeamsSignIn,
        dependencies: Option<Arc<Dependencies>>,
    ) -> Result<Self, AuthError> {
        let folder = &sign_in.options.coordination_dir;
        make_private(folder.parent().ok_or_else(|| storage_denied(()))?)?;
        make_private(folder)?;
        let expected = match sign_in.account() {
            Ok(account) => Some(account),
            Err(error) if error.code == ErrorCode::LoginRequired => None,
            Err(error) => return Err(error),
        };
        let options = sign_in.options.clone();
        let flow = match &dependencies {
            Some(known) => {
                let known = known.clone();
                MicrosoftOAuthSignIn::with_dependencies(options, expected, TIME_LIMIT, known)
            }
            None => MicrosoftOAuthSignIn::new(options, expected, TIME_LIMIT),
        }?;
        let address = flow.begin_browser().await?.authorization_url;
        let address = address.ok_or(AuthError::new(ErrorCode::InvalidTokenResponse))?;
        Ok(Self { address, sign_in, flow, dependencies })
    }

    /// Waits for the user, and saves whose sign-in it is. `stop` cancels it.
    pub async fn finish(self, stop: &CancellationToken) -> Result<Account, AuthError> {
        let waiting = self.flow.wait();
        tokio::pin!(waiting);
        // Awaited to its end also when cancelled: it may just have stored the
        // credential.
        let signed_in = tokio::select! {
            signed_in = &mut waiting => signed_in,
            () = stop.cancelled() => {
                self.flow.cancel();
                waiting.await
            }
        };
        let SignInResult { account, token } = signed_in?;
        let is_ours = token.target == self.sign_in.options.target && token.account == account;
        let saved = if stop.is_cancelled() {
            Err(AuthError::new(ErrorCode::Cancelled))
        } else if !is_ours {
            Err(AuthError::new(ErrorCode::AccountMismatch))
        } else {
            self.save(&account)
        };
        if let Err(error) = saved {
            let provider = self.sign_in.provider(&account, self.dependencies.as_ref())?;
            let forgotten = provider.delete_credentials(&CancellationToken::new()).await;
            return Err(forgotten.err().map_or(error, storage_failed));
        }
        Ok(account)
    }

    fn save(&self, account: &Account) -> Result<(), AuthError> {
        let folder = &self.sign_in.options.coordination_dir;
        let fingerprint = folder.file_name().and_then(|name| name.to_str());
        let account = json!({
            "fingerprint": fingerprint,
            "account": { "tenant": account.tenant, "id": account.id },
        });
        let file = folder.join("account.json");
        let file = file.to_str().ok_or_else(|| storage_failed(()))?;
        write_atomic(file, &account.to_string()).map_err(storage_failed)
    }
}

/// Makes a folder that only this user can open, also if it is there already.
pub(crate) fn make_private(folder: &Path) -> Result<(), AuthError> {
    private_folder::make_private(folder).map_err(storage_denied)
}
