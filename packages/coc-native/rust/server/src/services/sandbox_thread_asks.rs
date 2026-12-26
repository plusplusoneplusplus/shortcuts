//! Threads in sandboxes on their way: asking a server for a thread's sandbox
//! until it answers, queueing the thread's first message, and making the
//! sandboxes other servers ask for (`thread.start`). Was `ask` and `advance` of
//! coc's `server/sandboxes/remote-project-chats.ts` and `peers/thread-start.ts`.
//!
//! It is here when this process owns the sandboxes, the queue, the list of
//! servers and the event channel; Node then does none of it (coc's
//! `sandboxes/front-thread-starts.ts`). Node still plans the threads its own
//! tools start: it stores the link and has it asked with `sandboxes/ask-thread`.
//! It hears of every link changed here (`sandbox-thread-changed`).
//!
//! Another server is reached over the event channel, by the identity it had
//! when the thread was started; there is no other way.
//!
//! A thread starts once, whenever this server stops: its link is stored before
//! its server is asked, every ask carries the link's id, for which a server
//! makes one sandbox, and the first message is queued under an id made from
//! the link's or the sandbox's. The passes below take up what was left.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use coc_api::v1::{GetSandboxRequest, GetSandboxResponse, Sandbox};
use coc_base::store_owner::StoreId;
use coc_native_core::chat_tools::chat_image_attachments;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{get_process_head_json, get_process_json};
use futures_util::future::join_all;
use serde_json::{json, Value};
use tokio::sync::Notify;

use super::chat_create::MAX_ATTACHMENT_BYTES;
use super::chat_queue::ChatQueue;
use super::chat_reads::ChatReads;
use super::chat_send::Sends;
use super::queue_rows::QUEUE_PREFIX;
use super::sandbox_extras::Extras;
use super::sandbox_first_chats::{reason, task};
use super::sandbox_messages::{items, text};
use super::sandbox_reads::{rule, rule_at, Reads};
use super::sandbox_results::THREADS;
use super::sandbox_service::{blocking, GET_SANDBOX};
use super::sandbox_thread_reports::{self as reports, ThreadReports};
use super::sandbox_threads::{parse_link, write, LOCAL};
use super::sandbox_writes::{detached, refusal, Asked, NotMade};
use super::{failed, Answer, Code};
use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::peer_links::PeerLinks;
use crate::peer_rpc_client::PeerClient;
use crate::remote_servers::RemoteServers;
use crate::rpc::{send_event, Upstream};
use crate::sandboxes::{Sandboxes, RECORDS_KEY};
use crate::task_queues::TaskQueues;
use crate::transforms::Transforms;

/// The event one server asks another for a thread's sandbox with, its first
/// message included; the answer is `{ sandbox }` or `{ refused: { status, message } }`.
pub const THREAD_START: &str = "thread.start";
/// A server answers while the checkout is still being made.
const START_TIMEOUT: Duration = Duration::from_secs(60);
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const EVERY: Duration = Duration::from_secs(3);
const THIS_COMPUTER: &str = "This computer";
const RELAY_TITLE_MAX: usize = 120;

/// What this work needs of the process.
pub struct Parts {
    pub chats: ChatDatabase,
    pub sandboxes: Sandboxes,
    pub queues: TaskQueues,
    pub transforms: Option<Transforms>,
    pub servers: RemoteServers,
    pub links: PeerLinks,
}

struct Ready {
    reads: Reads,
    queue: Arc<ChatQueue>,
}

struct Inner {
    parts: Parts,
    /// What the threads are doing and bring back.
    reports: ThreadReports,
    ready: OnceLock<Ready>,
    /// Threads whose server is being asked now.
    asking: Mutex<HashSet<String>>,
    /// A thread moved on.
    moved: Notify,
    /// A sandbox with a waiting first message is prepared.
    prepared: Arc<Notify>,
}

#[derive(Clone)]
pub struct ThreadStarts(Arc<Inner>);

/// Where a thread's sandbox is made.
enum Place {
    Here,
    /// The registered server with its connection.
    There(Js),
}

impl Place {
    fn label(&self) -> String {
        match self {
            Place::Here => THIS_COMPUTER.to_owned(),
            Place::There(server) => text(&server.prop("label")),
        }
    }

    /// `{ label, reachable }` for the rules.
    fn described(&self) -> Js {
        let reachable = match self {
            Place::Here => true,
            Place::There(server) => server.prop("effectiveUrl").truthy(),
        };
        Js::obj(vec![("label", Js::Str(self.label())), ("reachable", Js::Bool(reachable))])
    }
}

/// The server said no and made nothing.
pub struct Refused {
    pub status: u16,
    pub message: String,
}

impl Refused {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }

    fn older(label: &str) -> Self {
        Self::new(409, format!("{label} runs an older CoC that cannot take threads from other servers. Update CoC on {label}, then start the thread again."))
    }

    pub fn answer(self) -> Answer {
        refusal(self.status, self.message)
    }
}

/// What came of asking for a sandbox.
enum Reply {
    Made(Js),
    Refused(Refused),
    /// It may or may not have made it.
    Silent(String),
}

/// Marks a thread as being asked for, until it is dropped.
struct Asking<'a> {
    starts: &'a ThreadStarts,
    id: &'a str,
}

impl Drop for Asking<'_> {
    fn drop(&mut self) {
        self.starts.asking().remove(self.id);
    }
}

fn now() -> Js {
    Js::obj(vec![("nowMs", Js::Num(now_millis() as f64))])
}

/// `body` (`CreateSandboxRequest` as JSON) as this server makes it. `copy`
/// for this server's own project.
pub(super) fn asked(body: &Js, copy: Option<Js>) -> Result<Asked, Answer> {
    let snapshot = body.prop("pluginSnapshot").stringify().unwrap_or_default();
    let extensions = Some(body.prop("projectExtensions")).filter(Js::truthy);
    let first_chat = body.prop("firstChat");
    Ok(Asked {
        repos: body.prop("repos"),
        available: body.prop("available"),
        named: Js::obj(vec![
            ("title", body.prop("title")),
            ("requestId", body.prop("requestId")),
        ]),
        environment: text(&body.prop("environmentId")),
        origin: body.prop("origin"),
        extras: Extras::read(&snapshot, extensions),
        first_chat: (first_chat != Js::Undef).then_some(first_chat),
        copy,
    })
}

/// What the rules read of another server's sandbox.
fn sandbox_js(sandbox: &Sandbox) -> Js {
    let some = |value: &str| if value.is_empty() { Js::Undef } else { Js::str(value) };
    let named = |value: i32, names: &[&str], other: &str| {
        let name = usize::try_from(value - 1).ok().and_then(|at| names.get(at).copied());
        Js::str(name.unwrap_or(other))
    };
    let first_chat = sandbox.first_chat.as_ref().map(|chat| {
        let queued = chat.queued_at.as_ref().map(|at| {
            iso_from_millis(at.seconds * 1000 + i64::from(at.nanos) / 1_000_000)
        });
        Js::obj(vec![
            ("state", named(chat.state, &["pending", "started", "failed"], "pending")),
            ("processId", some(&chat.chat_id)),
            ("error", some(&chat.error)),
            ("queuedAt", queued.map_or(Js::Undef, Js::Str)),
        ])
    });
    Js::obj(vec![
        ("status", named(sandbox.state, &["preparing", "ready", "failed", "parked"], "removed")),
        ("workspaceId", some(&sandbox.workspace_id)),
        ("branch", some(&sandbox.branch)),
        ("error", some(&sandbox.error)),
        ("firstChat", first_chat.unwrap_or(Js::Undef)),
    ])
}

/// The images of the chat `parent` with these ids, as attachments: all of them,
/// or why not (coc's `resolveChatImages`).
pub(crate) fn chat_images(
    database: &Database,
    parent: &str,
    ids: &Js,
) -> Result<Result<Vec<Js>, String>, String> {
    if items(ids).is_empty() {
        return Ok(Ok(vec![]));
    }
    if parent.is_empty() {
        let why = "attachments need a chat to take the images from; none is known here.";
        return Ok(Err(why.to_owned()));
    }
    let read = |id: &str| {
        let chat = get_process_json(database, id).map_err(|error| error.to_string())?;
        Ok::<_, String>(chat.as_deref().and_then(Js::parse))
    };
    let mut chat = read(parent)?;
    if let (None, Some(task)) = (&chat, parent.strip_prefix(QUEUE_PREFIX)) {
        chat = read(task)?;
    }
    let turns = chat.map_or(Js::Undef, |chat| chat.prop("conversationTurns"));
    let of_user = items(&turns).iter().filter(|turn| turn.prop("role") == Js::str("user"));
    let images: Vec<String> =
        of_user.flat_map(|turn| items(&turn.prop("images")).iter().map(text).collect::<Vec<_>>()).collect();
    let found = match chat_image_attachments(items(ids), &images) {
        Ok(found) => found,
        Err(refused) => return Ok(Err(refused)),
    };
    let attachments = found.into_iter().map(|image| {
        Js::obj(vec![
            ("name", Js::Str(image.name)),
            ("mimeType", Js::Str(image.mime_type)),
            ("size", Js::Num(image.size as f64)),
            ("dataUrl", Js::str(&*images[image.image])),
        ])
    });
    Ok(Ok(attachments.collect()))
}

/// Who started the thread, shown over its first message (`resolveRelaySender`).
pub(crate) fn relay_sender(database: &Database, parent: &str) -> Result<Js, String> {
    let chat = get_process_head_json(database, parent, true).map_err(|error| error.to_string())?;
    let Some(chat) = chat.as_deref().and_then(Js::parse) else { return Ok(Js::Undef) };
    let titles = ["customTitle", "title", "promptPreview"].map(|key| text(&chat.prop(key)));
    let title = titles.iter().map(|title| js_trim(title)).find(|title| !title.is_empty());
    let title = title.map(|title| {
        let line = js_trim(title.split('\n').next().unwrap_or_default());
        match line.chars().count() > RELAY_TITLE_MAX {
            true => format!("{}…", line.chars().take(RELAY_TITLE_MAX - 1).collect::<String>()),
            false => line.to_owned(),
        }
    });
    let metadata = chat.prop("metadata");
    let workspace = metadata.prop("workspaceId");
    let orchestrator = metadata.prop("orchestrator") == Js::Bool(true);
    Ok(Js::obj(vec![
        ("source", Js::str("chat")),
        ("chatId", chat.prop("id")),
        ("workspaceId", if workspace.truthy() { workspace } else { Js::Undef }),
        ("title", title.map_or(Js::Undef, Js::Str)),
        ("role", Js::str(if orchestrator { "orchestrator" } else { "thread" })),
    ]))
}

impl ThreadStarts {
    pub fn new(parts: Parts) -> Self {
        let reports = ThreadReports::new(reports::Parts {
            chats: parts.chats.clone(),
            servers: parts.servers.clone(),
            links: parts.links.clone(),
        });
        Self(Arc::new(Inner {
            parts,
            reports,
            ready: OnceLock::new(),
            asking: Mutex::default(),
            moved: Notify::new(),
            prepared: Arc::default(),
        }))
    }

    /// Takes up the threads and first messages left waiting, and keeps at it.
    pub fn start(&self, node: &Upstream) {
        let parts = &self.0.parts;
        let sandboxes = parts.sandboxes.clone();
        let mut reads = Reads::new(parts.chats.clone(), node.clone(), sandboxes);
        reads.prepared = Some(self.prepared());
        let chats = ChatReads::new(parts.chats.clone(), node.clone(), parts.transforms.clone());
        let queues = parts.queues.clone();
        let queue = Arc::new(ChatQueue { reads: chats, queues, sends: Sends::default(), delivery: None });
        self.0.reports.start(reads.clone());
        if self.0.ready.set(Ready { reads, queue }).is_err() {
            return;
        }
        let threads = self.clone();
        tokio::spawn(async move {
            loop {
                if let Err(error) = threads.advance().await {
                    eprintln!("[coc-server] looking for threads to start failed: {error}");
                }
                let _ = tokio::time::timeout(EVERY, threads.0.moved.notified()).await;
            }
        });
        let first_chats = self.clone();
        tokio::spawn(async move {
            loop {
                if let Err(error) = first_chats.queue_first_chats().await {
                    eprintln!("[coc-server] looking for first messages to queue failed: {error}");
                }
                let _ = tokio::time::timeout(EVERY, first_chats.0.prepared.notified()).await;
            }
        });
    }

    /// Told when a sandbox that may have a first message waiting is prepared.
    pub fn prepared(&self) -> Arc<Notify> {
        Arc::clone(&self.0.prepared)
    }

    /// Lists the threads and hands back what they bring.
    pub fn reports(&self) -> &ThreadReports {
        &self.0.reports
    }

    /// The calls of Node, for the threads and sandboxes its own tools make.
    pub fn register(&self, registry: &mut Registry) {
        self.0.reports.register(registry);
        let store = StoreId::Sandboxes.as_str();
        let unavailable = |message: String| ChannelError::new(ErrorCode::Internal, message);
        let starts = self.clone();
        // `{ projectId, id }` of a stored link: `{}`, or the refusal `{ status, message }`.
        registry.register(store, "ask-thread", move |body| {
            let starts = starts.clone();
            async move {
                let of = |key: &str| body[key].as_str().unwrap_or_default().to_owned();
                let refused = starts.ask_first(&of("projectId"), &of("id")).await;
                Ok(match refused.map_err(unavailable)? {
                    Some(Refused { status, message }) => {
                        json!({ "status": status, "message": message })
                    }
                    None => json!({}),
                })
            }
        });
        let starts = self.clone();
        // `{ id }` of a sandbox whose first message was stored.
        registry.register(store, "first-chat", move |body| {
            let starts = starts.clone();
            async move {
                let id = body["id"].as_str().unwrap_or_default().to_owned();
                let ready = starts.ready().map_err(unavailable)?;
                ready.reads.tell_when_prepared(id, starts.prepared());
                Ok(Value::Null)
            }
        });
    }

    fn ready(&self) -> Result<&Ready, String> {
        self.0.ready.get().ok_or_else(|| "this server is still starting".to_owned())
    }

    fn asking(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.0.asking.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn threads(&self) -> Result<Documents, String> {
        let database = self.0.parts.chats.get().ok_or("the chat database is not open yet")?;
        Documents::new(database, THREADS).map_err(|error| error.to_string())
    }

    fn place(&self, server: &str) -> Option<Place> {
        if server == LOCAL {
            return Some(Place::Here);
        }
        self.0.parts.servers.with_connection(server).map(Place::There)
    }

    /// `change` of the link as it is stored now, in one step; nothing when the
    /// thread is gone or was moved on. Node hears of it.
    async fn update(
        &self,
        project: &str,
        id: &str,
        change: impl FnOnce(&Js) -> Result<Option<Js>, String> + Send + 'static,
    ) -> Result<(), String> {
        let threads = self.threads()?;
        let (of, thread) = (project.to_owned(), id.to_owned());
        let changed = blocking(move || {
            write(&threads, || {
                let Some(link) = threads.get(&of, &thread)? else { return Ok(false) };
                let link = parse_link(&thread, &link)?;
                if link.prop("state") != Js::str("preparing") {
                    return Ok(false);
                }
                let Some(next) = change(&link)?.filter(|next| *next != link) else {
                    return Ok(false);
                };
                threads.put(&of, &thread, &next.stringify().unwrap_or_default(), now_millis())?;
                Ok(true)
            })
        });
        if changed.await? {
            self.tell(project, id).await?;
        }
        Ok(())
    }

    /// The thread `id` was changed.
    pub(super) async fn tell(&self, project: &str, id: &str) -> Result<(), String> {
        self.0.reports.changed(id, false);
        let body = json!({ "projectId": project, "id": id });
        send_event(&self.ready()?.reads.node, "sandbox-thread-changed", &body).await;
        Ok(())
    }

    async fn link(&self, project: &str, id: &str) -> Result<Js, String> {
        let (threads, of, id) = (self.threads()?, project.to_owned(), id.to_owned());
        blocking(move || {
            let link = threads.get(&of, &id).map_err(|error| error.to_string())?;
            let parsed = |link: String| Js::parse(&link).ok_or(format!("the thread {id} is not JSON"));
            link.map_or(Ok(Js::Undef), parsed)
        })
        .await
    }

    /// Asks for the sandbox of a thread just stored. A thread its server
    /// refuses is forgotten.
    pub async fn ask_first(&self, project: &str, id: &str) -> Result<Option<Refused>, String> {
        let refused = self.ask(project, id).await?;
        if refused.is_some() {
            let (threads, of, thread) = (self.threads()?, project.to_owned(), id.to_owned());
            let forgotten = move || threads.delete(&of, &thread).map_err(|error| error.to_string());
            blocking(forgotten).await?;
            self.tell(project, id).await?;
        }
        Ok(refused)
    }

    /// Asks a thread's server for its sandbox and stores the answer; answers a
    /// refusal, which the caller handles.
    async fn ask(&self, project: &str, id: &str) -> Result<Option<Refused>, String> {
        if !self.asking().insert(id.to_owned()) {
            return Ok(None);
        }
        let asking = Asking { starts: self, id };
        let link = self.link(project, id).await?;
        let place = self.place(&text(&link.prop("serverId")));
        // Forgotten, or asked for since it was stored.
        let (Some(place), true) = (place, link.prop("ask").truthy()) else { return Ok(None) };
        let label = place.label();
        let (answer, more) = match self.create(&place, &link.prop("ask")).await? {
            Reply::Made(sandbox) => ("created", ("sandbox", sandbox)),
            Reply::Silent(error) => ("silent", ("error", Js::Str(error))),
            Reply::Refused(refused) => return Ok(Some(refused)),
        };
        self.answered(project, id, label, answer, more).await?;
        drop(asking);
        // An unanswered ask waits for the next pass, so a server that fails
        // quickly is not asked in a loop.
        if answer == "created" {
            self.0.moved.notify_one();
        }
        Ok(None)
    }

    async fn answered(
        &self,
        project: &str,
        id: &str,
        label: String,
        answer: &'static str,
        more: (&'static str, Js),
    ) -> Result<(), String> {
        let change = move |link: &Js| {
            let args = Js::obj(vec![
                ("link", link.clone()),
                ("label", Js::Str(label)),
                ("answer", Js::str(answer)),
                more,
            ]);
            rule_at("threads.asked", args, &now()).map(Some)
        };
        self.update(project, id, change).await
    }

    async fn create(&self, place: &Place, ask: &Js) -> Result<Reply, String> {
        let body = ask.prop("body");
        let sandbox = match place {
            Place::Here => {
                let asked = asked(&body, Some(ask.prop("copy"))).map_err(reason)?;
                match self.ready()?.reads.make(asked).await {
                    Ok(record) => record,
                    // Asked before Node opened the sandboxes, or while it is away.
                    Err(NotMade { answer: Answer::Error(error), status: None })
                        if error.code == Code::Unavailable =>
                    {
                        return Ok(Reply::Silent(error.message));
                    }
                    // In this process, so any other error is the answer.
                    Err(NotMade { answer, status }) => {
                        let (status, message) = match status {
                            Some(status) => (status, reason(answer)),
                            None => (502, format!("{THIS_COMPUTER} did not create a sandbox: {}", reason(answer))),
                        };
                        return Ok(Reply::Refused(Refused::new(status, message)));
                    }
                }
            }
            Place::There(server) => {
                match self.ask_server(server, &body, &ask.prop("identity")).await {
                    Reply::Made(sandbox) => sandbox,
                    other => return Ok(other),
                }
            }
        };
        let whole = sandbox.prop("id").truthy() && sandbox.prop("workspaceId").truthy();
        Ok(if whole { Reply::Made(sandbox) } else { Reply::Silent("it returned no sandbox".into()) })
    }

    async fn ask_server(&self, server: &Js, body: &Js, started_for: &Js) -> Reply {
        let (label, identity) = (text(&server.prop("label")), text(&server.prop("serverIdentity")));
        if identity.is_empty() {
            // It had one when the thread was kept: a new address makes it
            // identify itself again, and only then is it known who answers.
            if started_for.truthy() {
                return Reply::Silent("it has not identified itself again yet".into());
            }
            return Reply::Refused(Refused::new(409, format!("{label} has not identified itself to this server yet. Wait until it shows online, then start the thread again.")));
        }
        // A thread asked of one server never starts on another that took its place.
        if started_for.truthy() && text(started_for) != identity {
            return Reply::Refused(Refused::new(409, format!("{label} is now a different CoC server than the one this thread was started for, so it was not started there. Start the thread again to run it on the new server.")));
        }
        let body = body.stringify().unwrap_or_default();
        let sent = self.0.parts.links.request(&identity, THREAD_START, &body, START_TIMEOUT).await;
        let answer = match sent {
            Ok(Some(answer)) => Js::parse(&answer).unwrap_or(Js::Undef),
            Ok(None) => return Reply::Refused(Refused::older(&label)),
            Err(error) if error.contains("no event channel") => {
                return Reply::Refused(Refused::older(&label))
            }
            Err(error) => return Reply::Silent(error),
        };
        let refused = answer.prop("refused");
        if refused.truthy() {
            let status = refused.prop("status").to_number() as u16;
            return Reply::Refused(Refused::new(status, text(&refused.prop("message"))));
        }
        match answer.prop("sandbox") {
            // It took the request and has no handler for it.
            Js::Undef | Js::Null => Reply::Refused(Refused::older(&label)),
            sandbox => Reply::Made(sandbox),
        }
    }

    /// `thread.start` from the server `from`: makes the sandbox and keeps its
    /// first message. An error leaves open whether it did, and is asked again.
    pub async fn receive(&self, from: &str, payload: &str) -> Result<Option<String>, String> {
        let mut body = Js::parse(payload)
            .filter(|body| matches!(body, Js::Obj(_)))
            .ok_or("malformed thread start")?;
        // A sandbox made for the sender names the sender, whatever it says.
        let mut origin = body.prop("origin");
        if origin.truthy() {
            origin.set("server", Js::str(from));
            body.set("origin", origin);
        }
        let ready = self.ready()?;
        ready.reads.store().map_err(|_| "this server is still starting")?;
        let made = ready.reads.make(asked(&body, None).map_err(reason)?);
        let answer = match made.await {
            Ok(sandbox) => Js::obj(vec![("sandbox", sandbox)]),
            Err(NotMade { answer, status: Some(status) }) => {
                let refused = vec![
                    ("status", Js::Num(f64::from(status))),
                    ("message", Js::Str(reason(answer))),
                ];
                Js::obj(vec![("refused", Js::obj(refused))])
            }
            Err(NotMade { answer, status: None }) => return Err(reason(answer)),
        };
        Ok(answer.stringify())
    }

    /// Make a sandbox of this server for an agent's tool, and keep its first
    /// chat: the sandbox's record with the chat in it.
    pub(crate) async fn make_for_agent(&self, request: Js) -> Result<Js, String> {
        let starts = self.clone();
        let made = detached(async move {
            let ready = starts.ready().map_err(|error| failed("making the sandbox", error))?;
            let made = ready.reads.make(asked(&request, None)?);
            made.await.map_err(|not_made| not_made.answer)
        });
        made.await.map_err(reason)
    }

    /// One look at every thread that is not started yet.
    async fn advance(&self) -> Result<(), String> {
        if self.0.parts.chats.get().is_none() {
            return Ok(());
        }
        let threads = self.threads()?;
        let waiting = blocking(move || {
            let mut waiting = vec![];
            for project in threads.list_workspace_ids().map_err(|error| error.to_string())? {
                let rows = threads.list_cached(&project).map_err(|error| error.to_string())?;
                for (id, link) in rows.iter() {
                    if link.contains("\"preparing\"") {
                        waiting.push((project.clone(), id.clone()));
                    }
                }
            }
            Ok(waiting)
        });
        let steps = waiting.await?.into_iter().map(|(project, id)| async move {
            if let Err(error) = self.step(&project, &id).await {
                eprintln!("[coc-server] thread {id} was not moved on: {error}");
            }
        });
        join_all(steps).await;
        Ok(())
    }

    /// What the rules say is next for a link as it was read, storing one that
    /// ends here.
    async fn next(
        &self,
        project: &str,
        link: &Js,
        host: &Js,
        read: Option<&str>,
        sandbox: &Js,
    ) -> Result<String, String> {
        let args = Js::obj(vec![
            ("link", link.clone()),
            ("host", host.clone()),
            ("read", read.map_or(Js::Undef, Js::str)),
            ("sandbox", sandbox.clone()),
        ]);
        let step = rule_at("threads.advance", args.clone(), &now())?;
        let next = text(&step.prop("do"));
        if next == "finish" {
            let change = move |link: &Js| {
                let step = rule_at("threads.advance", args.spread(vec![("link", link.clone())]), &now())?;
                Ok(Some(step.prop("link")).filter(Js::truthy))
            };
            self.update(project, &text(&link.prop("id")), change).await?;
        }
        Ok(next)
    }

    async fn step(&self, project: &str, id: &str) -> Result<(), String> {
        if self.asking().contains(id) {
            return Ok(());
        }
        let link = self.link(project, id).await?;
        if link.prop("state") != Js::str("preparing") {
            return Ok(());
        }
        let place = self.place(&text(&link.prop("serverId")));
        let host = place.as_ref().map_or(Js::Undef, Place::described);
        let next = self.next(project, &link, &host, None, &Js::Undef).await?;
        let Some(place) = place else { return Ok(()) };
        if next == "ask" {
            // On its own: a server slow to answer does not hold up the others.
            let (starts, project, id) = (self.clone(), project.to_owned(), id.to_owned());
            tokio::spawn(async move {
                if let Err(error) = starts.ask_again(&project, &id, place.label()).await {
                    eprintln!("[coc-server] could not ask again for thread {id}: {error}");
                }
            });
            return Ok(());
        }
        if next != "fetch" {
            return Ok(());
        }
        let sandbox = match self.sandbox(&place, &text(&link.prop("sandboxId"))).await {
            Ok(sandbox) => sandbox,
            Err(_) => {
                self.next(project, &link, &host, Some("failed"), &Js::Undef).await?;
                return Ok(());
            }
        };
        if self.next(project, &link, &host, Some("ok"), &sandbox).await? == "send" {
            self.send(project, &link, &sandbox).await?;
        }
        Ok(())
    }

    async fn ask_again(&self, project: &str, id: &str, label: String) -> Result<(), String> {
        let Some(refused) = self.ask(project, id).await? else { return Ok(()) };
        let error = ("error", Js::Str(refused.message));
        self.answered(project, id, label, "refused", error).await
    }

    /// The sandbox as it is now; `Undef` when it is gone.
    async fn sandbox(&self, place: &Place, id: &str) -> Result<Js, String> {
        let server = match place {
            Place::Here => return self.ready()?.reads.record(id).await.map_err(reason),
            Place::There(server) => server,
        };
        let client = PeerClient::new(&self.0.parts.links, server, READ_TIMEOUT);
        let request = GetSandboxRequest { id: id.to_owned(), ..Default::default() };
        let answer = client.map_err(|error| error.message)?.call(GET_SANDBOX, &request).await;
        match answer {
            Ok(GetSandboxResponse { sandbox: Some(sandbox), .. }) => Ok(sandbox_js(&sandbox)),
            Ok(_) => Ok(Js::Undef),
            Err(error) if error.status == Some(404) => Ok(Js::Undef),
            Err(error) => Err(error.message),
        }
    }

    /// Queues the first message of a thread in a ready sandbox of this server.
    /// While Node can't take it, the thread waits for the next pass.
    async fn send(&self, project: &str, link: &Js, sandbox: &Js) -> Result<(), String> {
        let ready = self.ready()?;
        let database = ready.reads.store().map_err(reason)?.database;
        let (of, workspace) = (link.clone(), sandbox.prop("workspaceId"));
        let made = blocking(move || Ok(first_task(&database, &of, workspace))).await?;
        let id = text(&link.prop("id"));
        let mut warning = Js::Undef;
        let queued = match made {
            Ok((task, omitted)) => {
                warning = omitted;
                ready.queue.add_task(task, Some(&format!("first-{id}"))).await
            }
            Err(error) => Err(refusal(400, error)),
        };
        let mut update = match queued {
            Ok(task) => vec![
                ("state", Js::str("started")),
                ("processId", Js::Str(format!("{QUEUE_PREFIX}{task}"))),
                ("branch", sandbox.prop("branch")),
                ("chatQueuedAt", Js::Str(iso_from_millis(now_millis()))),
            ],
            Err(Answer::Error(error)) if error.code == Code::Unavailable => {
                return Err(error.message);
            }
            Err(error) => vec![("state", Js::str("failed")), ("error", Js::Str(reason(error)))],
        };
        update.push(("sandboxStatus", Js::str("ready")));
        if warning.truthy() {
            update.push(("attachmentWarning", warning));
        }
        let change = move |link: &Js| {
            let args = Js::obj(vec![("link", link.clone()), ("update", Js::obj(update))]);
            rule_at("threads.finish", args, &now()).map(Some)
        };
        self.update(project, &id, change).await
    }

    /// Queues the first message of every sandbox made for another server that
    /// is prepared; one that never will be fails it.
    async fn queue_first_chats(&self) -> Result<(), String> {
        let Ready { reads, queue } = self.ready()?;
        if self.0.parts.chats.get().is_none() {
            return Ok(());
        }
        let chats = reads.store().map_err(reason)?.first_chats()?;
        let waiting = blocking(move || {
            let rows = chats.list_cached(RECORDS_KEY).map_err(|error| error.to_string())?;
            let waiting = rows.iter().filter(|(_, chat)| chat.contains("\"pending\""));
            let read = waiting.filter_map(|(id, chat)| Some((id.clone(), Js::parse(chat)?)));
            Ok(read.filter(|(_, chat)| chat.prop("state") == Js::str("pending")).collect::<Vec<_>>())
        });
        for (id, chat) in waiting.await? {
            if let Err(error) = reads.start_first_chat(queue, &id, chat.prop("request")).await {
                eprintln!("[coc-server] starting the first chat of sandbox {id} failed: {error}");
            }
        }
        Ok(())
    }
}

/// The task of a thread's first message in `workspace`, and what of its files
/// was left out.
fn first_task(database: &Database, link: &Js, workspace: Js) -> Result<(Js, Js), String> {
    let (pending, parent) = (link.prop("pending"), text(&link.prop("parentProcessId")));
    let images = chat_images(database, &parent, &pending.prop("imageIds"))??;
    let sent = Js::obj(vec![
        ("content", pending.prop("content")),
        ("paths", Js::Arr(items(&pending.prop("attachmentPaths")).to_vec())),
        ("maxSize", Js::Num(MAX_ATTACHMENT_BYTES as f64)),
    ]);
    let sent = rule("attachments.forward", sent)?;
    let warning = rule("attachments.warning", sent.prop("omissions"))?;
    let mut files = items(&sent.prop("attachments")).to_vec();
    files.extend(images);
    files.extend(items(&pending.prop("attachments")).to_vec());
    let files = if files.is_empty() { Js::Undef } else { Js::Arr(files) };
    let place = Js::obj(vec![("workspaceId", workspace), ("title", link.prop("title"))]);
    let asked = pending.spread(vec![("content", sent.prop("content")), ("attachments", files)]);
    let mut task = task(&place, &asked)?;
    let sender = if parent.is_empty() { Js::Undef } else { relay_sender(database, &parent)? };
    if sender.truthy() {
        let mut payload = task.prop("payload");
        let context = Js::Obj(payload.prop("context").spread_entries());
        payload.set("context", context.spread(vec![("relayFrom", sender)]));
        task.set("payload", payload);
    }
    Ok((task, warning))
}

#[cfg(test)]
mod tests {
    use super::*;
    use coc_native_core::store::schema::initialize;

    #[test]
    fn a_threads_first_message_names_the_chat_that_started_it() {
        let folder = tempfile::tempdir().unwrap();
        let database = Database::open(folder.path().join("processes.db"), false).unwrap();
        initialize(&database).unwrap();
        let add = "INSERT INTO processes (id, workspace_id, type, title, prompt_preview, full_prompt, status, start_time, metadata) \
                   VALUES ('lead', 'group', 'chat', 'Shop', '', '', 'running', '2026', '{\"workspaceId\":\"group\",\"orchestrator\":true}')";
        database.exec(add).unwrap();
        let first = |link: Value| {
            let link = Js::parse(&link.to_string()).unwrap();
            let (task, _) = first_task(&database, &link, Js::str("sandbox-s1")).unwrap();
            serde_json::from_str::<Value>(&task.to_json()).unwrap()["payload"]["context"].clone()
        };
        let context = first(json!({ "parentProcessId": "lead", "pending": { "content": "Fix it" } }));
        let lead = json!({
            "source": "chat", "chatId": "lead", "workspaceId": "group", "title": "Shop", "role": "orchestrator",
        });
        assert_eq!(context["relayFrom"], lead);
        // Only shown: the thread is not a child of that chat.
        assert_eq!(context["spawnedFromProcessId"], Value::Null);
        let own = first(json!({ "pending": { "content": "Fix it" } }));
        assert_eq!(own["relayFrom"], Value::Null);
    }
}
