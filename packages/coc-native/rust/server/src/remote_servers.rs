//! The remote CoC servers this machine connects to
//! (`COC_STORE_OWNER_REMOTE_SERVERS=server`, with `COC_STORE_OWNER_SQLITE=server`
//! since the records are in the chat database): the saved list, the `ssh -N`
//! and `devtunnel connect` children behind it, and the health probes. The rules
//! are `coc_native_core::{remote_servers, remote_connectors}`, which the addon
//! runs when Node owns them.
//!
//! Many places in Node read the list synchronously, so this process sends Node
//! the whole list after every change, and before it answers the call that made
//! the change. The pages are told about a `remote-servers-changed`; a
//! `remote-servers-listed` only keeps Node's copy current.
//!
//! `register` answers the remote server methods of `ServerService`, with
//! `TransferCommits` (`transfer`), whose Git calls go to the servers' own
//! `GitService`.
//!
//! Node's side is coc's `server/servers/front-remote-servers.ts`.

mod devtunnel;
mod probe;
mod ssh;
mod transfer;

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use coc_api::v1::{
    CreateRemoteServerRequest, CreateRemoteServerResponse, DeleteRemoteServerRequest,
    DeleteRemoteServerResponse, GetRemoteServerRequest, GetRemoteServerResponse,
    ListRemoteServersRequest, ListRemoteServersResponse, RemoteServer, RemoteServerAction,
    RemoteServerHealth, RemoteServerKind, RemoteServerStatus, RunRemoteServerRequest,
    RunRemoteServerResponse, UpdateRemoteServerRequest, UpdateRemoteServerResponse,
};
use coc_base::store_owner::StoreId;
use coc_native_core::child_process::{Supervised, SIGTERM};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::runtime::RemoteServerRuntime;
use coc_native_core::remote_servers::store::{create_input, RemoteServerStore, StoreError};
use prost_types::Timestamp;
use serde_json::{json, Value};
use tokio::sync::{watch, Notify};
use tokio::task::AbortHandle;

use crate::chat_database::ChatDatabase;
use crate::internal;
use crate::rpc::{self, Upstream};
use crate::services::{Answer, Code, ConnectError, Registry};

const LISTED_EVENT: &str = "remote-servers-listed";
const CHANGED_EVENT: &str = "remote-servers-changed";
/// Listing the servers starts at most one probe of each in this time.
const LISTED_PROBE_MS: f64 = 15_000.0;
/// How long stopping waits for the `ssh` and `devtunnel` children to end.
const STOP_GRACE: Duration = Duration::from_secs(2);

/// Programs and waits, for tests.
#[derive(Clone)]
pub struct Options {
    pub ssh: String,
    pub devtunnel: String,
    pub ssh_ready: Duration,
    pub tunnel_ready: Duration,
    /// How long to wait for `devtunnel connect` to name its local port.
    pub forward_ready: Duration,
    pub poll: Duration,
    /// How long a healthy forward that `ssh` did not confirm must last.
    pub unconfirmed: Duration,
    /// Between two checks of an SSH tunnel someone else started.
    pub adopted_check: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            ssh: "ssh".into(),
            devtunnel: "devtunnel".into(),
            ssh_ready: Duration::from_secs(15),
            tunnel_ready: Duration::from_secs(20),
            forward_ready: Duration::from_secs(10),
            poll: Duration::from_millis(500),
            unconfirmed: Duration::from_secs(3),
            adopted_check: Duration::from_secs(5),
        }
    }
}

/// What both connectors keep: their children, timers and running attempts.
#[derive(Default)]
struct Shell {
    children: HashMap<u32, Supervised>,
    timers: HashMap<u32, AbortHandle>,
    /// The attempt running for a server or tunnel; its sender is dropped when
    /// the attempt ends.
    pending: HashMap<String, (u64, watch::Receiver<()>)>,
    last_attempt: u64,
}

impl Shell {
    /// Runs an attempt on its own, so that it outlives the call that asked.
    fn start(&mut self, id: &str, attempt: impl Future<Output = ()> + Send + 'static) -> u64 {
        self.last_attempt += 1;
        let (running, done) = watch::channel(());
        self.pending.insert(id.to_owned(), (self.last_attempt, done));
        tokio::spawn(async move {
            attempt.await;
            drop(running);
        });
        self.last_attempt
    }

    fn running(&self, id: &str) -> Option<watch::Receiver<()>> {
        self.pending.get(id).map(|(_, done)| done.clone())
    }

    fn ended(&mut self, id: &str, attempt: u64) {
        if self.pending.get(id).is_some_and(|(current, _)| *current == attempt) {
            self.pending.remove(id);
        }
    }

    fn clear_timer(&mut self, token: Option<u32>) {
        if let Some(timer) = token.and_then(|token| self.timers.remove(&token)) {
            timer.abort();
        }
    }

    fn kill(&mut self, token: Option<u32>) {
        if let Some(child) = token.and_then(|token| self.children.remove(&token)) {
            child.kill(SIGTERM);
        }
    }
}

/// Waits until the attempt has ended.
async fn ended(done: Option<watch::Receiver<()>>) {
    if let Some(mut done) = done {
        while done.changed().await.is_ok() {}
    }
}

/// Why an operation was refused or failed, as Node's side names it.
enum Refusal {
    Invalid(String),
    NotFound(String),
    Unavailable(String),
    Failed(String),
}

impl Refusal {
    fn describe(self) -> (&'static str, Code, String) {
        match self {
            Refusal::Invalid(message) => ("invalid", Code::InvalidArgument, message),
            Refusal::NotFound(message) => ("not_found", Code::NotFound, message),
            Refusal::Unavailable(message) => ("unavailable", Code::Unavailable, message),
            Refusal::Failed(message) => ("failed", Code::Internal, message),
        }
    }
}

impl From<Refusal> for Answer {
    fn from(refusal: Refusal) -> Self {
        let (_, code, message) = refusal.describe();
        ConnectError::new(code, message).into()
    }
}

impl From<StoreError> for Refusal {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Invalid(message) => Refusal::Invalid(message),
            StoreError::Database(error) => {
                eprintln!("[coc-server] the saved remote servers: {error}");
                Refusal::Failed(format!("the saved remote servers: {error}"))
            }
        }
    }
}

fn not_found(id: &str) -> Refusal {
    Refusal::NotFound(format!("server {id} not found"))
}

struct Inner {
    options: Options,
    http: reqwest::Client,
    chats: ChatDatabase,
    node: OnceLock<Upstream>,
    /// This front's own address, for `TransferCommits` on this server.
    local: OnceLock<String>,
    store: OnceLock<Arc<RemoteServerStore>>,
    /// The records, oldest first; this process is their only writer.
    records: Mutex<Vec<Js>>,
    runtime: Mutex<RemoteServerRuntime>,
    ssh: Mutex<ssh::State>,
    tunnels: Mutex<devtunnel::State>,
    /// Held while the list is read and sent, so that Node gets them in order.
    sending: tokio::sync::Mutex<()>,
    /// A connection changed in a way only Node's copy needs.
    moved: Notify,
}

/// The remote servers of this process.
#[derive(Clone)]
pub struct RemoteServers {
    inner: Arc<Inner>,
}

impl RemoteServers {
    pub fn new(chats: ChatDatabase, options: Options) -> Self {
        // Remotes are reached through this computer's own ports, or at an
        // address the user typed; Node's fetch uses no proxy either.
        let http = reqwest::Client::builder().no_proxy().build().expect("a plain HTTP client");
        Self {
            inner: Arc::new(Inner {
                options,
                http,
                chats,
                node: OnceLock::new(),
                local: OnceLock::new(),
                store: OnceLock::new(),
                records: Mutex::default(),
                runtime: Mutex::default(),
                ssh: Mutex::default(),
                tunnels: Mutex::default(),
                sending: tokio::sync::Mutex::default(),
                moved: Notify::new(),
            }),
        }
    }

    /// The Node server that keeps a copy of the list.
    pub fn connect(&self, node: &Upstream) {
        if self.inner.node.set(node.clone()).is_ok() {
            self.inner.moved.notify_one();
        }
    }

    /// The address this front answers at, where `TransferCommits` makes the
    /// Git calls of "this server".
    pub fn serve_locally_at(&self, public: std::net::SocketAddr) {
        let _ = self.inner.local.set(transfer::local_url(public));
    }

    /// Ends every `ssh` and `devtunnel` child, so that none outlives this
    /// process and holds its forwarded port.
    pub fn stop(&self) {
        let mut children = self.stop_ssh();
        children.extend(self.stop_tunnels());
        for child in &children {
            child.kill(SIGTERM);
        }
        let deadline = std::time::Instant::now() + STOP_GRACE;
        while std::time::Instant::now() < deadline && children.iter().any(Supervised::running) {
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn records(&self) -> MutexGuard<'_, Vec<Js>> {
        self.inner.records.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn runtime(&self) -> MutexGuard<'_, RemoteServerRuntime> {
        self.inner.runtime.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn get(&self, id: &str) -> Option<Js> {
        self.records().iter().find(|server| text(server, "id") == id).cloned()
    }

    /// Works on the saved records off the async threads, then rereads them.
    async fn with_store<T: Send + 'static>(
        &self,
        work: impl FnOnce(&RemoteServerStore) -> Result<T, StoreError> + Send + 'static,
    ) -> Result<T, Refusal> {
        let servers = self.clone();
        let run = move || {
            let Some(store) = servers.inner.store.get() else {
                let message = "the CoC server is still starting";
                return Err(Refusal::Unavailable(message.into()));
            };
            let done = work(store)?;
            // One lock over the read and the swap: the newest read wins.
            let mut records = servers.records();
            *records = store.list()?;
            Ok(done)
        };
        let done = tokio::task::spawn_blocking(run).await;
        done.unwrap_or_else(|error| Err(Refusal::Failed(error.to_string())))
    }

    /// [`Self::open`] at a start without Node (`own_peers`).
    pub async fn open_here(&self) -> Result<(), String> {
        self.open().await.map_err(|refusal| refusal.describe().2)
    }

    /// Reads the records, once Node has had the chat database opened, and
    /// starts the connections. Again does nothing.
    async fn open(&self) -> Result<(), Refusal> {
        if self.inner.store.get().is_some() {
            return Ok(());
        }
        let Some(database) = self.inner.chats.get() else {
            return Err(Refusal::Unavailable("the chat database is not open yet".into()));
        };
        let store = tokio::task::spawn_blocking(move || RemoteServerStore::new(database)).await;
        let store = store.map_err(|error| Refusal::Failed(error.to_string()))?;
        let store = store.map_err(StoreError::from)?;
        if self.inner.store.set(Arc::new(store)).is_err() {
            return Ok(());
        }
        self.with_store(|store| {
            if let Err(error) = store.recover_identities(now()) {
                let error = match error {
                    StoreError::Invalid(message) => message,
                    StoreError::Database(error) => error.to_string(),
                };
                eprintln!("[coc-server] could not recover older SSH server identities: {error}");
            }
            Ok(())
        })
        .await?;
        let servers = self.clone();
        tokio::spawn(async move {
            loop {
                servers.inner.moved.notified().await;
                servers.send(None).await;
            }
        });
        for server in self.records().clone() {
            let servers = self.clone();
            tokio::spawn(async move { servers.connect_managed(&server).await });
        }
        Ok(())
    }

    /// Only Node's copy needs to know.
    fn moved(&self) {
        self.inner.moved.notify_one();
    }

    /// The pages need to know too. Returns once Node has the new list.
    async fn changed(&self, id: &str, action: &str) {
        self.send(Some((id, action))).await;
    }

    async fn send(&self, change: Option<(&str, &str)>) {
        // Before Node is connected it has asked for the list itself, or will.
        let Some(node) = self.inner.node.get() else { return };
        let _sending = self.inner.sending.lock().await;
        let servers = self.listed().to_string();
        let (event, body) = match change {
            Some((id, action)) => {
                (CHANGED_EVENT, json!({ "servers": servers, "serverId": id, "action": action }))
            }
            None => (LISTED_EVENT, json!({ "servers": servers })),
        };
        rpc::send_event(node, event, &body).await;
    }

    /// Every server with its connection, as Node's `RemoteServerWithRuntime`.
    fn listed(&self) -> Value {
        let servers = self.records().clone();
        servers.iter().map(|server| to_value(&self.decorate(server))).collect()
    }

    /// The servers with their connections. Checks those online that were not
    /// checked lately, whose news follows as an event. It connects nothing: one
    /// that was lost meanwhile waits for its connector's retry.
    pub(crate) fn list(&self) -> Vec<Js> {
        let servers = self.records().clone();
        let listed = servers.iter().map(|server| self.decorate(server)).collect();
        for server in servers {
            let id = text(&server, "id");
            let kind = text(&server, "kind");
            let up = kind == "url" || self.runtime_of(&server).prop("status") == Js::str("online");
            if !up || !self.runtime().claim_listed_probe(&id, now(), LISTED_PROBE_MS) {
                continue;
            }
            let servers = self.clone();
            tokio::spawn(async move {
                let probe = servers.runtime().begin_probe(&id);
                servers.check(&server, probe, true).await;
                servers.runtime().listed_probe_done(&id);
            });
        }
        listed
    }

    /// One server with its connection now; starts nothing.
    pub(crate) fn with_connection(&self, id: &str) -> Option<Js> {
        self.get(id).map(|server| self.decorate(&server))
    }

    /// A server's connection now.
    fn runtime_of(&self, server: &Js) -> Js {
        let state = match text(server, "kind").as_str() {
            "ssh" => self.ssh_state(&text(server, "id")),
            "devtunnel" => self.tunnel_state(&text(server, "tunnelId")),
            _ => Js::Undef,
        };
        self.runtime().runtime(server, &state)
    }

    fn decorate(&self, server: &Js) -> Js {
        let runtime = self.runtime_of(server);
        let mut full = server.clone();
        for key in [
            "serverIdentity",
            "effectiveUrl",
            "status",
            "localPort",
            "publicUrl",
            "lastChecked",
            "lastError",
        ] {
            full.set(key, runtime.prop(key));
        }
        full
    }

    /// Connects what needs connecting; a failure is in the connection's state.
    async fn connect_managed(&self, server: &Js) {
        match text(server, "kind").as_str() {
            "ssh" => self.connect_ssh(server).await,
            "devtunnel" => self.connect_tunnel(&text(server, "tunnelId")).await,
            _ => {}
        }
    }

    /// Connects the server and asks it how it is. `announce` is for probes
    /// whose caller does not report the change itself.
    async fn probe(&self, server: &Js, announce: bool) -> Js {
        let probe = self.runtime().begin_probe(&text(server, "id"));
        self.connect_managed(server).await;
        self.check(server, probe, announce).await
    }

    /// Asks the server how it is, over the connection it has.
    async fn check(&self, server: &Js, probe: u64, announce: bool) -> Js {
        let (id, kind) = (text(server, "id"), text(server, "kind"));
        let runtime = self.runtime_of(server);
        let adopted = self.adopted_ssh(&id);
        let base_url =
            if kind == "url" { server.prop("url") } else { runtime.prop("effectiveUrl") };
        let target = Js::obj(vec![
            ("serverId", server.prop("id")),
            ("kind", server.prop("kind")),
            ("baseUrl", base_url),
            ("tunnelId", server.prop("tunnelId")),
            ("localPort", runtime.prop("localPort")),
            ("publicUrl", runtime.prop("publicUrl")),
            ("lastError", runtime.prop("lastError")),
        ]);
        let mut health = self.check_health(target).await;
        // A change, a removal or a newer probe revokes this answer.
        if !self.runtime().is_current(&id, probe) {
            return health;
        }
        let before = self.runtime_of(server);
        if kind == "ssh" {
            let gone = |error: &str| {
                Js::obj(vec![
                    ("serverId", server.prop("id")),
                    ("kind", Js::str("ssh")),
                    ("status", Js::str("offline")),
                    ("localPort", server.prop("localPort")),
                    ("lastChecked", health.prop("lastChecked")),
                    ("error", Js::str(error)),
                ])
            };
            if adopted != self.adopted_ssh(&id) {
                self.runtime().end_probe(&id, None);
                return gone("The SSH connection changed during the health check.");
            }
            let online = health.prop("status") == Js::str("online");
            let seen = online.then(|| filled(&health, "serverIdentity")).flatten();
            if !self.observe_adopted(&id, seen.as_deref()).await {
                health =
                    gone("The existing SSH tunnel no longer reaches the saved server identity.");
            }
        }
        self.runtime().end_probe(&id, Some(health.clone()));
        // Saved, so the server is still known as itself while it is down,
        // also after a restart here (`knownIdentity`).
        if health.prop("status") == Js::str("online") {
            if let Some(identity) = filled(&health, "serverIdentity") {
                if server.prop("knownIdentity") != Js::str(&identity) {
                    let server = server.clone();
                    let saved = self
                        .with_store(move |store| {
                            store.remember_known_identity(&server, &identity, now())
                        })
                        .await;
                    if let Err(error) = saved {
                        let (_, _, message) = error.describe();
                        eprintln!("[coc-server] could not save the identity of {id}: {message}");
                    }
                }
            }
        }
        let after = self.runtime_of(server);
        let same = |key: &str| before.prop(key) == after.prop(key);
        if announce && !(same("serverIdentity") && same("status")) {
            self.changed(&id, "connection").await;
        } else {
            self.moved();
        }
        if kind == "devtunnel" {
            self.recover_stale_tunnel(server, &health);
        }
        health
    }

    /// Reconnects a tunnel whose child is alive but whose forward fails a few
    /// probes in a row, in the background so that the health answer isn't late.
    fn recover_stale_tunnel(&self, server: &Js, health: &Js) {
        let tunnel = text(server, "tunnelId");
        let connected = self.tunnel_state(&tunnel).prop("status") == Js::str("online");
        let healthy = health.prop("status") == Js::str("online");
        if !self.runtime().tunnel_probed(&tunnel, healthy, connected) {
            return;
        }
        let error = text(health, "error");
        eprintln!("[coc-server] DevTunnel {tunnel} fails health checks while connected; reconnecting: {error}");
        let (servers, id) = (self.clone(), text(server, "id"));
        tokio::spawn(async move {
            servers.reconnect_tunnel(&tunnel).await;
            servers.changed(&id, "connection").await;
        });
    }

    async fn create(&self, input: Js) -> Result<Js, Refusal> {
        let id = uuid::Uuid::new_v4().to_string();
        let server = self.with_store(move |store| store.create(&input, &id, now())).await?;
        Ok(self.saved(server, "added").await)
    }

    async fn update(&self, id: &str, patch: Js) -> Result<Js, Refusal> {
        let before = self.get(id).ok_or_else(|| not_found(id))?;
        let of = id.to_owned();
        let updated = self.with_store(move |store| store.update(&of, &patch, now())).await?;
        self.runtime().forget(id);
        let same = |key: &str| before.prop(key) == updated.prop(key);
        match text(&before, "kind").as_str() {
            "devtunnel" if !(same("kind") && same("tunnelId")) => self.drop_unused_tunnel(&before),
            "ssh" if !(same("kind") && same("host") && same("localPort")) => {
                self.disconnect_ssh(id);
            }
            _ => {}
        }
        Ok(self.saved(updated, "updated").await)
    }

    /// Connects a new or changed server and tells Node about it.
    async fn saved(&self, server: Js, action: &str) -> Js {
        self.connect_managed(&server).await;
        if text(&server, "kind") == "url" {
            self.probe(&server, false).await;
        }
        self.changed(&text(&server, "id"), action).await;
        self.decorate(&server)
    }

    async fn remove(&self, id: &str) -> Result<(), Refusal> {
        let of = id.to_owned();
        let removed = self.with_store(move |store| store.remove(&of)).await?;
        let removed = removed.ok_or_else(|| not_found(id))?;
        self.runtime().forget(id);
        match text(&removed, "kind").as_str() {
            "devtunnel" => self.drop_unused_tunnel(&removed),
            "ssh" => self.disconnect_ssh(id),
            _ => {}
        }
        self.changed(id, "removed").await;
        Ok(())
    }

    fn drop_unused_tunnel(&self, server: &Js) {
        let tunnel = text(server, "tunnelId");
        let uses =
            |other: &Js| text(other, "kind") == "devtunnel" && text(other, "tunnelId") == tunnel;
        if !self.records().iter().any(uses) {
            self.disconnect_tunnel(&tunnel);
        }
    }

    /// The health of a server that is not saved.
    async fn test(&self, input: &Js) -> Result<Js, Refusal> {
        let mut server = create_input(input).map_err(Refusal::Invalid)?;
        server.set("id", Js::str("test"));
        let health = self.probe(&server, true).await;
        // The test's own `ssh` would hold the local port, so the server
        // added after it could not forward there.
        if text(&server, "kind") == "ssh" {
            self.disconnect_ssh("test");
        }
        Ok(health)
    }

    async fn reconnect(&self, id: &str) -> Result<Js, Refusal> {
        let server = self.get(id).ok_or_else(|| not_found(id))?;
        match text(&server, "kind").as_str() {
            "ssh" => self.reconnect_ssh(&server).await,
            "devtunnel" => self.reconnect_tunnel(&text(&server, "tunnelId")).await,
            _ => {
                let message = "Direct URL servers do not support reconnect";
                return Err(Refusal::Invalid(message.into()));
            }
        }
        self.changed(id, "connection").await;
        Ok(self.decorate(&server))
    }

    /// Reconnects a server and asks it how it is: the server with its
    /// connection, and its health unless that can't be told.
    pub(crate) async fn reconnected(&self, id: &str) -> Result<(Js, Js), String> {
        let server = self.reconnect(id).await.map_err(|refusal| refusal.describe().2)?;
        Ok((server, self.health(id).await.unwrap_or(Js::Undef)))
    }

    async fn restart(&self, id: &str) -> Result<Js, Refusal> {
        let server = self.get(id).ok_or_else(|| not_found(id))?;
        let label = text(&server, "label");
        let Some(url) = filled(&self.runtime_of(&server), "effectiveUrl") else {
            let message = format!("Remote server \"{label}\" has no reachable endpoint to restart");
            return Err(Refusal::Unavailable(message));
        };
        let restarted = self.ask(&url, "RestartServer").await.map_err(|error| {
            Refusal::Unavailable(format!("Failed to restart remote server \"{label}\": {error}"))
        });
        restarted.map(|_| self.decorate(&server))
    }

    async fn health(&self, id: &str) -> Result<Js, Refusal> {
        let server = self.get(id).ok_or_else(|| not_found(id))?;
        Ok(self.probe(&server, true).await)
    }

    /// Serve the operations on the internal channel. A refusal is an answer:
    /// `{ error: { kind, message } }`.
    pub fn register(&self, registry: &mut internal::Registry) {
        for op in
            ["open", "list", "create", "update", "remove", "test", "reconnect", "restart", "health"]
        {
            let servers = self.clone();
            registry.register(StoreId::RemoteServers.as_str(), op, move |body| {
                let servers = servers.clone();
                async move {
                    Ok(match servers.call(op, &body).await {
                        Ok(value) => json!({ "value": value }),
                        Err(refusal) => {
                            let (kind, _, message) = refusal.describe();
                            json!({ "error": { "kind": kind, "message": message } })
                        }
                    })
                }
            });
        }
    }

    async fn call(&self, op: &str, body: &Value) -> Result<Value, Refusal> {
        let id = body["id"].as_str().unwrap_or_default();
        let input = || Js::from_value(&body["input"]);
        let server = match op {
            "open" => {
                self.open().await?;
                return Ok(self.listed());
            }
            "list" => return Ok(self.list().iter().map(to_value).collect()),
            "create" => self.create(input()).await?,
            "update" => self.update(id, input()).await?,
            "remove" => return self.remove(id).await.map(|()| Value::Null),
            "test" => self.test(&input()).await?,
            "reconnect" => self.reconnect(id).await?,
            "restart" => self.restart(id).await?,
            _ => self.health(id).await?,
        };
        Ok(to_value(&server))
    }
}

/// Serve the remote server methods of `coc.v1.ServerService`.
pub fn register(registry: &mut Registry, servers: &RemoteServers) {
    macro_rules! serve {
        ($method:literal, $handler:ident) => {
            let handler = servers.clone();
            registry.register_unary(concat!("coc.v1.ServerService/", $method), move |request| {
                let servers = handler.clone();
                async move { servers.$handler(request).await }
            });
        };
    }
    serve!("ListRemoteServers", list_rpc);
    serve!("GetRemoteServer", get_rpc);
    serve!("CreateRemoteServer", create_rpc);
    serve!("UpdateRemoteServer", update_rpc);
    serve!("DeleteRemoteServer", delete_rpc);
    serve!("RunRemoteServer", run_rpc);
    serve!("TransferCommits", transfer_rpc);
}

impl RemoteServers {
    async fn list_rpc(
        &self,
        _: ListRemoteServersRequest,
    ) -> Result<ListRemoteServersResponse, Answer> {
        Ok(ListRemoteServersResponse { servers: self.list().iter().map(message).collect() })
    }

    async fn get_rpc(
        &self,
        req: GetRemoteServerRequest,
    ) -> Result<GetRemoteServerResponse, Answer> {
        require_id(&req.id)?;
        let server = self.get(&req.id).ok_or_else(|| not_found(&req.id))?;
        let listed = message(&self.decorate(&server));
        let health = self.health(&req.id).await?;
        Ok(GetRemoteServerResponse { server: Some(listed), health: Some(health_message(&health)) })
    }

    async fn create_rpc(
        &self,
        req: CreateRemoteServerRequest,
    ) -> Result<CreateRemoteServerResponse, Answer> {
        let key = match req.kind() {
            RemoteServerKind::Url => "url",
            RemoteServerKind::DevTunnel => "tunnelId",
            RemoteServerKind::Ssh => "host",
            RemoteServerKind::Unspecified => {
                return Err(Refusal::Invalid("a kind is required".into()).into());
            }
        };
        let untitled = req.validate_only && req.label.is_empty();
        let label = if untitled { "test".into() } else { req.label.clone() };
        let mut input = Js::obj(vec![
            ("kind", Js::str(KINDS[req.kind() as usize])),
            ("label", Js::Str(label)),
            (key, Js::str(&req.address)),
        ]);
        if req.kind() == RemoteServerKind::Ssh {
            input.set("localPort", Js::Num(req.local_port.into()));
        }
        if req.validate_only {
            let health = self.test(&input).await?;
            return Ok(CreateRemoteServerResponse {
                health: Some(health_message(&health)),
                ..Default::default()
            });
        }
        let server = self.create(input).await?;
        Ok(CreateRemoteServerResponse { server: Some(message(&server)), ..Default::default() })
    }

    async fn update_rpc(
        &self,
        req: UpdateRemoteServerRequest,
    ) -> Result<UpdateRemoteServerResponse, Answer> {
        let invalid = |message: String| Answer::from(Refusal::Invalid(message));
        let patch = req.server.ok_or_else(|| invalid("server is required".into()))?;
        require_id(&patch.id)?;
        let current = self.get(&patch.id).ok_or_else(|| not_found(&patch.id))?;
        let mut body = Js::obj(vec![]);
        for path in req.update_mask.unwrap_or_default().paths {
            match path.as_str() {
                "label" => body.set("label", Js::str(&patch.label)),
                "address" => {
                    let key = match text(&current, "kind").as_str() {
                        "url" => "url",
                        "devtunnel" => "tunnelId",
                        _ => "host",
                    };
                    body.set("kind", current.prop("kind"));
                    body.set(key, Js::str(&patch.address));
                }
                "local_port" => body.set("localPort", Js::Num(patch.local_port.into())),
                _ => return Err(invalid(format!("can't update {path}"))),
            }
        }
        let server = self.update(&patch.id, body).await?;
        Ok(UpdateRemoteServerResponse { server: Some(message(&server)) })
    }

    async fn delete_rpc(
        &self,
        req: DeleteRemoteServerRequest,
    ) -> Result<DeleteRemoteServerResponse, Answer> {
        require_id(&req.id)?;
        self.remove(&req.id).await?;
        Ok(DeleteRemoteServerResponse {})
    }

    async fn run_rpc(
        &self,
        req: RunRemoteServerRequest,
    ) -> Result<RunRemoteServerResponse, Answer> {
        require_id(&req.id)?;
        let (server, said) = match req.action() {
            RemoteServerAction::Reconnect => (self.reconnect(&req.id).await?, ""),
            RemoteServerAction::Restart => {
                (self.restart(&req.id).await?, "Server is restarting...")
            }
            RemoteServerAction::Unspecified => {
                return Err(Refusal::Invalid("an action is required".into()).into());
            }
        };
        Ok(RunRemoteServerResponse { server: Some(message(&server)), message: said.into() })
    }
}

fn require_id(id: &str) -> Result<(), Refusal> {
    match id {
        "" => Err(Refusal::Invalid("a server id is required".into())),
        _ => Ok(()),
    }
}

/// The records' kinds, by their number in the API.
const KINDS: [&str; 4] = ["", "url", "devtunnel", "ssh"];

fn kind_of(value: &Js) -> i32 {
    let kind = text(value, "kind");
    KINDS.iter().position(|known| *known == kind).unwrap_or_default() as i32
}

fn message(server: &Js) -> RemoteServer {
    let address = match text(server, "kind").as_str() {
        "url" => "url",
        "devtunnel" => "tunnelId",
        _ => "host",
    };
    let status = match text(server, "status").as_str() {
        "idle" => RemoteServerStatus::Idle,
        "connecting" => RemoteServerStatus::Connecting,
        "online" => RemoteServerStatus::Online,
        "offline" => RemoteServerStatus::Offline,
        "failed" => RemoteServerStatus::Failed,
        _ => RemoteServerStatus::Unspecified,
    };
    RemoteServer {
        id: text(server, "id"),
        label: text(server, "label"),
        kind: kind_of(server),
        address: text(server, address),
        local_port: number(server, "localPort") as i32,
        status: status.into(),
        effective_url: text(server, "effectiveUrl"),
        public_url: text(server, "publicUrl"),
        last_error: text(server, "lastError"),
        last_checked_at: at(server, "lastChecked"),
        server_identity: text(server, "serverIdentity"),
        added_at: at(server, "addedAt"),
        updated_at: at(server, "updatedAt"),
    }
}

fn health_message(health: &Js) -> RemoteServerHealth {
    RemoteServerHealth {
        server_id: text(health, "serverId"),
        online: text(health, "status") == "online",
        kind: kind_of(health),
        effective_url: text(health, "effectiveUrl"),
        public_url: text(health, "publicUrl"),
        local_port: number(health, "localPort") as i32,
        version: text(health, "version"),
        commit: text(health, "commit"),
        server_name: text(health, "serverName"),
        server_identity: text(health, "serverIdentity"),
        uptime_seconds: number(health, "uptime") as i64,
        process_count: number(health, "processCount") as i32,
        error: text(health, "error"),
        checked_at: at(health, "lastChecked"),
    }
}

fn number(value: &Js, key: &str) -> f64 {
    match value.prop(key) {
        Js::Num(number) => number,
        _ => 0.0,
    }
}

fn at(value: &Js, key: &str) -> Option<Timestamp> {
    let ms = number(value, key) as i64;
    (ms != 0).then(|| Timestamp {
        seconds: ms.div_euclid(1000),
        nanos: ms.rem_euclid(1000) as i32 * 1_000_000,
    })
}

/// A string field; empty when it is missing or not a string.
fn text(value: &Js, key: &str) -> String {
    match value.prop(key) {
        Js::Str(text) => text,
        _ => String::new(),
    }
}

fn filled(value: &Js, key: &str) -> Option<String> {
    Some(text(value, key)).filter(|text| !text.is_empty())
}

fn to_value(value: &Js) -> Value {
    // Without the fields that are `undefined`.
    value.stringify().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as f64
}
