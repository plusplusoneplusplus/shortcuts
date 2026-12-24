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
//! calls here for the questions of its turns and for the jobs it starts; those
//! calls wait until what an earlier run left is settled.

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
    feeds: Mutex<Option<Feeds>>,
    /// Set once what an earlier run left is settled, or it could not start.
    started: watch::Sender<Option<Result<Parts, String>>>,
}

/// What happens elsewhere, from the moment this was made.
struct Feeds {
    tasks: mpsc::UnboundedReceiver<TaskEvent>,
    ended: mpsc::UnboundedReceiver<Ended>,
    whatsapp: mpsc::UnboundedReceiver<Inbound>,
}

#[derive(Clone)]
struct Parts {
    node: Upstream,
    answers: WhatsAppAnswers,
    requests: WhatsAppRequests,
    questions: QuestionRelay,
    notices: JobNotices,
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
const OPERATIONS: [&str; 7] =
    ["track", "queue-result", "reconcile", "origin", "ask", "question-settled", "turn-ended"];

impl Messaging {
    pub fn new(
        whatsapp: WhatsAppConnection,
        chats: ChatDatabase,
        queues: TaskQueues,
        catalog: AgentCatalog,
    ) -> Self {
        let feeds =
            Feeds { tasks: queues.follow(), ended: queues.listen(), whatsapp: whatsapp.hear() };
        let (feeds, started) = (Mutex::new(Some(feeds)), watch::Sender::new(None));
        Self(Arc::new(Shared { whatsapp, chats, queues, catalog, feeds, started }))
    }

    /// Settles what an earlier run left, then follows the chat apps and the
    /// tasks. Node must be up.
    pub async fn start(self, node: Upstream) {
        let Some(feeds) = lock(&self.0.feeds).take() else { return };
        let (settled, answers_settled) = mpsc::unbounded_channel();
        let parts = match self.open(node, settled) {
            Ok(parts) => parts,
            Err(error) => {
                eprintln!("[messaging] Could not start: {error}");
                self.0.started.send_replace(Some(Err(error)));
                return;
            }
        };
        log("Could not restore answers", parts.answers.restore().await);
        // Before anything new is sent: a notice cut off while it was sent is
        // never sent again.
        log("Could not restore notices", parts.notices.restore().await);
        self.0.started.send_replace(Some(Ok(parts.clone())));
        tokio::spawn(parts.answers.clone().follow(feeds.ended));
        tokio::spawn(parts.clone().follow_answers(answers_settled));
        tokio::spawn(parts.clone().follow_tasks(feeds.tasks));
        parts.follow_whatsapp(feeds.whatsapp).await;
    }

    fn open(&self, node: Upstream, settled: mpsc::UnboundedSender<()>) -> Result<Parts, String> {
        let Shared { whatsapp, chats, queues, catalog, .. } = &*self.0;
        let (chats, queues) = (chats.clone(), queues.clone());
        let data_dir = chats.data_dir().ok_or("the chat database is not open")?;
        let data_dir = data_dir.to_string_lossy().into_owned();
        let own = Arc::new(OwnChats { chats: chats.clone(), queues: queues.clone() });
        let asks = Arc::new(NodeChats { node: node.clone(), chats: own.clone() });
        let receipts = Receipts::open(&data_dir)?;
        let channel = Arc::new(whatsapp.clone());
        let answers = WhatsAppAnswers::new(receipts, channel, own.clone(), settled);
        let transports: Vec<Arc<dyn QuestionTransport>> = vec![Arc::new(answers.clone())];
        let questions = QuestionRelay::new(transports, asks.clone());
        let transports: Vec<Arc<dyn NoticeTransport>> = vec![Arc::new(answers.clone())];
        let notices = JobNotices::new(&data_dir, transports, own);
        let catalog = catalog.clone();
        let sources = OwnSources { chats, queues, catalog, node: node.clone() };
        let commands = Arc::new(Commands::new(Arc::new(sources)));
        let requests =
            WhatsAppRequests::new(&data_dir, answers.clone(), questions.clone(), commands, asks);
        Ok(Parts { node, answers, requests, questions, notices, held: Arc::default() })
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
                    let parts = messaging.parts().await.map_err(internal)?;
                    parts.call(op, &input).await
                }
            });
        }
    }

    async fn parts(&self) -> Result<Parts, String> {
        let mut started = self.0.started.subscribe();
        let ready = started.wait_for(Option::is_some).await.map_err(|error| error.to_string())?;
        ready.clone().unwrap_or_else(|| Err("messaging did not start".into()))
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

impl Parts {
    async fn call(&self, op: &str, input: &Js) -> Result<Value, ChannelError> {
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
            "reconcile" => self.notices.reconcile(None).await.map_err(internal)?,
            "origin" => {
                let origin = self.questions.origin(&request(input));
                return Ok(origin.map_or(Value::Null, |origin| json!(origin.to_js().to_json())));
            }
            "ask" => return Ok(self.ask(input).into()),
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
        Ok(Value::Null)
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
                    let answers = self.answers.clone();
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
        self.answers.restore().await?;
        self.answers.reconnected().await?;
        self.notices.reconcile(Some("whatsapp")).await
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
    chats: Arc<OwnChats>,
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
            Some("refused") => Err(NotAdded::Refused),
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
