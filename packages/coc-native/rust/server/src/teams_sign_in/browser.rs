//! Signing in to Teams in a browser: auth-sdk opens Microsoft's page and
//! stores the credential, and the account file says whose it is once all of it
//! worked. A sign-in that failed or was cancelled leaves neither.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use auth::microsoft::{Dependencies, MicrosoftOAuthSignIn, SignInResult};
use auth::{Account, AuthError, ErrorCode};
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
        make_private(folder.parent().ok_or_else(|| storage_denied(()))?).await?;
        make_private(folder).await?;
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
#[cfg(unix)]
pub(crate) async fn make_private(folder: &Path) -> Result<(), AuthError> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true).mode(0o700).create(folder).map_err(storage_denied)?;
    let found = std::fs::symlink_metadata(folder).map_err(storage_denied)?;
    // SAFETY: it only reads the process's user id.
    if !found.is_dir() || found.uid() != unsafe { libc::getuid() } {
        return Err(storage_denied(()));
    }
    let private = std::fs::Permissions::from_mode(0o700);
    std::fs::set_permissions(folder, private).map_err(storage_denied)
}

/// Makes a folder that only this user can open: its access list is replaced,
/// with what was granted on a folder that is there already.
#[cfg(windows)]
pub(crate) async fn make_private(folder: &Path) -> Result<(), AuthError> {
    use base64::Engine;
    std::fs::create_dir_all(folder).map_err(storage_denied)?;
    let found = std::fs::symlink_metadata(folder).map_err(storage_denied)?;
    if !found.is_dir() {
        return Err(storage_denied(()));
    }
    let folder = folder.to_str().ok_or_else(|| storage_denied(()))?.replace('\'', "''");
    let script = format!(
        "$ErrorActionPreference='Stop';\
         $owner=[System.Security.Principal.WindowsIdentity]::GetCurrent().User;\
         $acl=[System.Security.AccessControl.DirectorySecurity]::new();\
         $acl.SetAccessRuleProtection($true,$false);\
         $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl',\
         'ContainerInherit,ObjectInherit','None','Allow');\
         $acl.AddAccessRule($rule);\
         [System.IO.Directory]::SetAccessControl('{folder}',$acl)"
    );
    let script: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut command = tokio::process::Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand"])
        .arg(base64::engine::general_purpose::STANDARD.encode(script))
        .kill_on_drop(true)
        .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let ran = tokio::time::timeout(Duration::from_secs(10), command.output()).await;
    let is_done = ran.is_ok_and(|ran| ran.is_ok_and(|output| output.status.success()));
    is_done.then_some(()).ok_or_else(|| storage_denied(()))
}
