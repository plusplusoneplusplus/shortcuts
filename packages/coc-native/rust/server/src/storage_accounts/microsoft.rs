//! OneDrive, and Microsoft's side of its accounts: which app signs in, where its
//! credentials are, and where Microsoft is. auth-sdk does the sign-in and
//! renews the tokens.
//!
//! With `COC_ONEDRIVE_MOCK_URL` (`cargo run -p mock-onedrive`) both the sign-in
//! and OneDrive are the mock's.

use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use auth::microsoft::{
    Dependencies, HttpResponse, HttpTransport, MicrosoftOAuthSignIn, MicrosoftTokenProvider,
    MicrosoftTokenSource, OAuthOptions, ProcessCliRunner, ProviderOptions, ReqwestTransport,
};
use auth::{
    Account, AppSecretStore, AppSecretStoreOptions, AuthError, CredentialStore, ErrorCode, Refresh,
    Secret, SystemClock,
};
use coc_native_core::cloud_storage::onedrive::{self, OneDrive};
use coc_native_core::cloud_storage::{
    Storage, StorageError, StorageErrorKind, Stored, TokenSource,
};
use serde_json::Value;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::provider::{Asked, Connects, Provider, SignInPage, SignedIn, StorageApp, Waiting};
use crate::credentials::uses_os_store;
use crate::teams_sign_in::browser::make_private;

/// The address of a mock OneDrive.
pub const MOCK_ENV: &str = "COC_ONEDRIVE_MOCK_URL";
/// The id of the Microsoft app that people sign in to.
const CLIENT_ENV: &str = "COC_MICROSOFT_CLIENT_ID";
const MOCK_CLIENT: &str = "00000000-0000-4000-8000-00000000c0c0";
const LOGIN: &str = "https://login.microsoftonline.com";
const GRAPH: &str = "https://graph.microsoft.com";
/// How long the person has to enter the code.
const TIME_LIMIT: Duration = Duration::from_secs(900);

/// The app that people sign in to.
#[derive(Clone, Debug)]
pub struct App {
    client_id: String,
    mock: Option<String>,
}

impl App {
    /// `None`: this server has none, so nobody can connect OneDrive.
    pub fn from_env() -> Option<Self> {
        let set = |name| std::env::var(name).ok().filter(|value| !value.is_empty());
        let client_id = || Some(Self { client_id: set(CLIENT_ENV)?, mock: None });
        set(MOCK_ENV).map(|address| Self::of_mock(&address)).or_else(client_id)
    }

    pub fn of_mock(address: &str) -> Self {
        let address = address.trim_end_matches('/').to_owned();
        Self { client_id: MOCK_CLIENT.to_owned(), mock: Some(address) }
    }

    /// Where the person can open a page of Microsoft's login host.
    fn page(&self, url: String) -> String {
        match &self.mock {
            Some(address) => url.replacen(LOGIN, address, 1),
            None => url,
        }
    }
}

#[async_trait]
impl StorageApp for App {
    fn is_mock(&self) -> bool {
        self.mock.is_some()
    }

    async fn open(&self, folder: &Path) -> Result<Arc<dyn Provider>, String> {
        let opened = Microsoft::open(self.clone(), folder).await;
        let opened = opened
            .map_err(|error| format!("Can't keep storage accounts here ({:?})", error.code))?;
        Ok(Arc::new(opened))
    }
}

/// The sign-ins of one data folder.
struct Microsoft {
    app: App,
    options: OAuthOptions,
    dependencies: Arc<Dependencies>,
}

impl Microsoft {
    async fn open(app: App, folder: &Path) -> Result<Self, AuthError> {
        let locks = folder.join("auth").join("onedrive");
        make_private(&locks).await?;
        let secrets = AppSecretStore::new(AppSecretStoreOptions {
            namespace: format!("onedrive:{}", folder.display()),
            file: folder.join("storage-secrets.json"),
            coordination_dir: locks.clone(),
            os_store: !app.is_mock() && uses_os_store(),
        })?;
        let http: Arc<dyn HttpTransport> = match &app.mock {
            Some(address) => Arc::new(MockLogin(address.clone(), reqwest::Client::new())),
            None => Arc::new(ReqwestTransport),
        };
        let dependencies = Arc::new(Dependencies {
            clock: Arc::new(SystemClock),
            store: Arc::new(Secrets(secrets)),
            http,
            cli: Arc::new(ProcessCliRunner::default()),
        });
        let options = OAuthOptions {
            namespace: "onedrive".to_owned(),
            // Personal accounts, and those of any organization.
            authority: format!("{LOGIN}/common"),
            client_id: app.client_id.clone(),
            scopes: ["openid", "profile", "offline_access"]
                .map(str::to_owned)
                .into_iter()
                // Files.ReadWrite.AppFolder would do for a personal account,
                // but a work account doesn't have it.
                .chain(["User.Read", "Files.ReadWrite"].map(|scope| format!("{GRAPH}/{scope}")))
                .collect(),
            target: GRAPH.to_owned(),
            resource: None,
            coordination_dir: locks,
        };
        Ok(Self { app, options, dependencies })
    }

    fn tokens(&self, account: Account) -> Result<MicrosoftTokenProvider, AuthError> {
        let source = MicrosoftTokenSource::OAuth { options: self.options.clone(), account };
        let provider = ProviderOptions::new(source, Refresh::Auto);
        MicrosoftTokenProvider::with_dependencies(provider, self.dependencies.clone())
    }
}

/// The account in a stored credential: Microsoft's names for it.
fn account_of(credential: &Value) -> Result<Account, AuthError> {
    serde_json::from_value(credential.clone()).map_err(|_| AuthError::new(ErrorCode::StorageFailed))
}

#[async_trait]
impl Provider for Microsoft {
    fn id(&self) -> &'static str {
        onedrive::PROVIDER
    }

    fn name(&self) -> &'static str {
        "OneDrive"
    }

    fn connects(&self) -> Connects<'_> {
        Connects::SignIn(self)
    }

    async fn storage(&self, id: &str, credential: &Value) -> Stored<Storage> {
        let tokens = account_of(credential).and_then(|account| self.tokens(account));
        let tokens = Arc::new(Tokens(tokens.map_err(|error| refused(&error))?));
        Ok(Arc::new(match &self.app.mock {
            Some(address) => OneDrive::at(&format!("{address}/v1.0"), id, tokens),
            None => OneDrive::new(id, tokens),
        }?))
    }

    async fn forget(&self, credential: &Value) -> Result<(), String> {
        let forget = async {
            let tokens = self.tokens(account_of(credential)?)?;
            tokens.delete_credentials(&CancellationToken::new()).await
        };
        forget.await.map_err(|error| format!("Can't sign out ({:?})", error.code))
    }
}

#[async_trait]
impl SignInPage for Microsoft {
    async fn sign_in(&self) -> Result<Asked, String> {
        let failed = |error: AuthError| sign_in_failed(&error);
        let (options, known) = (self.options.clone(), self.dependencies.clone());
        // Any account may sign in.
        let flow = MicrosoftOAuthSignIn::with_dependencies(options, None, TIME_LIMIT, known)
            .map_err(failed)?;
        let asked = flow.begin_device().await.map_err(failed)?;
        Ok(Asked {
            page: self.app.page(asked.verification_uri.unwrap_or_default()),
            user_code: asked.user_code,
            expires_at: asked.expires_at,
            waiting: Box::new(Flow(flow)),
        })
    }
}

/// The person enters the code at Microsoft, so none is entered in CoC.
struct Flow(MicrosoftOAuthSignIn);

#[async_trait]
impl Waiting for Flow {
    async fn finish(
        self: Box<Self>,
        _: oneshot::Receiver<String>,
        cancel: &CancellationToken,
    ) -> Result<SignedIn, String> {
        let waiting = self.0.wait();
        tokio::pin!(waiting);
        // Awaited to its end also when cancelled: it may just have stored the
        // credential.
        let signed_in = tokio::select! {
            signed_in = &mut waiting => signed_in,
            () = cancel.cancelled() => {
                self.0.cancel();
                waiting.await
            }
        };
        let account = signed_in.map_err(|error| sign_in_failed(&error))?.account;
        let credential = serde_json::to_value(&account).map_err(|error| error.to_string())?;
        Ok(SignedIn { id: format!("{}.{}", account.tenant, account.id), credential })
    }
}

/// What the person reads when a sign-in ended without an account.
fn sign_in_failed(error: &AuthError) -> String {
    match error.code {
        ErrorCode::AccessDenied => "Microsoft or your organization declined the sign-in".into(),
        ErrorCode::TokenExpired | ErrorCode::TimedOut => "The code expired. Start again.".into(),
        ErrorCode::StorageUnavailable
        | ErrorCode::StorageLocked
        | ErrorCode::StorageDenied
        | ErrorCode::StorageFailed
        | ErrorCode::CoordinationUnavailable => {
            format!("The sign-in can't be saved on this server ({:?})", error.code)
        }
        code => format!("Signing in to Microsoft failed ({code:?})"),
    }
}

fn refused(error: &AuthError) -> StorageError {
    match error.code {
        ErrorCode::LoginRequired | ErrorCode::InteractionRequired => {
            StorageError::new(StorageErrorKind::SignIn, "OneDrive needs you to sign in again")
        }
        code => StorageError::new(
            StorageErrorKind::Unavailable,
            format!("Can't get access to OneDrive ({code:?})"),
        ),
    }
}

struct Tokens(MicrosoftTokenProvider);

#[async_trait]
impl TokenSource for Tokens {
    async fn token(&self, renew: bool) -> Stored<String> {
        let token = self.0.get_token(renew, &CancellationToken::new()).await;
        token.map(|token| token.access_token.expose().to_owned()).map_err(|error| refused(&error))
    }
}

/// auth-sdk's credentials in CoC's secret store. A credential has several
/// lines, which that store doesn't take, so it is kept as JSON text.
struct Secrets(AppSecretStore);

/// The credential store's calls are synchronous, and this one's are not.
fn wait<T>(work: impl Future<Output = T>) -> T {
    tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(work))
}

impl CredentialStore for Secrets {
    fn read(&self, key: &str) -> auth::Result<Option<Secret>> {
        let Some(kept) = wait(self.0.read(key))? else { return Ok(None) };
        let text = serde_json::from_str(kept.expose());
        text.map(|text: String| Some(Secret::new(text)))
            .map_err(|_| AuthError::new(ErrorCode::StorageFailed))
    }

    fn write(&self, key: &str, value: &Secret) -> auth::Result<()> {
        let text = serde_json::Value::from(value.expose()).to_string();
        wait(self.0.save(key, &Secret::new(text)))
    }

    fn delete(&self, key: &str) -> auth::Result<()> {
        wait(self.0.delete(key))
    }
}

/// Microsoft's login host, played by the mock at an address.
struct MockLogin(String, reqwest::Client);

#[async_trait]
impl HttpTransport for MockLogin {
    async fn request(
        &self,
        url: &str,
        form: Option<&[(String, String)]>,
    ) -> auth::Result<HttpResponse> {
        let failed = |_| AuthError::new(ErrorCode::InvalidTokenResponse);
        let url = url.replacen(LOGIN, &self.0, 1);
        let request = match form {
            Some(form) => self.1.post(url).form(form),
            None => self.1.get(url),
        };
        let answer = request.send().await.map_err(failed)?;
        let status = answer.status().as_u16();
        Ok(HttpResponse { status, body: Secret::new(answer.text().await.map_err(failed)?) })
    }
}
