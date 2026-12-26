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
//! When both servers can dial each other, each delivers its own events and the
//! stream carries none ([`peer_delivery::stream_carries_events`]); it moves
//! them only while this server's own Deliver to that peer is failing.
//!
//! Queued events reach the peer at least once within 24 hours and run once, in
//! send order: every received event, by either path, goes through
//! [`PeerChannel::receive`], which takes one event per sender at a time, asks
//! [`store::Store::admit`] whether it ran before, runs the handler, and records
//! it with [`store::Store::commit`]. The rules are proved with Verus in
//! `coc_api_core::peer_delivery`. A crash after the handler and before the
//! record runs the handler again on the repeat, so handlers must be safe to
//! run twice for one event id. Undelivered events are given up on after 24
//! hours, by age only.
//! Unqueued read-only RPC requests need no run-once record; their receiver
//! identifies them using [`rpc`], never a flag supplied by the sender.
//!
//! Data over 256 KB goes with [`PeerChannel::share`] (see [`data`]).
//!
//! [`PeerChannel::request`] asks a peer and waits for its answer: directly
//! when this server can dial it, otherwise on the stream that peer holds open
//! here (the Node side puts it there, and the dialer answers with
//! `PeerService.Answer`).

pub mod client;
pub mod data;
pub mod routing;
pub mod rpc;
pub mod store;
pub mod wire;

#[cfg(test)]
mod tests;

use coc_api_core::peer_delivery;
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use coc_api::v1::{
    peer_service_stream_response::Item, PeerEvent, PeerEventResult, PeerServiceAckRequest,
    PeerServiceAnswerRequest, PeerServiceDeliverRequest, PeerServiceFetchRequest,
    PeerServicePutRequest, PeerServiceStreamRequest,
};
use parking_lot::Mutex;
use tokio::sync::{mpsc, oneshot, Notify};

use client::{CallError, Client};
pub use store::{DeadEvent, OutboxEvent, Received, Store};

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
    /// This server's last Deliver to the peer got through (`None` before
    /// the first one).
    pub delivered: Option<bool>,
    pub last_error: Option<String>,
}

impl LinkStatus {
    /// Whether this server gets its events to the peer itself, so the
    /// stream the peer holds here need not carry them.
    pub fn delivering(&self) -> bool {
        self.supported && self.delivered.unwrap_or(self.connected)
    }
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
    /// Where shared data is kept (`None`: beside the database, or a
    /// temporary folder for an in-memory channel).
    pub data_dir: Option<PathBuf>,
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
            data_dir: None,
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
    /// One event per sender runs at a time, whichever path brought it.
    receivers: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    data: data::DataDir,
    /// Held while a piece of incoming data is written.
    data_writes: Mutex<()>,
    /// Wakes the link that fetches data from a peer.
    fetch_wakes: Mutex<HashMap<String, Arc<Notify>>>,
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

fn to_proto(event: &OutboxEvent, from: &str, epoch: &str) -> PeerEvent {
    PeerEvent {
        id: event.id.clone(),
        r#type: event.event_type.clone(),
        payload_json: event.payload.clone(),
        from: from.to_owned(),
        created_at: event.created_at.clone(),
        seq: event.seq,
        epoch: epoch.to_owned(),
    }
}

impl PeerChannel {
    /// Open the store and start the channel's own thread.
    pub fn open(options: Options, inbound: Arc<dyn Inbound>) -> Result<Self, String> {
        let store = match &options.path {
            Some(path) => Store::open(path)?,
            None => Store::open_in_memory()?,
        };
        let data_root = options.data_dir.clone().unwrap_or_else(|| match &options.path {
            Some(path) => path.with_extension("data"),
            None => std::env::temp_dir().join(format!("coc-peer-data-{}", new_id())),
        });
        let shared = Arc::new(Shared {
            store,
            options,
            client: Client::new(),
            inbound,
            status: Mutex::new(HashMap::new()),
            receivers: Mutex::new(HashMap::new()),
            data: data::DataDir::new(data_root),
            data_writes: Mutex::new(()),
            fetch_wakes: Mutex::new(HashMap::new()),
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
    /// With an `id`, sending again with that id is the same event: queued
    /// once, and run once by the peer even after it was delivered (so a
    /// handler that sends on can be run twice safely).
    pub fn send(
        &self,
        peer: &str,
        event_type: &str,
        payload: &str,
        coalesce_key: Option<&str>,
        id: Option<&str>,
    ) -> Result<String, String> {
        if !peer_delivery::event_fits(payload.len() as u64) {
            return Err(format!(
                "an event carries at most {} KB ({} bytes given); share larger data instead",
                peer_delivery::MAX_EVENT_BYTES / 1024,
                payload.len()
            ));
        }
        let created_at = jiff::Timestamp::now().to_string();
        let id = self.shared.store.enqueue(
            peer,
            &id.map(str::to_owned).unwrap_or_else(new_id),
            event_type,
            payload,
            &created_at,
            now_ms(),
            coalesce_key,
        )?;
        let _ = self.commands.send(Command::Wake(peer.to_owned()));
        Ok(id)
    }

    /// Share the file at `source` with `peer` as data of `data_type` with
    /// `meta` (JSON); returns its id. The file is copied first, so the
    /// caller may change or remove it at once. On the peer, the handler for
    /// `data_type` runs once with `{ meta, path, size, sha256 }` when all of
    /// it is there and checked.
    pub fn share(
        &self,
        peer: &str,
        source: &std::path::Path,
        data_type: &str,
        meta: &str,
    ) -> Result<String, String> {
        if data_type.is_empty() || data_type == data::DATA_READY {
            return Err(format!("data type \"{data_type}\" is not allowed"));
        }
        let id = new_id();
        let (size, sha256) = self.shared.data.take(&id, source)?;
        let row =
            store::DataOut { id: id.clone(), peer: peer.to_owned(), size, sha256: sha256.clone() };
        self.shared.store.add_data_out(&row, now_ms())?;
        let ready = data::Ready {
            id: id.clone(),
            data_type: data_type.to_owned(),
            size,
            sha256,
            meta: meta.to_owned(),
        };
        let payload = serde_json::to_string(&ready).map_err(|e| e.to_string())?;
        self.send(peer, data::DATA_READY, &payload, None, Some(&id))?;
        Ok(id)
    }

    /// Server side of `Fetch`: the piece of data shared with `peer` at
    /// `offset`, or `None` when this server no longer has it. At its size,
    /// the peer has it all and it is let go.
    pub fn fetch_chunk(
        &self,
        peer: &str,
        id: &str,
        offset: i64,
    ) -> Result<Option<Vec<u8>>, String> {
        let Some(row) = self.shared.store.data_out(Some(peer))?.into_iter().find(|d| d.id == id)
        else {
            return Ok(None);
        };
        if offset >= row.size {
            self.shared.store.remove_data_out(id)?;
            self.shared.data.remove_out(id);
            return Ok(Some(Vec::new()));
        }
        self.shared.data.read_out(&row, offset).map(Some)
    }

    /// Server side of `Put`: write a piece of data `from` shares here.
    pub fn put_chunk(
        &self,
        from: &str,
        id: &str,
        offset: i64,
        chunk: &[u8],
    ) -> Result<data::PutOutcome, String> {
        put_chunk(&self.shared, from, id, offset, chunk)
    }

    /// Run the handlers of data that is all here but not handled yet (after
    /// a handler failed, or a restart).
    pub async fn finish_data(&self) {
        finish_data(&self.shared, None).await;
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
            epoch: String::new(),
        };
        let (reply, answer) = oneshot::channel();
        self.commands
            .send(Command::Request { peer: peer.to_owned(), event, timeout, reply })
            .map_err(|_| "the event channel is closed".to_owned())?;
        answer.await.map_err(|_| "the event channel is closed".to_owned())?
    }

    /// The peers this server can dial, from the moment this returns; links
    /// follow this list.
    pub fn set_peers(&self, peers: Vec<Peer>) {
        // Held while sending, so two calls leave the list and the links alike.
        let mut status = self.shared.status.lock();
        status.retain(|id, link| peers.iter().any(|p| p.identity == *id && p.url == link.url));
        for peer in &peers {
            status.entry(peer.identity.clone()).or_insert_with(|| LinkStatus {
                peer: peer.identity.clone(),
                url: peer.url.clone(),
                supported: true,
                ..Default::default()
            });
        }
        let _ = self.commands.send(Command::SetPeers(peers));
    }

    /// This open database's epoch, which queued events carry.
    pub fn epoch(&self) -> &str {
        self.shared.store.epoch()
    }

    /// Server side of `Stream`: events queued for `peer` after `after_seq`
    /// of `epoch` (from the oldest kept one when `epoch` is another),
    /// counted as sent (see [`Store::mark_sent`]). None while this server
    /// delivers to `peer` itself.
    pub fn pending(
        &self,
        peer: &str,
        after_seq: i64,
        epoch: &str,
        limit: u32,
    ) -> Result<Vec<PeerEvent>, String> {
        if !self.stream_carries_events(peer) {
            return Ok(Vec::new());
        }
        let store = &self.shared.store;
        let after_seq = if epoch == store.epoch() { after_seq } else { 0 };
        let from = &self.shared.options.identity;
        let events = store.pending(peer, after_seq, limit)?;
        if let Some(last) = events.last() {
            store.mark_sent(peer, last.seq)?;
        }
        Ok(events.iter().map(|e| to_proto(e, from, store.epoch())).collect())
    }

    /// Whether the stream `peer` holds here should carry its events.
    pub fn stream_carries_events(&self, peer: &str) -> bool {
        let status = self.shared.status.lock();
        let link = status.get(peer);
        peer_delivery::stream_carries_events(
            link.is_some(),
            link.is_some_and(LinkStatus::delivering),
        )
    }

    /// Whether this server can dial `peer`.
    pub fn dials(&self, peer: &str) -> bool {
        self.shared.status.lock().contains_key(peer)
    }

    /// Handle `sender`'s event, whether it came on Deliver, on a stream or as
    /// a request: once per event (a repeat gets the first run's result), one
    /// at a time per sender. `Err` means not handled, so the sender tries
    /// again.
    pub async fn receive(&self, sender: &str, event: PeerEvent) -> Result<Option<String>, String> {
        receive(&self.shared, sender, event).await
    }

    /// Whether a call naming `to` is for this server ([`peer_delivery::addressed`]):
    /// `Err` (with why) when it names another identity, so the caller acts
    /// on none of it; an empty `to` (a sender from before it) is accepted.
    pub fn addressed(&self, to: &str) -> Result<(), String> {
        let me = &self.shared.options.identity;
        if peer_delivery::addressed(!to.is_empty(), to == me) {
            Ok(())
        } else {
            Err(format!(
                "this server is {me}, not {to} (another CoC server answers at that address now); \
                 nothing in the call was applied"
            ))
        }
    }

    /// Server side of `Ack`.
    pub fn ack(&self, peer: &str, up_to_seq: i64) -> Result<(), String> {
        self.shared.store.ack(peer, up_to_seq).map(|_| ())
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
        self.shared.store.request_stop();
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

async fn receive(
    shared: &Shared,
    sender: &str,
    event: PeerEvent,
) -> Result<Option<String>, String> {
    let lock = shared.receivers.lock().entry(sender.to_owned()).or_default().clone();
    let _turn = lock.lock().await;
    let store = &shared.store;
    let (epoch, seq, id) = (event.epoch.clone(), event.seq, event.id.clone());
    match store.admit_event(sender, &event)? {
        Received::Duplicate(result) => {
            // Counted too, so a stream resumes after it.
            store.commit_event(sender, &event, result.as_deref(), now_ms())?;
            Ok(result)
        }
        Received::Run if event.r#type == data::DATA_READY => {
            let ready: data::Ready = serde_json::from_str(&event.payload_json)
                .map_err(|e| format!("malformed shared data notice: {e}"))?;
            let row = store::DataIn {
                id: ready.id,
                data_type: ready.data_type,
                meta: ready.meta,
                size: ready.size,
                sha256: ready.sha256,
                received: 0,
                done: false,
                handled: false,
            };
            store.add_data_in(sender, &row, now_ms())?;
            store.commit(sender, &epoch, seq, &id, None, now_ms())?;
            if let Some(wake) = shared.fetch_wakes.lock().get(sender) {
                wake.notify_one();
            }
            Ok(None)
        }
        Received::Run => {
            let record = event.clone();
            let result = shared.inbound.handle(sender, event).await?;
            store.commit_event(sender, &record, result.as_deref(), now_ms())?;
            Ok(result)
        }
    }
}

fn put_chunk(
    shared: &Shared,
    from: &str,
    id: &str,
    offset: i64,
    chunk: &[u8],
) -> Result<data::PutOutcome, String> {
    let outcome = {
        let _write = shared.data_writes.lock();
        let Some(row) = shared.store.data_in(from, id)? else {
            return Ok(data::PutOutcome::default());
        };
        shared.data.write_in(&shared.store, from, &row, offset, chunk)?
    };
    Ok(outcome)
}

/// Run the handler of each piece of data that is all here and not handled
/// yet, once (through [`receive`], under `<id>:data`), then let its file go.
async fn finish_data(shared: &Shared, sender: Option<&str>) {
    let open = match shared.store.data_in_open(sender) {
        Ok(open) => open,
        Err(e) => {
            eprintln!("[peer-channel] reading shared data failed: {e}");
            return;
        }
    };
    for (from, row) in open.into_iter().filter(|(_, row)| row.done) {
        let path = shared.data.in_path(&from, &row.id);
        let meta: serde_json::Value =
            serde_json::from_str(&row.meta).unwrap_or(serde_json::Value::Null);
        let payload = serde_json::json!({
            "meta": meta,
            "path": path.to_string_lossy(),
            "size": row.size,
            "sha256": row.sha256,
        });
        let event = PeerEvent {
            id: format!("{}:data", row.id),
            r#type: row.data_type.clone(),
            payload_json: payload.to_string(),
            from: from.clone(),
            created_at: jiff::Timestamp::now().to_string(),
            seq: 0,
            epoch: String::new(),
        };
        match receive(shared, &from, event).await {
            Ok(_) => {
                let _ = shared.store.data_in_handled(&from, &row.id);
                shared.data.remove_in(&from, &row.id);
            }
            Err(e) => eprintln!("[peer-channel] handling shared data {} failed: {e}", row.id),
        }
    }
}

fn expire(shared: &Shared) -> Result<Vec<DeadEvent>, String> {
    let mut dead = shared.store.expire(now_ms())?;
    while !shared.store.is_stopping() {
        let (out, gone) = shared.store.expire_data_batch(now_ms())?;
        if out.is_empty() && gone.is_empty() {
            break;
        }
        for data in out {
            shared.data.remove_out(&data.id);
            dead.push(DeadEvent {
                peer: data.peer,
                id: data.id,
                event_type: data::DATA_READY.to_owned(),
                created_at: String::new(),
                reason: format!("shared data ({} bytes) not fetched within 24 h", data.size),
            });
        }
        for (sender, id) in gone {
            shared.data.remove_in(&sender, &id);
        }
        std::thread::yield_now();
    }
    if !dead.is_empty() {
        shared.inbound.given_up(dead.clone());
    }
    // Failure to reclaim free pages must not stop delivery or expiry.
    if !shared.store.is_stopping() {
        if let Err(e) = shared.store.compact() {
            eprintln!(
                "[peer-channel] compaction skipped; will retry after cleanup or restart: {e}"
            );
        }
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
    let mut maintenance: Option<tokio::task::JoinHandle<()>> = None;
    loop {
        tokio::select! {
            command = commands.recv() => match command {
                None | Some(Command::Shutdown) => {
                    shared.store.request_stop();
                    break;
                },
                Some(Command::SetPeers(peers)) => {
                    let wanted: HashMap<String, String> = peers.into_iter().map(|p| (p.identity, p.url)).collect();
                    let stale: Vec<String> = links.iter().filter(|(id, link)| wanted.get(*id) != Some(&link.url)).map(|(id, _)| id.clone()).collect();
                    for id in stale {
                        if let Some(link) = links.remove(&id) {
                            link.stop();
                        }
                        shared.fetch_wakes.lock().remove(&id);
                    }
                    for (identity, url) in wanted {
                        if links.contains_key(&identity) {
                            continue;
                        }
                        let wake = Arc::new(Notify::new());
                        let fetch_wake = Arc::new(Notify::new());
                        shared.fetch_wakes.lock().insert(identity.clone(), fetch_wake.clone());
                        let tasks = vec![
                            tokio::spawn(stream_link(shared.clone(), identity.clone(), url.clone())),
                            tokio::spawn(deliver_link(shared.clone(), identity.clone(), url.clone(), wake.clone())),
                            tokio::spawn(fetch_link(shared.clone(), identity.clone(), url.clone(), fetch_wake)),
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
                                let answer = tokio::time::timeout(timeout, call(&shared, &peer, &url, event)).await
                                    .unwrap_or_else(|_| Err("no answer in time; the event may or may not have been handled".into()));
                                let _ = reply.send(answer);
                            });
                        }
                    }
                }
            },
            _ = expiry.tick() => {
                if maintenance.as_ref().is_none_or(|task| task.is_finished()) {
                    if let Some(task) = maintenance.take() {
                        if let Err(e) = task.await {
                            eprintln!("[peer-channel] maintenance worker failed: {e}");
                        }
                    }
                    let shared = shared.clone();
                    maintenance = Some(tokio::task::spawn_blocking(move || {
                        if let Err(e) = expire(&shared) {
                            eprintln!("[peer-channel] expiry failed: {e}");
                        }
                    }));
                }
                // Data whose handler failed, or that came in before a restart.
                let shared = shared.clone();
                tokio::spawn(async move { finish_data(&shared, None).await });
            }
        }
    }
    for (_, link) in links.drain() {
        link.stop();
    }
    if let Some(task) = maintenance {
        if let Err(e) = task.await {
            eprintln!("[peer-channel] maintenance worker failed: {e}");
        }
    }
}

/// One direct Deliver of `event`, retried once with the same id after a
/// transport failure (the peer answers a repeat from its record).
async fn call(
    shared: &Shared,
    peer: &str,
    url: &str,
    event: PeerEvent,
) -> Result<Option<String>, String> {
    let req = PeerServiceDeliverRequest {
        from: shared.options.identity.clone(),
        events: vec![event.clone()],
        to: peer.to_owned(),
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
        backoff = next_backoff(backoff, options);
    }
}

fn next_backoff(current: Duration, options: &Options) -> Duration {
    let ms = |d: Duration| d.as_millis().min(u64::MAX as u128) as u64;
    let (min, max) = (ms(options.retry_min), ms(options.retry_max).max(ms(options.retry_min)));
    Duration::from_millis(peer_delivery::next_backoff(ms(current), min, max))
}

async fn stream_once(
    shared: &Arc<Shared>,
    peer: &str,
    url: &str,
    backoff: &mut Duration,
) -> Result<(), CallError> {
    let identity = &shared.options.identity;
    let (epoch, after_seq) = shared.store.inbox(peer).map_err(CallError::Transport)?;
    let idle = shared.options.stream_idle;
    let request = PeerServiceStreamRequest {
        peer: identity.clone(),
        after_seq,
        epoch,
        accepts_requests: true,
        to: peer.to_owned(),
    };
    // A tunnel can take the call and never answer it, as when the peer behind it is down.
    let mut stream = tokio::time::timeout(idle, shared.client.stream(url, &request))
        .await
        .map_err(|_| CallError::Transport("the peer did not open the stream".into()))??;
    loop {
        let item = match tokio::time::timeout(idle, stream.next()).await {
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
        match item.item {
            // The link's identity, not the event's own `from`, names the sender.
            Some(Item::Event(event)) => {
                let seq = event.seq;
                receive(shared, peer, event).await.map_err(CallError::Transport)?;
                // A lost ack is harmless: the event stays queued there, and
                // its repeat is answered from this server's record.
                let _ = shared
                    .client
                    .ack(
                        url,
                        &PeerServiceAckRequest {
                            peer: identity.clone(),
                            up_to_seq: seq,
                            to: peer.to_owned(),
                        },
                    )
                    .await;
            }
            Some(Item::Request(event)) => {
                // Answered on the side, so a slow handler holds up neither
                // the stream nor the heartbeats.
                let (shared, peer, url) = (shared.clone(), peer.to_owned(), url.to_owned());
                tokio::spawn(async move {
                    let id = event.id.clone();
                    let result = match receive(&shared, &peer, event).await {
                        Ok(result) => PeerEventResult {
                            id,
                            accepted: true,
                            result_json: result.unwrap_or_default(),
                            error: String::new(),
                        },
                        Err(error) => PeerEventResult {
                            id,
                            accepted: false,
                            result_json: String::new(),
                            error,
                        },
                    };
                    let req = PeerServiceAnswerRequest {
                        from: shared.options.identity.clone(),
                        result: Some(result),
                        to: peer.clone(),
                    };
                    if let Err(e) = shared.client.answer(&url, &req).await {
                        eprintln!("[peer-channel] answering {peer} failed: {e}");
                    }
                });
            }
            _ => {}
        }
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
            // Events first, so the peer knows the data before its pieces come.
            if let Err(e) = push_data(&shared, &peer, &url).await {
                set_status(&shared, &peer, |s| s.last_error = Some(e));
                tokio::time::sleep(backoff).await;
                backoff = next_backoff(backoff, options);
                continue;
            }
            // Polls too, in case a wake-up came before the link existed.
            let _ = tokio::time::timeout(Duration::from_secs(30), wake.notified()).await;
            continue;
        }
        let req = PeerServiceDeliverRequest {
            from: options.identity.clone(),
            events: batch
                .iter()
                .map(|e| to_proto(e, &options.identity, shared.store.epoch()))
                .collect(),
            to: peer.clone(),
        };
        let failed = match shared.client.deliver(&url, &req).await {
            Ok(res) => {
                set_status(&shared, &peer, |s| s.delivered = Some(true));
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
            // The peer's stream here carries the events meanwhile, if it
            // can dial this server.
            Err(e) => {
                set_status(&shared, &peer, |s| {
                    s.delivered = Some(false);
                    s.last_error = Some(e.to_string());
                });
                true
            }
        };
        if failed {
            tokio::time::sleep(backoff).await;
            backoff = next_backoff(backoff, options);
        } else {
            backoff = options.retry_min;
        }
    }
}

/// Push the data this server shares with `peer` (which it can dial) piece by
/// piece, from wherever the peer's copy stands.
async fn push_data(shared: &Shared, peer: &str, url: &str) -> Result<(), String> {
    for row in shared.store.data_out(Some(peer))? {
        let mut offset = 0i64;
        loop {
            let chunk = shared.data.read_out(&row, offset)?;
            let req = PeerServicePutRequest {
                from: shared.options.identity.clone(),
                id: row.id.clone(),
                offset,
                chunk,
                to: peer.to_owned(),
            };
            let res = match shared.client.put(url, &req).await {
                Ok(res) => res,
                // An older peer can't take data; it is given up after 24 h.
                Err(CallError::Unimplemented) => return Ok(()),
                Err(e) => return Err(e.to_string()),
            };
            if !res.known {
                // The notice hasn't been handled there yet; try again later.
                break;
            }
            if res.done {
                shared.store.remove_data_out(&row.id)?;
                shared.data.remove_out(&row.id);
                break;
            }
            if res.next == offset {
                // No progress (a piece not accepted twice): stop for now.
                break;
            }
            offset = res.next;
        }
    }
    Ok(())
}

/// Fetch the data `peer` (which this server can dial) shares with it, piece by
/// piece from where the copy stands, then run its handlers.
async fn fetch_link(shared: Arc<Shared>, peer: String, url: String, wake: Arc<Notify>) {
    let options = &shared.options;
    let mut backoff = options.retry_min;
    loop {
        match fetch_once(&shared, &peer, &url).await {
            Ok(()) => backoff = options.retry_min,
            Err(e) => {
                set_status(&shared, &peer, |s| s.last_error = Some(e));
                tokio::time::sleep(backoff).await;
                backoff = next_backoff(backoff, options);
                continue;
            }
        }
        finish_data(&shared, Some(&peer)).await;
        let _ = tokio::time::timeout(Duration::from_secs(30), wake.notified()).await;
    }
}

async fn fetch_once(shared: &Shared, peer: &str, url: &str) -> Result<(), String> {
    let open = shared.store.data_in_open(Some(peer))?;
    for (_, row) in open.into_iter().filter(|(_, row)| !row.done) {
        let mut received = row.received;
        loop {
            let req = PeerServiceFetchRequest {
                peer: shared.options.identity.clone(),
                id: row.id.clone(),
                offset: received,
                to: peer.to_owned(),
            };
            let res = match shared.client.fetch(url, &req).await {
                Ok(res) => res,
                Err(CallError::Unimplemented) => return Ok(()),
                Err(e) => return Err(e.to_string()),
            };
            if !res.found {
                // The sender gave it up; the record expires here in time.
                break;
            }
            if res.chunk.is_empty() {
                break;
            }
            let outcome = put_chunk(shared, peer, &row.id, received, &res.chunk)?;
            if outcome.done {
                // Tell the sender it may let the data go.
                let release = PeerServiceFetchRequest {
                    peer: shared.options.identity.clone(),
                    id: row.id.clone(),
                    offset: row.size,
                    to: peer.to_owned(),
                };
                let _ = shared.client.fetch(url, &release).await;
                break;
            }
            if outcome.next == received {
                break;
            }
            received = outcome.next;
        }
    }
    Ok(())
}
