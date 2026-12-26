//! The Teams channel bridge (Admin > Teams): its settings,
//! `teams-messaging.json`, the one connection to the channel, and the attempts
//! to connect in the chat database.
//!
//! A poll hands each new message to the [`ChannelReader`], which is
//! [`crate::messaging`], one after the other; a message that it can't take comes
//! again with the next poll.
//!
//! Each connection has a number that ends with it: an image of an ended one is
//! refused.
//!
//! Message text and tokens are never logged. Tests never reach Teams.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use auth::ErrorCode as AuthCode;
use coc_connector::notification_scheduler::{Begin, Hints, Machine, Scan};
use coc_native_core::messaging::incoming_images::Image;
use coc_native_core::messaging::teams_state::ChannelIdentity;
use coc_native_core::providers::token::resolve_path;
use messaging_connector::ImageDownloadOptions;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use teams::ic3::ReactionKey;
use teams::notifications::{ChangeHint, NotificationState, NotificationStatus};
use teams::{CancellationToken, ChatId, ErrorCode as TeamsCode, MessageId};
use tokio::sync::{mpsc, watch, Notify};
use tokio::time::Instant;

use crate::chat_database::ChatDatabase;
use crate::incoming_images::{DownloadFailure, IncomingImage};
use crate::teams_answers::bindings::ChannelBindings;
use crate::teams_answers::requests::RequestConnection;
use crate::teams_answers::{SendFailure as NotDelivered, Target, TeamsChannel};
use crate::teams_chats::client::{ChatClient, Network, REQUEST_TIMEOUT};
use crate::teams_chats::region;
use crate::teams_sign_in::browser::BrowserSignIn;
use crate::teams_sign_in::TeamsSignIn;
use graph::{Failure, Graph, Message, Purpose, SendFailure};
use history::{now_ms, History};
pub use reader::{Known, Threads};
use reader::{Reader, Verdict};
use settings::Settings;

pub mod graph;
mod history;
mod reader;
mod settings;

const NO_TENANT: &str = "Configure the Teams messaging tenant ID and sign in";
/// Finding or making the team and channel.
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(120);
const POLL_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_BACKOFF: Duration = Duration::from_secs(300);
/// How often a change of the live notifications is looked for.
const NOTIFICATION_CHECK: Duration = Duration::from_secs(5);
const MAX_IMAGE: usize = 10 * 1024 * 1024;

/// How often the channel is polled; tests shorten it.
#[derive(Clone, Copy, Debug)]
pub struct Pace {
    pub active: Duration,
    /// Without a message or a send for `idle_after`.
    pub idle: Duration,
    pub idle_after: Duration,
}

impl Default for Pace {
    fn default() -> Self {
        let [active, idle, idle_after] = [12, 30, 60].map(Duration::from_secs);
        Self { active, idle, idle_after }
    }
}

/// Takes the messages of the channel.
#[async_trait]
pub trait ChannelReader: Send + Sync {
    /// What to read now, after noting the posts `found`.
    async fn threads(&self, channel: &Target, found: &[Message]) -> Result<Threads, String>;

    /// What is known of each message; only replies are.
    fn known(&self, channel: &Target, messages: &[Message]) -> Vec<Option<Known>>;

    /// Handles a new message; one that fails comes again.
    async fn received(&self, channel: &Target, message: NewMessage) -> Result<(), String>;

    /// The connection, or the attempt to make one, ended.
    fn ended(&self);
}

/// A message, with images that can be loaded while its connection lasts.
pub struct NewMessage {
    pub message: Message,
    pub images: Vec<Arc<dyn IncomingImage>>,
}

struct MessageImage {
    bridge: TeamsConnection,
    connection: u64,
    url: Option<String>,
}

#[async_trait]
impl IncomingImage for MessageImage {
    async fn download(&self, options: ImageDownloadOptions) -> Result<Image, DownloadFailure> {
        let url = self.url.as_deref().ok_or(DownloadFailure::Unsupported)?;
        let image = self.bridge.load_image(self.connection, url, options.max_bytes);
        let (mime_type, bytes) = image.await?;
        Ok(Image { mime_type, bytes })
    }
}

#[derive(Clone)]
pub struct TeamsConnection(Arc<Shared>);

struct Shared {
    network: Option<Network>,
    pace: Pace,
    history: History,
    chats: ChatDatabase,
    bindings: OnceLock<Arc<ChannelBindings>>,
    /// Who takes the messages.
    reader: OnceLock<Arc<dyn ChannelReader>>,
    state: Mutex<State>,
    waiting: Mutex<Option<Waiting>>,
    /// Told of each change of the settings or the status.
    changed: watch::Sender<()>,
}

struct State {
    data_dir: Option<PathBuf>,
    settings: Settings,
    invalid_backend: bool,
    status: &'static str,
    error: Option<String>,
    /// The number of the connection; the next one begins where one ends.
    connection: u64,
    /// Ends the connection's work.
    stop: CancellationToken,
    live: Option<Arc<Live>>,
    signing_in: Option<SigningIn>,
    attempt: Option<String>,
    observe: bool,
    notifications: (&'static str, Option<&'static str>),
}

/// The latest sign-in in a browser. It ends with the connection.
struct SigningIn {
    id: String,
    stop: CancellationToken,
    /// How it ended, once it did.
    ended: watch::Receiver<Option<Result<(), AuthCode>>>,
}

/// A connection that is up, or coming up.
struct Live {
    id: String,
    graph: Graph,
    team: String,
    channel: String,
    /// Messages sent from here that no poll has come across yet.
    sent: Mutex<HashSet<String>>,
    /// A send puts the next poll off, to find the answer to it sooner.
    active: Notify,
}

/// Why an operation failed.
#[derive(Debug, PartialEq)]
pub enum Refused {
    /// The request itself is wrong.
    Invalid(String),
    Failed(String),
}

impl Refused {
    pub fn message(self) -> String {
        match self {
            Self::Invalid(message) | Self::Failed(message) => message,
        }
    }
}

/// The sign-in that waits for the user.
pub(crate) struct Waiting {
    /// Its id in the list of sign-ins.
    pub id: String,
    /// The connection's own, once it has begun.
    pub of: Option<String>,
}

/// A sign-in that began, and the page to open for it.
pub struct SignInPage {
    pub id: String,
    pub address: String,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn cancelled() -> Failure {
    "Teams connection cancelled".into()
}

impl TeamsConnection {
    pub fn new(chats: ChatDatabase, network: Option<Network>, pace: Pace) -> Self {
        Self(Arc::new(Shared {
            network,
            pace,
            history: History::new(chats.clone()),
            chats,
            bindings: OnceLock::new(),
            reader: OnceLock::new(),
            state: Mutex::new(State {
                data_dir: None,
                settings: Settings::read(&PathBuf::new(), "").settings,
                invalid_backend: false,
                status: "disconnected",
                error: None,
                connection: 0,
                stop: CancellationToken::new(),
                live: None,
                signing_in: None,
                attempt: None,
                observe: false,
                notifications: ("disabled", None),
            }),
            waiting: Mutex::default(),
            changed: watch::Sender::new(()),
        }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        lock(&self.0.state)
    }

    // The status.

    fn sign_in(&self, state: &State) -> Option<Result<TeamsSignIn, auth::AuthError>> {
        let (tenant, data_dir) = (state.settings.tenant_id.as_ref()?, state.data_dir.as_ref()?);
        Some(TeamsSignIn::messaging(data_dir, tenant, state.settings.client_id.as_deref()))
    }

    /// False while another one waits.
    pub(crate) fn wait_for(&self, sign_in: Waiting) -> bool {
        let mut waiting = lock(&self.0.waiting);
        let free = waiting.is_none();
        if free {
            *waiting = Some(sign_in);
        }
        free
    }

    pub(crate) fn waits_for(&self, of: &str) {
        if let Some(waiting) = &mut *lock(&self.0.waiting) {
            waiting.of = Some(of.to_owned());
        }
    }

    pub(crate) fn is_waiting(&self, id: &str) -> bool {
        lock(&self.0.waiting).as_ref().is_some_and(|waiting| waiting.id == id)
    }

    /// Ends the wait; `None` when it was cancelled before.
    pub(crate) fn waited(&self, id: &str) -> Option<Waiting> {
        lock(&self.0.waiting).take_if(|waiting| waiting.id == id)
    }

    /// Starts a sign-in in place of the one before it, and answers the page to
    /// open. [`Self::sign_in_done`] waits for its end.
    pub async fn begin_sign_in(&self) -> Result<SignInPage, Refused> {
        let failed = |error: auth::AuthError| Refused::Failed(error.to_string());
        let id = uuid::Uuid::new_v4().to_string();
        let (tell, ended) = watch::channel(None);
        let (sign_in, stop, earlier) = {
            let mut state = self.state();
            let sign_in = self.sign_in(&state).ok_or_else(|| Refused::Invalid(NO_TENANT.into()))?;
            let stop = state.stop.child_token();
            let latest = SigningIn { id: id.clone(), stop: stop.clone(), ended };
            let earlier = state.signing_in.replace(latest);
            (sign_in.map_err(failed)?, stop, earlier)
        };
        if let Some(mut earlier) = earlier {
            earlier.stop.cancel();
            // It may still be taking back what it stored.
            let _ = earlier.ended.wait_for(Option::is_some).await;
        }
        let network = self.0.network.as_ref().and_then(|network| network.sign_in.clone());
        let begun = tokio::select! {
            begun = BrowserSignIn::begin(sign_in, network) => begun,
            () = stop.cancelled() => Err(auth::AuthError::new(AuthCode::Cancelled)),
        };
        let begun = begun.map_err(failed)?;
        let address = begun.address.clone();
        let bridge = self.clone();
        tokio::spawn(async move {
            let done = begun.finish(&stop).await;
            bridge.publish();
            tell.send_replace(Some(done.map(drop).map_err(|error| error.code)));
        });
        Ok(SignInPage { id, address })
    }

    /// Answers once the sign-in `id` ended, with auth-sdk's code if it failed.
    pub async fn sign_in_done(&self, id: &str) -> Option<String> {
        let ended = {
            let state = self.state();
            let latest = state.signing_in.as_ref().filter(|latest| latest.id == id);
            latest.map(|latest| latest.ended.clone())
        };
        let code = match ended {
            Some(mut ended) => match ended.wait_for(Option::is_some).await.as_deref() {
                Ok(Some(done)) => done.err(),
                _ => Some(AuthCode::Cancelled),
            },
            None => Some(AuthCode::Cancelled),
        };
        code.map(|code| format!("{code:?}"))
    }

    pub fn cancel_sign_in(&self, id: &str) {
        let state = self.state();
        if let Some(latest) = state.signing_in.as_ref().filter(|latest| latest.id == id) {
            latest.stop.cancel();
        }
    }

    /// Whether the user is signed in, as far as can be said without a request.
    fn auth_status(&self, state: &State) -> Option<&'static str> {
        let account = self.sign_in(state)?.and_then(|sign_in| sign_in.account());
        let refused = |live: &Arc<Live>| live.graph.refused.load(Ordering::Relaxed);
        Some(match account {
            Ok(_) if state.live.as_ref().is_some_and(refused) => "unknown",
            Ok(_) => "authenticated",
            Err(error) if error.code == AuthCode::LoginRequired => "required",
            Err(_) => "unknown",
        })
    }

    /// The status as Admin shows it.
    pub fn shown(&self) -> Value {
        let state = &*self.state();
        let settings = &state.settings;
        let connected = state.live.as_ref().filter(|_| state.status == "connected");
        json!({
            "connectionId": connected.map(|live| &live.id),
            "channelReadBackend": "graph",
            "outboundBackend": "graph",
            "enableTrouter": settings.enable_trouter,
            "notificationStatus": notifications_json(state.notifications),
            "ic3Region": settings.ic3_region,
            "enabled": settings.enabled,
            "status": state.status,
            "error": state.error,
            "teamName": settings.team_name,
            "channelName": settings.channel_name,
            "teamId": settings.team_id,
            "channelId": settings.channel_id,
            "botName": settings.bot_name,
            "tenantId": settings.tenant_id,
            "clientId": settings.client_id,
            "authStatus": self.auth_status(state),
        })
    }

    /// Told after each change of the settings or the status.
    pub(crate) fn changes(&self) -> watch::Receiver<()> {
        self.0.changed.subscribe()
    }

    /// The region of the user's chats, by its setting.
    pub fn region(&self) -> Option<&'static str> {
        self.state().settings.ic3_region
    }

    pub(crate) fn network(&self) -> Option<&Network> {
        self.0.network.as_ref()
    }

    /// The channel as the connected account sees it, while the bridge is on.
    pub fn identity(&self) -> Option<ChannelIdentity> {
        let state = self.state();
        let Target { team, channel } = Self::channel(&state)?;
        let account_key = account_key(&state.live.as_ref()?.graph.account);
        Some(ChannelIdentity { account_key, team_id: team, channel_id: channel })
    }

    /// The chats that channels are bound to, once the chat database is open.
    pub fn bindings(&self) -> Result<Arc<ChannelBindings>, String> {
        let data_dir = self.0.chats.data_dir().ok_or("the chat database is not open")?;
        let data_dir = data_dir.to_str().ok_or("the data directory's name is not Unicode")?;
        let make = || Arc::new(ChannelBindings::new(data_dir, Arc::new(self.0.chats.clone())));
        Ok(self.0.bindings.get_or_init(make).clone())
    }

    /// From now on `reader` takes the messages. The first caller counts.
    pub fn read_by(&self, reader: Arc<dyn ChannelReader>) {
        let _ = self.0.reader.set(reader);
    }

    fn publish(&self) {
        self.0.changed.send_replace(());
    }

    // Settings.

    fn file(state: &State) -> PathBuf {
        state.data_dir.as_deref().unwrap_or(&PathBuf::new()).join("teams-messaging.json")
    }

    fn save(state: &State) -> Result<(), Refused> {
        state.settings.save(&Self::file(state)).map_err(Refused::Failed)
    }

    /// Reads the settings in `data_dir`. Connects to nothing.
    pub fn configure(&self, data_dir: &str, hostname: &str) {
        let mut state = self.state();
        self.end(&mut state, "disconnected", None);
        state.data_dir = Some(PathBuf::from(resolve_path(data_dir.as_ref())));
        let read = Settings::read(&Self::file(&state), hostname);
        state.status = if read.unreadable { "error" } else { "disconnected" };
        state.settings = read.settings;
        state.invalid_backend = read.invalid_backend;
        state.error = read.error;
        state.notifications = (idle_notifications(&state.settings), None);
        self.publish();
    }

    /// Saves the settings in `patch`, for Admin.
    pub async fn change(&self, patch: Value) -> Result<(), Refused> {
        let mut state = self.state();
        if state.data_dir.is_none() {
            return Err(Refused::Failed("the Teams settings are not read yet".into()));
        }
        let change = state.settings.check(&patch, state.invalid_backend);
        let change = change.map_err(Refused::Invalid)?;
        if change.disconnects {
            self.end(&mut state, "disconnected", None);
            state.error = None;
        }
        state.settings.apply(&patch, &change);
        state.invalid_backend &= patch.get("outboundBackend").is_none();
        if state.live.is_none() {
            state.notifications = (idle_notifications(&state.settings), None);
        }
        let saved = Self::save(&state);
        self.publish();
        saved
    }

    /// Saves a region found by asking Teams, only while none is set: one
    /// picked by hand always wins. The connection stays.
    pub(crate) fn adopt_region(&self, region: &'static str) -> Result<(), Refused> {
        let mut state = self.state();
        if state.settings.ic3_region.is_some() {
            return Ok(());
        }
        state.settings.ic3_region = Some(region);
        let saved = Self::save(&state);
        self.publish();
        saved
    }

    // Connecting.

    /// Ends the connection, or the attempt to make one.
    fn end(&self, state: &mut State, result: &str, category: Option<&'static str>) {
        state.connection += 1;
        state.stop.cancel();
        state.stop = CancellationToken::new();
        state.live = None;
        state.status = "disconnected";
        state.notifications = (idle_notifications(&state.settings), None);
        if let Some(attempt) = state.attempt.take() {
            self.0.history.finish(&attempt, result, category);
        }
        if let Some(reader) = self.0.reader.get() {
            reader.ended();
        }
    }

    /// Ends the connection, which the settings leave on.
    pub fn close(&self) {
        let mut state = self.state();
        self.end(&mut state, "disconnected", None);
        self.publish();
    }

    /// Connects anew; `observe` records the attempt.
    pub async fn connect(&self, observe: bool) -> Result<(), Refused> {
        let attempt = if observe { self.0.history.start().await } else { None };
        let connection = {
            let mut state = self.state();
            let refused = if state.invalid_backend {
                Some((settings::INVALID_BACKEND, "error"))
            } else if !state.settings.enabled {
                Some(("Teams integration is disabled", "disconnected"))
            } else {
                None
            };
            if let Some((message, status)) = refused {
                state.error = Some(message.to_owned());
                state.status = status;
                if let Some(attempt) = &attempt {
                    self.0.history.finish(attempt, "failed", Some("configuration"));
                }
                self.publish();
                return Err(Refused::Failed(message.to_owned()));
            }
            self.end(&mut state, "superseded", None);
            (state.attempt, state.observe) = (attempt, observe);
            (state.status, state.error) = ("connecting", None);
            self.publish();
            state.connection
        };
        let mut category = "configuration";
        let stop = self.state().stop.clone();
        let opened = tokio::select! {
            biased;
            _ = stop.cancelled() => Err(cancelled()),
            opened = self.open(connection, &mut category) => opened,
        };
        let Err(failure) = opened else { return Ok(()) };
        let mut state = self.state();
        if state.connection == connection {
            self.end(&mut state, "failed", Some(category));
            (state.status, state.error) = ("error", Some(failure.message.clone()));
            self.publish();
        }
        Err(Refused::Failed(failure.message))
    }

    /// The connection's state goes on, if it is still the current one.
    fn reach<T>(
        &self,
        connection: u64,
        stage: Option<&'static str>,
        change: impl FnOnce(&mut State) -> T,
    ) -> Result<T, Failure> {
        let mut state = self.state();
        if state.connection != connection {
            return Err(cancelled());
        }
        let done = change(&mut state);
        if let Some((attempt, stage)) = state.attempt.as_ref().zip(stage) {
            self.0.history.phase(attempt, stage);
        }
        self.publish();
        Ok(done)
    }

    async fn open(&self, connection: u64, category: &mut &'static str) -> Result<(), Failure> {
        let auth = |error: auth::AuthError| Failure::from(&*error.to_string());
        let (sign_in, settings) = {
            let state = self.state();
            (self.sign_in(&state), state.settings.clone())
        };
        let sign_in = sign_in.ok_or(NO_TENANT)?;
        let sign_in = sign_in.map_err(auth)?;
        let network = self.0.network.clone().ok_or("Teams can't be reached from this system")?;

        self.reach(connection, Some("authenticating"), |state| state.status = "authenticating")?;
        *category = "authentication";
        let account = sign_in.account().map_err(auth)?;
        let graph = Graph::new(network.clone(), sign_in, account);
        graph.token(Purpose::Setup, false).await?;

        self.reach(connection, Some("resolving"), |_| {})?;
        *category = "resolution";
        let saved = (settings.team_id.as_deref(), settings.channel_id.as_deref());
        let resolve = graph.resolve(&settings.team_name, &settings.channel_name, saved);
        let (team, channel) = tokio::time::timeout(RESOLVE_TIMEOUT, resolve)
            .await
            .map_err(|_| Failure::from("Teams did not answer in time; reconnect to try again"))??;
        let saved = self.reach(connection, Some("starting-polling"), |state| {
            state.settings.team_id = Some(team.clone());
            state.settings.channel_id = Some(channel.clone());
            state.settings.save(&Self::file(state))
        })?;
        saved.map_err(|error| Failure::from(&*error))?;
        *category = "polling";
        graph.token(Purpose::Write, false).await?;
        graph.token(Purpose::Read, false).await?;

        let live = Arc::new(Live {
            id: uuid::Uuid::new_v4().to_string(),
            graph,
            team,
            channel,
            sent: Mutex::default(),
            active: Notify::new(),
        });
        let stop = self.reach(connection, Some("connected"), |state| {
            (state.status, state.error) = ("connected", None);
            state.live = Some(live.clone());
            state.stop.clone()
        })?;
        let work = Work { bridge: self.clone(), live, connection };
        tokio::spawn(async move {
            tokio::select! {
                _ = stop.cancelled() => {}
                () = work.run(settings.enable_trouter, settings.ic3_region, network) => {}
            }
        });
        Ok(())
    }

    /// Whether the connection is up and its settings on.
    fn channel(state: &State) -> Option<Target> {
        let live = state.live.as_ref().filter(|_| state.settings.enabled)?;
        Some(Target { team: live.team.clone(), channel: live.channel.clone() })
    }

    /// An image of a message, by the address that came with it.
    async fn load_image(
        &self,
        connection: u64,
        url: &str,
        max_bytes: usize,
    ) -> Result<(String, Vec<u8>), DownloadFailure> {
        let (live, stop) = {
            let state = self.state();
            let live = state.live.clone().filter(|_| state.connection == connection);
            (live.ok_or(DownloadFailure::Cancelled)?, state.stop.clone())
        };
        tokio::select! {
            biased;
            _ = stop.cancelled() => Err(DownloadFailure::Cancelled),
            image = live.graph.image(url, max_bytes.min(MAX_IMAGE)) => image,
        }
    }

    /// The attempts, newest first; `None` when they can't be read.
    pub async fn attempt_history(&self) -> Option<Value> {
        serde_json::from_str(&self.0.history.list().await?).ok()
    }

    // The live notifications.

    fn set_notifications(&self, connection: u64, now: (&'static str, Option<&'static str>)) {
        let mut state = self.state();
        if state.connection == connection && state.notifications != now {
            state.notifications = now;
            self.publish();
        }
    }
}

/// Names an account without saying which.
fn account_key(account: &auth::Account) -> String {
    let (tenant, id) = (account.tenant.to_lowercase(), account.id.to_lowercase());
    // Saved bindings have the hash of this very text.
    let identity = format!(r#"{{"tenantId":"{tenant}","objectId":"{id}"}}"#);
    format!("{:x}", Sha256::digest(identity))
}

fn idle_notifications(settings: &Settings) -> &'static str {
    if settings.enable_trouter {
        "stopped"
    } else {
        "disabled"
    }
}

/// The state of the live notifications and what is wrong, as Admin shows it.
pub(crate) fn notifications_json((state, failure): (&str, Option<&str>)) -> Value {
    let error = failure.map(|code| json!({ "code": code, "message": notification_failure(code) }));
    json!({ "state": state, "error": error })
}

fn notification_failure(code: &str) -> &'static str {
    match code {
        "credentials" => "IC3 credential unavailable or invalid; verify Azure CLI sign-in and reader account identity",
        "authentication" => "Trouter authentication rejected; verify IC3 account permissions",
        "disconnected" => "Trouter disconnected; fallback reads remain active",
        "protocol" => "Trouter protocol failure; fallback reads remain active",
        "heartbeat-timeout" => "Trouter heartbeat timed out; fallback reads remain active",
        "registration-rejected" => "Trouter registration rejected; verify account permissions",
        "rate-limited" => "Trouter registration throttled; reconnect respects Retry-After",
        _ => "Trouter socket unavailable; fallback reads remain active",
    }
}

fn notifications_shown(status: &NotificationStatus) -> (&'static str, Option<&'static str>) {
    let state = match status.state {
        NotificationState::Connecting => "connecting",
        NotificationState::Registered => "registered",
        NotificationState::Retrying => "retrying",
        NotificationState::Stopped => "stopped",
    };
    let failure = status.error.as_ref().map(|error| match (error.status, error.code) {
        (Some(401 | 403), _) => "authentication",
        (_, TeamsCode::RateLimited) => "rate-limited",
        (Some(_), _) => "registration-rejected",
        (None, TeamsCode::Authentication | TeamsCode::Permission) => "credentials",
        (None, TeamsCode::Timeout) => "heartbeat-timeout",
        (None, TeamsCode::Protocol) => "protocol",
        (None, TeamsCode::Closed) => "disconnected",
        (None, _) => "socket",
    });
    (state, failure)
}

/// Follows Teams' live notifications for as long as it runs: `heard` gets the
/// hints, and `shown` the state with the code of what is wrong.
pub(crate) async fn follow_notifications(
    chats: &ChatClient,
    heard: impl Fn(ChangeHint),
    shown: impl Fn((&'static str, Option<&'static str>)),
) {
    let mut retry = Duration::from_secs(5);
    loop {
        shown(("connecting", None));
        if let Ok(mut notifications) = chats.notifications().await {
            retry = Duration::from_secs(5);
            loop {
                tokio::select! {
                    hint = notifications.next() => match hint {
                        None => break,
                        Some(hint) => heard(hint),
                    },
                    _ = tokio::time::sleep(NOTIFICATION_CHECK) => {}
                }
                shown(notifications_shown(&notifications.status()));
            }
        }
        shown(("retrying", Some("credentials")));
        tokio::time::sleep(retry).await;
        retry = (retry * 2).min(Duration::from_secs(60));
    }
}

/// The polls of one connection. Dropping its work ends them.
struct Work {
    bridge: TeamsConnection,
    live: Arc<Live>,
    connection: u64,
}

impl reader::Source for Work {
    async fn threads(&self, found: &[Message]) -> Result<Threads, Failure> {
        let threads = self.reader()?.threads(&self.channel(), found).await;
        threads.map_err(|error| Failure::from(&*error))
    }
}

/// How the polls went, for the time of the next one.
struct Polls {
    reader: Reader,
    last_active: Instant,
    rate_limited: u32,
    retry_at: i64,
    failed: bool,
}

impl Work {
    fn reader(&self) -> Result<Arc<dyn ChannelReader>, Failure> {
        let reader = self.bridge.0.reader.get().cloned();
        reader.ok_or_else(|| "nothing takes the channel's messages".into())
    }

    fn channel(&self) -> Target {
        Target { team: self.live.team.clone(), channel: self.live.channel.clone() }
    }

    async fn run(self, trouter: bool, region_name: Option<&'static str>, network: Network) {
        let mut polls = Polls {
            reader: Reader::new(&self.live.team, &self.live.channel),
            last_active: Instant::now(),
            rate_limited: 0,
            retry_at: 0,
            failed: false,
        };
        if let Ok(threads) = reader::Source::threads(&self, &[]).await {
            polls.reader.set_replies(threads.read_replies);
        }
        if !trouter {
            return self.run_timed(&mut polls).await;
        }
        let account = &self.live.graph.account;
        let chats =
            ChatClient::for_account(region(region_name.unwrap_or("amer")), &network, account);
        let (wake, wakes) = mpsc::unbounded_channel();
        tokio::join!(self.notice(&chats, wake), self.run_woken(&mut polls, wakes));
    }

    /// Polls at a pace: slower when nothing happens.
    async fn run_timed(&self, polls: &mut Polls) {
        let pace = self.bridge.0.pace;
        loop {
            loop {
                let idle = polls.last_active.elapsed() >= pace.idle_after;
                let wait = if idle { pace.idle } else { pace.active };
                let retry = Duration::from_millis((polls.retry_at - now_ms()).max(0) as u64);
                tokio::select! {
                    _ = tokio::time::sleep(wait.max(retry)) => break,
                    _ = self.live.active.notified() => polls.last_active = Instant::now(),
                }
            }
            let everything = Hints { roots: Vec::new(), reconcile: true };
            self.poll(polls, &everything).await;
        }
    }

    /// Polls when Teams says something changed, and once a minute.
    async fn run_woken(
        &self,
        polls: &mut Polls,
        mut wakes: mpsc::UnboundedReceiver<(bool, Option<String>)>,
    ) {
        let after = |delay: i64| Instant::now() + Duration::from_millis(delay.max(0) as u64);
        let mut machine = Machine::default();
        let mut next = after(machine.wake(false, None, now_ms()).unwrap_or(0));
        loop {
            tokio::select! {
                Some((message, root)) = wakes.recv() => {
                    if let Some(delay) = machine.wake(message, root, now_ms()) {
                        next = after(delay);
                    }
                    continue;
                }
                _ = tokio::time::sleep_until(next) => {}
            }
            let hints = match machine.begin(now_ms()) {
                Begin::Run(hints) => hints,
                Begin::Rearm(delay) => {
                    next = after(delay);
                    continue;
                }
                Begin::Skip => continue,
            };
            let success = {
                let poll = self.poll(polls, &hints);
                tokio::pin!(poll);
                loop {
                    tokio::select! {
                        success = &mut poll => break success,
                        Some((message, root)) = wakes.recv() => {
                            machine.wake(message, root, now_ms());
                        }
                    }
                }
            };
            let scan = Scan { success, retry_at: polls.retry_at };
            next = after(machine.finish(&hints, Some(scan), now_ms()).unwrap_or(0));
        }
    }

    /// Passes on what Teams' live notifications say about the channel.
    async fn notice(
        &self,
        chats: &ChatClient,
        wake: mpsc::UnboundedSender<(bool, Option<String>)>,
    ) {
        let heard = |hint| match hint {
            ChangeHint::Changed { conversation, root }
                if conversation.as_str() == self.live.channel =>
            {
                let _ = wake.send((true, root.map(|root| root.as_str().to_owned())));
            }
            ChangeHint::Reconcile(_) => {
                let _ = wake.send((false, None));
            }
            _ => {}
        };
        let shown = |shown| self.bridge.set_notifications(self.connection, shown);
        follow_notifications(chats, heard, shown).await;
    }

    /// One poll; answers whether it went through.
    async fn poll(&self, polls: &mut Polls, hints: &Hints) -> bool {
        let mut threads = Threads { observe: self.bridge.state().observe, ..Threads::default() };
        let read = self.look(&mut polls.reader, &mut threads, hints);
        let read = tokio::time::timeout(POLL_TIMEOUT, read).await;
        let read = read.unwrap_or_else(|_| Err("Teams read cancelled".into()));
        let mut state = self.bridge.state();
        if state.connection != self.connection {
            return false;
        }
        state.observe = threads.observe;
        if let Some(attempt) = state.attempt.as_ref().filter(|_| threads.observe) {
            self.bridge.0.history.poll(attempt, read.is_ok());
        }
        let error = match read {
            Ok(active) => {
                polls.reader.commit();
                (polls.rate_limited, polls.retry_at) = (0, 0);
                if active {
                    polls.last_active = Instant::now();
                }
                None
            }
            Err(failure) => {
                if failure.status == Some(429) {
                    polls.rate_limited += 1;
                    let wait = failure.retry_after_ms.unwrap_or_else(|| {
                        let longer = self.bridge.0.pace.active.as_millis() as f64
                            * 2f64.powi(polls.rate_limited.min(20) as i32);
                        longer.min(MAX_BACKOFF.as_millis() as f64) * (0.5 + jitter() / 2.0)
                    });
                    polls.retry_at = now_ms() + wait as i64;
                }
                eprintln!("[coc-server] the Teams channel was not read: {}", failure.message);
                Some(failure.message)
            }
        };
        let success = error.is_none();
        if state.error != error && (polls.failed || !success) {
            state.error = error;
            self.bridge.publish();
        }
        polls.failed = !success;
        success
    }

    /// Reads the channel and hands over what is new; answers whether
    /// anything was.
    async fn look(
        &self,
        reader: &mut Reader,
        threads: &mut Threads,
        hints: &Hints,
    ) -> Result<bool, Failure> {
        *threads = reader::Source::threads(self, &[]).await?;
        reader.set_replies(threads.read_replies);
        let messages = reader.read(&self.live.graph, self, threads, hints).await?;
        let mut messages: Vec<Message> =
            messages.into_iter().filter(|message| !reader.is_seen(message)).collect();
        let known = self.known(&messages, threads)?;
        let mut active = false;
        for (message, known) in messages.iter_mut().zip(known) {
            // A page can hold a message twice.
            if reader.is_seen(message) {
                continue;
            }
            let own = lock(&self.live.sent).contains(&message.message_id);
            let Some(verdict) = reader.judge(message, threads, own, known) else {
                reader.saw(message);
                continue;
            };
            lock(&self.live.sent).remove(&message.message_id);
            if let Some(reason) = verdict.skipped() {
                self.record(threads, "inbound-skipped", Some(reason));
            }
            if let Verdict::New { replay, selection } = verdict {
                self.record(threads, "inbound-observed", None);
                message.initialization_replay |= replay;
                message.historical_selection_replay = selection;
                self.hand_over(message).await?;
                active = true;
            }
            reader.saw(message);
        }
        if reader.looked() {
            self.record(threads, "inbound-skipped", Some("initial"));
        }
        Ok(active)
    }

    fn record(&self, threads: &Threads, event: &str, reason: Option<&str>) {
        let attempt = self.bridge.state().attempt.clone().filter(|_| threads.observe);
        if let Some(attempt) = attempt {
            self.bridge.0.history.event(&attempt, event, reason);
        }
    }

    /// What the records say about each message; only replies are in them.
    fn known(
        &self,
        messages: &[Message],
        threads: &Threads,
    ) -> Result<Vec<Option<Known>>, Failure> {
        let replies = messages.iter().any(|message| message.reply_to_message_id.is_some());
        if !threads.read_replies || !replies {
            return Ok(vec![None; messages.len()]);
        }
        Ok(self.reader()?.known(&self.channel(), messages))
    }

    async fn hand_over(&self, message: &Message) -> Result<(), Failure> {
        let reader = self.reader()?;
        let image = |url: &Option<String>| -> Arc<dyn IncomingImage> {
            let (bridge, connection) = (self.bridge.clone(), self.connection);
            Arc::new(MessageImage { bridge, connection, url: url.clone() })
        };
        let images = message.images.iter().map(image).collect();
        let new = NewMessage { message: message.clone(), images };
        let channel = self.channel();
        // This work ends with the connection; a message is handled to its end.
        let handled = tokio::spawn(async move { reader.received(&channel, new).await });
        let done = handled.await.unwrap_or_else(|error| Err(error.to_string()));
        done.map_err(|error| Failure::from(&*error))
    }
}

/// Between 0 and 1, so servers that were throttled together don't come back together.
fn jitter() -> f64 {
    uuid::Uuid::new_v4().as_u128() as f64 / u128::MAX as f64
}

#[async_trait]
impl RequestConnection for TeamsConnection {
    fn identity(&self) -> Option<ChannelIdentity> {
        TeamsConnection::identity(self)
    }

    fn is_own_account(&self, sender_id: &str) -> bool {
        let state = self.state();
        let live = state.live.as_ref();
        live.is_some_and(|live| live.graph.account.id.eq_ignore_ascii_case(sender_id))
    }

    /// Likes a message of the channel, as the account the Azure CLI has. It
    /// must be the connection's.
    async fn react(&self, message_id: &str) -> Result<(), String> {
        let failed = |why: &str| format!("Teams channel Like reaction {why}");
        let (live, stop, region_name) = {
            let state = self.state();
            let live = state.live.clone().ok_or("Teams channel is unavailable")?;
            (live, state.stop.clone(), state.settings.ic3_region)
        };
        let (Some(region_name), Some(network)) = (region_name, &self.0.network) else {
            return Err(failed("needs an IC3 region; set it in Admin > Teams"));
        };
        let chats = ChatClient::for_account(region(region_name), network, &live.graph.account);
        let (channel, message_id) = (live.channel.clone(), message_id.to_owned());
        let like = chats.write(REQUEST_TIMEOUT, true, |writer| async move {
            let (chat, message) = (ChatId::new(channel)?, MessageId::new(message_id)?);
            let like = ReactionKey::new("like".to_owned())?;
            writer.chats.set_reaction(&chat, &message, &like, &writer.credential, &writer.ctx).await
        });
        tokio::select! {
            biased;
            _ = stop.cancelled() => Err(failed("cancelled")),
            liked = like => match liked {
                Ok(_) => Ok(()),
                Err(failure) => Err(failed(&format!("failed: {}", failure.message))),
            },
        }
    }

    fn event(&self, kind: &'static str) {
        let attempt = {
            let state = self.state();
            state.attempt.clone().filter(|_| state.observe)
        };
        if let Some(attempt) = attempt {
            self.0.history.event(&attempt, kind, None);
        }
    }
}

#[async_trait]
impl TeamsChannel for TeamsConnection {
    fn target(&self) -> Option<Target> {
        Self::channel(&self.state())
    }

    async fn send(
        &self,
        target: &Target,
        html: &str,
        root: Option<&str>,
    ) -> Result<String, NotDelivered> {
        let (live, stop, attempt) = {
            let state = self.state();
            if Self::channel(&state).as_ref() != Some(target) {
                return Err(NotDelivered::NotSent);
            }
            let live = state.live.clone().ok_or(NotDelivered::NotSent)?;
            let attempt = state.attempt.clone().filter(|_| state.observe);
            (live, state.stop.clone(), attempt)
        };
        live.active.notify_one();
        let sent = tokio::select! {
            biased;
            _ = stop.cancelled() => {
                let message = "Graph operation cancelled or timed out";
                Err(SendFailure::new(message, "unavailable", "unknown"))
            }
            sent = live.graph.send((&*live.team, &*live.channel), html, root) => sent,
        };
        if let Ok(id) = &sent {
            lock(&live.sent).insert(id.clone());
        }
        if let Some(attempt) =
            attempt.filter(|attempt| self.state().attempt.as_ref() == Some(attempt))
        {
            self.0.history.send(&attempt, sent.is_ok());
        }
        sent.map_err(|failure| match failure.outcome.as_str() {
            "unknown" => NotDelivered::Unknown(failure.message),
            _ => NotDelivered::Refused {
                message: failure.message,
                retry_after_ms: failure.retry_after_ms,
            },
        })
    }
}
