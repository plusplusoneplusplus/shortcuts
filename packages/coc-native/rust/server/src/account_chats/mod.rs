//! The connected accounts of the Messages view, one for each [`Network`], when
//! this front owns the `account_chats` store: the secret in the system's secret
//! store, one live session with its own message store, and the user's mutes and
//! notification choices (`messaging/<network>.json`). The TypeScript twin is
//! coc's `messaging/account-chats-runtime.ts`. It must not be made for a store
//! owned here; `FrontAccountChats` takes its place in Node.
//!
//! Node names the data directory once (`configure`), which connects the saved
//! accounts, and says when its first viewer comes and its last one leaves
//! (`watch`). Live events go back to it in order ([`AccountChats::relay`]) for
//! the streams that end there; a stream that this front makes itself follows
//! them with [`AccountChats::follow`]. Node also hands on the
//! `MessagingService` requests that end there (`call`). The methods are in
//! `services/messaging_accounts.rs`.
//!
//! Nothing here runs until an account is connected. Secrets and message text
//! are never logged.
//!
//! coc's `test/helpers/account-chats-suite.ts` checks both owners with the
//! SDK's mock networks. Tests never reach a real one.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use auth::{AppSecretStore, AppSecretStoreOptions, Secret};
use coc_api::json::Kind;
use coc_api::v1::watch_messages_response::Event;
use coc_api::v1::{
    MessagingState, NetworkStatusChanged, Reconcile, UpdateMessagingConnectionRequest,
    WatchMessagesResponse,
};
use coc_base::store_owner::StoreId;
use coc_native_core::messaging::files::replace_file;
use coc_native_core::messaging::teams_chats::GroupAlerts;
use messaging_core::notify::{self, NotifyPolicy};
use messaging_core::{ErrorCode as Failed, MessagingError};
use messaging_session::{ChatSession, SessionEvent, SessionOptions};
use messaging_store::{SqliteStore, StoreHost};
use serde_json::{json, Map, Value};
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::sync::mpsc;

use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::json;
use crate::rpc::{self, Upstream};
use crate::services::messaging_accounts::{live_event, register_calls};
use crate::services::{Code, ConnectError};
use networks::{Addresses, Fields, Network, Pending, Question, Step};

pub mod networks;

/// First delay before a failed start is tried again; doubles up to `MAX_RETRY`.
const RETRY: Duration = Duration::from_secs(5);
const MAX_RETRY: Duration = Duration::from_secs(5 * 60);
/// Live events a slow viewer may fall behind by before it is told to read again.
const WAITING_EVENTS: usize = 512;
/// A sign-in the person walked away from ends after this long.
const SIGN_IN: Duration = Duration::from_secs(10 * 60);

/// What Node says once.
struct Config {
    data_dir: PathBuf,
    /// The secrets are in the system's own store, not in a file.
    os_store: bool,
    addresses: Addresses,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ConnectedAccount {
    pub user_id: String,
    pub display_name: String,
    /// Empty on a network without workspaces.
    pub workspace_id: String,
    pub workspace_name: String,
}

#[derive(Clone, Default)]
pub struct Settings {
    /// Set while an account is connected; its secret is in the secret store.
    pub account: Option<ConnectedAccount>,
    pub groups: GroupAlerts,
    pub do_not_disturb: bool,
    /// Muted, or not, in CoC whatever the network has.
    muted: Vec<String>,
    unmuted: Vec<String>,
}

impl Settings {
    /// What is missing or unreadable is at its default, since the user can set
    /// it again.
    fn read(file: &Path) -> Self {
        let text = std::fs::read_to_string(file).unwrap_or_default();
        let saved: Value = serde_json::from_str(&text).unwrap_or_default();
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let ids = |value: &Value| {
            let ids = value.as_array().into_iter().flatten();
            ids.filter_map(Value::as_str).map(str::to_owned).collect()
        };
        let account = &saved["account"];
        let account = ConnectedAccount {
            user_id: text(&account["userId"]),
            display_name: text(&account["displayName"]),
            workspace_id: text(&account["workspaceId"]),
            workspace_name: text(&account["workspaceName"]),
        };
        Self {
            account: Some(account).filter(|account| !account.user_id.is_empty()),
            groups: GroupAlerts::named(saved["groups"].as_str().unwrap_or_default()),
            do_not_disturb: saved["doNotDisturb"] == true,
            muted: ids(&saved["muted"]),
            unmuted: ids(&saved["unmuted"]),
        }
    }

    fn to_json(&self) -> String {
        let mut saved = Map::new();
        if let Some(account) = &self.account {
            let account = json!({
                "userId": account.user_id,
                "displayName": account.display_name,
                "workspaceId": account.workspace_id,
                "workspaceName": account.workspace_name,
            });
            saved.insert("account".into(), account);
        }
        saved.insert("groups".into(), self.groups.name().into());
        saved.insert("doNotDisturb".into(), self.do_not_disturb.into());
        saved.insert("muted".into(), json!(self.muted));
        saved.insert("unmuted".into(), json!(self.unmuted));
        serde_json::to_string_pretty(&saved).expect("settings are JSON")
    }

    /// Channels notify only for mentions and replies, however group chats do.
    fn policy(&self) -> NotifyPolicy {
        let (groups, channels) = match self.groups {
            GroupAlerts::All => (notify::GroupAlerts::All, notify::GroupAlerts::MentionsAndReplies),
            GroupAlerts::Off => (notify::GroupAlerts::Off, notify::GroupAlerts::Off),
            GroupAlerts::MentionsAndReplies => {
                (notify::GroupAlerts::MentionsAndReplies, notify::GroupAlerts::MentionsAndReplies)
            }
        };
        let do_not_disturb = self.do_not_disturb;
        NotifyPolicy { groups, channels, do_not_disturb, ..NotifyPolicy::default() }
    }
}

/// The way to Node and to the streams made here, shared by the accounts.
struct Hub {
    told: mpsc::UnboundedSender<WatchMessagesResponse>,
    untold: Mutex<Option<mpsc::UnboundedReceiver<WatchMessagesResponse>>>,
    /// Node has viewers.
    viewers: AtomicBool,
    live: broadcast::Sender<WatchMessagesResponse>,
    /// By the network's place in [`Network::ALL`].
    unread: [AtomicU32; Network::ALL.len()],
}

impl Hub {
    fn response(&self, event: Event) -> WatchMessagesResponse {
        let total_unread = self.unread.iter().map(|unread| unread.load(Ordering::Relaxed)).sum();
        WatchMessagesResponse { event: Some(event), total_unread }
    }

    fn emit(&self, event: Event) {
        let event = self.response(event);
        if self.viewers.load(Ordering::Relaxed) {
            let _ = self.told.send(event.clone());
        }
        // An error means that no stream is made here now.
        let _ = self.live.send(event);
    }
}

#[derive(Clone)]
pub struct AccountChats {
    accounts: [Arc<Account>; Network::ALL.len()],
    hub: Arc<Hub>,
}

pub struct Account {
    pub network: Network,
    hub: Arc<Hub>,
    config: OnceLock<Config>,
    /// Held by the connect, disconnect or start that runs now.
    work: tokio::sync::Mutex<()>,
    state: Mutex<State>,
}

struct State {
    settings: Settings,
    state: MessagingState,
    error: String,
    session: Option<(u64, Arc<ChatSession>)>,
    store: Option<SqliteStore>,
    sign_in: Option<(u64, Pending)>,
    /// Numbers sessions, sign-ins and planned starts.
    last: u64,
    retry: Duration,
    planned: u64,
}

impl State {
    fn number(&mut self) -> u64 {
        self.last += 1;
        self.last
    }
}

/// What the methods show of an account.
pub struct Status {
    pub state: MessagingState,
    pub error: String,
    pub settings: Settings,
    pub question: Option<Question>,
}

impl Default for AccountChats {
    fn default() -> Self {
        let (told, untold) = mpsc::unbounded_channel();
        let hub = Arc::new(Hub {
            told,
            untold: Mutex::new(Some(untold)),
            viewers: AtomicBool::new(false),
            live: broadcast::Sender::new(WAITING_EVENTS),
            unread: Default::default(),
        });
        let account = |network| {
            Arc::new(Account {
                network,
                hub: Arc::clone(&hub),
                config: OnceLock::new(),
                work: Default::default(),
                state: Mutex::new(State {
                    settings: Settings::default(),
                    state: MessagingState::NotConfigured,
                    error: String::new(),
                    session: None,
                    store: None,
                    sign_in: None,
                    last: 0,
                    retry: RETRY,
                    planned: 0,
                }),
            })
        };
        Self { accounts: Network::ALL.map(account), hub }
    }
}

impl AccountChats {
    pub fn account(&self, network: Network) -> Arc<Account> {
        let found = self.accounts.iter().find(|account| account.network == network);
        Arc::clone(found.expect("every network has its account"))
    }

    /// Ends the sessions for good. The accounts stay signed in.
    pub fn close(&self) {
        for account in &self.accounts {
            let session = {
                let mut state = account.state();
                state.planned = state.number();
                state.session.take()
            };
            if let Some((_, session)) = session {
                session.close();
            }
        }
    }

    /// Serve what Node calls on the internal channel.
    pub fn register(&self, registry: &mut Registry) {
        let store = StoreId::AccountChats.as_str();
        let chats = self.clone();
        registry.register(store, "configure", move |body| {
            std::future::ready(chats.configure(&body).map(|()| Value::Null))
        });
        let chats = self.clone();
        registry.register(store, "watch", move |body| {
            let viewers = body["viewers"].as_bool().unwrap_or(false);
            chats.hub.viewers.store(viewers, Ordering::Relaxed);
            let states = chats.states().iter().map(as_json).collect();
            std::future::ready(Ok(Value::Array(states)))
        });
        let chats = self.clone();
        registry.register(store, "notify", move |body| {
            let groups = GroupAlerts::named(body["groups"].as_str().unwrap_or_default());
            let saved = chats.set_notify(groups, body["doNotDisturb"] == true);
            let failed = |e: ConnectError| ChannelError::new(ErrorCode::Internal, e.message);
            std::future::ready(saved.map(|()| Value::Null).map_err(failed))
        });
        register_calls(registry, self);
    }

    /// Which messages notify, the same for every account.
    pub(crate) fn set_notify(
        &self,
        groups: GroupAlerts,
        do_not_disturb: bool,
    ) -> Result<(), ConnectError> {
        self.accounts.iter().try_for_each(|account| account.set_notify(groups, do_not_disturb))
    }

    pub(crate) fn configure(&self, body: &Value) -> Result<(), ChannelError> {
        let invalid = |message: &str| ChannelError::new(ErrorCode::InvalidArgument, message);
        let text = |name: &str| body[name].as_str().filter(|text| !text.is_empty());
        let data_dir = text("dataDir").map(PathBuf::from).filter(|dir| dir.is_absolute());
        let data_dir = data_dir.ok_or_else(|| invalid("dataDir must be an absolute path"))?;
        let os_store = body["osStore"].as_bool().ok_or_else(|| invalid("osStore is required"))?;
        for account in &self.accounts {
            let config = Config {
                data_dir: data_dir.clone(),
                os_store,
                addresses: Addresses {
                    slack_api_url: text("slackApiUrl").map(str::to_owned),
                    telegram_mock: text("telegramMockAddress").map(str::to_owned),
                },
            };
            account
                .config
                .set(config)
                .map_err(|_| invalid("the account_chats store is open already"))?;
            account.open();
        }
        Ok(())
    }

    /// The state of every account as live events, which a new viewer sees first.
    fn states(&self) -> Vec<WatchMessagesResponse> {
        let event = |account: &Arc<Account>| {
            let state = account.state().state;
            self.hub.response(account.status_changed(state))
        };
        self.accounts.iter().map(event).collect()
    }

    /// The states, then that what came before must be read again.
    fn missed(&self, reason: &str) -> Vec<WatchMessagesResponse> {
        let reconcile = Event::Reconcile(Reconcile { reason: reason.into() });
        let mut events = self.states();
        events.push(self.hub.response(reconcile));
        events
    }

    /// Follows the live events.
    pub fn follow(&self) -> WatchedAccounts {
        WatchedAccounts { chats: self.clone(), events: self.hub.live.subscribe() }
    }

    /// Hands Node the live events, one after the other, for as long as this
    /// process runs. When Node misses one, it gets the states and a "read
    /// again" instead of what had queued up. Runs once.
    pub async fn relay(self, node: Upstream) {
        let untold = self.hub.untold.lock().unwrap_or_else(PoisonError::into_inner).take();
        let Some(mut untold) = untold else { return };
        while let Some(event) = untold.recv().await {
            let mut taken = tell(&node, &event).await;
            while !taken {
                tokio::time::sleep(Duration::from_secs(1)).await;
                while untold.try_recv().is_ok() {}
                taken = true;
                for event in &self.missed("overflow") {
                    taken = taken && tell(&node, event).await;
                }
            }
        }
    }
}

/// One stream's live events.
pub struct WatchedAccounts {
    chats: AccountChats,
    events: broadcast::Receiver<WatchMessagesResponse>,
}

impl WatchedAccounts {
    /// What a new viewer sees first.
    pub fn first(&self) -> Vec<WatchMessagesResponse> {
        self.chats.states()
    }

    pub async fn next(&mut self) -> Vec<WatchMessagesResponse> {
        match self.events.recv().await {
            Ok(event) => vec![event],
            // `Closed` can't be: `chats` holds the sender.
            Err(RecvError::Lagged(_) | RecvError::Closed) => {
                self.events = self.chats.hub.live.subscribe();
                self.chats.missed("synced")
            }
        }
    }
}

fn as_json(event: &WatchMessagesResponse) -> Value {
    serde_json::from_str(&json::encode(event)).expect("an encoded message is JSON")
}

async fn tell(node: &Upstream, event: &WatchMessagesResponse) -> bool {
    rpc::send_event(node, "account-chats-event", &json!({ "event": json::encode(event) })).await
}

impl Account {
    /// Never hold this across a call into the session.
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn config(&self) -> Result<&Config, ConnectError> {
        let starting = || ConnectError::new(Code::Unavailable, "The server is still starting");
        self.config.get().ok_or_else(starting)
    }

    fn unread(&self) -> &AtomicU32 {
        &self.hub.unread[self.network as usize]
    }

    fn status_changed(&self, state: MessagingState) -> Event {
        let provider = self.network.provider().into();
        Event::NetworkStatusChanged(NetworkStatusChanged { provider, state: state.into() })
    }

    /// Reads the settings, and connects the account they name.
    fn open(self: &Arc<Self>) {
        let Ok(config) = self.config() else { return };
        let settings = Settings::read(&self.settings_file(config));
        let connected = settings.account.is_some();
        {
            let mut state = self.state();
            state.settings = settings;
            if connected {
                state.state = MessagingState::Connecting;
            }
        }
        if connected {
            let account = Arc::clone(self);
            tokio::spawn(async move { account.start().await });
        }
    }

    pub fn status(&self) -> Status {
        let state = self.state();
        Status {
            state: state.state,
            error: state.error.clone(),
            settings: state.settings.clone(),
            question: state.sign_in.as_ref().map(|(_, pending)| pending.question.clone()),
        }
    }

    /// The live session; fails while there is none.
    pub fn session(&self) -> Result<Arc<ChatSession>, ConnectError> {
        let state = self.state();
        if let Some((_, session)) = &state.session {
            return Ok(Arc::clone(session));
        }
        let name = self.network.name();
        let (code, words) = if state.settings.account.is_some() {
            (Code::Unavailable, format!("Connecting to {name}"))
        } else {
            (Code::FailedPrecondition, format!("{name} is not connected"))
        };
        let words = if state.error.is_empty() { words } else { state.error.clone() };
        Err(ConnectError::new(code, words))
    }

    pub fn set_muted(&self, conversation: &str, muted: bool) -> Result<(), ConnectError> {
        self.change_settings(|settings| {
            for (list, add) in [(&mut settings.muted, muted), (&mut settings.unmuted, !muted)] {
                list.retain(|id| id != conversation);
                if add {
                    list.push(conversation.to_owned());
                }
            }
        })?;
        if let Ok(session) = self.session() {
            session.set_muted(&conversation.into(), muted);
        }
        Ok(())
    }

    fn set_notify(&self, groups: GroupAlerts, do_not_disturb: bool) -> Result<(), ConnectError> {
        let settings = self.change_settings(|settings| {
            settings.groups = groups;
            settings.do_not_disturb = do_not_disturb;
        })?;
        if let Ok(session) = self.session() {
            session.set_policy(settings.policy());
        }
        Ok(())
    }

    /// Changes the connection as the Admin page asks: `{ enabled: false }`
    /// disconnects, `{ cancel: true }` gives up a sign-in, and other fields
    /// answer the network's next question. `reconnect` tries a saved account
    /// again now.
    pub async fn update(
        self: &Arc<Self>,
        request: UpdateMessagingConnectionRequest,
    ) -> Result<(), ConnectError> {
        let config = request.config.unwrap_or_default().fields;
        if config.is_empty() && !request.reconnect {
            let message = "Provide config fields or reconnect";
            return Err(ConnectError::new(Code::InvalidArgument, message));
        }
        let only = |name: &str, value: bool| {
            let [field] = config.as_slice() else { return false };
            let kind = field.value.as_ref().and_then(|value| value.kind.as_ref());
            field.key == name && kind == Some(&Kind::Bool(value))
        };
        if only("enabled", false) {
            self.disconnect().await?;
        } else if only("cancel", true) {
            let _work = self.work.lock().await;
            self.state().sign_in = None;
        } else if !config.is_empty() {
            let texts = config.into_iter().map(|field| match field.value.and_then(|v| v.kind) {
                Some(Kind::Text(text)) => Ok((field.key, text)),
                _ => Err(ConnectError::new(Code::InvalidArgument, "Not a sign-in answer")),
            });
            self.continue_sign_in(texts.collect::<Result<Fields, _>>()?).await?;
        }
        if request.reconnect {
            if self.state().settings.account.is_none() {
                let message = format!("{} is not connected", self.network.name());
                return Err(ConnectError::new(Code::FailedPrecondition, message));
            }
            self.start().await;
        }
        Ok(())
    }

    /// Hands the person's answer to the sign-in, and connects the account once
    /// it is finished. A refused answer leaves the question as it was.
    async fn continue_sign_in(self: &Arc<Self>, fields: Fields) -> Result<(), ConnectError> {
        let _work = self.work.lock().await;
        let config = self.config()?;
        let pending = self.state().sign_in.as_ref().map(|(_, pending)| pending.clone());
        let step = self.network.sign_in(pending, fields, &config.addresses).await?;
        self.state().sign_in = None;
        match step {
            Step::Secret(secret) => self.connect(&secret).await,
            Step::Ask(pending) => {
                let id = {
                    let mut state = self.state();
                    let id = state.number();
                    state.sign_in = Some((id, pending));
                    id
                };
                let account = Arc::downgrade(self);
                tokio::spawn(async move {
                    tokio::time::sleep(SIGN_IN).await;
                    if let Some(account) = account.upgrade() {
                        account.state().sign_in.take_if(|(current, _)| *current == id);
                    }
                });
                Ok(())
            }
        }
    }

    /// Checks a new secret with the network, then keeps it. The account stays
    /// as it was when it is refused.
    async fn connect(self: &Arc<Self>, secret: &str) -> Result<(), ConnectError> {
        let opened = self.open_session(secret).await;
        let (id, session) = opened.map_err(|error| self.network.connect_failure(&error))?;
        let (account, workspace) = (session.account(), session.workspace());
        let account = ConnectedAccount {
            user_id: account.id.as_str().to_owned(),
            display_name: account.display_name.unwrap_or_default(),
            workspace_id: workspace.as_ref().map(|w| w.id.clone()).unwrap_or_default(),
            workspace_name: workspace.and_then(|w| w.name).unwrap_or_default(),
        };
        if let Err(error) = self.keep(account, secret).await {
            self.sign_out(Some(&session), false).await;
            session.close();
            return Err(error);
        }
        self.adopt(id, session);
        Ok(())
    }

    async fn keep(&self, account: ConnectedAccount, secret: &str) -> Result<(), ConnectError> {
        let current = self.state().settings.account.clone();
        if let Some(current) = current {
            if (&current.user_id, &current.workspace_id)
                != (&account.user_id, &account.workspace_id)
            {
                let names = [current.workspace_name, current.display_name];
                let name = names.into_iter().find(|name| !name.is_empty());
                let name = name.unwrap_or_else(|| "the current account".into());
                let message = format!("Disconnect {name} first");
                return Err(ConnectError::new(Code::FailedPrecondition, message));
            }
        }
        let secrets = self.secrets()?;
        let saved = secrets.save(self.network.id(), &Secret::new(secret.to_owned())).await;
        saved.map_err(|error| {
            self.warn("could not save the sign-in", error.code);
            let name = self.network.name();
            let message = format!("Could not save the {name} sign-in on this server");
            ConnectError::new(Code::Internal, message)
        })?;
        self.change_settings(|settings| settings.account = Some(account)).map(drop)
    }

    /// Takes CoC off the network's list of sign-ins. Whether it is off now.
    async fn sign_out(&self, session: Option<&ChatSession>, ended: bool) -> bool {
        if !self.network.signs_out() || ended {
            return true;
        }
        let Some(session) = session else { return false };
        match session.sign_out().await {
            Ok(()) => true,
            Err(error) => {
                self.warn("could not sign out", error.code);
                error.code == Failed::Authentication
            }
        }
    }

    /// Ends the sign-in and deletes the secret, the saved messages and the mutes.
    async fn disconnect(self: &Arc<Self>) -> Result<(), ConnectError> {
        let _work = self.work.lock().await;
        let config = self.config()?;
        let name = self.network.name();
        let failed = |message: String| ConnectError::new(Code::Internal, message);
        let (session, connected, ended) = {
            let mut state = self.state();
            state.planned = state.number();
            state.sign_in = None;
            let session = state.session.as_ref().map(|(_, session)| Arc::clone(session));
            let ended = session.is_some() && state.state == MessagingState::SignedOut;
            (session, state.settings.account.is_some(), ended)
        };
        let signed_out = !connected || self.sign_out(session.as_deref(), ended).await;
        drop(session);
        // The secret first: when it can't be deleted, the account still shows.
        self.secrets()?.delete(self.network.id()).await.map_err(|error| {
            self.warn("could not delete the sign-in", error.code);
            failed(format!("Could not delete the {name} sign-in from this server"))
        })?;
        {
            let mut state = self.state();
            if let Some((_, session)) = state.session.take() {
                session.close();
            }
            state.store = None;
        }
        self.unread().store(0, Ordering::Relaxed);
        self.change_settings(|settings| {
            settings.account = None;
            settings.muted.clear();
            settings.unmuted.clear();
        })?;
        self.set_state(MessagingState::NotConfigured, String::new());
        remove_folder(self.store_dir(config)).await.map_err(|error| {
            self.warn("could not delete the saved messages", error.kind());
            failed(format!(
                "{name} is disconnected, but its saved messages could not be deleted from this server"
            ))
        })?;
        if !signed_out {
            let message = format!(
                "{name} is disconnected here, but could not be told. End the CoC session in {name}'s list of devices."
            );
            return Err(ConnectError::new(Code::Unavailable, message));
        }
        Ok(())
    }

    /// Connects the saved account; tries again later while the network can't
    /// be reached.
    fn start(self: &Arc<Self>) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            let _work = self.work.lock().await;
            {
                let mut state = self.state();
                state.planned = state.number();
                let ready = state.session.is_some() && state.state == MessagingState::Ready;
                if ready || state.settings.account.is_none() {
                    return;
                }
            }
            let name = self.network.name();
            let failure = match self.saved_secret().await {
                Ok(None) => {
                    let message =
                        format!("The {name} sign-in is missing on this server. Connect again.");
                    return self.set_state(MessagingState::SignedOut, message);
                }
                Ok(Some(secret)) => match self.open_session(secret.expose()).await {
                    Ok((id, session)) => return self.adopt(id, session),
                    Err(error) => {
                        self.warn("could not connect", error.code);
                        self.network.connect_failure(&error)
                    }
                },
                Err(error) => error,
            };
            if failure.code == Code::InvalidArgument {
                return self.set_state(MessagingState::SignedOut, failure.message);
            }
            self.set_state(MessagingState::Connecting, failure.message);
            let (planned, delay) = {
                let mut state = self.state();
                let delay = state.retry;
                state.retry = (delay * 2).min(MAX_RETRY);
                (state.planned, delay)
            };
            let account = Arc::clone(self);
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                if account.state().planned == planned {
                    account.start().await;
                }
            });
        })
    }

    async fn saved_secret(&self) -> Result<Option<Secret>, ConnectError> {
        self.secrets()?.read(self.network.id()).await.map_err(|error| {
            self.warn("could not read the sign-in", error.code);
            let message =
                format!("Could not read the {} sign-in on this server", self.network.name());
            ConnectError::new(Code::Unavailable, message)
        })
    }

    async fn open_session(
        self: &Arc<Self>,
        secret: &str,
    ) -> Result<(u64, Arc<ChatSession>), MessagingError> {
        let config = self.config().map_err(|_| MessagingError::new(Failed::Configuration))?;
        let (id, store) = {
            let mut state = self.state();
            if state.store.is_none() {
                let host = StoreHost::new(self.store_dir(config));
                state.store = Some(SqliteStore::open(&host)?);
            }
            (state.number(), state.store.clone().expect("opened above"))
        };
        let client = self.network.connect(secret, &config.addresses).await?;
        let settings = self.state().settings.clone();
        let mutes = |ids: &[String], muted: bool| {
            ids.iter().map(|id| (id.as_str().into(), muted)).collect::<Vec<_>>()
        };
        let options = SessionOptions {
            policy: settings.policy(),
            mutes: [mutes(&settings.muted, true), mutes(&settings.unmuted, false)]
                .into_iter()
                .flatten()
                .collect(),
            ..SessionOptions::default()
        };
        // The session may hold its locks while it raises an event, so the
        // events are read elsewhere.
        let (raised, mut events) = mpsc::unbounded_channel();
        let session = ChatSession::start(client, Arc::new(store), options, move |event| {
            let _ = raised.send(event);
        })?;
        let account = Arc::downgrade(self);
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                let Some(account) = account.upgrade() else { return };
                account.on_event(id, event);
            }
        });
        Ok((id, Arc::new(session)))
    }

    fn adopt(&self, id: u64, session: Arc<ChatSession>) {
        let old = {
            let mut state = self.state();
            state.retry = RETRY;
            state.session.replace((id, Arc::clone(&session)))
        };
        if let Some((_, old)) = old {
            old.close();
        }
        self.unread().store(session.total_unread(), Ordering::Relaxed);
        if session.status().signed_out {
            self.signed_out();
        } else {
            self.set_state(MessagingState::Ready, String::new());
        }
    }

    fn on_event(&self, id: u64, event: SessionEvent) {
        let session = match &self.state().session {
            Some((current, session)) if *current == id => Arc::clone(session),
            _ => return,
        };
        match &event {
            SessionEvent::Status(status) => {
                if status.signed_out {
                    self.signed_out();
                }
                return;
            }
            SessionEvent::Notify { total_unread, .. }
            | SessionEvent::Retract { total_unread, .. }
            | SessionEvent::Clear { total_unread, .. } => {
                self.unread().store(*total_unread, Ordering::Relaxed);
            }
            _ => {}
        }
        if let Some(event) = live_event(self, &session, event) {
            self.hub.emit(event);
        }
    }

    fn signed_out(&self) {
        let name = self.network.name();
        let message =
            format!("{name} no longer accepts this sign-in. Connect again in Admin > {name}.");
        self.set_state(MessagingState::SignedOut, message);
    }

    fn set_state(&self, new: MessagingState, error: String) {
        {
            let mut state = self.state();
            state.error = error;
            if state.state == new {
                return;
            }
            state.state = new;
        }
        self.hub.emit(self.status_changed(new));
    }

    /// Saves the changed settings, then uses them.
    fn change_settings(
        &self,
        change: impl FnOnce(&mut Settings),
    ) -> Result<Settings, ConnectError> {
        let file = self.settings_file(self.config()?);
        let mut state = self.state();
        let mut settings = state.settings.clone();
        change(&mut settings);
        replace_file(&file.to_string_lossy(), &settings.to_json()).map_err(|error| {
            self.warn("settings not saved", error);
            let message =
                format!("Could not save the {} settings on this server", self.network.name());
            ConnectError::new(Code::Internal, message)
        })?;
        state.settings = settings.clone();
        Ok(settings)
    }

    /// The same names and locks as Node's, so either finds what the other kept.
    fn secrets(&self) -> Result<AppSecretStore, ConnectError> {
        let config = self.config()?;
        let locks = config.data_dir.join("messaging").join("locks");
        let failed = || {
            let message = "Could not open the saved sign-ins on this server";
            ConnectError::new(Code::Internal, message)
        };
        private_folder(&locks).map_err(|_| failed())?;
        AppSecretStore::new(AppSecretStoreOptions {
            namespace: config.data_dir.to_string_lossy().into_owned(),
            file: config.data_dir.join("messaging-secrets.json"),
            coordination_dir: locks,
            os_store: config.os_store,
        })
        .map_err(|_| failed())
    }

    fn settings_file(&self, config: &Config) -> PathBuf {
        config.data_dir.join("messaging").join(format!("{}.json", self.network.id()))
    }

    fn store_dir(&self, config: &Config) -> PathBuf {
        config.data_dir.join("messaging").join(format!("{}-store", self.network.id()))
    }

    fn warn(&self, what: &str, why: impl std::fmt::Debug) {
        eprintln!("[{}] {what} ({why:?})", self.network.name());
    }
}

fn private_folder(folder: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder)
}

/// Windows refuses while a read that was still running holds the files.
async fn remove_folder(folder: PathBuf) -> std::io::Result<()> {
    let mut tries = 0;
    loop {
        match tokio::fs::remove_dir_all(&folder).await {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) if tries < 10 => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(100 * tries)).await;
            }
            done => return done,
        }
    }
}
