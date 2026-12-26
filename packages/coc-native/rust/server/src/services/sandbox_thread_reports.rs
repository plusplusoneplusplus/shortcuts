//! What a project's threads in sandboxes are doing, and what they bring back:
//! the listings of every server's sandboxes for `ListSandboxThreads`, and the
//! report pass that hands each finished run, question and pull request event
//! back to the chat that started the thread. Was `frontListing` and `report`
//! of coc's `server/sandboxes/remote-project-chats.ts`.
//!
//! It is here with `sandbox_thread_asks`: when this process owns the
//! sandboxes, the queue, the list of servers and the event channel. Node then
//! runs no report pass; it tells this one when a server pushed a change
//! (`sandboxes/host-changed`). Node still
//! - hands each run to the chat (`sandbox-thread-report`, which goes to
//!   `thread_results` when that runs here) and posts held results at the end
//!   of a pass (`sandbox-thread-reports-end`), so a result has one way in;
//! - tells the project of each listed chat of a remote thread
//!   (`sandbox-thread-chat`);
//! - re-reads the pull requests a sandbox no longer tracks, after a list.
//!
//! Another server is reached over the event channel, by its identity; there
//! is no other way. The rules are core's `sandboxes::project_threads`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use coc_api::v1::{
    Chat, ChatView, DeleteSandboxRequest, DeleteSandboxResponse, GetChatRequest, GetChatResponse,
    ListMessagesRequest, ListMessagesResponse, ListSandboxesRequest, ListSandboxesResponse,
    MessageView, Sandbox, SandboxArtifact, SandboxChat, SandboxPullRequest, ToolEventKind, Turn,
    TurnRole, TurnToolCall,
};
use coc_api::v1::turn_timeline_entry::Kind;
use coc_base::store_owner::StoreId;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::get_process_json;
use futures_util::future::{BoxFuture, FutureExt, Shared};
use prost_types::Timestamp;
use serde_json::{json, Value};
use tokio::sync::Notify;

use super::sandbox_messages::{items, text};
use super::sandbox_reads::{rule, rule_at, Reads};
use super::sandbox_results::THREADS;
use super::sandbox_service::{blocking, Context};
use super::sandbox_threads::{parse_link, write, LOCAL};
use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, Registry};
use crate::json::struct_json;
use crate::peer_links::PeerLinks;
use crate::peer_rpc_client::{CallError, PeerClient};
use crate::remote_servers::RemoteServers;
use crate::rpc::{query_and_wait, send_event};

const LIST_SANDBOXES: &str = "coc.v1.SandboxService/ListSandboxes";
const DELETE_SANDBOX: &str = "coc.v1.SandboxService/DeleteSandbox";
const GET_CHAT: &str = "coc.v1.ChatService/GetChat";
const LIST_MESSAGES: &str = "coc.v1.ChatService/ListMessages";

/// How often the threads are looked at; hosts that push their changes are
/// read when they do.
const EVERY: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// A host that answered before and is slower than this shows its last answer.
pub const LISTING_WAIT: Duration = Duration::from_millis(1_500);
/// How long a run a listing names is awaited as its server's `thread.run`.
const RUN_EVENT_WAIT_MS: i64 = 30_000;
const LOCAL_LABEL: &str = "This computer";

/// What this work needs of the process.
#[derive(Clone)]
pub struct Parts {
    pub chats: ChatDatabase,
    pub servers: RemoteServers,
    pub links: PeerLinks,
}

/// One read of a host's sandboxes, numbered by when it began.
#[derive(Clone)]
pub struct Listing {
    pub read: u64,
    pub sandboxes: Vec<Js>,
}

impl Listing {
    fn sandbox(&self, id: &Js) -> Option<&Js> {
        self.sandboxes.iter().find(|sandbox| sandbox.prop("id") == *id)
    }
}

type Read = Shared<BoxFuture<'static, Option<Arc<Listing>>>>;

/// Per host and origin: the read in flight and the last good listing.
#[derive(Default)]
struct Cached {
    read: Option<Read>,
    last: Option<Arc<Listing>>,
}

/// What a listing of a host gave a caller that can't wait long.
enum Live {
    Listed(Arc<Listing>),
    /// The host has not answered once yet.
    Pending,
    Failed,
}

#[derive(Default)]
struct State {
    /// Counts listing reads and link changes, so an answer can be told from a newer one.
    events: u64,
    /// Per link, the oldest listing that may still be used for it.
    floors: HashMap<String, u64>,
    /// Links whose chat the host confirmed missing.
    lost: HashSet<String>,
    /// Per link, the run a listing named before its server told it, and since when.
    listed_runs: HashMap<String, (String, i64)>,
    /// Hosts to read again, with the mark's generation.
    to_read: HashMap<String, u64>,
    generation: u64,
    /// Whether each host pushed its changes when last asked.
    pushed_before: HashMap<String, bool>,
    /// Threads seen started.
    seen_started: HashSet<String>,
    /// Hosts the current pass left something to ask again.
    ask_again: HashSet<String>,
    reporting: bool,
    report_again: bool,
}

impl State {
    fn next(&mut self) -> u64 {
        self.events += 1;
        self.events
    }

    fn mark(&mut self, server: &str) {
        self.generation += 1;
        self.to_read.insert(server.to_owned(), self.generation);
    }

    fn forget(&mut self, id: &str) {
        self.floors.remove(id);
        self.listed_runs.remove(id);
        self.lost.remove(id);
    }
}

struct Inner {
    parts: Parts,
    reads: OnceLock<Reads>,
    state: Mutex<State>,
    listings: Mutex<HashMap<String, Cached>>,
    wake: Notify,
}

#[derive(Clone)]
pub struct ThreadReports(Arc<Inner>);

/// The server a thread runs on.
#[derive(Clone)]
enum Host {
    Here,
    /// The registered server with its connection.
    There(Js),
}

/// A chat on its server is gone, or the server said nothing.
enum Missing {
    Gone,
    There,
}

fn guard<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn now() -> Js {
    Js::obj(vec![("nowMs", Js::Num(now_millis() as f64))])
}

fn iso(at: Option<&Timestamp>) -> Js {
    at.map_or(Js::Undef, |at| {
        Js::Str(iso_from_millis(at.seconds * 1000 + i64::from(at.nanos) / 1_000_000))
    })
}

/// `opt(key, value)`: no key for an empty string.
fn some(value: &str) -> Js {
    if value.is_empty() {
        Js::Undef
    } else {
        Js::str(value)
    }
}

fn named(value: i32, names: &[&str]) -> Js {
    let name = usize::try_from(value - 1).ok().and_then(|at| names.get(at).copied());
    name.map_or(Js::Undef, Js::str)
}

fn not_found(error: &CallError) -> bool {
    error.code.as_deref() == Some("not_found") || error.status == Some(404)
}

impl Host {
    fn label(&self) -> String {
        match self {
            Host::Here => LOCAL_LABEL.to_owned(),
            Host::There(server) => text(&server.prop("label")),
        }
    }

    fn reachable(&self) -> bool {
        match self {
            Host::Here => true,
            Host::There(server) => server.prop("effectiveUrl").truthy(),
        }
    }

    fn base_url(&self) -> Js {
        match self {
            Host::Here => Js::Undef,
            Host::There(server) => some(&text(&server.prop("effectiveUrl"))),
        }
    }

    fn identity(&self, own: &str) -> Js {
        match self {
            Host::Here => some(own),
            Host::There(server) => some(&text(&server.prop("serverIdentity"))),
        }
    }
}

impl ThreadReports {
    pub fn new(parts: Parts) -> Self {
        Self(Arc::new(Inner {
            parts,
            reads: OnceLock::new(),
            state: Mutex::default(),
            listings: Mutex::default(),
            wake: Notify::new(),
        }))
    }

    /// Looks at the threads from now on.
    pub fn start(&self, reads: Reads) {
        if self.0.reads.set(reads).is_err() {
            return;
        }
        let reports = self.clone();
        tokio::spawn(async move {
            loop {
                let _ = tokio::time::timeout(EVERY, reports.0.wake.notified()).await;
                match reports.due().await {
                    Ok(true) => reports.report().await,
                    Ok(false) => {}
                    Err(error) => eprintln!("[coc-server] looking at the threads failed: {error}"),
                }
            }
        });
    }

    /// The calls of Node.
    pub fn register(&self, registry: &mut Registry) {
        let store = StoreId::Sandboxes.as_str();
        let reports = self.clone();
        // `{ from }`: the server with that identity pushed a change of its sandboxes.
        registry.register(store, "host-changed", move |body| {
            let reports = reports.clone();
            async move {
                let from = body["from"].as_str().unwrap_or_default().to_owned();
                reports.host_changed(&from);
                Ok(Value::Null)
            }
        });
        let reports = self.clone();
        // A run of a thread ended: hand it back now.
        registry.register(store, "report-threads", move |_| {
            let reports = reports.clone();
            async move {
                reports.0.wake.notify_one();
                Ok::<_, ChannelError>(Value::Null)
            }
        });
    }

    fn reads(&self) -> Result<&Reads, String> {
        self.0.reads.get().ok_or_else(|| "this server is still starting".to_owned())
    }

    fn state(&self) -> MutexGuard<'_, State> {
        guard(&self.0.state)
    }

    fn threads(&self) -> Result<Documents, String> {
        let database = self.0.parts.chats.get().ok_or("the chat database is not open yet")?;
        Documents::new(database, THREADS).map_err(|error| error.to_string())
    }

    /// The channel's, or the data folder's when no Node server opened the
    /// channel. A wrong one would find no sandbox, and every thread would look
    /// lost.
    fn own_identity(&self) -> Result<String, String> {
        if let Some(identity) = self.0.parts.links.identity() {
            return Ok(identity);
        }
        let data_dir = self.0.parts.chats.data_dir().ok_or("the chat database is not open yet")?;
        identity::get_or_create(&data_dir.to_string_lossy())
    }

    fn origin(&self, project: &str) -> Result<String, String> {
        Ok(format!("{}:{project}", self.own_identity()?))
    }

    fn host(&self, server: &str) -> Option<Host> {
        if server == LOCAL {
            return Some(Host::Here);
        }
        self.0.parts.servers.with_connection(server).map(Host::There)
    }

    fn client(&self, server: &Js) -> Result<PeerClient, String> {
        PeerClient::new(&self.0.parts.links, server, REQUEST_TIMEOUT).map_err(|error| error.message)
    }

    /// The link of a thread changed here or in Node, or it was forgotten: a
    /// listing read before now does not know it.
    pub fn changed(&self, id: &str, gone: bool) {
        let mut state = self.state();
        if gone {
            state.forget(id);
        } else {
            let read = state.next();
            state.floors.insert(id.to_owned(), read);
        }
    }

    /// What `ListSandboxThreads` did with a listed row: the listing it used.
    pub fn listed(&self, id: &str, read: u64) {
        let mut state = self.state();
        let floor = state.floors.entry(id.to_owned()).or_default();
        *floor = (*floor).max(read);
    }

    /// Dashboards hear that the project's threads changed.
    async fn signal(&self, project: &str) {
        if let Ok(reads) = self.reads() {
            send_event(&reads.node, "sandbox-saved", &json!({ "workspaceId": project })).await;
        }
    }

    /// Node hears of a link changed here, as of one `sandbox_thread_asks` changed.
    async fn tell(&self, project: &str, id: &str) {
        if let Ok(reads) = self.reads() {
            let body = json!({ "projectId": project, "id": id });
            send_event(&reads.node, "sandbox-thread-changed", &body).await;
        }
    }

    // ── Listing ──────────────────────────────────────────────────────────

    /// The sandboxes of `origin` on `host`.
    async fn list(&self, host: &Host, origin: &str) -> Result<Vec<Js>, String> {
        match host {
            Host::Here => {
                let reads = self.reads()?;
                let store = reads.store().map_err(|_| "the sandboxes can't be read".to_owned())?;
                let context = Context::ask(&reads.node, &Default::default()).await;
                let context = context.map_err(|_| "Node did not say what the chats are doing")?;
                let origin = origin.to_owned();
                blocking(move || {
                    let records = store.of_origin(&origin)?;
                    records.iter().map(|record| store.with_chats(record, &context.last_output)).collect()
                })
                .await
            }
            Host::There(server) => {
                let asked = ListSandboxesRequest { origin: origin.to_owned() };
                let client = self.client(server)?;
                let answer = client.call::<ListSandboxesResponse>(LIST_SANDBOXES, &asked).await;
                let answer = answer.map_err(|error| error.message)?;
                Ok(answer.sandboxes.iter().map(sandbox_json).collect())
            }
        }
    }

    /// A host's sandboxes for one origin; callers at once share one read.
    /// Once a host has answered, a read slower than [`LISTING_WAIT`] gives
    /// the last answer and goes on in the background. One never listed yet
    /// that takes longer is `Pending`, and dashboards hear of `project` when
    /// it lands.
    async fn live(&self, server: &str, host: &Host, (project, origin): (&str, &str)) -> Live {
        let origin = origin.to_owned();
        let key = format!("{server}\u{0}{origin}");
        let (read, last) = {
            let mut listings = guard(&self.0.listings);
            let cached = listings.entry(key.clone()).or_default();
            let last = cached.last.clone();
            let read = match &cached.read {
                Some(read) => read.clone(),
                None => {
                    let number = self.state().next();
                    let (reports, host, key) = (self.clone(), host.clone(), key.clone());
                    let task = tokio::spawn(async move {
                        let listed = reports.list(&host, &origin).await.ok();
                        let listed = listed.map(|sandboxes| Arc::new(Listing { read: number, sandboxes }));
                        let mut listings = guard(&reports.0.listings);
                        let cached = listings.entry(key).or_default();
                        cached.last = listed.clone();
                        cached.read = None;
                        listed
                    });
                    let read = async move { task.await.ok().flatten() }.boxed().shared();
                    cached.read = Some(read.clone());
                    read
                }
            };
            (read, last)
        };
        match tokio::time::timeout(LISTING_WAIT, read.clone()).await {
            Ok(Some(listing)) => Live::Listed(listing),
            Ok(None) => Live::Failed,
            Err(_) => match last {
                Some(last) => Live::Listed(last),
                None => {
                    // First listing ran late: the list is read again once it lands.
                    let (reports, project) = (self.clone(), project.to_owned());
                    tokio::spawn(async move {
                        read.await;
                        reports.signal(&project).await;
                    });
                    Live::Pending
                }
            },
        }
    }

    /// Whether a started thread's chat is gone from its reachable host: the
    /// sandbox lists without it and the host answers "not found" for it too.
    async fn is_lost(&self, link: &Js, sandbox: &Js, host: &Host) -> bool {
        let Host::There(server) = host else { return false };
        let (id, process) = (text(&link.prop("id")), text(&link.prop("processId")));
        if process.is_empty() {
            return false;
        }
        let lost = self.state().lost.contains(&id);
        let args = Js::obj(vec![("link", link.clone()), ("sandbox", sandbox.clone()), ("lost", Js::Bool(lost))]);
        let check = rule_at("threads.lostCheck", args, &now()).map(|check| text(&check));
        let check = check.unwrap_or_else(|_| "no".into());
        if check == "found" {
            self.state().lost.remove(&id);
        }
        if check != "ask" {
            return check == "lost";
        }
        let workspace = text(&sandbox.prop("workspaceId"));
        let missing = matches!(self.chat_missing(server, &workspace, &process).await, Missing::Gone);
        if missing {
            self.state().lost.insert(id);
        }
        missing
    }

    async fn chat_missing(&self, server: &Js, workspace: &str, process: &str) -> Missing {
        let Ok(client) = self.client(server) else { return Missing::There };
        let asked = GetChatRequest {
            id: process.to_owned(),
            view: ChatView::Full as i32,
            turns_limit: 1,
            workspace_id: workspace.to_owned(),
            ..Default::default()
        };
        match client.call::<GetChatResponse>(GET_CHAT, &asked).await {
            Err(error) if not_found(&error) => Missing::Gone,
            _ => Missing::There,
        }
    }

    /// What `ListSandboxThreads` needs of the other servers: Node's
    /// `FrontThreadListing`, with the links as stored before any host was read.
    pub async fn front_listing(&self, project: &str) -> Result<Js, String> {
        let (threads, of) = (self.threads()?, project.to_owned());
        let links = blocking(move || {
            let links = threads.list(&of).map_err(|error| error.to_string())?;
            links.iter().map(|(id, link)| parse_link(id, link).map_err(|_| format!("the thread {id} is not JSON"))).collect::<Result<Vec<_>, _>>()
        })
        .await?;
        let floors = {
            let state = self.state();
            let floors = links.iter().map(|link| {
                let id = text(&link.prop("id"));
                let floor = state.floors.get(&id).copied().unwrap_or(0);
                (id, Js::Num(floor as f64))
            });
            floors.collect::<Vec<_>>()
        };
        // By server, in the order the links name them.
        let mut servers: Vec<(String, Vec<Js>)> = vec![];
        for link in links.iter().filter(|link| link.prop("serverId") != Js::str(LOCAL)) {
            let id = text(&link.prop("serverId"));
            match servers.iter_mut().find(|(server, _)| *server == id) {
                Some((_, links)) => links.push(link.clone()),
                None => servers.push((id, vec![link.clone()])),
            }
        }
        let origin = &self.origin(project)?;
        let listed = futures_util::future::join_all(servers.iter().map(|(server, links)| async move {
            let host = self.host(server);
            let live = match &host {
                Some(host) if host.reachable() => self.live(server, host, (project, origin)).await,
                _ => Live::Failed,
            };
            let mut lost = vec![];
            if let (Live::Listed(listing), Some(host)) = (&live, &host) {
                for link in links {
                    if let Some(sandbox) = listing.sandbox(&link.prop("sandboxId")) {
                        if self.is_lost(link, sandbox, host).await {
                            lost.push(link.prop("id"));
                        }
                    }
                }
            }
            (server.clone(), host, live, lost)
        }))
        .await;
        let mut hosts = vec![];
        let mut lost = vec![];
        for (server, host, live, gone) in listed {
            lost.extend(gone);
            let Some(host) = host else { continue };
            let mut entry = vec![
                ("label", Js::Str(host.label())),
                ("baseUrl", host.base_url()),
                ("pending", Js::Bool(matches!(live, Live::Pending))),
            ];
            if let Live::Listed(listing) = &live {
                entry.push(("read", Js::Num(listing.read as f64)));
                entry.push(("sandboxes", Js::Arr(listing.sandboxes.clone())));
            }
            hosts.push((server, Js::obj(entry)));
        }
        // This server's own sandboxes are read last, so theirs is the newest listing.
        let read = self.state().next();
        let local = Js::obj(vec![
            ("label", Js::str(LOCAL_LABEL)),
            ("pending", Js::Bool(false)),
            ("read", Js::Num(read as f64)),
        ]);
        hosts.push((LOCAL.to_owned(), local));
        let hosts = hosts.iter().map(|(server, host)| (server.as_str(), host.clone())).collect();
        let floors = floors.iter().map(|(id, floor)| (id.as_str(), floor.clone())).collect();
        Ok(Js::obj(vec![
            ("origin", Js::str(&**origin)),
            ("links", Js::Arr(links)),
            ("servers", Js::obj(hosts)),
            ("floors", Js::obj(floors)),
            ("lost", Js::Arr(lost)),
        ]))
    }

    /// Forgets a thread removed here; with `purge`, its server deletes the
    /// chats of its sandbox, unless the sandbox still exists there.
    pub async fn removed(&self, project: &str, id: &str, server: &str, sandbox: &str, purge: bool) {
        self.changed(id, true);
        self.tell(project, id).await;
        let Some(Host::There(server)) = self.host(server).filter(|_| purge) else { return };
        if !Host::There(server.clone()).reachable() {
            return;
        }
        let Ok(client) = self.client(&server) else { return };
        let asked = DeleteSandboxRequest { id: sandbox.to_owned(), purge: true, ..Default::default() };
        let _ = client.call::<DeleteSandboxResponse>(DELETE_SANDBOX, &asked).await;
    }

    // ── Reporting ────────────────────────────────────────────────────────

    /// A host pushed a change of its sandboxes: read it now.
    pub fn host_changed(&self, from: &str) {
        let servers = self.0.parts.servers.list();
        let mut state = self.state();
        for server in servers.iter().filter(|server| text(&server.prop("serverIdentity")) == from) {
            state.mark(&text(&server.prop("id")));
        }
        drop(state);
        let reports = self.clone();
        tokio::spawn(async move { reports.report().await });
    }

    /// The links of `project`'s threads.
    pub async fn links(&self, project: &str) -> Result<Vec<Js>, String> {
        let (threads, project) = (self.threads()?, project.to_owned());
        blocking(move || {
            let links = threads.list(&project).map_err(|error| error.to_string())?;
            let links = links.iter().map(|(id, link)| {
                parse_link(id, link).map_err(|_| format!("the thread {id} is not JSON"))
            });
            links.collect::<Result<Vec<_>, _>>()
        })
        .await
    }

    /// The identity of the registered server `id`, as its last check saw it.
    pub fn peer_identity(&self, id: &str) -> Option<String> {
        let server = self.0.parts.servers.list().into_iter().find(|server| text(&server.prop("id")) == id);
        server.map(|server| text(&server.prop("serverIdentity"))).filter(|identity| !identity.is_empty())
    }

    /// A run of one of `project`'s threads ended, told by the server `from`
    /// that ran it (coc's `RemoteProjectChats.runEnded`). It is in the thread's
    /// ledger once this returns, and the report pass that this wakes hands it
    /// back. False when it can't be placed yet: the thread is still starting,
    /// or its server has not identified itself since this one started.
    pub async fn run_ended(&self, project: &str, run: Js, from: &str) -> Result<bool, String> {
        self.record_run(project, run, from, false).await
    }

    /// The same durable ledger for a thread on this computer. Only the local
    /// sender uses this entry point; a peer cannot name itself as local.
    pub async fn local_run_ended(&self, project: &str, run: Js) -> Result<bool, String> {
        self.record_run(project, run, &self.own_identity()?, true).await
    }

    async fn record_run(&self, project: &str, run: Js, from: &str, local: bool) -> Result<bool, String> {
        let sandbox = run.prop("sandbox");
        let first = match sandbox.prop("chats") {
            Js::Arr(chats) => chats.first().map(|chat| chat.prop("processId")).unwrap_or(Js::Undef),
            _ => Js::Undef,
        };
        let (threads, of) = (self.threads()?, project.to_owned());
        let servers = self.0.parts.servers.list();
        let from = from.to_owned();
        let (placed, changed) = blocking(move || {
            write(&threads, || {
                let mut ours = vec![];
                for (id, link) in threads.list(&of)? {
                    let link = parse_link(&id, &link)?;
                    let same_host_kind = (text(&link.prop("serverId")) == LOCAL) == local;
                    let named = link.prop("sandboxId") == sandbox.prop("id")
                        || link.prop("id") == sandbox.prop("requestId");
                    if same_host_kind && named {
                        ours.push(link);
                    }
                }
                let state = |link: &Js, state: &str| link.prop("state") == Js::str(state);
                let started = ours.iter().find(|link| {
                    state(link, "started") && first.truthy() && link.prop("processId") == first
                });
                let Some(link) = started else {
                    return Ok((!ours.iter().any(|link| state(link, "preparing")), false));
                };
                let server = text(&link.prop("serverId"));
                let host = servers.iter().find(|row| text(&row.prop("id")) == server);
                let identity = if local { Some(from.clone()) } else {
                    host.map(|host| text(&host.prop("serverIdentity")))
                };
                let Some(identity) = identity.filter(|identity| !identity.is_empty()) else {
                    return Ok((host.is_none(), false));
                };
                if identity != from {
                    return Ok((true, false));
                }
                let label = if server == LOCAL { Js::str(LOCAL_LABEL) } else {
                    host.map_or(Js::Undef, |host| host.prop("label"))
                };
                let args = Js::obj(vec![
                    ("link", link.clone()),
                    ("sandbox", sandbox),
                    ("result", run.prop("result")),
                    ("serverIdentity", Js::Str(identity)),
                    ("label", label),
                ]);
                let put = rule_at("threads.runEnded", args, &now())?;
                store(&threads, &of, link, &put)?;
                Ok((true, put.truthy()))
            })
        })
        .await?;
        if placed && (changed || !self.state().reporting) {
            self.0.wake.notify_one();
        }
        Ok(placed)
    }

    /// Every link, by project.
    async fn all_links(&self) -> Result<Vec<(String, Vec<Js>)>, String> {
        let threads = self.threads()?;
        blocking(move || {
            let mut all = vec![];
            for project in threads.list_workspace_ids().map_err(|error| error.to_string())? {
                let links = threads.list(&project).map_err(|error| error.to_string())?;
                let links = links.iter().map(|(id, link)| parse_link(id, link).map_err(|_| format!("the thread {id} is not JSON")));
                all.push((project, links.collect::<Result<Vec<_>, _>>()?));
            }
            Ok(all)
        })
        .await
    }

    /// Whether a host pushes its sandbox changes now (connected and new enough).
    fn pushes(&self, server: &str) -> bool {
        let Some(Host::There(server)) = self.host(server) else { return false };
        let identity = text(&server.prop("serverIdentity"));
        let links = self.0.parts.links.status_json();
        let links = links.as_array().cloned().unwrap_or_default();
        !identity.is_empty()
            && links.iter().any(|link| {
                link["peer"] == identity && link["connected"] == true && link["supported"] == true
            })
    }

    /// Whether the timed pass runs now: while a watched thread's host does
    /// not push its changes, or a pushing host is marked to be read again.
    async fn due(&self) -> Result<bool, String> {
        let links: Vec<Js> = self.all_links().await?.into_iter().flat_map(|(_, links)| links).collect();
        if !rule("threads.watched", Js::obj(vec![("links", Js::Arr(links.clone()))]))?.truthy() {
            return Ok(false);
        }
        let mut servers: Vec<String> = vec![];
        for link in &links {
            let server = text(&link.prop("serverId"));
            if !servers.contains(&server) {
                servers.push(server);
            }
        }
        let pushes: Vec<(String, bool)> = servers.iter().map(|server| (server.clone(), self.pushes(server))).collect();
        let mut state = self.state();
        for link in &links {
            let id = text(&link.prop("id"));
            if link.prop("state") == Js::str("started") && !state.seen_started.contains(&id) {
                state.seen_started.insert(id);
                state.mark(&text(&link.prop("serverId")));
            }
        }
        let mut pushing = vec![];
        for (server, now) in pushes {
            if now && !state.pushed_before.get(&server).copied().unwrap_or(false) {
                state.mark(&server);
            }
            state.pushed_before.insert(server.clone(), now);
            if now && !state.to_read.contains_key(&server) {
                pushing.push(Js::Str(server));
            }
        }
        drop(state);
        let args = Js::obj(vec![("links", Js::Arr(links)), ("pushing", Js::Arr(pushing))]);
        Ok(rule("threads.due", args)?.truthy())
    }

    /// Hand each watched thread's newly finished run back to the chat that
    /// started it, once. A pass asked for while one runs follows it.
    pub async fn report(&self) {
        {
            let mut state = self.state();
            if state.reporting {
                state.report_again = true;
                return;
            }
            state.reporting = true;
        }
        loop {
            if let Err(error) = self.report_once().await {
                eprintln!("[coc-server] reporting the threads failed: {error}");
            }
            let mut state = self.state();
            if !state.report_again {
                state.reporting = false;
                return;
            }
            state.report_again = false;
        }
    }

    async fn report_once(&self) -> Result<(), String> {
        let marks = {
            let mut state = self.state();
            state.ask_again.clear();
            state.to_read.clone()
        };
        // One listing per host and project per pass, shared by its threads.
        let mut listings: HashMap<String, Option<Arc<Listing>>> = HashMap::new();
        // Parent chats with a thread still starting or running.
        let mut running: Vec<String> = vec![];
        for (project, links) in self.all_links().await? {
            let to_report = rule("threads.toReport", Js::obj(vec![("links", Js::Arr(links))]))?;
            for entry in items(&to_report) {
                let link = entry.prop("link");
                let outcome = async {
                    if entry.prop("active").truthy() && self.report_link(&project, &link, &mut listings).await? {
                        let parent = text(&link.prop("parentProcessId"));
                        if !parent.is_empty() {
                            let key = format!("{project}\u{0}{parent}");
                            if !running.contains(&key) {
                                running.push(key);
                            }
                        }
                    }
                    self.offer_runs(&project, &text(&link.prop("id"))).await
                };
                if let Err(error) = outcome.await {
                    self.state().ask_again.insert(text(&link.prop("serverId")));
                    eprintln!("[coc-server] could not report thread {}: {error}", text(&link.prop("id")));
                }
            }
        }
        let reads = self.reads()?;
        let ended = query_and_wait(&reads.node, "sandbox-thread-reports-end", &json!({ "running": running })).await;
        if let Err(error) = ended {
            eprintln!("[coc-server] could not post held thread results: {error}");
        }
        let mut state = self.state();
        for (server, generation) in marks {
            if !state.ask_again.contains(&server) && state.to_read.get(&server) == Some(&generation) {
                state.to_read.remove(&server);
            }
        }
        Ok(())
    }

    /// One step of the report rules on the link as stored now, stored.
    async fn step(&self, project: &str, link: &Js, args: Vec<(&'static str, Js)>) -> Result<Js, String> {
        let (threads, of, id) = (self.threads()?, project.to_owned(), text(&link.prop("id")));
        let before = link.clone();
        let answer = blocking(move || {
            write(&threads, || {
                let current = threads.get(&of, &id)?.map(|json| parse_link(&id, &json)).transpose()?;
                let mut asked = vec![
                    ("link", current.clone().unwrap_or(before)),
                    ("current", current.unwrap_or(Js::Undef)),
                ];
                asked.extend(args);
                let answer = rule_at("threads.reportStep", Js::obj(asked), &now())?;
                store(&threads, &of, &answer.prop("link"), &answer.prop("put"))?;
                Ok(answer)
            })
        })
        .await?;
        if answer.prop("changed").truthy() {
            self.tell(project, &text(&link.prop("id"))).await;
        }
        Ok(answer)
    }

    /// `change` of the link as stored now, in one step: the rule's
    /// `{ put?, ... }`, with `put` stored. `None`: the thread is gone.
    async fn update(
        &self,
        project: &str,
        id: &str,
        change: impl FnOnce(&Js) -> Result<Js, String> + Send + 'static,
    ) -> Result<Option<Js>, String> {
        let (threads, of, id) = (self.threads()?, project.to_owned(), id.to_owned());
        blocking(move || {
            write(&threads, || {
                let Some(current) = threads.get(&of, &id)? else { return Ok(None) };
                let current = parse_link(&id, &current)?;
                let answer = change(&current)?;
                store(&threads, &of, &current, &answer.prop("put"))?;
                Ok(Some(answer))
            })
        })
        .await
    }

    /// Finds the link's finished run; true while its thread is still
    /// starting, running or unreadable.
    async fn report_link(
        &self,
        project: &str,
        link: &Js,
        listings: &mut HashMap<String, Option<Arc<Listing>>>,
    ) -> Result<bool, String> {
        let server = text(&link.prop("serverId"));
        let id = text(&link.prop("id"));
        let host = self.host(&server);
        let again = |reports: &Self| {
            reports.state().ask_again.insert(server.clone());
        };
        let readable = link.prop("state") == Js::str("started")
            && link.prop("processId").truthy()
            && host.as_ref().is_some_and(Host::reachable);
        let mut live = None;
        if !readable {
            again(self);
        } else if let Some(host) = &host {
            let key = format!("{server}\u{0}{project}");
            let listing = match listings.get(&key) {
                Some(listing) => listing.clone(),
                None => {
                    let read = self.state().next();
                    let listed = self.list(host, &self.origin(project)?).await.ok();
                    let listing = listed.map(|sandboxes| Arc::new(Listing { read, sandboxes }));
                    listings.insert(key, listing.clone());
                    listing
                }
            };
            let floor = self.state().floors.get(&id).copied().unwrap_or(0);
            live = listing.filter(|listing| {
                let args = Js::obj(vec![("read", Js::Num(listing.read as f64)), ("floor", Js::Num(floor as f64))]);
                rule("threads.listingCurrent", args).is_ok_and(|current| current.truthy())
            });
            match &live {
                Some(listing) => {
                    self.state().floors.insert(id.clone(), listing.read);
                }
                None => again(self),
            }
        }
        let mut sandbox = live.as_ref().and_then(|listing| listing.sandbox(&link.prop("sandboxId")).cloned());
        if server == LOCAL {
            let database = self.0.parts.chats.get().ok_or("the chat database is not open yet")?;
            let folder = self.0.parts.chats.data_dir();
            let (project_id, process) = (project.to_owned(), text(&link.prop("processId")));
            let runs = blocking(move || crate::thread_runs::local_pending(&database, &folder, &project_id, &process)).await?;
            for run in runs {
                self.local_run_ended(project, run).await?;
            }
        }
        let own = self.own_identity()?;
        let described = host.as_ref().map_or(Js::Undef, |host| {
            Js::obj(vec![
                ("label", Js::Str(host.label())),
                ("reachable", Js::Bool(host.reachable())),
                ("serverIdentity", host.identity(&own)),
            ])
        });
        let base = |sandbox: &Option<Js>| {
            vec![
                ("listed", Js::Bool(live.is_some())),
                ("sandbox", sandbox.clone().unwrap_or(Js::Undef)),
                ("host", described.clone()),
            ]
        };
        let mut answer = self.step(project, link, base(&sandbox)).await?;
        let mut next = answer.prop("next");
        if next.prop("do") == Js::str("askLost") {
            let at = answer.prop("link");
            let lost = match (&sandbox, &host) {
                (Some(sandbox), Some(host)) => self.is_lost(&at, sandbox, host).await,
                _ => false,
            };
            if !lost {
                again(self);
            }
            let mut args = base(&sandbox);
            args.push(("lost", Js::Bool(lost)));
            answer = self.step(project, link, args).await?;
            next = answer.prop("next");
        }
        if next.prop("do") == Js::str("askGone") {
            let at = answer.prop("link");
            let Some(host) = &host else { return Ok(true) };
            let last = match self.last_chat(host, &text(&at.prop("workspaceId")), &text(&at.prop("processId"))).await {
                Ok(last) => last,
                Err(_) => {
                    // Not answered: ask again next pass.
                    again(self);
                    return Ok(true);
                }
            };
            let mut args = base(&sandbox);
            args.push(("last", last.clone().unwrap_or(Js::Null)));
            answer = self.step(project, link, args).await?;
            next = answer.prop("next");
            if let Some(last) = last.filter(|_| next.prop("do") == Js::str("read")) {
                let at = answer.prop("link");
                sandbox = Some(Js::obj(vec![
                    ("id", at.prop("sandboxId")),
                    ("title", Js::str("")),
                    ("status", Js::str("removed")),
                    ("workspaceId", at.prop("workspaceId")),
                    ("rootPath", Js::str("")),
                    ("branch", Js::Str(text(&at.prop("branch")))),
                    ("repos", Js::Arr(vec![])),
                    ("createdAt", Js::str("")),
                    ("updatedAt", Js::str("")),
                    ("chats", Js::Arr(vec![last])),
                ]));
            }
        }
        let at = answer.prop("link");
        let chat = if answer.prop("heard").truthy() {
            let chats = sandbox.as_ref().map_or(Js::Undef, |sandbox| sandbox.prop("chats"));
            items(&chats).iter().find(|chat| chat.prop("processId") == at.prop("processId")).cloned()
        } else {
            None
        };
        if let Some(chat) = &chat {
            self.note_chat(&at, chat).await;
        }
        let then = next.prop("then");
        let sandbox_js = sandbox.clone().unwrap_or(Js::Undef);
        match text(&next.prop("do")).as_str() {
            "deliver" => {
                self.run_found(project, &id, &server, next.prop("run"), sandbox_js).await?;
                Ok(then == Js::str("running"))
            }
            "event" => {
                let own = self.own_identity()?;
                let identity = host.as_ref().map_or(Js::Undef, |host| host.identity(&own));
                let terminal = next.prop("terminalOnly");
                let pending = self.pull_request_event(project, &at, &sandbox_js, identity, terminal).await?;
                if pending {
                    again(self);
                }
                if then == Js::str("resolved") {
                    if !pending {
                        let sandbox = sandbox_js.clone();
                        self.update(project, &id, move |current| {
                            let args = Js::obj(vec![("link", current.clone()), ("sandbox", sandbox)]);
                            let put = rule_at("threads.resolved", args, &now())?;
                            Ok(Js::obj(vec![("put", put)]))
                        })
                        .await?;
                    }
                    return Ok(false);
                }
                Ok(then == Js::str("running"))
            }
            "read" => {
                let key = next.prop("key");
                let Some(chat) = chat else { return Ok(false) };
                if chat.prop("status") == Js::str("completed") && self.awaits_run_event(&at, &text(&key)) {
                    again(self);
                    return Ok(true);
                }
                let Some(host) = &host else { return Ok(false) };
                let workspace = text(&sandbox_js.prop("workspaceId"));
                let result = self.read_result(host, &workspace, &chat).await;
                if result.is_none() {
                    again(self);
                }
                let identity = host.identity(&self.own_identity()?);
                let (sandbox, result) = (sandbox_js.clone(), result.unwrap_or(Js::Undef));
                let read = self
                    .update(project, &id, move |current| {
                        let args = Js::obj(vec![
                            ("link", current.clone()),
                            ("key", key),
                            ("result", result),
                            ("sandbox", sandbox),
                            ("serverIdentity", identity),
                        ]);
                        rule_at("threads.resultRead", args, &now())
                    })
                    .await?;
                if let Some(run) = read.map(|read| read.prop("run")).filter(Js::truthy) {
                    self.run_found(project, &id, &server, run, sandbox_js).await?;
                }
                Ok(false)
            }
            other => Ok(other == "running"),
        }
    }

    /// Whether the listed run `key` is still to come from its own server,
    /// which tells runs in the order they ended. After a while it is read.
    fn awaits_run_event(&self, link: &Js, key: &str) -> bool {
        if link.prop("serverId") == Js::str(LOCAL) {
            return false;
        }
        let id = text(&link.prop("id"));
        let now = now_millis();
        let mut state = self.state();
        match state.listed_runs.get(&id) {
            Some((listed, at)) if listed == key => {
                if now - at >= RUN_EVENT_WAIT_MS {
                    state.listed_runs.remove(&id);
                    return false;
                }
            }
            _ => {
                state.listed_runs.insert(id, (key.to_owned(), now));
            }
        }
        true
    }

    /// Adds a run to the thread's ledger, on disk before the chat is offered it.
    async fn run_found(&self, project: &str, id: &str, server: &str, run: Js, sandbox: Js) -> Result<(), String> {
        let label = self.host(server).map_or(Js::Undef, |host| Js::Str(host.label()));
        self.update(project, id, move |current| {
            let args = Js::obj(vec![("link", current.clone()), ("run", run), ("sandbox", sandbox), ("label", label)]);
            Ok(Js::obj(vec![("put", rule("threads.found", args)?)]))
        })
        .await?;
        Ok(())
    }

    /// Offers a report to the chat that started the thread, through Node's
    /// reporter: `ThreadRunReportOutcome`.
    async fn offer(&self, report: &Js) -> Js {
        let reads = match self.reads() {
            Ok(reads) => reads,
            Err(error) => return retry(&error),
        };
        let body = json!({ "report": report.stringify().unwrap_or_default() });
        match query_and_wait(&reads.node, "sandbox-thread-report", &body).await {
            Ok(answer) => match answer["outcome"].as_str().map(Js::parse) {
                Some(Some(outcome)) => outcome,
                Some(None) => retry("the outcome is not JSON"),
                None => retry("Node did not take thread results"),
            },
            Err(error) => retry(&error.to_string()),
        }
    }

    /// Offers the runs in the thread's ledger to its chat, oldest first,
    /// until one has to wait. A run its host told without its text is read
    /// from its chat first.
    async fn offer_runs(&self, project: &str, id: &str) -> Result<(), String> {
        loop {
            let (threads, of, thread) = (self.threads()?, project.to_owned(), id.to_owned());
            let link = blocking(move || {
                let link = threads.get(&of, &thread).map_err(|error| error.to_string())?;
                link.map(|link| parse_link(&thread, &link).map_err(|_| format!("the thread {thread} is not JSON"))).transpose()
            })
            .await?;
            let Some(link) = link else { return Ok(()) };
            let unread = rule("threads.firstUnread", Js::obj(vec![("link", link.clone())]))?;
            if unread.truthy() {
                if !self.read_unread(project, &link, &unread).await? {
                    return Ok(());
                }
                continue;
            }
            let report = rule("threads.nextReport", Js::obj(vec![("link", link)]))?;
            if !report.truthy() {
                return Ok(());
            }
            let outcome = self.offer(&report).await;
            let key = report.prop("key");
            let offered = self
                .update(project, id, move |current| {
                    let args = Js::obj(vec![("link", current.clone()), ("key", key), ("outcome", outcome)]);
                    rule_at("threads.offered", args, &now())
                })
                .await?;
            let Some(offered) = offered else { return Ok(()) };
            if offered.prop("error").truthy() {
                eprintln!("[coc-server] {}", text(&offered.prop("error")));
            }
            if !offered.prop("settled").truthy() {
                return Ok(());
            }
        }
    }

    /// Reads the run `unread` of the thread `link` (core's `unreadRead`).
    /// False while it waits for another read.
    async fn read_unread(&self, project: &str, link: &Js, unread: &Js) -> Result<bool, String> {
        let sandbox = unread.prop("sandbox");
        let chats = sandbox.prop("chats");
        let chat = items(&chats).iter().find(|chat| chat.prop("processId") == link.prop("processId")).cloned();
        let host = self.host(&text(&link.prop("serverId")));
        if host.as_ref().is_some_and(|host| !host.reachable()) {
            // Offline: read when it is back.
            self.state().ask_again.insert(text(&link.prop("serverId")));
            return Ok(false);
        }
        let result = match (chat, &host) {
            (Some(chat), Some(host)) => self.read_result(host, &text(&sandbox.prop("workspaceId")), &chat).await,
            _ => None,
        };
        if result.is_none() {
            self.state().ask_again.insert(text(&link.prop("serverId")));
        }
        let result = result.unwrap_or(Js::Undef);
        let read_again = self
            .update(project, &text(&link.prop("id")), move |current| {
                let args = Js::obj(vec![("link", current.clone()), ("result", result)]);
                rule_at("threads.unreadRead", args, &now())
            })
            .await?;
        let waits = read_again
            .map(|answer| answer.prop("put"))
            .filter(Js::truthy)
            .is_some_and(|put| rule("threads.firstUnread", Js::obj(vec![("link", put)])).is_ok_and(|unread| unread.truthy()));
        Ok(!waits)
    }

    /// Tells the chat about a thread's pull request that opened, merged or
    /// closed since it last heard. True while the event waits to post.
    async fn pull_request_event(
        &self,
        project: &str,
        link: &Js,
        sandbox: &Js,
        identity: Js,
        terminal: Js,
    ) -> Result<bool, String> {
        let id = text(&link.prop("id"));
        let label = self.host(&text(&link.prop("serverId"))).map_or(Js::Undef, |host| Js::Str(host.label()));
        let (before, sandbox) = (link.clone(), sandbox.clone());
        let (threads, of, thread) = (self.threads()?, project.to_owned(), id.clone());
        let event = blocking(move || {
            write(&threads, || {
                let current = threads.get(&of, &thread)?.map(|json| parse_link(&thread, &json)).transpose()?;
                let args = Js::obj(vec![
                    ("link", before.clone()),
                    ("current", current.unwrap_or(Js::Undef)),
                    ("sandbox", sandbox),
                    ("terminalOnly", terminal),
                    ("serverIdentity", identity),
                    ("label", label),
                ]);
                let event = rule("threads.pullRequestEvent", args)?;
                store(&threads, &of, &before, &event.prop("put"))?;
                Ok(event)
            })
        })
        .await?;
        let report = event.prop("report");
        if !report.truthy() {
            return Ok(event.prop("pending").truthy());
        }
        let outcome = self.offer(&report).await;
        let (key, pull_requests) = (report.prop("key"), event.prop("pullRequests"));
        let (threads, of, thread, before) = (self.threads()?, project.to_owned(), id, link.clone());
        let delivered = blocking(move || {
            write(&threads, || {
                let current = threads.get(&of, &thread)?.map(|json| parse_link(&thread, &json)).transpose()?;
                let args = Js::obj(vec![
                    ("link", current.unwrap_or(Js::Undef)),
                    ("key", key),
                    ("pullRequests", pull_requests),
                    ("outcome", outcome),
                ]);
                let delivered = rule("threads.pullRequestEventDelivered", args)?;
                store(&threads, &of, &before, &delivered.prop("put"))?;
                Ok(delivered)
            })
        })
        .await?;
        if delivered.prop("error").truthy() {
            eprintln!("[coc-server] {}", text(&delivered.prop("error")));
        }
        Ok(delivered.prop("pending").truthy())
    }

    /// The project hears of each listing of a remote thread's chat.
    async fn note_chat(&self, link: &Js, chat: &Js) {
        if link.prop("serverId") == Js::str(LOCAL) {
            return;
        }
        let Ok(reads) = self.reads() else { return };
        let body = json!({
            "projectId": text(&link.prop("projectId")),
            "id": text(&link.prop("id")),
            "serverId": text(&link.prop("serverId")),
            "chat": chat.stringify().unwrap_or_default(),
        });
        send_event(&reads.node, "sandbox-thread-chat", &body).await;
    }

    /// The chat as its server lists it now; `None` when it is gone.
    async fn last_chat(&self, host: &Host, workspace: &str, process: &str) -> Result<Option<Js>, String> {
        match host {
            Host::Here => {
                let chat = self.local_chat(process).await?;
                Ok(chat.filter(|chat| chat.prop("metadata").prop("workspaceId") == Js::str(workspace)).map(|chat| {
                    listed_chat(&chat.prop("id"), &chat.prop("status"), &chat.prop("endTime"), &chat.prop("lastEventAt"))
                }))
            }
            Host::There(server) => {
                let client = self.client(server)?;
                let asked = GetChatRequest {
                    id: process.to_owned(),
                    view: ChatView::Record as i32,
                    workspace_id: workspace.to_owned(),
                    ..Default::default()
                };
                match client.call::<GetChatResponse>(GET_CHAT, &asked).await {
                    Ok(found) => Ok(found.chat.as_ref().map(|chat| {
                        let process = process_of(chat);
                        listed_chat(&process.prop("id"), &process.prop("status"), &process.prop("endTime"), &process.prop("lastEventAt"))
                    })),
                    Err(error) if not_found(&error) => Ok(None),
                    Err(error) => Err(error.message),
                }
            }
        }
    }

    async fn local_chat(&self, process: &str) -> Result<Option<Js>, String> {
        let database = self.0.parts.chats.get().ok_or("the chat database is not open yet")?;
        let id = process.to_owned();
        blocking(move || {
            let chat = get_process_json(&database, &id).map_err(|error| error.to_string())?;
            Ok(chat.as_deref().and_then(Js::parse))
        })
        .await
    }

    /// The final reply and error of the run `chat` lists as ended, read from
    /// its server by when that run ended (core's `endedRun`): a run that
    /// started since adds nothing. `None` when it can't be read.
    async fn read_result(&self, host: &Host, workspace: &str, chat: &Js) -> Option<Js> {
        let process = text(&chat.prop("processId"));
        match host {
            Host::Here => {
                let found = self.local_chat(&process).await.ok().flatten()?;
                if found.prop("metadata").prop("workspaceId") != Js::str(workspace) {
                    return None;
                }
                // Read again: the turns must fall between two reads that agree.
                let after = self.local_chat(&process).await.ok().flatten()?;
                ended_run(&found, &after, chat, found.prop("conversationTurns"))
            }
            Host::There(server) => {
                let client = self.client(server).ok()?;
                let asked = GetChatRequest {
                    id: process.clone(),
                    view: ChatView::Record as i32,
                    workspace_id: workspace.to_owned(),
                    ..Default::default()
                };
                let read = client.call::<GetChatResponse>(GET_CHAT, &asked).await.ok()?.chat?;
                let record = process_of(&read);
                if record.prop("id") != Js::str(&*process) {
                    return None;
                }
                // Newest first, back to the last reply stored by the time the run ended.
                let ended = chat.prop("endTime");
                let mut turns: Vec<Value> = vec![];
                let mut token = String::new();
                let mut reached = false;
                for _ in 0..REPLY_PAGES {
                    let page = ListMessagesRequest {
                        chat_id: read.id.clone(),
                        page_size: REPLY_PAGE_SIZE,
                        page_token: token,
                        view: MessageView::Full as i32,
                        ..Default::default()
                    };
                    let page = client.call::<ListMessagesResponse>(LIST_MESSAGES, &page).await.ok()?;
                    let older: Vec<Value> =
                        page.messages.iter().filter_map(|message| message.turn.as_ref()).map(turn_record).collect();
                    reached = older.iter().any(|turn| replied_by(turn, &ended));
                    let mut older = older;
                    older.append(&mut turns);
                    turns = older;
                    token = page.next_page_token;
                    if reached || token.is_empty() {
                        break;
                    }
                }
                if !reached && !token.is_empty() {
                    // Not back far enough to tell this run's reply from another's.
                    return None;
                }
                let again = client.call::<GetChatResponse>(GET_CHAT, &asked).await.ok()?.chat?;
                let after = process_of(&again);
                if after.prop("id") != Js::str(&*process) {
                    return None;
                }
                let turns = Js::parse(&Value::Array(turns).to_string()).unwrap_or(Js::Undef);
                ended_run(&record, &after, chat, turns)
            }
        }
    }
}

/// Messages read per page, and pages at most, to find a run's reply.
const REPLY_PAGE_SIZE: i32 = 8;
const REPLY_PAGES: usize = 6;

/// Whether `turn` is an assistant turn stored by `ended` (an ISO time).
fn replied_by(turn: &Value, ended: &Js) -> bool {
    let (Some(at), Js::Str(ended)) = (turn["timestamp"].as_str(), ended) else { return false };
    let ms = |at: &str| chrono::DateTime::parse_from_rfc3339(at).ok().map(|at| at.timestamp_millis());
    turn["role"] == "assistant" && matches!((ms(at), ms(ended)), (Some(at), Some(ended)) if at <= ended)
}

/// The run's reply and error, by when and how it ended (core's `endedRun`):
/// `process` is the chat before its turns were read, `after` after.
fn ended_run(process: &Js, after: &Js, chat: &Js, turns: Js) -> Option<Js> {
    let args = Js::obj(vec![
        ("process", process.clone()),
        ("after", after.clone()),
        ("chat", chat.clone()),
        ("turns", turns),
    ]);
    rule("threads.endedRun", args).ok().filter(Js::truthy)
}

/// `{ state: 'retry', reason }`.
fn retry(reason: &str) -> Js {
    Js::obj(vec![("state", Js::str("retry")), ("reason", Js::str(reason))])
}

/// Stores what a rule made of a link, unless the thread was forgotten.
fn store(threads: &Documents, project: &str, link: &Js, put: &Js) -> Result<(), super::sandbox_threads::Failure> {
    if !put.truthy() {
        return Ok(());
    }
    let id = text(&link.prop("id"));
    if threads.get(project, &id)?.is_none() {
        return Ok(());
    }
    threads.put(project, &id, &put.stringify().unwrap_or_default(), now_millis())?;
    Ok(())
}

/// `listedChat`: what a listing says of a chat.
fn listed_chat(id: &Js, status: &Js, end: &Js, last_event: &Js) -> Js {
    let iso = |at: &Js| match at {
        Js::Str(at) if !at.is_empty() => Js::Str(at.clone()),
        Js::Num(ms) => Js::Str(iso_from_millis(*ms as i64)),
        _ => Js::Undef,
    };
    Js::obj(vec![
        ("processId", id.clone()),
        ("status", status.clone()),
        ("endTime", iso(end)),
        ("activityAt", iso(last_event)),
    ])
}

/// The fields of `processFromChat` a run is told by.
fn process_of(chat: &Chat) -> Js {
    let detail = chat.detail.clone().unwrap_or_default();
    let status = if detail.status.is_empty() { "completed" } else { detail.status.as_str() };
    Js::obj(vec![
        ("id", Js::str(&chat.id)),
        ("status", Js::str(status)),
        ("endTime", iso(detail.ended_at.as_ref())),
        ("error", some(&detail.error)),
        ("lastEventAt", iso(detail.last_event_at.as_ref())),
    ])
}

/// The fields of a stored turn (`turnFromProto`) its final reply is read from.
fn turn_record(turn: &Turn) -> Value {
    let role = if turn.role() == TurnRole::User { "user" } else { "assistant" };
    let call_json = |call: &TurnToolCall| {
        json!({
            "name": call.name,
            "status": call.status,
            "result": call.result,
            "error": call.error,
            "parentToolCallId": (!call.parent_tool_call_id.is_empty()).then_some(&call.parent_tool_call_id),
            "args": call.args.as_ref().map(struct_json).and_then(|args| args.stringify()).and_then(|args| serde_json::from_str::<Value>(&args).ok()),
        })
    };
    let timeline: Vec<Value> = turn
        .timeline
        .iter()
        .filter_map(|entry| match entry.kind.as_ref()? {
            Kind::Content(content) => Some(json!({ "type": "content", "content": content })),
            Kind::Tool(event) => {
                let kind = match event.kind() {
                    ToolEventKind::Start => "tool-start",
                    ToolEventKind::Complete => "tool-complete",
                    ToolEventKind::Failed => "tool-failed",
                    ToolEventKind::Unspecified => return None,
                };
                Some(json!({ "type": kind, "toolCall": event.call.as_ref().map(call_json) }))
            }
            Kind::Steering(_) => Some(json!({ "type": "steering" })),
            _ => None,
        })
        .collect();
    json!({
        "role": role,
        "content": turn.content,
        "timestamp": text(&iso(turn.timestamp.as_ref())),
        "interruptionReason": (!turn.interruption_reason.is_empty()).then_some(&turn.interruption_reason),
        "deletedAt": turn.deleted_at.as_ref().map(|at| text(&iso(Some(at)))),
        "timeline": timeline,
        "streaming": turn.streaming,
        "interrupted": turn.interrupted,
        "historical": turn.historical,
        "displayOnly": turn.display_only,
        "steered": turn.steered,
    })
}

const PULL_REQUEST_STATES: [&str; 4] = ["open", "draft", "merged", "closed"];

fn pull_request_json(pr: &SandboxPullRequest) -> Js {
    Js::obj(vec![
        ("url", Js::str(&pr.url)),
        ("id", Js::Num(pr.number as f64)),
        ("state", named(pr.state, &PULL_REQUEST_STATES)),
        ("stateAt", iso(pr.state_at.as_ref())),
    ])
}

fn artifacts_json(artifacts: &[SandboxArtifact]) -> Js {
    if artifacts.is_empty() {
        return Js::Undef;
    }
    Js::Arr(
        artifacts
            .iter()
            .map(|artifact| {
                Js::obj(vec![
                    ("id", Js::str(&artifact.id)),
                    ("title", Js::str(&artifact.title)),
                    ("kind", Js::str(&artifact.kind)),
                    ("updatedAt", iso(artifact.updated_at.as_ref())),
                ])
            })
            .collect(),
    )
}

/// `sandboxChatJson`.
fn chat_json(chat: &SandboxChat) -> Js {
    let count = |n: i32| if n == 0 { Js::Undef } else { Js::Num(f64::from(n)) };
    Js::obj(vec![
        ("processId", Js::str(&chat.chat_id)),
        ("title", some(&chat.title)),
        ("status", Js::str(&chat.status)),
        ("promptPreview", some(&chat.prompt_preview)),
        ("parentProcessId", some(&chat.parent_chat_id)),
        ("activityAt", iso(chat.activity_at.as_ref())),
        ("endTime", iso(chat.end_time.as_ref())),
        ("pendingAskUserCount", count(chat.pending_questions)),
        ("pendingAskUserBatchId", some(&chat.pending_question_batch)),
        ("openDecisionCount", count(chat.open_decisions)),
        ("needsYouNote", some(&chat.needs_you_note)),
        ("lastReplyPreview", some(&chat.last_reply_preview)),
        ("liveStatus", some(&chat.live_status)),
        ("lastOutputAt", iso(chat.last_output_at.as_ref())),
        ("resolvedAt", iso(chat.resolved_at.as_ref())),
        ("restartResumeAt", iso(chat.restart_resume_at.as_ref())),
        ("usageLimitRetryAt", iso(chat.usage_limit_retry_at.as_ref())),
        ("usageLimitProvider", some(&chat.usage_limit_provider)),
        ("artifacts", artifacts_json(&chat.artifacts)),
        ("startedAt", iso(chat.started_at.as_ref())),
    ])
}

/// `sandboxJson`: a full sandbox (`SandboxInfo`) another server listed.
pub fn sandbox_json(sandbox: &Sandbox) -> Js {
    let repos = sandbox.repo_details.iter().map(|repo| {
        Js::obj(vec![
            ("url", Js::str(&repo.url)),
            ("name", Js::str(&repo.name)),
            ("path", Js::str(&repo.path)),
            ("readOnly", Js::Bool(repo.read_only)),
            ("baseRef", some(&repo.base_ref)),
            ("baseSha", some(&repo.base_sha)),
            ("pullRequest", repo.pull_request.as_ref().map_or(Js::Undef, pull_request_json)),
            ("copied", if repo.copied.is_empty() { Js::Undef } else { Js::Arr(repo.copied.iter().map(Js::str).collect()) }),
            (
                "setup",
                repo.setup.as_ref().map_or(Js::Undef, |setup| {
                    Js::obj(vec![
                        ("command", Js::str(&setup.command)),
                        ("ok", Js::Bool(setup.ok)),
                        ("output", some(&setup.output)),
                    ])
                }),
            ),
        ])
    });
    let available = sandbox.available_repo_details.iter().map(|repo| {
        Js::obj(vec![
            ("url", Js::str(&repo.url)),
            ("name", Js::str(&repo.name)),
            ("readOnly", Js::Bool(repo.read_only)),
            ("baseRef", some(&repo.base_ref)),
            ("setupCommand", some(&repo.setup_command)),
        ])
    });
    let available: Vec<Js> = available.collect();
    let origin = sandbox.origin.as_ref().map_or(Js::Undef, |origin| {
        Js::obj(vec![
            ("server", Js::str(&origin.server)),
            ("project", some(&origin.project)),
            ("instructions", some(&origin.instructions)),
            ("label", some(&origin.label)),
        ])
    });
    let first_chat = sandbox.first_chat.as_ref().map_or(Js::Undef, |chat| {
        let state = named(chat.state, &["pending", "started", "failed"]);
        Js::obj(vec![
            ("state", if state.truthy() { state } else { Js::str("pending") }),
            ("processId", some(&chat.chat_id)),
            ("error", some(&chat.error)),
            ("queuedAt", iso(chat.queued_at.as_ref())),
        ])
    });
    let startup = sandbox.startup.as_ref().map_or(Js::Undef, |startup| {
        const STEPS: [&str; 10] =
            ["slot", "clone", "fetch", "base", "worktree", "submodules", "copy", "setup", "finish", "warm"];
        let steps = startup.steps.iter().filter(|step| STEPS.contains(&step.step.as_str())).map(|step| {
            Js::obj(vec![
                ("step", Js::str(&step.step)),
                ("repo", some(&step.repo)),
                ("ms", Js::Num(step.duration_ms as f64)),
                ("failed", if step.failed { Js::Bool(true) } else { Js::Undef }),
            ])
        });
        let total = if startup.total_ms == 0 { Js::Undef } else { Js::Num(startup.total_ms as f64) };
        Js::obj(vec![("steps", Js::Arr(steps.collect())), ("totalMs", total)])
    });
    let status = named(sandbox.state, &["preparing", "ready", "failed", "parked"]);
    let updated = iso(sandbox.updated_at.as_ref());
    let updated = if updated.truthy() { updated } else { iso(sandbox.activity_at.as_ref()) };
    Js::obj(vec![
        ("id", Js::str(&sandbox.id)),
        ("title", Js::str(&sandbox.title)),
        ("status", if status.truthy() { status } else { Js::str("removed") }),
        ("workspaceId", Js::str(&sandbox.workspace_id)),
        ("rootPath", Js::str(&sandbox.root_path)),
        ("branch", Js::str(&sandbox.branch)),
        ("repos", Js::Arr(repos.collect())),
        ("available", if available.is_empty() { Js::Undef } else { Js::Arr(available) }),
        ("origin", origin),
        ("createdAt", Js::Str(text(&iso(sandbox.created_at.as_ref())))),
        ("updatedAt", Js::Str(text(&updated))),
        ("error", some(&sandbox.error)),
        ("parkedAt", iso(sandbox.parked_at.as_ref())),
        ("requestId", some(&sandbox.request_id)),
        ("sizeBytes", if sandbox.size_bytes == 0 { Js::Undef } else { Js::Num(sandbox.size_bytes as f64) }),
        ("chats", Js::Arr(sandbox.chats.iter().map(chat_json).collect())),
        ("firstChat", first_chat),
        ("startup", startup),
        ("unpushedCommits", if sandbox.unpushed_commits == 0 { Js::Undef } else { Js::Num(f64::from(sandbox.unpushed_commits)) }),
        ("local", if sandbox.local { Js::Bool(true) } else { Js::Undef }),
        ("environmentId", some(&sandbox.environment_id)),
    ])
}
