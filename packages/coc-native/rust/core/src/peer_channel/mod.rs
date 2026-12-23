//! A generic event channel between CoC servers (design:
//! "Generic server-to-server event channel for CoC").
//!
//! Every server has one [`PeerChannel`]. A feature sends a typed event to a
//! peer server, named by its durable server identity, and a handler for the
//! types it understands runs on the peer. The channel picks the transport by
//! who can dial whom:
//!
//! - to a peer this server can reach (a remote with a URL, given by
//!   [`PeerChannel::set_peers`]), queued events go out with
//!   `PeerService.Deliver`;
//! - a peer that cannot dial back holds its events for this server in its own
//!   outbox, and this server keeps `PeerService.Stream` open to it, handles
//!   each event and acks it;
//! - events for a peer this server cannot reach wait in the outbox until that
//!   peer opens a stream here (served by the Node handler through
//!   [`PeerChannel::pending`] and [`PeerChannel::ack`]).
//!
//! Delivery is at least once, in send order per peer; receivers drop repeats
//! by sender and id ([`store::Store::seen`]). Undelivered events are given up
//! on after 24 hours.

pub mod client;
pub mod routing;
pub mod store;
pub mod wire;

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use coc_api::v1::{
    peer_service_stream_response::Item, PeerEvent, PeerServiceAckRequest,
    PeerServiceDeliverRequest, PeerServiceStreamRequest,
};
use parking_lot::Mutex;
use tokio::sync::{mpsc, oneshot, Notify};

use client::{CallError, Client};
pub use store::{DeadEvent, OutboxEvent, Seen, Store};

/// A peer this server can dial.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Peer {
    pub identity: String,
    pub url: String,
}

/// How one dialed peer's link is doing.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LinkStatus {
    pub peer: String,
    pub url: String,
    /// The stream from the peer is open.
    pub connected: bool,
    /// False once the peer answered that it has no event channel.
    pub supported: bool,
    pub last_error: Option<String>,
}

pub type HandleFuture = Pin<Box<dyn Future<Output = Result<Option<String>, String>> + Send>>;

/// Runs received events. `Ok(result)` means handled (an unknown type is
/// handled by doing nothing); `Err` leaves the event to be sent again.
pub trait Inbound: Send + Sync + 'static {
    fn handle(&self, sender: &str, event: PeerEvent) -> HandleFuture;
    /// Events this server gave up delivering.
    fn given_up(&self, _events: Vec<DeadEvent>) {}
}

#[derive(Clone, Debug)]
pub struct Options {
    /// The SQLite file; `None` keeps state in memory (tests).
    pub path: Option<PathBuf>,
    /// This server's identity, sent as `from`.
    pub identity: String,
    /// A stream with nothing (not even a heartbeat) for this long is dropped.
    pub stream_idle: Duration,
    pub retry_min: Duration,
    /// Longest wait between tries to reach a peer. Short, because a try is one
    /// small request and a restarted peer should be back within seconds.
    pub retry_max: Duration,
    /// How long to wait before trying a peer without an event channel again.
    pub unsupported_retry: Duration,
    /// How often undelivered events are checked for expiry.
    pub expire_every: Duration,
}

impl Options {
    pub fn new(identity: impl Into<String>, path: Option<PathBuf>) -> Self {
        Self {
            path,
            identity: identity.into(),
            stream_idle: Duration::from_secs(45),
            retry_min: Duration::from_secs(1),
            retry_max: Duration::from_secs(10),
            unsupported_retry: Duration::from_secs(600),
            expire_every: Duration::from_secs(600),
        }
    }
}

enum Command {
    SetPeers(Vec<Peer>),
    Wake(String),
    Request {
        peer: String,
        event: PeerEvent,
        timeout: Duration,
        reply: oneshot::Sender<Result<Option<String>, String>>,
    },
    Shutdown,
}

struct Shared {
    store: Store,
    options: Options,
    client: Client,
    inbound: Arc<dyn Inbound>,
    status: Mutex<HashMap<String, LinkStatus>>,
}

pub struct PeerChannel {
    shared: Arc<Shared>,
    commands: mpsc::UnboundedSender<Command>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

fn now_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn to_proto(event: &OutboxEvent, from: &str) -> PeerEvent {
    PeerEvent {
        id: event.id.clone(),
        r#type: event.event_type.clone(),
        payload_json: event.payload.clone(),
        from: from.to_owned(),
        created_at: event.created_at.clone(),
        seq: event.seq,
    }
}

impl PeerChannel {
    /// Open the store and start the channel's own thread.
    pub fn open(options: Options, inbound: Arc<dyn Inbound>) -> Result<Self, String> {
        let store = match &options.path {
            Some(path) => Store::open(path)?,
            None => Store::open_in_memory()?,
        };
        let shared = Arc::new(Shared {
            store,
            options,
            client: Client::new(),
            inbound,
            status: Mutex::new(HashMap::new()),
        });
        let (commands, receiver) = mpsc::unbounded_channel();
        let runtime_shared = shared.clone();
        let thread = std::thread::Builder::new()
            .name("coc-peer-channel".into())
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("peer channel runtime");
                runtime.block_on(run(runtime_shared, receiver));
            })
            .map_err(|e| e.to_string())?;
        Ok(Self { shared, commands, thread: Mutex::new(Some(thread)) })
    }

    pub fn identity(&self) -> &str {
        &self.shared.options.identity
    }

    /// Queue `event_type` for `peer`; returns the event id. With a
    /// `coalesce_key`, an undelivered event with the same key stands for it.
    pub fn send(
        &self,
        peer: &str,
        event_type: &str,
        payload: &str,
        coalesce_key: Option<&str>,
    ) -> Result<String, String> {
        let created_at = jiff::Timestamp::now().to_string();
        let id = self.shared.store.enqueue(
            peer,
            &new_id(),
            event_type,
            payload,
            &created_at,
            now_ms(),
            coalesce_key,
        )?;
        let _ = self.commands.send(Command::Wake(peer.to_owned()));
        Ok(id)
    }

    /// Send one event straight to a peer this server can dial and wait for
    /// its handler's answer. Not queued: an error means it was not handled,
    /// except a timeout or transport failure after sending, which is
    /// uncertain (a repeat with the same id is answered from the peer's
    /// record).
    pub async fn request(
        &self,
        peer: &str,
        event_type: &str,
        payload: &str,
        timeout: Duration,
    ) -> Result<Option<String>, String> {
        let event = PeerEvent {
            id: new_id(),
            r#type: event_type.to_owned(),
            payload_json: payload.to_owned(),
            from: self.shared.options.identity.clone(),
            created_at: jiff::Timestamp::now().to_string(),
            seq: 0,
        };
        let (reply, answer) = oneshot::channel();
        self.commands
            .send(Command::Request { peer: peer.to_owned(), event, timeout, reply })
            .map_err(|_| "the event channel is closed".to_owned())?;
        answer.await.map_err(|_| "the event channel is closed".to_owned())?
    }

    /// The peers this server can dial; links follow this list.
    pub fn set_peers(&self, peers: Vec<Peer>) {
        let _ = self.commands.send(Command::SetPeers(peers));
    }

    /// Server side of `Stream`: events queued for `peer` after `after_seq`,
    /// counted as sent (see [`Store::mark_sent`]).
    pub fn pending(
        &self,
        peer: &str,
        after_seq: i64,
        limit: u32,
    ) -> Result<Vec<PeerEvent>, String> {
        let from = &self.shared.options.identity;
        let events = self.shared.store.pending(peer, after_seq, limit)?;
        if let Some(last) = events.last() {
            self.shared.store.mark_sent(peer, last.seq)?;
        }
        Ok(events.iter().map(|e| to_proto(e, from)).collect())
    }

    /// Server side of `Ack`.
    pub fn ack(&self, peer: &str, up_to_seq: i64) -> Result<(), String> {
        self.shared.store.ack(peer, up_to_seq).map(|_| ())
    }

    /// Server side of `Deliver`: whether `sender`'s event was handled before.
    pub fn seen(&self, sender: &str, id: &str) -> Result<Option<Seen>, String> {
        self.shared.store.seen(sender, id)
    }

    pub fn mark_seen(&self, sender: &str, id: &str, result: Option<&str>) -> Result<(), String> {
        self.shared.store.mark_seen(sender, id, result, now_ms())
    }

    pub fn dead(&self, limit: u32) -> Result<Vec<DeadEvent>, String> {
        self.shared.store.dead(limit)
    }

    /// Give up on expired events now (the channel also does it on a timer).
    pub fn expire(&self) -> Result<Vec<DeadEvent>, String> {
        expire(&self.shared)
    }

    pub fn status(&self) -> Vec<LinkStatus> {
        let mut all: Vec<_> = self.shared.status.lock().values().cloned().collect();
        all.sort_by(|a, b| a.peer.cmp(&b.peer));
        all
    }

    /// Stop every link and the channel's thread.
    pub fn close(&self) {
        let _ = self.commands.send(Command::Shutdown);
        if let Some(thread) = self.thread.lock().take() {
            let _ = thread.join();
        }
        // The links are stopped: let go of the database file now, not when
        // JS collects the handle (Windows can't delete an open file).
        self.shared.store.close();
    }
}

impl Drop for PeerChannel {
    fn drop(&mut self) {
        self.close();
    }
}

fn expire(shared: &Shared) -> Result<Vec<DeadEvent>, String> {
    let dead = shared.store.expire(now_ms())?;
    if !dead.is_empty() {
        shared.inbound.given_up(dead.clone());
    }
    Ok(dead)
}

struct Link {
    url: String,
    wake: Arc<Notify>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Link {
    fn stop(self) {
        for task in self.tasks {
            task.abort();
        }
    }
}

async fn run(shared: Arc<Shared>, mut commands: mpsc::UnboundedReceiver<Command>) {
    let mut links: HashMap<String, Link> = HashMap::new();
    let mut expiry = tokio::time::interval(shared.options.expire_every);
    loop {
        tokio::select! {
            command = commands.recv() => match command {
                None | Some(Command::Shutdown) => break,
                Some(Command::SetPeers(peers)) => {
                    let wanted: HashMap<String, String> = peers.into_iter().map(|p| (p.identity, p.url)).collect();
                    let stale: Vec<String> = links.iter().filter(|(id, link)| wanted.get(*id) != Some(&link.url)).map(|(id, _)| id.clone()).collect();
                    for id in stale {
                        if let Some(link) = links.remove(&id) {
                            link.stop();
                        }
                        shared.status.lock().remove(&id);
                    }
                    for (identity, url) in wanted {
                        if links.contains_key(&identity) {
                            continue;
                        }
                        shared.status.lock().insert(identity.clone(), LinkStatus { peer: identity.clone(), url: url.clone(), supported: true, ..Default::default() });
                        let wake = Arc::new(Notify::new());
                        let tasks = vec![
                            tokio::spawn(stream_link(shared.clone(), identity.clone(), url.clone())),
                            tokio::spawn(deliver_link(shared.clone(), identity.clone(), url.clone(), wake.clone())),
                        ];
                        links.insert(identity, Link { url, wake, tasks });
                    }
                }
                Some(Command::Wake(peer)) => {
                    if let Some(link) = links.get(&peer) {
                        link.wake.notify_one();
                    }
                }
                Some(Command::Request { peer, event, timeout, reply }) => {
                    match links.get(&peer) {
                        None => { let _ = reply.send(Err(format!("server {peer} cannot be reached from here"))); }
                        Some(link) => {
                            let shared = shared.clone();
                            let url = link.url.clone();
                            tokio::spawn(async move {
                                let answer = tokio::time::timeout(timeout, call(&shared, &url, event)).await
                                    .unwrap_or_else(|_| Err("no answer in time; the event may or may not have been handled".into()));
                                let _ = reply.send(answer);
                            });
                        }
                    }
                }
            },
            _ = expiry.tick() => {
                if let Err(e) = expire(&shared) {
                    eprintln!("[peer-channel] expiry failed: {e}");
                }
            }
        }
    }
    for (_, link) in links.drain() {
        link.stop();
    }
}

/// One direct Deliver of `event`, retried once with the same id after a
/// transport failure (the peer answers a repeat from its record).
async fn call(shared: &Shared, url: &str, event: PeerEvent) -> Result<Option<String>, String> {
    let req = PeerServiceDeliverRequest {
        from: shared.options.identity.clone(),
        events: vec![event.clone()],
    };
    let mut answer = shared.client.deliver(url, &req).await;
    if matches!(answer, Err(CallError::Transport(_))) {
        tokio::time::sleep(shared.options.retry_min).await;
        answer = shared.client.deliver(url, &req).await;
    }
    let res = answer.map_err(|e| e.to_string())?;
    let result = res
        .results
        .into_iter()
        .find(|r| r.id == event.id)
        .ok_or("the peer did not answer for the event")?;
    if result.accepted {
        Ok(Some(result.result_json).filter(|r| !r.is_empty()))
    } else {
        Err(if result.error.is_empty() {
            "the peer did not handle the event".into()
        } else {
            result.error
        })
    }
}

fn set_status(shared: &Shared, peer: &str, update: impl FnOnce(&mut LinkStatus)) {
    if let Some(status) = shared.status.lock().get_mut(peer) {
        update(status);
    }
}

/// Holds `PeerService.Stream` open to `peer` and handles what it sends.
async fn stream_link(shared: Arc<Shared>, peer: String, url: String) {
    let options = &shared.options;
    let mut backoff = options.retry_min;
    loop {
        let outcome = stream_once(&shared, &peer, &url, &mut backoff).await;
        set_status(&shared, &peer, |s| s.connected = false);
        match outcome {
            Err(CallError::Unimplemented) => {
                set_status(&shared, &peer, |s| {
                    s.supported = false;
                    s.last_error = Some(CallError::Unimplemented.to_string());
                });
                tokio::time::sleep(options.unsupported_retry).await;
                continue;
            }
            Err(e) => set_status(&shared, &peer, |s| s.last_error = Some(e.to_string())),
            Ok(()) => {}
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(options.retry_max);
    }
}

async fn stream_once(
    shared: &Shared,
    peer: &str,
    url: &str,
    backoff: &mut Duration,
) -> Result<(), CallError> {
    let identity = &shared.options.identity;
    let mut cursor = shared.store.cursor(peer).map_err(CallError::Transport)?;
    let mut stream = shared
        .client
        .stream(url, &PeerServiceStreamRequest { peer: identity.clone(), after_seq: cursor })
        .await?;
    loop {
        let item = match tokio::time::timeout(shared.options.stream_idle, stream.next()).await {
            Err(_) => return Err(CallError::Transport("no heartbeat from the peer".into())),
            Ok(item) => item?,
        };
        let Some(item) = item else { return Ok(()) };
        *backoff = shared.options.retry_min;
        set_status(shared, peer, |s| {
            s.connected = true;
            s.supported = true;
            s.last_error = None;
        });
        let Some(Item::Event(event)) = item.item else { continue };
        if event.seq <= cursor {
            continue;
        }
        let seq = event.seq;
        // The link's identity, not the event's own `from`, names the sender.
        if shared.store.seen(peer, &event.id).map_err(CallError::Transport)?.is_none() {
            let id = event.id.clone();
            let result = shared.inbound.handle(peer, event).await.map_err(CallError::Transport)?;
            shared
                .store
                .mark_seen(peer, &id, result.as_deref(), now_ms())
                .map_err(CallError::Transport)?;
        }
        shared.store.set_cursor(peer, seq).map_err(CallError::Transport)?;
        cursor = seq;
        // A lost ack is harmless: the next stream starts after the cursor,
        // and a later ack covers this event too.
        let _ = shared
            .client
            .ack(url, &PeerServiceAckRequest { peer: identity.clone(), up_to_seq: seq })
            .await;
    }
}

/// Sends `peer` the events queued for it, in order, as they come.
async fn deliver_link(shared: Arc<Shared>, peer: String, url: String, wake: Arc<Notify>) {
    let options = &shared.options;
    let mut backoff = options.retry_min;
    loop {
        let batch = match shared.store.pending(&peer, 0, 50) {
            Ok(batch) => batch,
            Err(e) => {
                eprintln!("[peer-channel] reading the outbox failed: {e}");
                tokio::time::sleep(options.retry_max).await;
                continue;
            }
        };
        if batch.is_empty() {
            // Polls too, in case a wake-up came before the link existed.
            let _ = tokio::time::timeout(Duration::from_secs(30), wake.notified()).await;
            continue;
        }
        let req = PeerServiceDeliverRequest {
            from: options.identity.clone(),
            events: batch.iter().map(|e| to_proto(e, &options.identity)).collect(),
        };
        let failed = match shared.client.deliver(&url, &req).await {
            Ok(res) => {
                let mut failed = false;
                for event in &batch {
                    match res.results.iter().find(|r| r.id == event.id) {
                        Some(r) if r.accepted => {
                            let _ = shared.store.remove(&event.id);
                        }
                        other => {
                            // Later events wait behind this one, to keep the order.
                            let error = other
                                .map(|r| r.error.clone())
                                .filter(|e| !e.is_empty())
                                .unwrap_or_else(|| "not handled".into());
                            let _ = shared.store.record_failure(&event.id, &error);
                            set_status(&shared, &peer, |s| s.last_error = Some(error));
                            failed = true;
                            break;
                        }
                    }
                }
                failed
            }
            Err(CallError::Unimplemented) => {
                set_status(&shared, &peer, |s| {
                    s.supported = false;
                    s.last_error = Some(CallError::Unimplemented.to_string());
                });
                tokio::time::sleep(options.unsupported_retry).await;
                continue;
            }
            // Not counted as an attempt: an offline peer gets the full 24 hours.
            Err(e) => {
                set_status(&shared, &peer, |s| s.last_error = Some(e.to_string()));
                true
            }
        };
        if failed {
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(options.retry_max);
        } else {
            backoff = options.retry_min;
        }
    }
}
