//! The Teams channel bridge (Admin > Teams) when this front owns the
//! `teams_connection` store: its settings, `teams-messaging.json`, the one
//! connection to the channel, and the attempts to connect in the chat
//! database. The TypeScript twin is coc's
//! `messaging/teams-messaging-manager.ts`. It must not be made for a store
//! owned here; `FrontTeamsConnection` takes its place in Node.
//!
//! A poll hands each new message to the [`ChannelReader`], one after the other;
//! a message that it can't take comes again with the next poll. That is
//! [`crate::messaging`] when this front owns that store, and Node otherwise
//! (`teams-channel-threads`, `teams-channel-known`, `teams-channel-message`),
//! which sends, reacts and loads images through the operations below. Signing in is Node's too: only the account
//! file and the stored credential are read here ([`crate::teams_sign_in`]).
//!
//! Every answer, message and `teams-connection-status` event has the status,
//! numbered, so Node's copy is never behind what it was just told. Each
//! connection has a number that ends with it: a send for an ended one is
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
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use coc_base::store_owner::StoreId;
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
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::{self, Upstream};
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

/// Takes the messages of the channel in place of Node.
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
        let of = json!({ "connection": self.connection });
        let (mime_type, bytes) = self.bridge.load_image(&of, url, options.max_bytes).await?;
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
    node: OnceLock<Upstream>,
    /// Who takes the messages; Node without one.
    reader: OnceLock<Arc<dyn ChannelReader>>,
    state: Mutex<State>,
    /// The latest status, for Node.
    status: watch::Sender<Value>,
}

struct State {
    /// Resolved, as Node names it.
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
    revision: u64,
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
pub enum Refused {
    /// The request itself is wrong.
    Invalid(String),
    Failed(String),
    /// There is no connection to send it with.
    NotSent,
    Send(SendFailure),
}

impl Refused {
    pub fn message(self) -> String {
        match self {
            Self::Invalid(message) | Self::Failed(message) => message,
            Self::NotSent => "Teams channel is unavailable".into(),
            Self::Send(failure) => failure.message,
        }
    }
}

impl From<SendFailure> for Refused {
    fn from(failure: SendFailure) -> Self {
        Self::Send(failure)
    }
}

type Done = Result<Value, Refused>;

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
            node: OnceLock::new(),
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
                revision: 0,
            }),
            status: watch::Sender::new(Value::Null),
        }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        lock(&self.0.state)
    }

    /// Serve what Node calls on the internal channel. Each answer is
    /// `{ status, value }` or `{ status, error }`.
    pub fn register(&self, registry: &mut Registry) {
        macro_rules! serve {
            ($($name:literal => $method:ident),+ $(,)?) => {$({
                let connection = self.clone();
                registry.register(StoreId::TeamsConnection.as_str(), $name, move |body| {
                    let connection = connection.clone();
                    async move {
                        if $name != "configure" && connection.state().data_dir.is_none() {
                            let message = "the teams_connection store is not open";
                            return Err(ChannelError::new(ErrorCode::InvalidArgument, message));
                        }
                        let done = connection.$method(body).await;
                        Ok(connection.answer(done))
                    }
                });
            })+};
        }
        serve! {
            "configure" => configure,
            "status" => read_status,
            "update" => update,
            "adopt-region" => adopt_region,
            "connect" => connect,
            "disconnect" => disconnect,
            "send" => send,
            "react" => react,
            "image" => image,
            "event" => event,
            "attempts" => attempts,
            "sign-in" => begin_sign_in,
            "sign-in-done" => sign_in_done,
            "cancel-sign-in" => cancel_sign_in,
        }
    }

    /// Tells Node each status, for as long as this process runs. One that
    /// Node misses is followed by the latest.
    pub async fn relay(self, node: Upstream) {
        let mut status = self.0.status.subscribe();
        let _ = self.0.node.set(node.clone());
        while status.changed().await.is_ok() {
            let latest = status.borrow_and_update().to_string();
            if !rpc::send_event(&node, "teams-connection-status", &json!({ "status": latest }))
                .await
            {
                tokio::time::sleep(Duration::from_secs(1)).await;
                status.mark_changed();
            }
        }
    }

    fn answer(&self, done: Done) -> Value {
        let status = self.status(&self.state());
        let error = match done {
            Ok(value) => return json!({ "status": status, "value": value }),
            Err(Refused::Invalid(message)) => json!({ "kind": "invalid", "message": message }),
            Err(Refused::Failed(message)) => json!({ "kind": "failed", "message": message }),
            Err(Refused::NotSent) => {
                json!({ "kind": "not-sent", "message": "Teams channel is unavailable" })
            }
            Err(Refused::Send(failure)) => {
                let mut error = json!(failure);
                error["kind"] = "send".into();
                error
            }
        };
        json!({ "status": status, "error": error })
    }

    // The status.

    fn sign_in(&self, state: &State) -> Option<Result<TeamsSignIn, auth::AuthError>> {
        let (tenant, data_dir) = (state.settings.tenant_id.as_ref()?, state.data_dir.as_ref()?);
        Some(TeamsSignIn::messaging(data_dir, tenant, state.settings.client_id.as_deref()))
    }

    /// Starts a sign-in in place of the one before it, and answers the page to
    /// open. [`Self::sign_in_done`] waits for its end.
    pub(crate) async fn begin_sign_in(&self, _: Value) -> Done {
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
            bridge.publish(&mut bridge.state());
            tell.send_replace(Some(done.map(drop).map_err(|error| error.code)));
        });
        Ok(json!({ "id": id, "authorizationUrl": address }))
    }

    /// Answers once the sign-in `id` ended, with auth-sdk's code if it failed.
    pub(crate) async fn sign_in_done(&self, body: Value) -> Done {
        let ended = {
            let state = self.state();
            let latest = state.signing_in.as_ref().filter(|latest| body["id"] == *latest.id);
            latest.map(|latest| latest.ended.clone())
        };
        let code = match ended {
            Some(mut ended) => match ended.wait_for(Option::is_some).await.as_deref() {
                Ok(Some(done)) => done.err(),
                _ => Some(AuthCode::Cancelled),
            },
            None => Some(AuthCode::Cancelled),
        };
        Ok(json!({ "code": code.map(|code| format!("{code:?}")) }))
    }

    pub(crate) async fn cancel_sign_in(&self, body: Value) -> Done {
        let state = self.state();
        if let Some(latest) = state.signing_in.as_ref().filter(|latest| body["id"] == *latest.id) {
            latest.stop.cancel();
        }
        Ok(Value::Null)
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

    /// Numbered by `revision`; `connection` and the account are for Node, the
    /// rest is what Admin shows.
    fn status(&self, state: &State) -> Value {
        let settings = &state.settings;
        let connected = state.live.as_ref().filter(|_| state.status == "connected");
        let account = connected.map(|live| &live.graph.account);
        let (notifications, failure) = state.notifications;
        json!({
            "revision": state.revision,
            "connection": state.connection,
            "accountId": account.map(|account| &account.id),
            "accountKey": account.map(account_key),
            "shown": {
                "connectionId": connected.map(|live| &live.id),
                "channelReadBackend": "graph",
                "outboundBackend": "graph",
                "enableTrouter": settings.enable_trouter,
                "notificationStatus": notifications_json((notifications, failure)),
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
            },
        })
    }

    /// The status as Admin shows it.
    pub fn shown(&self) -> Value {
        self.status(&self.state())["shown"].take()
    }

    /// Told after each change of the settings or the status.
    pub(crate) fn changes(&self) -> watch::Receiver<Value> {
        self.0.status.subscribe()
    }

    /// The region of the user's chats, by its setting.
    pub(crate) fn ic3_region(&self) -> Option<String> {
        self.state().settings.ic3_region.map(str::to_owned)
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

    /// From now on `reader` takes the messages and Node hears of none. The
    /// first caller counts.
    pub fn read_by(&self, reader: Arc<dyn ChannelReader>) {
        let _ = self.0.reader.set(reader);
    }

    /// Node is told of every change made since the last call.
    fn publish(&self, state: &mut State) {
        state.revision += 1;
        self.0.status.send_replace(self.status(state));
    }

    // Settings.

    fn file(state: &State) -> PathBuf {
        state.data_dir.as_deref().unwrap_or(&PathBuf::new()).join("teams-messaging.json")
    }

    fn save(state: &State) -> Result<(), Refused> {
        state.settings.save(&Self::file(state)).map_err(Refused::Failed)
    }

    /// Names the data directory. Node says it once when it starts; a
    /// connection made for the one before it ends.
    pub(crate) async fn configure(&self, body: Value) -> Done {
        let data_dir = body["dataDir"].as_str().filter(|dir| !dir.is_empty());
        let data_dir = data_dir.ok_or_else(|| Refused::Invalid("dataDir is required".into()))?;
        let mut state = self.state();
        self.end(&mut state, "disconnected", None);
        state.data_dir = Some(PathBuf::from(resolve_path(data_dir.as_ref())));
        let hostname = body["hostname"].as_str().unwrap_or_default();
        let read = Settings::read(&Self::file(&state), hostname);
        state.status = if read.unreadable { "error" } else { "disconnected" };
        state.settings = read.settings;
        state.invalid_backend = read.invalid_backend;
        state.error = read.error;
        state.notifications = (idle_notifications(&state.settings), None);
        self.publish(&mut state);
        Ok(Value::Null)
    }

    /// The answer has the status, with the sign-in as it is now.
    async fn read_status(&self, _: Value) -> Done {
        Ok(Value::Null)
    }

    /// Saves the settings in `patch`, for Admin.
    pub async fn change(&self, patch: Value) -> Result<(), Refused> {
        if self.state().data_dir.is_none() {
            return Err(Refused::Failed("the Teams settings are not read yet".into()));
        }
        self.update(patch).await.map(drop)
    }

    async fn update(&self, patch: Value) -> Done {
        let mut state = self.state();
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
        self.publish(&mut state);
        saved.map(|()| Value::Null)
    }

    /// Saves a region found by asking Teams, only while none is set: one
    /// picked by hand always wins. The connection stays.
    pub(crate) async fn adopt_region(&self, body: Value) -> Done {
        let mut state = self.state();
        let region = settings::region(&body["region"]);
        if state.settings.ic3_region.is_some() || region.is_none() {
            return Ok(false.into());
        }
        state.settings.ic3_region = region;
        let saved = Self::save(&state);
        self.publish(&mut state);
        saved.map(|()| true.into())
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
        self.publish(&mut state);
    }

    async fn disconnect(&self, body: Value) -> Done {
        let mut state = self.state();
        let error = body["error"].as_str();
        // Node's own part of connecting failed.
        self.end(
            &mut state,
            if error.is_some() { "failed" } else { "disconnected" },
            error.map(|_| "polling"),
        );
        if let Some(error) = error {
            state.status = "error";
            state.error = Some(error.to_owned());
        }
        self.publish(&mut state);
        Ok(Value::Null)
    }

    pub(crate) async fn connect(&self, body: Value) -> Done {
        let observe = body["observe"] == true;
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
                self.publish(&mut state);
                return Err(Refused::Failed(message.to_owned()));
            }
            self.end(&mut state, "superseded", None);
            (state.attempt, state.observe) = (attempt, observe);
            (state.status, state.error) = ("connecting", None);
            self.publish(&mut state);
            state.connection
        };
        let mut category = "configuration";
        let stop = self.state().stop.clone();
        let opened = tokio::select! {
            biased;
            _ = stop.cancelled() => Err(cancelled()),
            opened = self.open(connection, &mut category) => opened,
        };
        let Err(failure) = opened else { return Ok(Value::Null) };
        let mut state = self.state();
        if state.connection == connection {
            self.end(&mut state, "failed", Some(category));
            (state.status, state.error) = ("error", Some(failure.message.clone()));
            self.publish(&mut state);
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
        self.publish(&mut state);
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

    // What Node does with the connection.

    /// The connection a call from Node is for: the one its message came with,
    /// else the current one.
    fn current(&self, body: &Value) -> Result<(Arc<Live>, CancellationToken), Refused> {
        let state = self.state();
        let ended = body["connection"].as_u64().is_some_and(|of| of != state.connection);
        let live = state.live.clone().filter(|_| !ended).ok_or(Refused::NotSent)?;
        Ok((live, state.stop.clone()))
    }

    /// The attempt a call from Node belongs to, if it is recorded.
    fn attempt(&self, body: &Value) -> Option<String> {
        let state = self.state();
        let ended = body["connection"].as_u64().is_some_and(|of| of != state.connection);
        state.attempt.clone().filter(|_| !ended && body["observe"] == true)
    }

    /// Posts `html` to the channel, or as a reply in a thread.
    async fn send(&self, body: Value) -> Done {
        let html = body["html"].as_str().unwrap_or_default();
        let reply_to = body["replyTo"].as_str().filter(|id| !id.is_empty());
        let attempt = self.attempt(&body);
        let sent = async {
            let (live, stop) = self.current(&body)?;
            live.active.notify_one();
            let channel = (&*live.team, &*live.channel);
            let id = tokio::select! {
                biased;
                _ = stop.cancelled() => {
                    let message = "Graph operation cancelled or timed out";
                    Err(SendFailure::new(message, "unavailable", "unknown"))
                }
                sent = live.graph.send(channel, html, reply_to) => sent,
            }?;
            lock(&live.sent).insert(id.clone());
            Ok(json!({ "messageId": id, "teamId": live.team, "channelId": live.channel }))
        }
        .await;
        if let Some(attempt) =
            attempt.filter(|attempt| self.state().attempt.as_ref() == Some(attempt))
        {
            self.0.history.send(&attempt, sent.is_ok());
        }
        sent
    }

    /// Whether the connection is up and its settings on.
    fn channel(state: &State) -> Option<Target> {
        let live = state.live.as_ref().filter(|_| state.settings.enabled)?;
        Some(Target { team: live.team.clone(), channel: live.channel.clone() })
    }

    /// Likes a message of the channel, as the account the Azure CLI has. It
    /// must be the connection's.
    async fn react(&self, body: Value) -> Done {
        let (live, stop) = self.current(&body)?;
        let text = |name: &str| body[name].as_str().unwrap_or_default().to_owned();
        if text("channelId") != live.channel {
            return Err(Refused::NotSent);
        }
        let failed = |message: &str, code: &str, outcome: &str| {
            SendFailure::new(&format!("Teams channel Like reaction {message}"), code, outcome)
        };
        let region_name = self.state().settings.ic3_region;
        let (Some(region_name), Some(network)) = (region_name, &self.0.network) else {
            let message = "needs an IC3 region; set it in Admin > Teams";
            return Err(failed(message, "configuration", "not-attempted").into());
        };
        let chats = ChatClient::for_account(region(region_name), network, &live.graph.account);
        let like = chats.write(REQUEST_TIMEOUT, true, |writer| async move {
            let chat = ChatId::new(text("channelId"))?;
            let message = MessageId::new(text("messageId"))?;
            let like = ReactionKey::new("like".to_owned())?;
            writer.chats.set_reaction(&chat, &message, &like, &writer.credential, &writer.ctx).await
        });
        let liked = tokio::select! {
            biased;
            _ = stop.cancelled() => {
                return Err(failed("cancelled", "unavailable", "unknown").into());
            }
            liked = like => liked,
        };
        liked.map(|_| Value::Null).map_err(|failure| {
            let outcome = if failure.maybe_delivered { "unknown" } else { "not-attempted" };
            let code = if failure.is_sign_in() { "authentication" } else { "network" };
            failed(&format!("failed: {}", failure.message), code, outcome).into()
        })
    }

    /// An image of a message, by the address that came with it.
    async fn image(&self, body: Value) -> Done {
        let max_bytes = body["maxBytes"].as_u64().map_or(MAX_IMAGE, |max| max as usize);
        let url = body["url"].as_str().unwrap_or_default();
        Ok(match self.load_image(&body, url, max_bytes).await {
            Ok((kind, bytes)) => json!({ "mimeType": kind, "data": STANDARD.encode(bytes) }),
            Err(failure) => json!({ "code": failure.code() }),
        })
    }

    async fn load_image(
        &self,
        of: &Value,
        url: &str,
        max_bytes: usize,
    ) -> Result<(String, Vec<u8>), DownloadFailure> {
        let (live, stop) = self.current(of).map_err(|_| DownloadFailure::Cancelled)?;
        tokio::select! {
            biased;
            _ = stop.cancelled() => Err(DownloadFailure::Cancelled),
            image = live.graph.image(url, max_bytes.min(MAX_IMAGE)) => image,
        }
    }

    /// Records what Node's handler did with a message.
    async fn event(&self, body: Value) -> Done {
        if let Some((attempt, event)) = self.attempt(&body).zip(body["type"].as_str()) {
            self.0.history.event(&attempt, event, body["reason"].as_str());
        }
        Ok(Value::Null)
    }

    /// The attempts, newest first; `None` when they can't be read.
    pub async fn attempt_history(&self) -> Option<Value> {
        serde_json::from_str(&self.0.history.list().await?).ok()
    }

    async fn attempts(&self, _: Value) -> Done {
        self.attempt_history()
            .await
            .ok_or_else(|| Refused::Failed("Teams connection history is unavailable".into()))
    }

    // The live notifications.

    fn set_notifications(&self, connection: u64, now: (&'static str, Option<&'static str>)) {
        let mut state = self.state();
        if state.connection == connection && state.notifications != now {
            state.notifications = now;
            self.publish(&mut state);
        }
    }

    async fn query(&self, name: &str, body: &Value) -> Result<Value, Failure> {
        let node = self.0.node.get().ok_or("The Node server is not up yet")?;
        let answer = rpc::query_and_wait(node, name, body).await;
        answer.map_err(|_| "The Node server did not take the channel's messages".into())
    }
}

/// Names an account without saying which.
fn account_key(account: &auth::Account) -> String {
    let (tenant, id) = (account.tenant.to_lowercase(), account.id.to_lowercase());
    // Node hashes this very text.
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

impl reader::Node for Work {
    async fn threads(&self, found: &[Message]) -> Result<Threads, Failure> {
        if let Some(reader) = self.bridge.0.reader.get() {
            let threads = reader.threads(&self.channel(), found).await;
            return threads.map_err(|error| Failure::from(&*error));
        }
        let body =
            json!({ "teamId": self.live.team, "channelId": self.live.channel, "found": found });
        let answer = self.bridge.query("teams-channel-threads", &body).await?;
        serde_json::from_value(answer).map_err(|_| "Node's threads can't be read".into())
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
        if let Ok(threads) = reader::Node::threads(&self, &[]).await {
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
            self.bridge.publish(&mut state);
        }
        polls.failed = !success;
        success
    }

    /// Reads the channel and hands Node what is new; answers whether
    /// anything was.
    async fn look(
        &self,
        reader: &mut Reader,
        threads: &mut Threads,
        hints: &Hints,
    ) -> Result<bool, Failure> {
        *threads = reader::Node::threads(self, &[]).await?;
        reader.set_replies(threads.read_replies);
        let messages = reader.read(&self.live.graph, self, threads, hints).await?;
        let mut messages: Vec<Message> =
            messages.into_iter().filter(|message| !reader.is_seen(message)).collect();
        let known = self.known(&messages, threads).await?;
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

    /// What Node's records say about each message; only replies are in them.
    async fn known(
        &self,
        messages: &[Message],
        threads: &Threads,
    ) -> Result<Vec<Option<Known>>, Failure> {
        let replies = messages.iter().any(|message| message.reply_to_message_id.is_some());
        if !threads.read_replies || !replies {
            return Ok(vec![None; messages.len()]);
        }
        if let Some(reader) = self.bridge.0.reader.get() {
            return Ok(reader.known(&self.channel(), messages));
        }
        let body = json!({ "teamId": self.live.team, "messages": messages });
        let known = self.bridge.query("teams-channel-known", &body).await?;
        let known = serde_json::from_value(known).ok();
        known
            .filter(|known: &Vec<Option<Known>>| known.len() == messages.len())
            .ok_or_else(|| "Node's threads can't be read".into())
    }

    async fn hand_over(&self, message: &Message) -> Result<(), Failure> {
        if let Some(reader) = self.bridge.0.reader.get().cloned() {
            let image = |url: &Option<String>| -> Arc<dyn IncomingImage> {
                let (bridge, connection) = (self.bridge.clone(), self.connection);
                Arc::new(MessageImage { bridge, connection, url: url.clone() })
            };
            let images = message.images.iter().map(image).collect();
            let new = NewMessage { message: message.clone(), images };
            let channel = self.channel();
            // This work ends with the connection; a message is handled to its
            // end.
            let handled = tokio::spawn(async move { reader.received(&channel, new).await });
            let done = handled.await.unwrap_or_else(|error| Err(error.to_string()));
            return done.map_err(|error| Failure::from(&*error));
        }
        let status = {
            let state = self.bridge.state();
            self.bridge.status(&state)
        };
        let body = json!({ "status": status, "connection": self.connection, "message": message });
        let taken = self.bridge.query("teams-channel-message", &body).await?;
        match taken["error"].as_str() {
            Some(error) => Err(error.into()),
            None => Ok(()),
        }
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

    async fn react(&self, message_id: &str) -> Result<(), String> {
        let body = {
            let state = self.state();
            let live = state.live.as_ref().ok_or("Teams channel is unavailable")?;
            let (channel, connection) = (&live.channel, state.connection);
            json!({ "channelId": channel, "messageId": message_id, "connection": connection })
        };
        TeamsConnection::react(self, body).await.map(drop).map_err(Refused::message)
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
        let body = {
            let state = self.state();
            if Self::channel(&state).as_ref() != Some(target) {
                return Err(NotDelivered::NotSent);
            }
            let (connection, observe) = (state.connection, state.observe);
            json!({ "connection": connection, "observe": observe, "html": html, "replyTo": root })
        };
        match TeamsConnection::send(self, body).await {
            Ok(sent) => Ok(sent["messageId"].as_str().unwrap_or_default().to_owned()),
            Err(Refused::Send(failure)) if failure.outcome == "unknown" => {
                Err(NotDelivered::Unknown(failure.message))
            }
            Err(Refused::Send(SendFailure { message, retry_after_ms, .. })) => {
                Err(NotDelivered::Refused { message, retry_after_ms })
            }
            Err(Refused::NotSent) => Err(NotDelivered::NotSent),
            Err(Refused::Invalid(message) | Refused::Failed(message)) => {
                Err(NotDelivered::Refused { message, retry_after_ms: None })
            }
        }
    }
}
