//! The signed-in user's Teams chats for the Messages view, when this front
//! owns the `teams_chats` store: one [`client::ChatClient`] for the configured
//! region, the local message store, page tokens and one live watch for every
//! viewer. The TypeScript twin is coc's `messaging/teams-chats-runtime.ts`.
//! It must not be made for a store owned here; `FrontTeamsChats` takes its
//! place in Node.
//!
//! Node says which region is set and whether Messages is on (`configure`),
//! and when its first viewer comes and its last one leaves (`watch`). Live
//! events go back to it in order ([`relay`]) for the streams that end there;
//! when Node misses one, it gets a `reconcile`. A stream that this front makes
//! itself follows them with [`TeamsChats::follow`]. Node also hands on the
//! `MessagingService` requests that end there (`call`, as Connect JSON text).
//! [`channels`] has the channels, which use another sign-in.
//! Nothing here contacts Teams until someone asks for the chats.
//! Message text and tokens are never logged.
//!
//! `tests/fixtures/teams-chats.json` is one conversation with messaging-sdk's
//! mock Teams server that checks both owners: `tests/teams_chats.rs` runs it,
//! coc's `test/server/teams-chats-parity.test.ts` runs and records it. Tests
//! never reach Teams.

use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use coc_api::v1::watch_messages_response::Event;
use coc_api::v1::{MessagingState, Reconcile, StatusChanged, WatchMessagesResponse};
use coc_base::store_owner::StoreId;
use coc_native_core::messaging::teams_chats::{
    read_settings, same_user, save_settings, store_conversation_id, ChatSettings, GroupAlerts,
    StoreAccount,
};
use messaging_core::notify::{self, NotifyPolicy};
use messaging_store::{AccountKey, SqliteStore, StoreHost};
use serde_json::{json, Value};
use teams::ic3::Region;
use teams::live::LiveEvent;
use teams::{ChatId, Cursor};
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::sync::{mpsc, oneshot, watch};

use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::json;
use crate::rpc::{self, Upstream};
use crate::services::messaging_service::live_event;
use crate::services::Code;
use client::{ChatClient, Failure, Network, SignedIn};

pub mod channels;
pub mod client;

/// Regions tried, in order, when none is set.
const REGIONS: [&str; 3] = ["amer", "emea", "apac"];
/// Page tokens for Teams' own pages.
const CURSOR_LIFE: Duration = Duration::from_secs(30 * 60);
const MAX_CURSORS: usize = 500;
/// Live events a slow viewer may fall behind by before it is told to read again.
const WAITING_EVENTS: usize = 512;

/// How long the runtime waits; tests shorten it.
#[derive(Clone, Copy, Debug)]
pub struct Pace {
    /// First retry after a live watch stops on its own; doubles up to `max_retry`.
    pub retry: Duration,
    pub max_retry: Duration,
    /// Delay before a requested sync, so bursts share one.
    pub debounce: Duration,
    /// A sync asked for by a read runs at most this often.
    pub read_sync: Duration,
    /// While someone watches, the store also syncs this often.
    pub periodic_sync: Duration,
    /// A failed region search runs again on a status read after this long.
    pub search_again: Duration,
}

impl Default for Pace {
    fn default() -> Self {
        Self {
            retry: Duration::from_secs(5),
            max_retry: Duration::from_secs(60),
            debounce: Duration::from_secs(2),
            read_sync: Duration::from_secs(60),
            periodic_sync: Duration::from_secs(5 * 60),
            search_again: Duration::from_secs(60),
        }
    }
}

/// What Node is told, in order.
enum Told {
    Event(Box<WatchMessagesResponse>),
    /// The region a search found. Node saves it and configures this again
    /// before the answer.
    Region(&'static str, oneshot::Sender<()>),
}

/// What `GetMessagingStatus` shows.
pub struct Status {
    pub state: MessagingState,
    pub account: Option<SignedIn>,
    pub error: String,
    pub settings: ChatSettings,
}

#[derive(Clone)]
pub struct TeamsChats(Arc<Shared>);

struct Shared {
    network: Option<Network>,
    pace: Pace,
    state: Mutex<State>,
    teams: tokio::sync::Mutex<channels::KnownTeams>,
    told: mpsc::UnboundedSender<Told>,
    untold: Mutex<Option<mpsc::UnboundedReceiver<Told>>>,
    live: broadcast::Sender<WatchMessagesResponse>,
}

struct State {
    data_dir: Option<PathBuf>,
    region: Option<&'static str>,
    enabled: bool,
    client: Option<Arc<ChatClient>>,
    /// Changes with every configuration and watch; work of an older one ends.
    generation: u64,
    status: MessagingState,
    account: Option<SignedIn>,
    error: String,
    settings: ChatSettings,
    /// `None` until first used; `Some(None)` when it can't be opened.
    store: Option<Option<SqliteStore>>,
    cursors: Vec<(String, String, Cursor, Instant)>,
    /// Node has viewers.
    node_watches: bool,
    /// The streams made here.
    watches: usize,
    total_unread: u32,
    retry: Duration,
    syncing: bool,
    sync_again: bool,
    /// The latest requested sync; an older request does nothing.
    sync_ticket: u64,
    last_sync: Option<Instant>,
    searching: Option<watch::Receiver<bool>>,
    searched: Option<Instant>,
}

impl State {
    fn has_viewers(&self) -> bool {
        self.node_watches || self.watches > 0
    }

    fn is_current(&self, client: &Arc<ChatClient>) -> bool {
        self.client.as_ref().is_some_and(|current| Arc::ptr_eq(current, client))
    }
}

pub fn region(name: &str) -> Region {
    match name {
        "emea" => Region::EuropeMiddleEastAfrica,
        "apac" => Region::AsiaPacific,
        _ => Region::Americas,
    }
}

fn settings_file(data_dir: &Path) -> String {
    data_dir.join("messaging").join("teams-chats.json").to_string_lossy().into_owned()
}

fn policy(settings: &ChatSettings) -> NotifyPolicy {
    NotifyPolicy {
        groups: match settings.groups {
            GroupAlerts::All => notify::GroupAlerts::All,
            GroupAlerts::MentionsAndReplies => notify::GroupAlerts::MentionsAndReplies,
            GroupAlerts::Off => notify::GroupAlerts::Off,
        },
        do_not_disturb: settings.do_not_disturb,
        ..NotifyPolicy::default()
    }
}

fn reconcile(reason: &str) -> Event {
    Event::Reconcile(Reconcile { reason: reason.to_owned() })
}

impl Default for TeamsChats {
    fn default() -> Self {
        Self::new(Network::teams(), Pace::default())
    }
}

impl TeamsChats {
    /// `network: None` when this system can't set up the sign-in: every
    /// request then fails.
    pub fn new(network: Option<Network>, pace: Pace) -> Self {
        let (told, untold) = mpsc::unbounded_channel();
        Self(Arc::new(Shared {
            network,
            pace,
            teams: Default::default(),
            told,
            untold: Mutex::new(Some(untold)),
            live: broadcast::Sender::new(WAITING_EVENTS),
            state: Mutex::new(State {
                data_dir: None,
                region: None,
                enabled: false,
                client: None,
                generation: 0,
                status: MessagingState::NotConfigured,
                account: None,
                error: String::new(),
                settings: ChatSettings::default(),
                store: None,
                cursors: Vec::new(),
                node_watches: false,
                watches: 0,
                total_unread: 0,
                retry: pace.retry,
                syncing: false,
                sync_again: false,
                sync_ticket: 0,
                last_sync: None,
                searching: None,
                searched: None,
            }),
        }))
    }

    /// Never hold this across a call into the live watch: its sink locks too.
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Serve what Node calls on the internal channel: `configure` and `watch`
    /// here, `call` for the methods (`services/messaging_service.rs`).
    pub fn register(&self, registry: &mut Registry) {
        let store = StoreId::TeamsChats.as_str();
        let chats = self.clone();
        registry.register(store, "configure", move |body| {
            std::future::ready(chats.configure_from(&body))
        });
        let chats = self.clone();
        registry.register(store, "watch", move |body| {
            let viewers = body["viewers"].as_bool().unwrap_or(false);
            chats.change_viewers(|state| state.node_watches = viewers);
            let status = serde_json::from_str(&json::encode(&chats.status_event()));
            std::future::ready(Ok(status.expect("an encoded message is JSON")))
        });
        crate::services::messaging_service::register_calls(registry, self);
    }

    /// The status as the live event a new viewer sees first.
    fn status_event(&self) -> WatchMessagesResponse {
        let state = self.state();
        let event = Event::StatusChanged(StatusChanged { state: state.status.into() });
        WatchMessagesResponse { event: Some(event), total_unread: state.total_unread }
    }

    fn reconcile_event(&self, reason: &str) -> WatchMessagesResponse {
        let total_unread = self.state().total_unread;
        WatchMessagesResponse { event: Some(reconcile(reason)), total_unread }
    }

    /// Follows the live events, which keeps the live watch running.
    pub fn follow(&self) -> WatchedTeams {
        let events = self.0.live.subscribe();
        self.change_viewers(|state| state.watches += 1);
        WatchedTeams { chats: self.clone(), events }
    }

    /// Ends every request and the watch until the region or the switch changes.
    pub fn close(&self) {
        let mut state = self.state();
        state.generation += 1;
        state.sync_ticket += 1;
        if let Some(client) = state.client.take() {
            client.close();
        }
    }

    pub(crate) fn configure_from(&self, body: &Value) -> Result<Value, ChannelError> {
        let invalid = |message: &str| ChannelError::new(ErrorCode::InvalidArgument, message);
        let data_dir = body["dataDir"].as_str().filter(|dir| !dir.is_empty());
        let data_dir = data_dir.ok_or_else(|| invalid("dataDir is required"))?;
        let region = match &body["region"] {
            Value::Null => None,
            name => Some(
                REGIONS
                    .into_iter()
                    .find(|region| name == region)
                    .ok_or_else(|| invalid("region must be amer, emea or apac"))?,
            ),
        };
        let enabled = body["enabled"].as_bool().ok_or_else(|| invalid("enabled is required"))?;
        self.configure(Path::new(data_dir), region, enabled)
            .map(|()| Value::Null)
            .map_err(|message| invalid(&message))
    }

    /// Use `region`, or nothing while Messages is off or no region is set.
    pub fn configure(
        &self,
        data_dir: &Path,
        region_name: Option<&'static str>,
        enabled: bool,
    ) -> Result<(), String> {
        let mut state = self.state();
        match &state.data_dir {
            Some(open) if open != data_dir => {
                return Err("the teams_chats store is open on another data directory".into());
            }
            Some(_) if (state.region, state.enabled) == (region_name, enabled) => return Ok(()),
            Some(_) => {}
            None => {
                state.settings = read_settings(&settings_file(data_dir));
                state.data_dir = Some(data_dir.to_owned());
            }
        }
        (state.region, state.enabled) = (region_name, enabled);
        state.generation += 1;
        state.sync_ticket += 1;
        if let Some(old) = state.client.take() {
            old.close();
        }
        state.cursors.clear();
        state.last_sync = None;
        state.account = None;
        let region_name = region_name.filter(|_| enabled);
        state.client = region_name
            .zip(self.0.network.as_ref())
            .map(|(name, network)| Arc::new(ChatClient::new(region(name), network)));
        let (status, error) = if !enabled {
            (MessagingState::NotConfigured, "Messages is turned off in Admin > Teams.")
        } else if region_name.is_none() {
            (
                MessagingState::NotConfigured,
                "Set the Teams IC3 region in Admin > Teams to see your chats.",
            )
        } else {
            (MessagingState::Ready, "")
        };
        (state.status, state.error) = (status, error.to_owned());
        self.emit_status(&state);
        let watch = state.client.is_some() && state.has_viewers();
        drop(state);
        if watch {
            self.start_watch();
        }
        Ok(())
    }

    pub fn status(&self) -> Status {
        let state = self.state();
        Status {
            state: state.status,
            account: state.account.clone(),
            error: state.error.clone(),
            settings: state.settings.clone(),
        }
    }

    /// Signs in when needed, so [`Self::status`] shows the account or the
    /// failure. With no region set, finds the user's first.
    pub async fn refresh_status(&self) {
        if self.state().client.is_none() {
            return self.search_region().await;
        }
        let account = self.call(|client| async move { client.account().await }).await;
        if let Ok(account) = account {
            self.state().account = Some(account);
        }
    }

    /// Runs `work` on the current client and keeps the status in step.
    pub async fn call<T, F: Future<Output = Result<T, Failure>>>(
        &self,
        work: impl FnOnce(Arc<ChatClient>) -> F,
    ) -> Result<T, Failure> {
        let client = self.state().client.clone().ok_or_else(|| {
            Failure::new(Code::FailedPrecondition, "Teams chats are not configured")
        })?;
        let result = work(client.clone()).await;
        let mut state = self.state();
        if state.is_current(&client) {
            let status = match &result {
                Ok(_) => Some((MessagingState::Ready, "")),
                Err(failure) if failure.is_sign_in() => Some((
                    MessagingState::SignedOut,
                    "Sign in to Teams with the Azure CLI (az login) to see your chats.",
                )),
                Err(_) => None,
            };
            if let Some((status, error)) = status {
                state.error = error.to_owned();
                if state.status != status {
                    state.status = status;
                    self.emit_status(&state);
                }
            }
        }
        result
    }

    pub fn is_own(&self, author: &str) -> bool {
        let state = self.state();
        let me = state.account.as_ref().map(|account| account.user_id.as_str());
        me.is_some_and(|me| {
            author.strip_suffix(me).is_some_and(|rest| rest.is_empty() || rest.ends_with(':'))
        })
    }

    pub fn muted(&self) -> HashSet<String> {
        self.state().settings.muted.iter().cloned().collect()
    }

    /// Keeps a Teams page's cursor of `list` and answers an opaque token for it.
    pub fn page_token(&self, list: &str, cursor: Option<Cursor>) -> String {
        let Some(cursor) = cursor else { return String::new() };
        let token = uuid::Uuid::new_v4().to_string();
        let mut state = self.state();
        state.cursors.retain(|(_, _, _, at)| at.elapsed() < CURSOR_LIFE);
        if state.cursors.len() >= MAX_CURSORS {
            state.cursors.remove(0);
        }
        state.cursors.push((token.clone(), list.to_owned(), cursor, Instant::now()));
        token
    }

    /// The cursor of a page token of `list`; `None` for the first page.
    pub fn cursor(&self, list: &str, token: &str) -> Result<Option<Cursor>, Failure> {
        if token.is_empty() {
            return Ok(None);
        }
        let state = self.state();
        let found = state
            .cursors
            .iter()
            .find(|(id, _, _, at)| id == token && at.elapsed() < CURSOR_LIFE)
            .ok_or_else(|| {
                let message = "page token expired; list again from the start";
                Failure::new(Code::InvalidArgument, message)
            })?;
        if found.1 != list {
            return Err(teams::Error::new(teams::ErrorCode::UnsafeCursor).into());
        }
        Ok(Some(found.2.clone()))
    }

    /// The local store and the signed-in account's key in it; `None` when
    /// there is none yet, or it holds another account's chats.
    pub fn stored(&self) -> Option<(SqliteStore, AccountKey)> {
        let mut state = self.state();
        state.client.as_ref()?;
        let store = open_store(&mut state)?;
        let StoreAccount { provider, user_id } = state.settings.store_account.clone()?;
        if state.account.as_ref().is_some_and(|me| !same_user(&user_id, &me.user_id)) {
            return None;
        }
        Some((store, AccountKey::new(provider, user_id)))
    }

    /// Reads older history of a chat into the store; answers how many
    /// messages came.
    pub async fn backfill(&self, chat: &str) -> usize {
        let Some(store) = open_store(&mut self.state()) else { return 0 };
        let conversation = store_conversation_id(chat);
        let read = self.call(|client| async move {
            self.attach(&client, &store).await?;
            client.backfill(&conversation, 2).await
        });
        read.await.unwrap_or(0)
    }

    /// Asks for a store sync: `soon` after a short delay, otherwise only when
    /// the last one is over a minute old.
    pub fn request_sync(&self, soon: bool) {
        let mut state = self.state();
        if state.client.is_none() || open_store(&mut state).is_none() {
            return;
        }
        let recent = state.last_sync.is_some_and(|at| at.elapsed() < self.0.pace.read_sync);
        if !soon && (state.syncing || recent) {
            return;
        }
        if state.syncing {
            state.sync_again = true;
            return;
        }
        state.sync_ticket += 1;
        let ticket = state.sync_ticket;
        let delay = if soon { self.0.pace.debounce } else { Duration::ZERO };
        let chats = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            chats.sync(ticket).await;
        });
    }

    async fn sync(&self, ticket: u64) {
        let (store, generation) = {
            let mut state = self.state();
            if state.syncing || state.sync_ticket != ticket || state.client.is_none() {
                return;
            }
            let Some(store) = open_store(&mut state) else { return };
            state.syncing = true;
            (store, state.generation)
        };
        let attached = &store;
        let result = self
            .call(|client| async move {
                self.attach(&client, attached).await?;
                client.sync().await
            })
            .await;
        if let Ok(report) = &result {
            // It runs again after the next sync.
            let _ = tokio::task::spawn_blocking(move || {
                store.enforce_retention(chrono::Utc::now()).map(drop)
            })
            .await;
            let mut state = self.state();
            state.last_sync = Some(Instant::now());
            if state.generation == generation && (report.conversations > 0 || report.messages > 0) {
                self.emit(&state, reconcile("synced"));
            }
        }
        if let Err(failure) = result {
            eprintln!("[Teams chats] local store sync failed ({})", failure.code.as_str());
        }
        let again = {
            let mut state = self.state();
            state.syncing = false;
            std::mem::take(&mut state.sync_again)
        };
        if again {
            self.request_sync(true);
        }
    }

    /// Attaches the store to `client` and remembers whose chats it holds.
    async fn attach(&self, client: &ChatClient, store: &SqliteStore) -> Result<(), Failure> {
        let key = client.attach(store).await?;
        let account =
            StoreAccount { provider: key.provider, user_id: key.user.as_str().to_owned() };
        let mut state = self.state();
        if state.settings.store_account.as_ref() != Some(&account) {
            state.settings.store_account = Some(account);
            save(&state);
        }
        Ok(())
    }

    pub fn set_muted(&self, chat: &str, muted: bool) {
        let client = {
            let mut state = self.state();
            state.settings.muted.retain(|id| id != chat);
            if muted {
                state.settings.muted.push(chat.to_owned());
            }
            save(&state);
            state.client.clone()
        };
        let watch = client.and_then(|client| client.watch());
        if let Some((watch, chat)) = watch.zip(ChatId::new(chat.to_owned()).ok()) {
            watch.set_muted(&chat, muted);
        }
    }

    pub fn set_policy(&self, groups: GroupAlerts, do_not_disturb: bool) {
        let (client, policy) = {
            let mut state = self.state();
            state.settings.groups = groups;
            state.settings.do_not_disturb = do_not_disturb;
            save(&state);
            (state.client.clone(), policy(&state.settings))
        };
        if let Some(watch) = client.and_then(|client| client.watch()) {
            watch.set_policy(policy);
        }
    }

    /// The user opened a chat: clear its notifications.
    pub fn viewed(&self, chat: &str) {
        let client = self.state().client.clone();
        let watch = client.and_then(|client| client.watch());
        if let Some((watch, chat)) = watch.zip(ChatId::new(chat.to_owned()).ok()) {
            watch.read(&chat);
        }
    }

    /// Whether anyone watches the messages in Node: the first viewer starts
    /// the live watch and the last one stops it.
    fn change_viewers(&self, change: impl FnOnce(&mut State)) {
        let (viewers, client) = {
            let mut state = self.state();
            let before = state.has_viewers();
            change(&mut state);
            let viewers = state.has_viewers();
            if before == viewers {
                return;
            }
            state.total_unread = 0;
            if !viewers {
                state.generation += 1;
            }
            (viewers, state.client.clone())
        };
        if viewers {
            self.start_watch();
        } else if let Some(client) = client {
            client.unwatch();
        }
    }

    fn start_watch(&self) {
        let (client, generation) = {
            let mut state = self.state();
            let Some(client) = state.client.clone().filter(|_| state.has_viewers()) else { return };
            state.generation += 1;
            (client, state.generation)
        };
        let chats = self.clone();
        tokio::spawn(async move {
            let started = chats.call(|_| chats.watch(&client, generation)).await;
            if let Err(failure) = started {
                if chats.state().generation == generation {
                    eprintln!(
                        "[Teams chats] live watch failed to start ({})",
                        failure.code.as_str()
                    );
                    chats.retry_watch(generation);
                }
            }
        });
    }

    async fn watch(&self, client: &Arc<ChatClient>, generation: u64) -> Result<(), Failure> {
        if self.state().account.is_none() {
            let account = client.account().await?;
            let mut state = self.state();
            if state.generation == generation {
                state.account = Some(account);
            }
        }
        let store = open_store(&mut self.state());
        if let Some(store) = &store {
            self.attach(client, store).await?;
        }
        let settings = self.state().settings.clone();
        let chats = self.clone();
        client
            .start_watch(policy(&settings), &settings.muted, move |event| {
                chats.on_live(generation, event)
            })
            .await?;
        if self.state().generation != generation {
            client.unwatch();
            return Ok(());
        }
        if store.is_some() {
            self.request_sync(true);
            let chats = self.clone();
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(chats.0.pace.periodic_sync).await;
                    if chats.state().generation != generation {
                        return;
                    }
                    chats.request_sync(true);
                }
            });
        }
        Ok(())
    }

    fn on_live(&self, generation: u64, event: LiveEvent) {
        if self.state().generation != generation {
            return;
        }
        if let LiveEvent::Stopped { reason } = &event {
            eprintln!("[Teams chats] live watch stopped: {reason}");
            self.emit(&self.state(), reconcile("restarting"));
            return self.retry_watch(generation);
        }
        // The store already has live messages; these mean that it missed some.
        let missed = matches!(event, LiveEvent::Reconcile(_) | LiveEvent::Changed { .. });
        if let LiveEvent::Notify { total_unread, .. }
        | LiveEvent::Retract { total_unread, .. }
        | LiveEvent::Clear { total_unread, .. } = &event
        {
            self.state().total_unread = *total_unread;
        }
        let event = live_event(event, |author| self.is_own(author));
        {
            let mut state = self.state();
            state.retry = self.0.pace.retry;
            if let Some(event) = event {
                self.emit(&state, event);
            }
        }
        if missed {
            self.request_sync(true);
        }
    }

    fn retry_watch(&self, generation: u64) {
        let delay = {
            let mut state = self.state();
            let delay = state.retry;
            state.retry = (delay * 2).min(self.0.pace.max_retry);
            delay
        };
        let chats = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            if chats.state().generation == generation {
                chats.start_watch();
            }
        });
    }

    /// Finds the region whose chat list loads with the existing sign-in and
    /// has Node save it. Runs only when someone reads the status, never at
    /// server start, so a server that doesn't use Teams never reaches it.
    async fn search_region(&self) {
        let mut done = {
            let mut state = self.state();
            match &state.searching {
                Some(done) => done.clone(),
                None => {
                    let wait = self.0.pace.search_again;
                    let recent = state.searched.is_some_and(|at| at.elapsed() < wait);
                    let Some(network) = self.0.network.clone().filter(|_| state.enabled && !recent)
                    else {
                        return;
                    };
                    let (finish, done) = watch::channel(false);
                    state.searching = Some(done.clone());
                    state.error = "Finding your Teams region\u{2026}".into();
                    self.emit_status(&state);
                    let (chats, generation) = (self.clone(), state.generation);
                    tokio::spawn(async move {
                        chats.try_regions(&network, generation).await;
                        let mut state = chats.state();
                        state.searching = None;
                        state.searched = Some(Instant::now());
                        let _ = finish.send(true);
                    });
                    done
                }
            }
        };
        let _ = done.wait_for(|done| *done).await;
    }

    async fn try_regions(&self, network: &Network, generation: u64) {
        let mut signed_out = false;
        for name in REGIONS {
            let found = ChatClient::new(region(name), network).chats(None).await;
            if self.state().generation != generation {
                return;
            }
            match found {
                Ok(_) => {
                    eprintln!("[Teams chats] found the Teams region: {name}");
                    let (saved, wait) = oneshot::channel();
                    let _ = self.0.told.send(Told::Region(name, saved));
                    let _ = wait.await;
                    return;
                }
                Err(failure) if failure.is_sign_in() => {
                    signed_out = true;
                    break;
                }
                Err(_) => {}
            }
        }
        let mut state = self.state();
        state.error = if signed_out {
            "Sign in to Teams with the Azure CLI (az login) on the server, then reopen Messages."
        } else {
            "Could not find your Teams region. Set the Teams IC3 region in Admin > Teams to see your chats."
        }
        .to_owned();
        self.emit_status(&state);
    }

    fn emit_status(&self, state: &State) {
        self.emit(state, Event::StatusChanged(StatusChanged { state: state.status.into() }));
    }

    fn emit(&self, state: &State, event: Event) {
        let event = WatchMessagesResponse { event: Some(event), total_unread: state.total_unread };
        if state.node_watches {
            let _ = self.0.told.send(Told::Event(Box::new(event.clone())));
        }
        // An error means that no stream is made here now.
        let _ = self.0.live.send(event);
    }

    /// Hands Node the live events, one after the other, for as long as this
    /// process runs. When Node misses one, it gets a "read again" instead of
    /// what had queued up. Runs once.
    pub async fn relay(self, node: Upstream) {
        let untold = self.0.untold.lock().unwrap_or_else(PoisonError::into_inner).take();
        let Some(mut untold) = untold else { return };
        while let Some(told) = untold.recv().await {
            let event = match told {
                Told::Region(region, saved) => {
                    let body = json!({ "region": region });
                    rpc::send_event(&node, "teams-region-found", &body).await;
                    let _ = saved.send(());
                    continue;
                }
                Told::Event(event) => event,
            };
            let mut taken = tell(&node, &event).await;
            while !taken {
                tokio::time::sleep(Duration::from_secs(1)).await;
                while untold.try_recv().is_ok() {}
                taken = tell(&node, &self.reconcile_event("overflow")).await;
            }
        }
    }
}

/// One stream's live events. The live watch may stop with the last of these.
pub struct WatchedTeams {
    chats: TeamsChats,
    events: broadcast::Receiver<WatchMessagesResponse>,
}

impl WatchedTeams {
    /// What a new viewer sees first.
    pub fn first(&self) -> [WatchMessagesResponse; 2] {
        [self.chats.status_event(), self.chats.reconcile_event("startup")]
    }

    pub async fn next(&mut self) -> WatchMessagesResponse {
        match self.events.recv().await {
            Ok(event) => event,
            // `Closed` can't be: `chats` holds the sender.
            Err(RecvError::Lagged(_) | RecvError::Closed) => {
                self.events = self.chats.0.live.subscribe();
                self.chats.reconcile_event("overflow")
            }
        }
    }
}

impl Drop for WatchedTeams {
    fn drop(&mut self) {
        self.chats.change_viewers(|state| state.watches -= 1);
    }
}

async fn tell(node: &Upstream, event: &WatchMessagesResponse) -> bool {
    rpc::send_event(node, "teams-chats-event", &json!({ "event": json::encode(event) })).await
}

/// The local message store, opened on first use.
fn open_store(state: &mut State) -> Option<SqliteStore> {
    if state.store.is_none() {
        let directory = state.data_dir.as_ref()?.join("messaging").join("store");
        let store = SqliteStore::open(&StoreHost::new(directory));
        if let Err(error) = &store {
            eprintln!("[Teams chats] local message store unavailable ({:?})", error.code);
        }
        state.store = Some(store.ok());
    }
    state.store.clone().flatten()
}

fn save(state: &State) {
    let Some(data_dir) = &state.data_dir else { return };
    if let Err(error) = save_settings(&settings_file(data_dir), &state.settings) {
        eprintln!("[Teams chats] settings not saved: {error}");
    }
}
