//! The chat apps people talk to CoC from, when this front owns the `messaging`
//! store: it reads their messages, sends the answers and the questions of the
//! chats they started, and tells how their jobs ended. For `node` all of this
//! is coc's `server/messaging`; `front-messaging.ts` there is what Node keeps.
//!
//! The parts are WhatsApp's [`requests`](crate::whatsapp_answers::requests) and
//! [`answers`](crate::whatsapp_answers), and one [`QuestionRelay`] and one
//! [`JobNotices`] for every bridge, since the bridges share the saved notices.
//! A bridge joins those two as a transport in [`Messaging::open`]. Only
//! WhatsApp has so far: while Teams has not, its messages are not read here, so
//! the store must stay Node's on a server that uses Teams.
//!
//! Node still queues what somebody asks for (`messaging-request`), because it
//! knows a chat's settings and lets one thing at a time happen to a chat. It
//! calls here for the questions of its turns and for the jobs it starts.
//!
//! This starts in two steps, because Node's start waits for the first: Node
//! calls `restore` once it has the chats and the queue, which settles what an
//! earlier run left ([`Past`]). The rest needs Node to be up ([`Parts`]).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;
use coc_base::store_owner::StoreId;
use coc_native_core::messaging::job_notices::JobResult;
use coc_native_core::messaging::whatsapp_receipts::Receipts;
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch};

use crate::agent_catalog::AgentCatalog;
use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::text;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::job_notices::{JobChats, JobNotices, NoticeTransport, Owner};
use crate::messaging_commands::{Commands, OwnSources};
use crate::project_replies;
use crate::question_relay::{
    AskingChats, BatchKey, HeldQuestions, Origin, Outcome, QuestionRelay, QuestionTransport,
    Request,
};
use crate::rpc::{self, Upstream};
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::task_queues::{Ended, RepoQueue, TaskEvent, TaskQueues};
use crate::whatsapp_answers::requests::{ChatRequest, NotAdded, RequestQueue, WhatsAppRequests};
use crate::whatsapp_answers::{Chats, OwnChats, WhatsAppAnswers};
use crate::whatsapp_connection::{Inbound, WhatsAppConnection};

#[derive(Clone)]
pub struct Messaging(Arc<Shared>);

struct Shared {
    whatsapp: WhatsAppConnection,
    chats: ChatDatabase,
    queues: TaskQueues,
    catalog: AgentCatalog,
    answered: mpsc::UnboundedSender<()>,
    feeds: Mutex<Option<Feeds>>,
    /// Set once what an earlier run left is settled, or that failed.
    past: watch::Sender<Option<Result<Past, String>>>,
    /// Set once Node is up too.
    started: watch::Sender<Option<Parts>>,
}

/// What is saved: the requests that wait for their answer, and the jobs whose
/// end is still to be told.
#[derive(Clone)]
struct Past {
    answers: WhatsAppAnswers,
    notices: JobNotices,
}

/// What happens elsewhere, from the moment this was made.
struct Feeds {
    tasks: mpsc::UnboundedReceiver<TaskEvent>,
    ended: mpsc::UnboundedReceiver<Ended>,
    whatsapp: mpsc::UnboundedReceiver<Inbound>,
    /// Tries to send an answer that are over.
    answered: mpsc::UnboundedReceiver<()>,
}

#[derive(Clone)]
struct Parts {
    past: Past,
    node: Upstream,
    requests: WhatsAppRequests,
    questions: QuestionRelay,
    /// The questions that Node's turns wait for, by the name Node gave them.
    held: Arc<Mutex<HashMap<String, Held>>>,
}

struct Held {
    turn: Arc<HeldTurn>,
    batch: BatchKey,
}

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
const OPERATIONS: [&str; 8] = [
    "restore",
    "track",
    "queue-result",
    "reconcile",
    "origin",
    "ask",
    "question-settled",
    "turn-ended",
];

impl Messaging {
    pub fn new(
        whatsapp: WhatsAppConnection,
        chats: ChatDatabase,
        queues: TaskQueues,
        catalog: AgentCatalog,
    ) -> Self {
        let (answered, tries) = mpsc::unbounded_channel();
        let feeds = Feeds {
            tasks: queues.follow(),
            ended: queues.listen(),
            whatsapp: whatsapp.hear(),
            answered: tries,
        };
        let (past, started) = (watch::Sender::new(None), watch::Sender::new(None));
        let feeds = Mutex::new(Some(feeds));
        let shared = Shared { whatsapp, chats, queues, catalog, answered, feeds, past, started };
        Self(Arc::new(shared))
    }

    /// Settles what an earlier run left; the first call counts.
    async fn restore(&self) -> Result<(), String> {
        if self.0.past.borrow().is_none() {
            let past = self.open();
            if let Ok(past) = &past {
                log("Could not restore answers", past.answers.restore().await);
                // Before anything new is sent: a notice cut off while it was
                // sent is never sent again.
                log("Could not restore notices", past.notices.settle_past().await);
            }
            self.0.past.send_replace(Some(past));
        }
        self.past().await.map(drop)
    }

    fn open(&self) -> Result<Past, String> {
        let Shared { whatsapp, chats, queues, answered, .. } = &*self.0;
        let data_dir = self.data_dir()?;
        let own = Arc::new(OwnChats { chats: chats.clone(), queues: queues.clone() });
        let (receipts, channel) = (Receipts::open(&data_dir)?, Arc::new(whatsapp.clone()));
        let answers = WhatsAppAnswers::new(receipts, channel, own.clone(), answered.clone());
        let transports: Vec<Arc<dyn NoticeTransport>> = vec![Arc::new(answers.clone())];
        let notices = JobNotices::new(&data_dir, transports, own);
        Ok(Past { answers, notices })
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
            Err(error) => return eprintln!("[messaging] Could not start: {error}"),
        };
        self.0.started.send_replace(Some(parts.clone()));
        let Past { answers, notices } = parts.past.clone();
        tokio::spawn(answers.follow(feeds.ended));
        tokio::spawn(parts.past.clone().follow_answers(feeds.answered));
        tokio::spawn(parts.past.clone().follow_tasks(feeds.tasks));
        tokio::spawn(async move {
            log("Could not reconcile notices", notices.reconcile(None).await);
        });
        parts.follow_whatsapp(feeds.whatsapp).await;
    }

    fn connect(&self, past: Past, node: Upstream) -> Result<Parts, String> {
        let Shared { chats, queues, catalog, .. } = &*self.0;
        let (chats, queues, catalog) = (chats.clone(), queues.clone(), catalog.clone());
        let own = OwnChats { chats: chats.clone(), queues: queues.clone() };
        let asks = Arc::new(NodeChats { node: node.clone(), chats: own });
        let answers = past.answers.clone();
        let transports: Vec<Arc<dyn QuestionTransport>> = vec![Arc::new(answers.clone())];
        let questions = QuestionRelay::new(transports, asks.clone());
        let sources = OwnSources { chats, queues, catalog, node: node.clone() };
        let commands = Arc::new(Commands::new(Arc::new(sources)));
        let requests =
            WhatsAppRequests::new(&self.data_dir()?, answers, questions.clone(), commands, asks);
        Ok(Parts { past, node, requests, questions, held: Arc::default() })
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
                Inbound::Reset => self.requests.reset(),
                Inbound::Connected => {
                    let parts = self.clone();
                    tokio::spawn(async move {
                        log("Could not catch up with WhatsApp", parts.connected().await);
                    });
                }
                Inbound::Message(message, stop) => {
                    // Its place among the others is that of this call.
                    let handled = self.requests.handle(message, stop);
                    let answers = self.past.answers.clone();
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
        let Past { answers, notices } = &self.past;
        answers.restore().await?;
        answers.reconnected().await?;
        notices.reconcile(Some("whatsapp")).await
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
    node: Upstream,
    chats: OwnChats,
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
        let input = Js::obj(vec![
            ("kind", Js::str("admit")),
            ("source", Js::str("whatsapp")),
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
