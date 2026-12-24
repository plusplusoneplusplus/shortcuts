//! N-API surface of the server-to-server event channel
//! (`coc_native_core::peer_channel`). Rust owns the outbox, ordering,
//! retries, the links to dialed peers and the run-once record of received
//! events; JS runs the feature handlers and serves `PeerService` with
//! `receive`, `pending` and `ack`.
//!
//! A received event reaches JS through `onEvent` with a token; JS answers it
//! with `complete(token, result, error)`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use coc_api::v1::PeerEvent;
use coc_base::store_owner::StoreId;
use coc_native_core::peer_channel::{DeadEvent, HandleFuture, Inbound, Options, Peer, PeerChannel};
use napi::bindgen_prelude::{Buffer, Function};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi::tokio::sync::oneshot;
use napi::{Error, Result, Status};
use napi_derive::napi;
use parking_lot::Mutex;

/// A handler that never answers is treated as failed after this long.
const HANDLER_TIMEOUT: Duration = Duration::from_secs(600);

#[napi(object)]
pub struct NativePeerEvent {
    pub id: String,
    #[napi(js_name = "type")]
    pub event_type: String,
    pub payload_json: String,
    pub from: String,
    pub created_at: String,
    /// The sender's queue order; 0 for a request.
    pub seq: f64,
    /// The sending database's epoch; empty for a request.
    pub epoch: String,
}

impl From<PeerEvent> for NativePeerEvent {
    fn from(e: PeerEvent) -> Self {
        Self {
            id: e.id,
            event_type: e.r#type,
            payload_json: e.payload_json,
            from: e.from,
            created_at: e.created_at,
            seq: e.seq as f64,
            epoch: e.epoch,
        }
    }
}

impl From<NativePeerEvent> for PeerEvent {
    fn from(e: NativePeerEvent) -> Self {
        Self {
            id: e.id,
            r#type: e.event_type,
            payload_json: e.payload_json,
            from: e.from,
            created_at: e.created_at,
            seq: e.seq as i64,
            epoch: e.epoch,
        }
    }
}

/// A received event for JS to handle; answer with `complete(token, ...)`.
#[napi(object)]
pub struct NativePeerInbound {
    pub token: u32,
    /// The peer it came from (the link's identity).
    pub sender: String,
    pub event: NativePeerEvent,
}

/// Where this server's copy of shared data stands after a `Put`.
#[napi(object)]
pub struct NativePeerPut {
    pub next: f64,
    pub done: bool,
    pub known: bool,
}

#[napi(object)]
pub struct NativePeer {
    pub identity: String,
    pub url: String,
}

#[napi(object)]
pub struct NativePeerLink {
    pub peer: String,
    pub url: String,
    pub connected: bool,
    pub supported: bool,
    /// This server delivers its events to the peer itself.
    pub delivering: bool,
    pub last_error: Option<String>,
}

#[napi(object)]
pub struct NativeDeadPeerEvent {
    pub peer: String,
    pub id: String,
    #[napi(js_name = "type")]
    pub event_type: String,
    pub created_at: String,
    pub reason: String,
}

impl From<DeadEvent> for NativeDeadPeerEvent {
    fn from(e: DeadEvent) -> Self {
        Self {
            peer: e.peer,
            id: e.id,
            event_type: e.event_type,
            created_at: e.created_at,
            reason: e.reason,
        }
    }
}

type Waiters = Mutex<HashMap<u32, oneshot::Sender<std::result::Result<Option<String>, String>>>>;

struct JsInbound {
    on_event: ThreadsafeFunction<NativePeerInbound, (), NativePeerInbound, Status, false, true>,
    on_given_up: ThreadsafeFunction<
        Vec<NativeDeadPeerEvent>,
        (),
        Vec<NativeDeadPeerEvent>,
        Status,
        false,
        true,
    >,
    waiters: Arc<Waiters>,
    next: AtomicU32,
}

impl Inbound for JsInbound {
    fn handle(&self, sender: &str, event: PeerEvent) -> HandleFuture {
        let token = self.next.fetch_add(1, Ordering::Relaxed);
        let (reply, answer) = oneshot::channel();
        self.waiters.lock().insert(token, reply);
        let status = self.on_event.call(
            NativePeerInbound { token, sender: sender.to_owned(), event: event.into() },
            ThreadsafeFunctionCallMode::Blocking,
        );
        let waiters = self.waiters.clone();
        Box::pin(async move {
            if status != Status::Ok {
                waiters.lock().remove(&token);
                return Err(format!("could not reach the handler ({status})"));
            }
            match napi::tokio::time::timeout(HANDLER_TIMEOUT, answer).await {
                Ok(Ok(answer)) => answer,
                Ok(Err(_)) => Err("the handler went away".into()),
                Err(_) => {
                    waiters.lock().remove(&token);
                    Err("the handler did not answer in time".into())
                }
            }
        })
    }

    fn given_up(&self, events: Vec<DeadEvent>) {
        self.on_given_up.call(
            events.into_iter().map(Into::into).collect(),
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    }
}

fn napi_err(message: String) -> Error {
    Error::new(Status::GenericFailure, message)
}

/// This server's end of the event channel.
#[napi]
pub struct NativePeerChannel {
    channel: Arc<PeerChannel>,
    waiters: Arc<Waiters>,
}

#[napi]
impl NativePeerChannel {
    /// Open the channel's store at `path` (`null` keeps it in memory) and
    /// start it. `onEvent` gets every received event; `onGivenUp` gets
    /// events this server stopped trying to deliver.
    #[napi(constructor)]
    pub fn new(
        path: Option<String>,
        identity: String,
        on_event: Function<'_, NativePeerInbound, ()>,
        on_given_up: Function<'_, Vec<NativeDeadPeerEvent>, ()>,
    ) -> Result<Self> {
        // `peer-channel.db` opens in coc-server alone when it keeps the channel.
        if path.is_some() {
            crate::store_owner::node_may_open(StoreId::PeerChannel)?;
        }
        let on_event = on_event
            .build_threadsafe_function::<NativePeerInbound>()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        let on_given_up = on_given_up
            .build_threadsafe_function::<Vec<NativeDeadPeerEvent>>()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        let waiters: Arc<Waiters> = Arc::default();
        let inbound = Arc::new(JsInbound {
            on_event,
            on_given_up,
            waiters: waiters.clone(),
            next: AtomicU32::new(1),
        });
        let channel = PeerChannel::open(Options::new(identity, path.map(PathBuf::from)), inbound)
            .map_err(napi_err)?;
        Ok(Self { channel: Arc::new(channel), waiters })
    }

    /// Answer received event `token`: handled with an optional `result`, or
    /// failed with `error` (it is sent again later).
    #[napi]
    pub fn complete(&self, token: u32, result: Option<String>, error: Option<String>) {
        if let Some(reply) = self.waiters.lock().remove(&token) {
            let _ = reply.send(match error {
                Some(error) => Err(error),
                None => Ok(result),
            });
        }
    }

    /// Queue an event for `peer`; returns its id. Sending again with the same
    /// `id` is the same event.
    #[napi]
    pub async fn send(
        &self,
        peer: String,
        event_type: String,
        payload_json: String,
        coalesce_key: Option<String>,
        id: Option<String>,
    ) -> Result<String> {
        let channel = self.channel.clone();
        napi::tokio::task::spawn_blocking(move || {
            channel.send(&peer, &event_type, &payload_json, coalesce_key.as_deref(), id.as_deref())
        })
        .await
        .map_err(|e| napi_err(e.to_string()))?
        .map_err(napi_err)
    }

    /// Send one event straight to a dialed peer and resolve with its
    /// handler's result (`null` when it gave none).
    #[napi]
    pub async fn request(
        &self,
        peer: String,
        event_type: String,
        payload_json: String,
        timeout_ms: u32,
    ) -> Result<Option<String>> {
        let channel = self.channel.clone();
        channel
            .request(
                &peer,
                &event_type,
                &payload_json,
                Duration::from_millis(u64::from(timeout_ms)),
            )
            .await
            .map_err(napi_err)
    }

    /// The peers this server can dial.
    #[napi]
    pub fn set_peers(&self, peers: Vec<NativePeer>) {
        self.channel.set_peers(
            peers.into_iter().map(|p| Peer { identity: p.identity, url: p.url }).collect(),
        );
    }

    /// Share the file at `path` with `peer` as data of `dataType`; returns
    /// its id. The file is copied first.
    #[napi]
    pub async fn share(
        &self,
        peer: String,
        path: String,
        data_type: String,
        meta_json: String,
    ) -> Result<String> {
        let channel = self.channel.clone();
        napi::tokio::task::spawn_blocking(move || {
            channel.share(&peer, std::path::Path::new(&path), &data_type, &meta_json)
        })
        .await
        .map_err(|e| napi_err(e.to_string()))?
        .map_err(napi_err)
    }

    /// `PeerService.Fetch`: a piece of data shared with `peer`; `null` when
    /// this server no longer has it.
    #[napi]
    pub async fn fetch_chunk(
        &self,
        peer: String,
        id: String,
        offset: f64,
    ) -> Result<Option<Buffer>> {
        let channel = self.channel.clone();
        napi::tokio::task::spawn_blocking(move || channel.fetch_chunk(&peer, &id, offset as i64))
            .await
            .map_err(|e| napi_err(e.to_string()))?
            .map(|chunk| chunk.map(Buffer::from))
            .map_err(napi_err)
    }

    /// `PeerService.Put`: write a piece of data `from` shares here.
    #[napi]
    pub async fn put_chunk(
        &self,
        from: String,
        id: String,
        offset: f64,
        chunk: Buffer,
    ) -> Result<NativePeerPut> {
        let channel = self.channel.clone();
        let chunk = chunk.to_vec();
        let outcome = napi::tokio::task::spawn_blocking({
            let channel = channel.clone();
            let (from, id) = (from.clone(), id.clone());
            move || channel.put_chunk(&from, &id, offset as i64, &chunk)
        })
        .await
        .map_err(|e| napi_err(e.to_string()))?
        .map_err(napi_err)?;
        if outcome.done {
            // Run the data's handler off this call, which the sender waits on.
            napi::tokio::spawn(async move { channel.finish_data().await });
        }
        Ok(NativePeerPut { next: outcome.next as f64, done: outcome.done, known: outcome.known })
    }

    /// This open database's epoch.
    #[napi(getter)]
    pub fn epoch(&self) -> String {
        self.channel.epoch().to_owned()
    }

    /// Whether this server can dial `peer`.
    #[napi]
    pub fn dials(&self, peer: String) -> bool {
        self.channel.dials(&peer)
    }

    /// Whether the stream `peer` holds here carries this server's events (not
    /// while this server delivers them itself).
    #[napi]
    pub fn stream_carries_events(&self, peer: String) -> bool {
        self.channel.stream_carries_events(&peer)
    }

    /// Handle `sender`'s event (from Deliver or as the answer path of a
    /// request): run once, one at a time per sender; a repeat resolves with
    /// the first run's result. Rejects when it was not handled.
    #[napi]
    pub async fn receive(&self, sender: String, event: NativePeerEvent) -> Result<Option<String>> {
        let channel = self.channel.clone();
        channel.receive(&sender, event.into()).await.map_err(napi_err)
    }

    /// Events queued for `peer` after `afterSeq` of `epoch`, oldest first.
    #[napi]
    pub async fn pending(
        &self,
        peer: String,
        after_seq: f64,
        epoch: String,
        limit: u32,
    ) -> Result<Vec<NativePeerEvent>> {
        let channel = self.channel.clone();
        Ok(napi::tokio::task::spawn_blocking(move || {
            channel.pending(&peer, after_seq as i64, &epoch, limit)
        })
        .await
        .map_err(|e| napi_err(e.to_string()))?
        .map_err(napi_err)?
        .into_iter()
        .map(Into::into)
        .collect())
    }

    /// Refuses (with why) a call named for another identity; an empty `to`
    /// (an older sender) is accepted.
    #[napi]
    pub fn addressed(&self, to: String) -> Result<()> {
        self.channel.addressed(&to).map_err(napi_err)
    }

    #[napi]
    pub async fn ack(&self, peer: String, up_to_seq: f64) -> Result<()> {
        let channel = self.channel.clone();
        napi::tokio::task::spawn_blocking(move || channel.ack(&peer, up_to_seq as i64))
            .await
            .map_err(|e| napi_err(e.to_string()))?
            .map_err(napi_err)
    }

    /// Events given up on, newest first.
    #[napi]
    pub async fn dead(&self, limit: u32) -> Result<Vec<NativeDeadPeerEvent>> {
        let channel = self.channel.clone();
        Ok(napi::tokio::task::spawn_blocking(move || channel.dead(limit))
            .await
            .map_err(|e| napi_err(e.to_string()))?
            .map_err(napi_err)?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    /// Give up on expired events now.
    #[napi]
    pub async fn expire(&self) -> Result<Vec<NativeDeadPeerEvent>> {
        let channel = self.channel.clone();
        Ok(napi::tokio::task::spawn_blocking(move || channel.expire())
            .await
            .map_err(|e| napi_err(e.to_string()))?
            .map_err(napi_err)?
            .into_iter()
            .map(Into::into)
            .collect())
    }

    #[napi]
    pub fn status(&self) -> Vec<NativePeerLink> {
        self.channel
            .status()
            .into_iter()
            .map(|s| NativePeerLink {
                delivering: s.delivering(),
                peer: s.peer,
                url: s.url,
                connected: s.connected,
                supported: s.supported,
                last_error: s.last_error,
            })
            .collect()
    }

    #[napi]
    pub async fn close(&self) -> Result<()> {
        let channel = self.channel.clone();
        napi::tokio::task::spawn_blocking(move || channel.close())
            .await
            .map_err(|e| napi_err(e.to_string()))
    }
}
