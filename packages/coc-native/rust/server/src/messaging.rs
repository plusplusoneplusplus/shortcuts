//! The chat apps people talk to CoC from, when this front owns the `messaging`
//! store: it reads their messages, sends the answers and the questions of the
//! chats they started, and tells how their jobs ended. For `node` all of this
//! is coc's `server/messaging`; `front-messaging.ts` there is what Node keeps.
//!
//! Each bridge has its requests and its answers, WhatsApp in
//! [`whatsapp_answers`](crate::whatsapp_answers) and the Teams channel in
//! [`teams_answers`](crate::teams_answers). One [`QuestionRelay`] and one
//! [`JobNotices`] serve them all, since they share the saved notices.
//!
//! What somebody asks for is queued here when this process owns
//! `chat_delivery` too ([`crate::messaging_admission`]), and else by Node
//! (`messaging-request`), which then lets one thing at a time happen to a
//! chat. Node calls here for the questions of its turns and the jobs it starts.
//!
//! This starts in two steps, because Node's start waits for the first: Node
//! calls `restore` once it has the chats and the queue, which settles what an
//! earlier run left ([`Past`]). The rest needs Node to be up ([`Parts`]).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use async_trait::async_trait;
use coc_base::store_owner::StoreId;
use coc_native_core::messaging::job_notices::JobResult;
use coc_native_core::messaging::teams_receipts::TeamsReceipts;
use coc_native_core::messaging::whatsapp_receipts::Receipts;
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch};

use crate::agent_catalog::AgentCatalog;
use crate::chat_database::ChatDatabase;
use crate::chat_delivery::ChatLocks;
use crate::chat_messages::values::text;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::job_notices::{JobChats, JobNotices, NoticeTransport, Owner};
use crate::live_config::LiveConfig;
use crate::messaging_admission::Admission;
use crate::messaging_commands::{Commands, OwnSources};
use crate::project_replies;
use crate::question_relay::{
    AskingChats, BatchKey, HeldQuestions, Origin, Outcome, QuestionRelay, QuestionTransport,
    Request,
};
use crate::rpc::{self, Upstream};
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::task_queues::{Ended, RepoQueue, TaskEvent, TaskQueues};
use crate::teams_answers::requests::{self as teams_requests, TeamsRequests};
use crate::teams_answers::{Enabled, Target, TeamsAnswers};
use crate::teams_connection::graph::Message;
use crate::workspace_directory::Directory;

use crate::teams_connection::{ChannelReader, Known, NewMessage, TeamsConnection, Threads};
use crate::teams_launches::Launches;
use crate::teams_own_commands::{self as own_commands, OwnCommands, OwnCommandsStatus};
use crate::teams_reactions::{self as reactions, Reactions, ReactionsStatus};
use crate::teams_replies::Compliance;
use crate::transforms::Transforms;
use crate::whatsapp_answers::requests::{ChatRequest, NotAdded, RequestQueue, WhatsAppRequests};
use crate::whatsapp_answers::{Chats, OwnChats, WhatsAppAnswers};
use crate::whatsapp_connection::{Inbound, WhatsAppConnection};

#[derive(Clone)]
pub struct Messaging(Arc<Shared>);

/// The bridges, and the settings they follow.
pub struct Apps {
    pub whatsapp: WhatsAppConnection,
    pub teams: TeamsConnection,
    pub settings: LiveConfig,
    /// For the decisions about what may be sent.
    pub transforms: Transforms,
    /// The chats' locks Node shares, when this process owns `chat_delivery`
    /// too: requests are then queued here ([`Admission`]), else by Node.
    pub locks: Option<ChatLocks>,
}

struct Shared {
    apps: Apps,
    chats: ChatDatabase,
    queues: TaskQueues,
    catalog: AgentCatalog,
    answered: mpsc::UnboundedSender<()>,
    feeds: Mutex<Option<Feeds>>,
    /// Set once what an earlier run left is settled, or that failed.
    past: watch::Sender<Option<Result<Past, String>>>,
    /// Set once Node is up too.
    started: watch::Sender<Option<Parts>>,
    /// How reading the user's own Teams commands goes.
    own_commands: OwnCommandsStatus,
    /// How following the Robot reactions goes.
    reactions: ReactionsStatus,
    /// The other servers, when this process keeps them and the channel.
    remotes: OnceLock<Directory>,
}

/// What is saved: the requests that wait for their answer, and the jobs whose
/// end is still to be told.
#[derive(Clone)]
struct Past {
    whatsapp: WhatsAppAnswers,
    teams: TeamsAnswers,
    notices: JobNotices,
}

/// What happens elsewhere, from the moment this was made.
struct Feeds {
    tasks: mpsc::UnboundedReceiver<TaskEvent>,
    ended: [mpsc::UnboundedReceiver<Ended>; 4],
    whatsapp: mpsc::UnboundedReceiver<Inbound>,
    /// Tries to send an answer that are over.
    answered: mpsc::UnboundedReceiver<()>,
}

#[derive(Clone)]
struct Parts {
    past: Past,
    node: Upstream,
    whatsapp: WhatsAppRequests,
    teams: TeamsRequests,
    questions: QuestionRelay,
    /// The questions that Node's turns wait for, by the name Node gave them.
    held: Arc<Mutex<HashMap<String, Held>>>,
}

struct Held {
    turn: Arc<HeldTurn>,
    batch: BatchKey,
}

/// The feature switch for answers in the Teams channel.
const TEAMS_ANSWERS: &str = "teamsAiAnswerRelay";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn invalid(message: &str) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn internal(message: String) -> ChannelError {
    ChannelError::new(ErrorCode::Internal, message)
}

fn log(what: &str, done: Result<(), String>) {
    if let Err(error) = done {
        eprintln!("[messaging] {what}: {error}");
    }
}

/// The calls Node makes.
const OPERATIONS: [&str; 10] = [
    "restore",
    "track",
    "queue-result",
    "reconcile",
    "origin",
    "ask",
    "question-settled",
    "turn-ended",
    "own-commands-status",
    "reactions-status",
];

impl Messaging {
    pub fn new(apps: Apps, chats: ChatDatabase, queues: TaskQueues, catalog: AgentCatalog) -> Self {
        let (answered, tries) = mpsc::unbounded_channel();
        let feeds = Feeds {
            tasks: queues.follow(),
            ended: std::array::from_fn(|_| queues.listen()),
            whatsapp: apps.whatsapp.hear(),
            answered: tries,
        };
        let (past, started) = (watch::Sender::new(None), watch::Sender::new(None));
        let feeds = Mutex::new(Some(feeds));
        let messaging = Self(Arc::new(Shared {
            apps,
            chats,
            queues,
            catalog,
            answered,
            feeds,
            past,
            started,
            own_commands: OwnCommandsStatus::default(),
            reactions: ReactionsStatus::default(),
            remotes: OnceLock::new(),
        }));
        let channel = TeamsFeed { messaging: messaging.clone(), answers: AtomicBool::default() };
        messaging.0.apps.teams.read_by(Arc::new(channel));
        messaging
    }

    /// Lists and reads the other servers in this process (`/remotes`), set
    /// before it starts; without it Node does.
    pub fn use_remotes(&self, remotes: Directory) {
        let _ = self.0.remotes.set(remotes);
    }

    /// Settles what an earlier run left; the first call counts.
    pub(crate) async fn restore(&self) -> Result<(), String> {
        if self.0.past.borrow().is_none() {
            let past = self.open();
            if let Ok(past) = &past {
                log("Could not restore WhatsApp answers", past.whatsapp.restore().await);
                log("Could not restore Teams answers", past.teams.restore().await);
                // Before anything new is sent: a notice cut off while it was
                // sent is never sent again.
                log("Could not restore notices", past.notices.settle_past().await);
            }
            self.0.past.send_replace(Some(past));
        }
        self.past().await.map(drop)
    }

    fn open(&self) -> Result<Past, String> {
        let Shared { apps, answered, .. } = &*self.0;
        let data_dir = self.data_dir()?;
        let own = self.own_chats();
        let channel = Arc::new(apps.whatsapp.clone());
        let receipts = Receipts::open(&data_dir)?;
        let whatsapp = WhatsAppAnswers::new(receipts, channel, own.clone(), answered.clone());
        let (receipts, channel) = (TeamsReceipts::new(&data_dir), Arc::new(apps.teams.clone()));
        let teams = TeamsAnswers::new(receipts, channel, own.clone(), self.feature(TEAMS_ANSWERS));
        let transports: Vec<Arc<dyn NoticeTransport>> =
            vec![Arc::new(whatsapp.clone()), Arc::new(teams.clone())];
        let notices = JobNotices::new(&data_dir, transports, own);
        Ok(Past { whatsapp, teams, notices })
    }

    /// Whether a feature switch is on, each time it is asked.
    fn feature(&self, name: &'static str) -> Enabled {
        let settings = self.0.apps.settings.clone();
        Box::new(move || settings.feature(name))
    }

    fn data_dir(&self) -> Result<String, String> {
        let data_dir = self.0.chats.data_dir().ok_or("the chat database is not open")?;
        Ok(data_dir.to_string_lossy().into_owned())
    }

    /// Follows the chat apps and the tasks. Node must be up.
    pub async fn start(self, node: Upstream) {
        let Some(feeds) = lock(&self.0.feeds).take() else { return };
        let parts = match self.past().await.and_then(|past| self.connect(past, node)) {
            Ok(parts) => parts,
            Err(error) => {
                crate::startup_retry::say(format_args!("[messaging] Could not start: {error}"));
                return;
            }
        };
        self.0.started.send_replace(Some(parts.clone()));
        let Past { whatsapp, teams, notices } = parts.past.clone();
        let [of_whatsapp, of_teams, of_commands, of_reactions] = feeds.ended;
        tokio::spawn(whatsapp.follow(of_whatsapp));
        tokio::spawn(teams.follow(of_teams));
        tokio::spawn(self.own_commands(parts.node.clone()).run(of_commands));
        tokio::spawn(self.reactions(parts.node.clone()).run(of_reactions));
        tokio::spawn(parts.past.clone().follow_answers(feeds.answered));
        tokio::spawn(parts.past.clone().follow_tasks(feeds.tasks));
        tokio::spawn(async move {
            log("Could not reconcile notices", notices.reconcile(None).await);
        });
        parts.follow_whatsapp(feeds.whatsapp).await;
    }

    fn connect(&self, past: Past, node: Upstream) -> Result<Parts, String> {
        let Shared { apps, chats, queues, catalog, .. } = &*self.0;
        let (chats, queues, catalog) = (chats.clone(), queues.clone(), catalog.clone());
        let asks = |source| {
            let chats = OwnChats { chats: chats.clone(), queues: queues.clone() };
            let admission = admission(apps, &chats, &node);
            Arc::new(NodeChats { source, node: node.clone(), chats, admission })
        };
        let (of_whatsapp, of_teams) = (asks("whatsapp"), asks("teams"));
        let transports: Vec<Arc<dyn QuestionTransport>> =
            vec![Arc::new(past.whatsapp.clone()), Arc::new(past.teams.clone())];
        let questions = QuestionRelay::new(transports, of_whatsapp.clone());
        let remotes = self.0.remotes.get().cloned();
        let sources = OwnSources { chats, queues, catalog, node: node.clone(), remotes };
        let commands = Arc::new(Commands::new(Arc::new(sources)));
        let data_dir = self.data_dir()?;
        let whatsapp = WhatsAppRequests::new(
            &data_dir,
            past.whatsapp.clone(),
            questions.clone(),
            commands.clone(),
            of_whatsapp,
        );
        let teams = TeamsRequests::new(teams_requests::Parts {
            data_dir,
            answers: past.teams.clone(),
            questions: questions.clone(),
            commands,
            queue: of_teams,
            connection: Arc::new(apps.teams.clone()),
            bindings: apps.teams.bindings()?,
            reacts: self.feature("teamsMessageReaction"),
        });
        Ok(Parts { past, node, whatsapp, teams, questions, held: Arc::default() })
    }

    fn own_commands(&self, node: Upstream) -> OwnCommands {
        OwnCommands::new(own_commands::Parts {
            teams: self.0.apps.teams.clone(),
            chats: self.own_chats(),
            launches: self.launches(&node),
            compliance: self.compliance(node),
            status: self.0.own_commands.clone(),
        })
    }

    fn reactions(&self, node: Upstream) -> Reactions {
        Reactions::new(reactions::Parts {
            teams: self.0.apps.teams.clone(),
            chats: self.own_chats(),
            launches: self.launches(&node),
            compliance: self.compliance(node),
            status: self.0.reactions.clone(),
        })
    }

    fn own_chats(&self) -> Arc<OwnChats> {
        Arc::new(OwnChats { chats: self.0.chats.clone(), queues: self.0.queues.clone() })
    }

    /// `None` while Node queues what starts in the user's own Teams chats.
    fn launches(&self, node: &Upstream) -> Option<Launches> {
        let chats = self.own_chats();
        let admission = admission(&self.0.apps, &chats, node)?;
        Some(Launches { chats, admission })
    }

    fn compliance(&self, node: Upstream) -> Compliance {
        let Apps { settings, transforms, .. } = &self.0.apps;
        Compliance { settings: settings.clone(), transforms: transforms.clone(), node }
    }

    /// How many questions wait for a reply in a chat app.
    pub fn questions_waiting(&self) -> usize {
        self.0.started.borrow().as_ref().map_or(0, |parts| parts.questions.waiting())
    }

    pub fn register(&self, registry: &mut Registry) {
        for op in OPERATIONS {
            let messaging = self.clone();
            registry.register(StoreId::Messaging.as_str(), op, move |body| {
                let messaging = messaging.clone();
                async move {
                    // JSON text, because it may hold half a surrogate pair.
                    let input = body["input"].as_str().and_then(Js::parse);
                    let input = input.ok_or_else(|| invalid("input is required"))?;
                    messaging.call(op, &input).await
                }
            });
        }
    }

    /// The chat app that the turn `request` of `chat` came from, if any.
    pub(crate) fn origin(&self, chat: &str, request: &str) -> Option<Js> {
        let of = Request { chat_id: chat.into(), request_id: request.into(), origin: None };
        let started = self.0.started.borrow();
        Some(started.as_ref()?.questions.origin(&of)?.to_js())
    }

    /// Tell the chat app that a job came from when its chat is done
    /// (`{ processId, workspaceId, origin }`).
    pub(crate) async fn track(&self, job: &Js) -> Result<(), String> {
        let past = self.0.past.borrow().clone().ok_or("messaging has not started")?;
        past?.call("track", job).await.map_err(|error| error.message)
    }

    pub fn own_commands_status(&self) -> Value {
        self.0.own_commands.shown()
    }

    pub(crate) fn reactions_status(&self) -> Value {
        self.0.reactions.shown()
    }

    /// Ask the questions of a turn of this process in the chat app it came
    /// from too, if any. They wait in their chat.
    pub(crate) async fn ask(&self, request: Request, questions: Vec<Js>) -> Result<(), String> {
        self.parts().await?.questions.ask(request, questions, None);
        Ok(())
    }

    /// Whether a chat app started `request`. It does not wait for messaging to
    /// start: before that, none did.
    pub(crate) fn started(&self, request: &Request) -> bool {
        let started = self.0.started.borrow();
        started.as_ref().is_some_and(|parts| parts.questions.origin(request).is_some())
    }

    async fn past(&self) -> Result<Past, String> {
        let mut past = self.0.past.subscribe();
        let past = past.wait_for(Option::is_some).await.map_err(|error| error.to_string())?;
        past.clone().unwrap_or_else(|| Err("messaging was not restored".into()))
    }

    async fn parts(&self) -> Result<Parts, String> {
        // Its failure is why the rest never starts.
        self.past().await?;
        let mut started = self.0.started.subscribe();
        let parts = started.wait_for(Option::is_some).await.map_err(|error| error.to_string())?;
        parts.clone().ok_or_else(|| "messaging did not start".into())
    }

    async fn call(&self, op: &str, input: &Js) -> Result<Value, ChannelError> {
        match op {
            "own-commands-status" => return Ok(self.own_commands_status()),
            "reactions-status" => return Ok(self.reactions_status()),
            "restore" => self.restore().await.map_err(internal)?,
            "track" | "queue-result" | "reconcile" => {
                self.past().await.map_err(internal)?.call(op, input).await?;
            }
            _ => return Ok(self.parts().await.map_err(internal)?.call(op, input)),
        }
        Ok(Value::Null)
    }
}

/// The chat a call is about.
fn owner(input: &Js) -> Owner {
    Owner {
        workspace_id: text(input, "workspaceId").into(),
        chat_id: text(input, "processId").into(),
    }
}

fn optional(input: &Js, key: &str) -> Option<String> {
    Some(text(input, key).to_owned()).filter(|text| !text.is_empty())
}

/// The turn that asks, as Node's `QuestionRelayLocation` has it.
fn request(input: &Js) -> Request {
    Request {
        chat_id: text(input, "processId").into(),
        request_id: text(input, "requestId").into(),
        origin: Origin::from_js(&input.prop("origin")),
    }
}

impl Past {
    async fn call(&self, op: &str, input: &Js) -> Result<(), ChannelError> {
        match op {
            "track" => {
                let origin = Origin::from_js(&input.prop("origin"));
                let origin = origin.ok_or_else(|| invalid("origin is required"))?;
                let task = optional(input, "taskId");
                self.notices
                    .track_running(&owner(input), &origin, task.as_deref())
                    .await
                    .map_err(internal)?;
            }
            "queue-result" => {
                let field = |key: &str| text(input, key).to_owned();
                let result = JobResult {
                    workspace_id: field("workspaceId"),
                    chat_id: field("processId"),
                    origin: input.prop("origin"),
                    receipt_id: field("receiptId"),
                    repo: field("repo"),
                    title: field("title"),
                    body: field("body"),
                    status: field("status"),
                };
                self.notices.queue_result(&result).map_err(internal)?;
            }
            _ => self.notices.reconcile(None).await.map_err(internal)?,
        }
        Ok(())
    }

    /// A notice may wait for the answer it follows.
    async fn follow_answers(self, mut settled: mpsc::UnboundedReceiver<()>) {
        while settled.recv().await.is_some() {
            while settled.try_recv().is_ok() {}
            log("Could not reconcile notices", self.notices.reconcile(Some("whatsapp")).await);
        }
    }

    async fn follow_tasks(self, mut tasks: mpsc::UnboundedReceiver<TaskEvent>) {
        while let Some(event) = tasks.recv().await {
            let done = match &event {
                TaskEvent::Added(task) => self.notices.added(task).await,
                TaskEvent::Started(task) => self.notices.started(task).await,
                TaskEvent::Ended(task) => self.notices.ended(task),
            };
            log("Could not follow a job", done);
        }
    }
}

impl Parts {
    fn call(&self, op: &str, input: &Js) -> Value {
        match op {
            "origin" => {
                let origin = self.questions.origin(&request(input));
                return origin.map_or(Value::Null, |origin| json!(origin.to_js().to_json()));
            }
            "ask" => return self.ask(input).into(),
            "question-settled" => {
                if let Some(held) = lock(&self.held).get(text(input, "held")) {
                    held.turn.end(text(input, "questionId"));
                }
            }
            _ => {
                let held = lock(&self.held).remove(text(input, "held"));
                if let Some(Held { turn, batch }) = held {
                    self.questions.turn_ended(batch);
                    turn.end_all();
                }
            }
        }
        Value::Null
    }

    /// Whether a bridge started the turn and asks its questions.
    fn ask(&self, input: &Js) -> bool {
        let questions = match input.prop("questions") {
            Js::Arr(questions) => questions,
            _ => Vec::new(),
        };
        let Some(name) = optional(input, "held") else {
            return self.questions.ask(request(input), questions, None).is_some();
        };
        let ids = questions.iter().map(|question| text(question, "questionId").to_owned());
        let turn = Arc::new(HeldTurn {
            name: name.clone(),
            node: self.node.clone(),
            pending: Mutex::new(ids.collect()),
            changed: watch::Sender::new(()),
        });
        let batch = self.questions.ask(request(input), questions, Some(turn.clone()));
        if let Some(batch) = batch {
            lock(&self.held).insert(name, Held { turn, batch });
        }
        batch.is_some()
    }

    async fn follow_whatsapp(self, mut inbound: mpsc::UnboundedReceiver<Inbound>) {
        while let Some(event) = inbound.recv().await {
            match event {
                Inbound::Reset => self.whatsapp.reset(),
                Inbound::Connected => {
                    let parts = self.clone();
                    tokio::spawn(async move {
                        log("Could not catch up with WhatsApp", parts.connected().await);
                    });
                }
                Inbound::Message(message, stop) => {
                    // Its place among the others is that of this call.
                    let handled = self.whatsapp.handle(message, stop);
                    let answers = self.past.whatsapp.clone();
                    tokio::spawn(async move {
                        let done = match answers.restore().await {
                            Ok(()) => handled.await,
                            failed => failed,
                        };
                        log("Could not handle a WhatsApp message", done);
                    });
                }
            }
        }
    }

    async fn connected(&self) -> Result<(), String> {
        let Past { whatsapp, notices, .. } = &self.past;
        whatsapp.restore().await?;
        whatsapp.reconnected().await?;
        notices.reconcile(Some("whatsapp")).await
    }
}

/// The Teams channel's messages.
struct TeamsFeed {
    messaging: Messaging,
    /// Whether answers could go to the channel when it was last read.
    answers: AtomicBool,
}

impl TeamsFeed {
    /// Sends what waited for the channel, or for answers to be turned on.
    fn catch_up(&self) {
        let messaging = self.messaging.clone();
        tokio::spawn(async move {
            let done = async {
                let Past { teams, notices, .. } = messaging.past().await?;
                teams.restore().await?;
                teams.reconnected().await?;
                notices.reconcile(Some("teams")).await
            };
            log("Could not catch up with Teams", done.await);
        });
    }

    fn answers(&self) -> bool {
        self.messaging.0.apps.settings.feature(TEAMS_ANSWERS)
    }
}

#[async_trait]
impl ChannelReader for TeamsFeed {
    async fn threads(
        &self,
        Target { team, channel }: &Target,
        found: &[Message],
    ) -> Result<Threads, String> {
        let past = self.messaging.past().await?;
        let read_replies = self.answers();
        if !self.answers.swap(read_replies, Ordering::Relaxed) && read_replies {
            self.catch_up();
        }
        let observe = self.messaging.0.apps.settings.feature("teamsBridgeObservability");
        let mut roots = Vec::new();
        if read_replies {
            let mut receipts = past.teams.receipts();
            for post in found {
                receipts.found_root(team, channel, &post.message_id)?;
            }
            roots = receipts.thread_roots(team, channel);
        }
        Ok(Threads { read_replies, observe, roots })
    }

    fn known(&self, Target { team, channel }: &Target, messages: &[Message]) -> Vec<Option<Known>> {
        let past = self.messaging.0.past.borrow();
        let Some(Ok(past)) = past.as_ref().filter(|_| self.answers()) else {
            return vec![None; messages.len()];
        };
        let receipts = past.teams.receipts();
        let known = |message: &Message| {
            let id = &*message.message_id;
            let thread = message.reply_to_message_id.as_ref().map(|root| [&**team, channel, root]);
            if thread.is_some_and(|thread| receipts.is_own_reply(thread, id, &message.text)) {
                return Some(Known::Own);
            }
            let seen = receipts.has_message([team, channel, id], false)
                || thread
                    .zip(message.at())
                    .is_some_and(|(thread, at)| receipts.has_seen(thread, id, at as f64));
            seen.then_some(Known::Seen)
        };
        messages.iter().map(known).collect()
    }

    async fn received(
        &self,
        Target { team, channel }: &Target,
        NewMessage { message, images }: NewMessage,
    ) -> Result<(), String> {
        let parts = self.messaging.parts().await?;
        let at = message.at().map(|at| at as f64);
        let message = teams_requests::Message {
            channel: message.channel_id,
            id: message.message_id,
            thread: message.reply_to_message_id,
            text: message.text,
            sender_id: message.sender_aad_id,
            sender_name: message.sender_name,
            by_bot: message.bot_authored,
            at,
            is_replay: message.initialization_replay,
            is_selection_replay: message.historical_selection_replay,
            images,
        };
        parts.teams.handle(&message).await?;
        if let Some((root, at)) = message.thread.as_ref().zip(at).filter(|_| self.answers()) {
            let mut receipts = parts.past.teams.receipts();
            if receipts.has_message([team, channel, &message.id], false) {
                receipts.record_seen([team, channel, root], &message.id, at)?;
            }
        }
        Ok(())
    }

    fn ended(&self) {
        self.answers.store(false, Ordering::Relaxed);
        if let Some(parts) = &*self.messaging.0.started.borrow() {
            parts.teams.reset();
        }
    }
}

/// The questions one turn of Node waits for. Node tells when somebody answered
/// one elsewhere, and hears the answers given here.
struct HeldTurn {
    name: String,
    node: Upstream,
    pending: Mutex<HashSet<String>>,
    changed: watch::Sender<()>,
}

impl HeldTurn {
    /// Whether the question still waited.
    fn end(&self, question_id: &str) -> bool {
        let waited = lock(&self.pending).remove(question_id);
        self.changed.send_replace(());
        waited
    }

    fn end_all(&self) {
        lock(&self.pending).clear();
        self.changed.send_replace(());
    }
}

#[async_trait]
impl HeldQuestions for HeldTurn {
    fn is_pending(&self, question_id: &str) -> bool {
        lock(&self.pending).contains(question_id)
    }

    fn settle(&self, question_id: &str, outcome: Outcome) -> bool {
        if !self.end(question_id) {
            return false;
        }
        let input = Js::obj(vec![
            ("held", Js::str(&self.name)),
            ("questionId", Js::str(question_id)),
            ("outcome", outcome.to_js()),
        ]);
        let node = self.node.clone();
        tokio::spawn(async move {
            let body = json!({ "input": input.to_json() });
            if let Err(error) = rpc::query_and_wait(&node, "messaging-held-answer", &body).await {
                eprintln!("[ask-user-relay] Node did not take an answer: {error}");
            }
        });
        true
    }

    async fn settled(&self, question_id: &str) {
        let mut changed = self.changed.subscribe();
        while self.is_pending(question_id) && changed.changed().await.is_ok() {}
    }
}

/// Node's side of the chats: it queues requests and hands in answers.
struct NodeChats {
    /// The bridge whose requests these are.
    source: &'static str,
    node: Upstream,
    chats: OwnChats,
    /// Queues requests here in place of Node.
    admission: Option<Admission>,
}

fn admission(apps: &Apps, chats: &OwnChats, node: &Upstream) -> Option<Admission> {
    apps.locks.clone().map(|locks| Admission {
        chats: chats.chats.clone(),
        queues: chats.queues.clone(),
        locks,
        settings: apps.settings.clone(),
        node: node.clone(),
    })
}

impl NodeChats {
    async fn ask(&self, name: &str, input: Js) -> Result<Value, String> {
        let body = json!({ "input": input.to_json() });
        rpc::query_and_wait(&self.node, name, &body).await.map_err(|error| error.to_string())
    }
}

#[async_trait]
impl RequestQueue for NodeChats {
    async fn controls_chats(&self) -> Result<bool, String> {
        let controls = self.ask("messaging-controls-chats", Js::obj(vec![])).await?;
        controls.as_bool().ok_or_else(|| "Node did not say who controls chats".into())
    }

    async fn project_chat(&self, workspace_id: &str) -> Result<Option<String>, String> {
        let input = Js::obj(vec![("workspaceId", Js::str(workspace_id))]);
        let chat = self.ask("messaging-project-chat", input).await?;
        Ok(chat.as_str().map(str::to_owned))
    }

    async fn add(&self, request: &ChatRequest) -> Result<(), NotAdded> {
        if let Some(admission) = &self.admission {
            return admission.admit(self.source, request).await;
        }
        let input = Js::obj(vec![
            ("kind", Js::str("admit")),
            ("source", Js::str(self.source)),
            ("taskId", Js::str(&request.id)),
            ("workspaceId", Js::str(&request.workspace_id)),
            ("processId", Js::str(&request.chat_id)),
            ("followUp", Js::Bool(request.follow_up)),
            ("text", Js::str(&request.text)),
            ("mode", request.mode.as_ref().map_or(Js::Null, Js::str)),
            ("images", Js::obj(request.images.clone())),
        ]);
        let answer = self.ask("messaging-request", input).await.map_err(|error| {
            eprintln!("[messaging] Nobody knows whether a request was queued: {error}");
            NotAdded::Unknown
        })?;
        match answer["outcome"].as_str() {
            Some("admitted") => Ok(()),
            Some("refused") => {
                Err(NotAdded::Refused(answer["error"].as_str().unwrap_or_default().to_owned()))
            }
            _ => Err(NotAdded::Unknown),
        }
    }
}

#[async_trait]
impl AskingChats for NodeChats {
    async fn open_questions(&self, chat_id: &str) -> Result<Vec<String>, String> {
        let chat = self.chats.chat(chat_id).await?.unwrap_or_default();
        Ok(match chat.prop("pendingAskUser") {
            Js::Arr(open) => open.iter().map(|q| text(q, "questionId").to_owned()).collect(),
            _ => Vec::new(),
        })
    }

    async fn submit(
        &self,
        chat_id: &str,
        batch_id: &str,
        answers: Vec<Js>,
    ) -> Result<bool, String> {
        let input = Js::obj(vec![
            ("processId", Js::str(chat_id)),
            ("batchId", Js::str(batch_id)),
            ("answers", Js::Arr(answers)),
        ]);
        Ok(self.ask("messaging-answers", input).await? == true)
    }
}

#[async_trait]
impl JobChats for OwnChats {
    fn is_busy(&self, chat_id: &str) -> bool {
        let is_its = |task: &Js| match task.prop("processId") {
            Js::Undef | Js::Null => chat_id.strip_prefix(QUEUE_PREFIX) == Some(text(task, "id")),
            own => own == Js::str(chat_id),
        };
        let is_busy =
            |queue: RepoQueue| queue.tasks.items().chain(queue.tasks.running()).any(is_its);
        self.queues.read(None, is_busy).contains(&true)
    }

    async fn delegations(&self, workspace_id: &str) -> Result<Vec<Js>, String> {
        project_replies::jobs(&self.chats, workspace_id).await
    }
}
