//! One region's Teams session: the sign-in, requests, the live watch and the
//! store sync. The TypeScript twin is `src/teams/ic3/ic3-chat-client.ts` with
//! `ic3-credential.ts`; failures are reported as it reports them.

use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use auth::microsoft::{
    AzureCliOptions, AzureCliSelection, Dependencies, MicrosoftTokenProvider, MicrosoftTokenSource,
    ProviderOptions,
};
use auth::Refresh;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use messaging_store::{AccountKey, SqliteStore, SyncEngine, SyncOptions, SyncReport};
use serde_json::Value;
use teams::auth::{AccessToken, Audience, TokenProvider};
use teams::client_adapter::TeamsMessagingClient;
use teams::http::{HttpTransport, ReqwestTransport};
use teams::ic3::{AmsClient, Ic3Client, Region, WriteCredential};
use teams::live::{LiveEvent, LiveWatch};
use teams::notifications::{NotificationConnector, Notifications, WebSocketConnector};
use teams::{
    Account, Backend, CancellationToken, Chat, ChatId, Conversation, Cursor, Delivery, ErrorCode,
    MessageDetail, MessageId, OperationContext, Page, Session, TeamsClient, TenantId, UserId,
};

use super::channels::{GraphTokens, StoredGraphTokens};
use crate::services::Code;

const IC3_RESOURCE: &str = "https://ic3.teams.office.com";
/// A token this close to its end is not used.
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);
/// How long a request may take, the sign-in included.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// A send that uploads images first, and a store sync.
pub const LONG_TIMEOUT: Duration = Duration::from_secs(180);

/// Why a request failed. The message is safe to show.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Failure {
    pub code: Code,
    pub message: String,
    /// The write may have reached Teams.
    pub maybe_delivered: bool,
    /// What the SDK said, if it was asked.
    pub error: Option<teams::Error>,
}

impl Failure {
    pub fn new(code: Code, message: &str) -> Self {
        Self { code, message: message.to_owned(), maybe_delivered: false, error: None }
    }

    pub fn is_sign_in(&self) -> bool {
        self.code == Code::Unauthenticated
    }
}

impl From<teams::Error> for Failure {
    fn from(error: teams::Error) -> Self {
        let code = match error.status {
            Some(401 | 403) => Code::Unauthenticated,
            Some(429) => Code::ResourceExhausted,
            Some(_) => Code::PermissionDenied,
            None => match error.code {
                ErrorCode::Authentication | ErrorCode::Permission => Code::Unauthenticated,
                ErrorCode::RateLimited => Code::ResourceExhausted,
                ErrorCode::InvalidTarget => Code::InvalidArgument,
                ErrorCode::Configuration => Code::FailedPrecondition,
                ErrorCode::Unsupported => Code::Unimplemented,
                ErrorCode::Protocol => Code::Internal,
                ErrorCode::Timeout => Code::DeadlineExceeded,
                _ => Code::Unavailable,
            },
        };
        Self {
            maybe_delivered: error.delivery == Delivery::Unknown,
            error: Some(error),
            ..Failure::new(code, "IC3 native operation failed")
        }
    }
}

impl From<messaging_core::MessagingError> for Failure {
    fn from(error: messaging_core::MessagingError) -> Self {
        use messaging_core::ErrorCode as E;
        let code = match error.code {
            E::Authentication | E::Permission => Code::Unauthenticated,
            E::RateLimited => Code::ResourceExhausted,
            E::Timeout => Code::DeadlineExceeded,
            _ => Code::Unavailable,
        };
        Failure::new(code, "IC3 native operation failed")
    }
}

/// Where the IC3 token comes from: a JWT of the account signed in now.
#[async_trait]
pub trait TokenSource: Send + Sync {
    /// `None` when there is no usable sign-in. Never logged.
    async fn token(&self, force_refresh: bool) -> Option<String>;
}

/// The Azure CLI's active account, as Node's Teams sign-in uses it.
struct AzureCli(MicrosoftTokenProvider);

#[async_trait]
impl TokenSource for AzureCli {
    async fn token(&self, force_refresh: bool) -> Option<String> {
        let token = self.0.get_token(force_refresh, &CancellationToken::new()).await.ok()?;
        Some(token.access_token.expose().to_owned())
    }
}

/// What a client talks to; tests put the SDK's mock server here.
#[derive(Clone)]
pub struct Network {
    pub tokens: Arc<dyn TokenSource>,
    pub http: Arc<dyn HttpTransport>,
    pub live: Arc<dyn NotificationConnector>,
    /// For the channels.
    pub graph: Arc<dyn GraphTokens>,
    /// What signing in uses in place of Microsoft and the system's credential
    /// store.
    pub sign_in: Option<Arc<Dependencies>>,
}

impl Network {
    /// Teams, with the Azure CLI's sign-in. Contacts nothing yet.
    pub fn teams() -> Option<Network> {
        let source = MicrosoftTokenSource::AzureCli(AzureCliOptions {
            namespace: "teams".into(),
            resource: IC3_RESOURCE.into(),
            selection: AzureCliSelection::ActiveAccount,
        });
        let tokens =
            MicrosoftTokenProvider::new(ProviderOptions::new(source, Refresh::Auto)).ok()?;
        Some(Network {
            tokens: Arc::new(AzureCli(tokens)),
            http: Arc::new(ReqwestTransport::new().ok()?),
            live: Arc::new(WebSocketConnector),
            graph: Arc::new(StoredGraphTokens),
            sign_in: None,
        })
    }
}

struct Credential {
    token: String,
    expires_at: SystemTime,
    account: Account,
    display_name: Option<String>,
}

/// The claims of an IC3 token; `None` for another audience, a token about to
/// end or one that names no account.
fn credential(token: String) -> Option<Credential> {
    let payload = URL_SAFE_NO_PAD.decode(token.split('.').nth(1)?.trim_end_matches('=')).ok()?;
    let claims: Value = serde_json::from_slice(&payload).ok()?;
    let text = |name: &str| claims.get(name).and_then(Value::as_str);
    let guid =
        |name: &str| text(name).filter(|id| id.len() == 36 && uuid::Uuid::try_parse(id).is_ok());
    let ends = claims.get("exp")?.as_f64().filter(|exp| (0.0..1e11).contains(exp))?;
    let expires_at = UNIX_EPOCH + Duration::from_secs_f64(ends);
    if text("aud")? != IC3_RESOURCE || expires_at <= SystemTime::now() + EXPIRY_MARGIN {
        return None;
    }
    let account = Account::new(
        TenantId::new(guid("tid")?.to_ascii_lowercase()).ok()?,
        UserId::new(guid("oid")?.to_ascii_lowercase()).ok()?,
    );
    let display_name = text("name").filter(|name| !name.trim().is_empty()).map(str::to_owned);
    Some(Credential { token, expires_at, account, display_name })
}

struct Tokens {
    source: Arc<dyn TokenSource>,
    /// A request failed: ask for a new token, in case the old one is why.
    refresh: AtomicBool,
    /// The Azure CLI is signed in as another account than the session.
    switched: AtomicBool,
}

impl Tokens {
    async fn get(&self, force_refresh: bool) -> teams::Result<Credential> {
        let force = force_refresh || self.refresh.load(Ordering::Relaxed);
        let token = self.source.token(force).await;
        let credential =
            token.and_then(credential).ok_or(teams::Error::new(ErrorCode::Authentication))?;
        self.refresh.store(false, Ordering::Relaxed);
        Ok(credential)
    }

    async fn get_for(&self, account: &Account, force_refresh: bool) -> teams::Result<Credential> {
        let credential = self.get(force_refresh).await?;
        if credential.account != *account {
            self.switched.store(true, Ordering::Relaxed);
            return Err(teams::Error::new(ErrorCode::Authentication));
        }
        Ok(credential)
    }
}

#[async_trait]
impl TokenProvider for Tokens {
    async fn acquire(
        &self,
        account: &Account,
        audience: Audience,
        force_refresh: bool,
    ) -> teams::Result<AccessToken> {
        if audience != Audience::Ic3 {
            return Err(teams::Error::new(ErrorCode::Unsupported));
        }
        let credential = self.get_for(account, force_refresh).await?;
        Ok(AccessToken {
            account: credential.account,
            audience,
            expires_at: credential.expires_at,
            secret: credential.token,
        })
    }
}

/// Who is signed in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedIn {
    pub user_id: String,
    pub display_name: Option<String>,
}

/// What [`ChatClient::write`] gives its work.
pub struct Writer {
    pub chats: Ic3Client,
    pub media: AmsClient,
    pub credential: WriteCredential,
    pub ctx: OperationContext,
}

/// The signed-in user's Teams chats in one region. One account: when the
/// Azure CLI switches to another, requests fail and the next one connects anew.
pub struct ChatClient {
    region: Region,
    /// The only account it may be.
    only: Option<Account>,
    network: Network,
    tokens: Arc<Tokens>,
    session: tokio::sync::Mutex<Option<Session>>,
    engine: Mutex<Option<Arc<SyncEngine>>>,
    watch: Mutex<Option<Arc<LiveWatch>>>,
    closed: CancellationToken,
}

impl ChatClient {
    pub fn new(region: Region, network: &Network) -> Self {
        Self {
            region,
            only: None,
            network: network.clone(),
            tokens: Arc::new(Tokens {
                source: network.tokens.clone(),
                refresh: AtomicBool::new(false),
                switched: AtomicBool::new(false),
            }),
            session: Default::default(),
            engine: Mutex::default(),
            watch: Mutex::default(),
            closed: CancellationToken::new(),
        }
    }

    /// One that fails while the Azure CLI has another account.
    pub fn for_account(region: Region, network: &Network, account: &auth::Account) -> Self {
        let tenant = TenantId::new(account.tenant.to_ascii_lowercase());
        let user = UserId::new(account.id.to_ascii_lowercase());
        let only = tenant.and_then(|tenant| Ok(Account::new(tenant, user?)));
        let mut client = Self::new(region, network);
        client.only = Some(only.expect("a signed-in account has ids"));
        client
    }

    /// Signs in, and keeps to that account.
    pub async fn sign_in(region: Region, network: &Network) -> Result<(Self, Account), Failure> {
        let mut client = Self::new(region, network);
        let account = client.run(REQUEST_TIMEOUT, false, |session, _| async move {
            Ok::<_, teams::Error>(session.account().clone())
        });
        let account = account.await?;
        client.only = Some(account.clone());
        Ok((client, account))
    }

    /// The live notifications: hints that something changed, without content.
    pub async fn notifications(&self) -> Result<Notifications, Failure> {
        self.run(REQUEST_TIMEOUT, false, |session, _| async move { session.notifications(256) })
            .await
    }

    /// The session, signed in on first use.
    async fn session(&self) -> teams::Result<Session> {
        let mut current = self.session.lock().await;
        if let Some(session) = current.as_ref().filter(|session| !session.is_closed()) {
            return Ok(session.clone());
        }
        let account = self.tokens.get(false).await?.account;
        if self.only.as_ref().is_some_and(|only| *only != account) {
            return Err(teams::Error::new(ErrorCode::Authentication));
        }
        let session = TeamsClient::builder(self.tokens.clone())
            .ic3_region(self.region)
            .transport(self.network.http.clone())
            .notification_connector(self.network.live.clone())
            .build()?
            .session(account);
        *current = Some(session.clone());
        Ok(session)
    }

    /// Runs `work` on the session within `limit`. Once a `write` has the
    /// session it may have been delivered, even when no answer comes.
    async fn run<T, E: Into<Failure>, F: Future<Output = Result<T, E>>>(
        &self,
        limit: Duration,
        write: bool,
        work: impl FnOnce(Session, OperationContext) -> F,
    ) -> Result<T, Failure> {
        let started = AtomicBool::new(false);
        // The limit here ends the work; the SDK's own only has to be later.
        let mut ctx = OperationContext::with_timeout(limit + Duration::from_secs(5));
        ctx.cancellation = self.closed.child_token();
        let attempt = async {
            let session = self.session().await?;
            started.store(write, Ordering::Relaxed);
            work(session, ctx).await.map_err(Into::into)
        };
        let interrupted = |code, message| Failure {
            maybe_delivered: started.load(Ordering::Relaxed),
            ..Failure::new(code, message)
        };
        let result = tokio::select! {
            biased;
            _ = self.closed.cancelled() => Err(interrupted(Code::Unavailable, "cancelled")),
            result = tokio::time::timeout(limit, attempt) => {
                result.unwrap_or_else(|_| Err(interrupted(Code::DeadlineExceeded, "timed out")))
            }
        };
        if result.is_err() {
            self.tokens.refresh.store(true, Ordering::Relaxed);
            if self.tokens.switched.swap(false, Ordering::Relaxed) {
                if let Some(session) = self.session.lock().await.take() {
                    session.close();
                }
                lock(&self.engine).take();
            }
        }
        result
    }

    pub async fn account(&self) -> Result<SignedIn, Failure> {
        self.run(REQUEST_TIMEOUT, false, |session, _| async move {
            let credential = self.tokens.get_for(session.account(), false).await?;
            Ok::<_, teams::Error>(SignedIn {
                user_id: credential.account.user.as_str().to_owned(),
                display_name: credential.display_name,
            })
        })
        .await
    }

    pub async fn chats(&self, cursor: Option<Cursor>) -> Result<Page<Chat>, Failure> {
        self.run(REQUEST_TIMEOUT, false, |session, ctx| async move {
            let page = session.chats(Backend::Ic3, cursor.as_ref(), &ctx).await?;
            if let Some(watch) = self.watch() {
                watch.learn(&page.items);
            }
            Ok::<_, teams::Error>(page)
        })
        .await
    }

    pub async fn history(
        &self,
        chat: &str,
        root: Option<&str>,
        cursor: Option<Cursor>,
    ) -> Result<Page<MessageDetail>, Failure> {
        self.run(REQUEST_TIMEOUT, false, |session, ctx| async move {
            let chat = session
                .conversation(Backend::Ic3, Conversation::Chat(ChatId::new(chat.to_owned())?))?;
            match root {
                Some(root) => {
                    let root = MessageId::new(root.to_owned())?;
                    session.ic3_thread_history(&chat, &root, cursor.as_ref(), &ctx).await
                }
                None => session.history(&chat, cursor.as_ref(), &ctx).await,
            }
        })
        .await
    }

    /// Runs a request that needs the sender's credential.
    pub async fn write<T, F: Future<Output = teams::Result<T>>>(
        &self,
        limit: Duration,
        changes: bool,
        work: impl FnOnce(Writer) -> F,
    ) -> Result<T, Failure> {
        self.run(limit, changes, |session, ctx| async move {
            let credential = self.tokens.get_for(session.account(), false).await?;
            work(Writer {
                chats: Ic3Client::with_transport(self.region, self.network.http.clone()),
                media: AmsClient::with_transport(self.region, self.network.http.clone()),
                credential: WriteCredential {
                    expires_at: credential.expires_at,
                    sender: Some(credential.account.user),
                    display_name: credential.display_name,
                    token: credential.token,
                },
                ctx,
            })
            .await
        })
        .await
    }

    /// Keeps `store` in step with this account from now on; answers whose
    /// chats it holds.
    pub async fn attach(&self, store: &SqliteStore) -> Result<AccountKey, Failure> {
        self.run(REQUEST_TIMEOUT, false, |session, _| async move {
            let mut engine = lock(&self.engine);
            let engine = engine.get_or_insert_with(|| {
                let client = Arc::new(TeamsMessagingClient::new(session, Backend::Ic3, 256));
                Arc::new(SyncEngine::new(client, Arc::new(store.clone()), SyncOptions::default()))
            });
            Ok::<_, teams::Error>(engine.account().clone())
        })
        .await
    }

    fn engine(&self) -> Result<Arc<SyncEngine>, Failure> {
        let none = || Failure::new(Code::FailedPrecondition, "no message store is attached");
        lock(&self.engine).clone().ok_or_else(none)
    }

    pub async fn sync(&self) -> Result<SyncReport, Failure> {
        let engine = self.engine()?;
        self.run(LONG_TIMEOUT, false, |_, _| async move { engine.sync_once().await }).await
    }

    /// Reads older history of one stored conversation; answers how many
    /// messages came.
    pub async fn backfill(&self, conversation: &str, pages: usize) -> Result<usize, Failure> {
        let engine = self.engine()?;
        self.run(REQUEST_TIMEOUT, false, |_, _| async move {
            engine.backfill(&conversation.into(), pages).await
        })
        .await
    }

    /// Streams live events to `sink` until [`Self::unwatch`], [`Self::close`]
    /// or a `Stopped` event, and into the attached store.
    pub async fn start_watch(
        &self,
        policy: messaging_core::notify::NotifyPolicy,
        muted: &[String],
        sink: impl Fn(LiveEvent) + Send + Sync + 'static,
    ) -> Result<(), Failure> {
        let session = self
            .run(REQUEST_TIMEOUT, false, |s, _| async move { Ok::<_, teams::Error>(s) })
            .await?;
        let user = session.account().user.clone();
        let watch = Arc::new(LiveWatch::new(&user, Some(policy), self.closed.child_token(), sink));
        for chat in muted.iter().filter_map(|chat| ChatId::new(chat.clone()).ok()) {
            watch.set_muted(&chat, true);
        }
        if let Some(old) = lock(&self.watch).replace(watch.clone()) {
            old.stop();
        }
        let engine = lock(&self.engine).clone();
        tokio::spawn(async move {
            watch
                .run(&session, |event| {
                    let engine = engine.clone();
                    async move {
                        // A store failure only costs a later sync, never the stream.
                        if let Some(engine) = engine {
                            let _ = engine.apply_event(&event).await;
                        }
                    }
                })
                .await;
        });
        Ok(())
    }

    /// The running watch.
    pub fn watch(&self) -> Option<Arc<LiveWatch>> {
        lock(&self.watch).clone().filter(|watch| !watch.is_stopped())
    }

    pub fn unwatch(&self) {
        if let Some(watch) = lock(&self.watch).take() {
            watch.stop();
        }
    }

    /// Ends every request and the watch; the client can't be used again.
    pub fn close(&self) {
        self.closed.cancel();
        lock(&self.engine).take();
    }
}

impl Drop for ChatClient {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
