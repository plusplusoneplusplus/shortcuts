//! What brings the reply to a message between projects back to the chat that
//! sent it, when this front owns it (`COC_STORE_OWNER_PROJECT_REPLIES=server`).
//! For `node` it is coc's `server/delegation/delegated-job-results.ts` and
//! `delegated-job-reviews.ts`.
//!
//! A message is a row of its workspace's job ledger (`delegated-jobs` in the
//! chat database); `coc_native_core::delegation` has the rules. Each time a task
//! ends, and when Node says that a row changed (`project_replies/changed`), every
//! open row is looked at again ([`ProjectReplies::pass`]): a message whose turn
//! is over gets its result, a result goes to the chat that asked or to its
//! server, and a reply whose turn is over is done. Each step is stored before the
//! next, and a reply has a fixed receipt, so a restart never sends it twice.
//!
//! A chat that a restart cut off may go on by itself (`metadata.restartResume`):
//! its message is over when that turn is.
//!
//! Node still writes rows too (new messages, results from other servers), so
//! every change here reads and writes the ledger in one transaction. The reply
//! goes into the chat through [`ChatDelivery`], or through Node
//! (`project-reply-deliver`) while Node sends the chats their messages. Node
//! hands a result to the channel between servers (`project-reply-send`).
//!
//! The ledger also has old rows of features that are gone; they stay as they are.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use coc_base::store_owner::StoreId;
use coc_native_core::delegation::replies::{
    cancelled_notice, delivery_state, is_message, prompt, receipt, received, settled, Received,
    Request,
};
use coc_native_core::delegation::{self, Refusal};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::processes::waiting_message::{Kind, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{get_process_json, get_workspaces_json};
use coc_native_core::store::queue::get_request_task_row;
use coc_native_core::store::queue_domain::row_to_task;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, Message};
use crate::internal::Registry;
use crate::rpc::{self, Upstream};
use crate::task_queues::TaskQueues;

const COLLECTION: &str = "delegated-jobs";
/// A workspace's rows are one record.
const LEDGER: &str = "ledger";
/// When to try again after Node did not take a reply.
const RETRY: Duration = Duration::from_secs(30);
/// How long after the start the chats that a restart cut off are planned to go
/// on, at the latest.
const RESUMES_KNOWN: Duration = Duration::from_secs(15);
const REASON_MAX: usize = 2_000;

#[derive(Clone)]
pub struct ProjectReplies {
    chats: ChatDatabase,
    queues: TaskQueues,
    /// `None` while Node sends the chats their messages.
    delivery: Option<ChatDelivery>,
    changed: Arc<Notify>,
    /// When this process started. A message from before it with no trace is lost.
    since: Since,
    /// The receipts of the replies Node took since then: Node may still be
    /// putting one into its queue when it is looked for.
    taken: Arc<Mutex<HashSet<String>>>,
}

#[derive(Clone)]
struct Since {
    iso: String,
    at: Instant,
}

/// A row that needs something done.
enum Step {
    /// Hand the result to the server that sent the message.
    Send,
    /// Put the reply, or the notice of a cancelled message, into the chat.
    Deliver { content: String, notice: bool },
}

/// What became of a reply that was to go to its chat.
#[derive(Default, Deserialize)]
struct Delivered {
    /// The chat is busy: a notice waits until it is not.
    #[serde(default)]
    deferred: bool,
    /// Why the chat can never take it.
    rejected: Option<String>,
}

impl ProjectReplies {
    pub fn new(chats: ChatDatabase, queues: TaskQueues, delivery: Option<ChatDelivery>) -> Self {
        let since = Since { iso: iso_from_millis(now_millis()), at: Instant::now() };
        Self { chats, queues, delivery, changed: Arc::default(), since, taken: Arc::default() }
    }

    /// The call Node makes.
    pub fn register(&self, registry: &mut Registry) {
        let changed = Arc::clone(&self.changed);
        registry.register(StoreId::ProjectReplies.as_str(), "changed", move |_| {
            changed.notify_one();
            async { Ok(Value::Null) }
        });
    }

    /// A row changed here: look at the ledgers again.
    pub fn changed(&self) {
        self.changed.notify_one();
    }

    /// Follow the ledgers; Node must be up.
    pub async fn start(self, node: Upstream) {
        let mut ended = self.queues.listen();
        // The last error of each workspace, to say each once.
        let mut said: HashMap<String, String> = HashMap::new();
        let resumes_known = tokio::time::sleep_until((self.since.at + RESUMES_KNOWN).into());
        tokio::pin!(resumes_known);
        loop {
            let failed = self.pass(&node, &mut said).await;
            let retry = async {
                match failed {
                    true => tokio::time::sleep(RETRY).await,
                    false => std::future::pending().await,
                }
            };
            tokio::select! {
                task = ended.recv() => if task.is_none() { return },
                () = self.changed.notified() => {}
                () = retry => {}
                () = &mut resumes_known, if !resumes_known.is_elapsed() => {}
            }
            // One pass is enough for all that ended meanwhile.
            while ended.try_recv().is_ok() {}
        }
    }

    /// Look at every open row once; whether something failed.
    async fn pass(&self, node: &Upstream, said: &mut HashMap<String, String>) -> bool {
        let ledgers = |database: &Database| {
            Documents::new(database.clone(), COLLECTION)?.list_workspace_ids()
        };
        let workspaces = match self.chats.transaction(ledgers).await {
            Ok(workspaces) => workspaces,
            Err(error) => {
                eprintln!("[coc-server] project replies: {error}");
                return true;
            }
        };
        let mut failed = false;
        for workspace in workspaces {
            // One damaged ledger must not hold up the others.
            match self.workspace(node, &workspace).await {
                Ok(()) => drop(said.remove(&workspace)),
                Err(error) => {
                    failed = true;
                    if said.get(&workspace) != Some(&error) {
                        eprintln!("[coc-server] project replies of {workspace}: {error}");
                        said.insert(workspace, error);
                    }
                }
            }
        }
        failed
    }

    async fn workspace(&self, node: &Upstream, workspace: &str) -> Result<(), String> {
        let open = self.ledger(workspace, |ledger| {
            let open = |job: &Js| {
                is_message(job) && !matches!(&*delivery_state(job), "delivered" | "failed")
            };
            Ok(ledger.jobs()?.into_iter().filter(open).collect::<Vec<_>>())
        });
        let mut failed = Ok(());
        for job in open.await? {
            let id = job.prop("id");
            // One reply that Node does not take must not hold up the others.
            if let Err(error) = self.message(node, workspace, id).await {
                failed = Err(error);
            }
        }
        failed
    }

    /// Move one message on as far as it goes now.
    async fn message(&self, node: &Upstream, workspace: &str, id: Js) -> Result<(), String> {
        let (since, job) = (self.since.clone(), id.clone());
        let next = self.ledger(workspace, move |ledger| ledger.step(&job, &since)).await?;
        let Some((job, step)) = next else { return Ok(()) };
        let name = receipt(&job);
        let taken = || self.taken.lock().unwrap_or_else(PoisonError::into_inner);
        if delivery_state(&job) == "queued" && taken().contains(&name) {
            return Ok(());
        }
        let queued = Js::obj(vec![("state", Js::str("queued")), ("receiptId", Js::str(&*name))]);
        let delivered = queued.spread(vec![("state", Js::str("delivered"))]);
        let next = match step {
            Step::Send => {
                rpc::query_and_wait(node, "project-reply-send", &json!({ "job": job.to_json() }))
                    .await
                    .map_err(|error| error.to_string())?;
                // The channel keeps it until the other server has it.
                vec![queued, delivered]
            }
            Step::Deliver { content, notice } => {
                match self.deliver(node, &job, &name, &content, notice).await? {
                    Delivered { rejected: Some(reason), .. } => {
                        let reason: String = reason.chars().take(REASON_MAX).collect();
                        vec![Js::obj(vec![
                            ("state", Js::str("failed")),
                            ("reason", Js::str(reason)),
                        ])]
                    }
                    Delivered { deferred: true, .. } => return Ok(()),
                    _ if notice => vec![queued, delivered],
                    _ => {
                        if self.delivery.is_none() {
                            taken().insert(name);
                        }
                        vec![queued]
                    }
                }
            }
        };
        let (own, since) = (self.delivery.is_some(), self.since.clone());
        self.ledger(workspace, move |ledger| {
            next.into_iter().try_for_each(|next| ledger.deliver(&id, next))?;
            // Its turn may be over from before a restart: no task ends then.
            if own {
                ledger.step(&id, &since)?;
            }
            Ok(())
        })
        .await
    }

    /// Put the reply of `job`, or the notice that it was cancelled, into the
    /// chat that asked, once per `receipt`.
    async fn deliver(
        &self,
        node: &Upstream,
        job: &Js,
        receipt: &str,
        content: &str,
        notice: bool,
    ) -> Result<Delivered, String> {
        let parent = job.prop("parent");
        let (chat, workspace) =
            (parent.prop("processId").js_string(), parent.prop("workspaceId").js_string());
        let Some(delivery) = &self.delivery else {
            let body = json!({
                "workspaceId": workspace, "chatId": chat,
                "receipt": receipt, "content": content, "notice": notice,
            });
            let answer = rpc::query_and_wait(node, "project-reply-deliver", &body).await;
            let answer = answer.map_err(|error| error.to_string())?;
            return serde_json::from_value(answer).map_err(|error| error.to_string());
        };
        let rejected = |why: String| Delivered { rejected: Some(why), ..Delivered::default() };
        let known = self.ledger(&workspace, move |ledger| ledger.chat(&parent)).await?;
        if known.is_none() {
            let what = if notice { "Notice" } else { "Review" };
            let why = format!("{what} parent is unavailable in its originating workspace");
            return Ok(rejected(why));
        }
        if notice {
            let there = delivery.post(node, &chat, receipt, content).await?;
            return Ok(Delivered { deferred: !there, ..Delivered::default() });
        }
        let note =
            Note { receipt, text: content, model: None, source: Js::Undef, kind: Kind::Reply };
        let sent = delivery.hand_over(node, &Message { chat: &chat, note, name: None }).await?;
        Ok(sent.map_or_else(rejected, |()| Delivered::default()))
    }

    /// `work` on a workspace's ledger, in one transaction.
    async fn ledger<T: Send + 'static>(
        &self,
        workspace: &str,
        work: impl FnOnce(&Ledger) -> Result<T, Error> + Send + 'static,
    ) -> Result<T, String> {
        with_ledger(&self.chats, workspace, work).await
    }
}

/// The jobs that chats of a workspace gave to others.
pub(crate) async fn jobs(chats: &ChatDatabase, workspace: &str) -> Result<Vec<Js>, String> {
    with_ledger(chats, workspace, |ledger| ledger.jobs()).await
}

/// Keep a message of `job.parent` whose reply is to come back.
pub(crate) async fn register_message(chats: &ChatDatabase, job: &Js) -> Result<(), String> {
    let workspace = job.prop("parent").prop("workspaceId").js_string();
    let now = Js::Str(iso_from_millis(now_millis()));
    let input = vec![("registration", job.clone()), ("now", now)];
    with_ledger(chats, &workspace, move |ledger| ledger.run("jobs.register", input).map(drop)).await
}

/// End a message that was never sent. Its chat was told, so nothing is
/// returned to it.
pub(crate) async fn record_failure(
    chats: &ChatDatabase,
    workspace: &str,
    id: &str,
    result: Js,
    why: &str,
) -> Result<(), String> {
    let delivery = Js::obj(vec![("state", Js::str("failed")), ("reason", Js::str(why))]);
    let input = vec![("jobId", Js::str(id)), ("result", result), ("delivery", delivery)];
    with_ledger(chats, workspace, move |ledger| ledger.run("jobs.recordResult", input).map(drop))
        .await
}

/// Record the result of job `id`. The inner error says that the result does
/// not have its shape.
pub(crate) async fn record_result(
    chats: &ChatDatabase,
    workspace: &str,
    id: &str,
    result: Js,
) -> Result<Result<(), String>, String> {
    let input = vec![("jobId", Js::str(id)), ("result", result)];
    let recorded =
        with_ledger(chats, workspace, move |ledger| match ledger.run("jobs.recordResult", input) {
            Ok(_) => Ok(Ok(())),
            Err(Error::InvalidArgument(refusal))
                if Js::parse(&refusal).is_some_and(|refusal| refusal.prop("issues").truthy()) =>
            {
                Ok(Err(refusal))
            }
            Err(error) => Err(error),
        });
    recorded.await
}

/// The workspaces that have a job ledger.
pub(crate) async fn ledgers(chats: &ChatDatabase) -> Result<Vec<String>, String> {
    let list =
        |database: &Database| Documents::new(database.clone(), COLLECTION)?.list_workspace_ids();
    chats.transaction(list).await
}

async fn with_ledger<T: Send + 'static>(
    chats: &ChatDatabase,
    workspace: &str,
    work: impl FnOnce(&Ledger) -> Result<T, Error> + Send + 'static,
) -> Result<T, String> {
    let data_dir = chats.data_dir().ok_or("the chat database is not open")?;
    let data_dir = data_dir.to_string_lossy().into_owned();
    let workspace = workspace.to_owned();
    let change = move |database: &Database| {
        let documents = Documents::new(database.clone(), COLLECTION)?;
        work(&Ledger { database, documents, workspace, data_dir })
    };
    chats.transaction(change).await
}

/// The tasks of `workspace` whose result another server still waits for.
pub(crate) fn awaited_tasks(
    database: &Database,
    data_dir: &str,
    workspace: &str,
) -> Result<HashSet<String>, String> {
    let read = || {
        let documents = Documents::new(database.clone(), COLLECTION)?;
        let (workspace, data_dir) = (workspace.to_owned(), data_dir.to_owned());
        let ledger = Ledger { database, documents, workspace, data_dir };
        let mut awaited = HashSet::new();
        for job in ledger.jobs()? {
            let (child, ended) = (job.prop("child"), job.prop("terminal").truthy());
            let (request, process) = (child.prop("requestId"), child.prop("processId"));
            if job.prop("replyTo").truthy() && !ended {
                let request = request.js_string();
                awaited.insert(format!("pending-{}-{request}", process.js_string()));
                awaited.insert(request);
            } else if job.prop("remote").truthy()
                && ended
                && ["pending", "queued"].contains(&delivery_state(&job).as_str())
            {
                awaited.insert(ledger.run("replies.receipt", vec![("job", job)])?.js_string());
            }
        }
        Ok::<_, Error>(awaited)
    };
    read().map_err(|error| error.to_string())
}

/// A workspace's rows, inside a transaction.
struct Ledger<'a> {
    database: &'a Database,
    documents: Documents,
    workspace: String,
    data_dir: String,
}

fn refused(refusal: &Refusal) -> Error {
    Error::InvalidArgument(refusal.to_js().to_json())
}

impl Ledger<'_> {
    fn run(&self, op: &str, input: Vec<(&str, Js)>) -> Result<Js, Error> {
        let saved = self.documents.get(&self.workspace, LEDGER)?;
        let op = Js::obj(vec![
            ("op", Js::str(op)),
            ("workspaceId", Js::str(&*self.workspace)),
            ("saved", saved.as_deref().and_then(Js::parse).unwrap_or(Js::Undef)),
            ("dataDir", Js::str(&*self.data_dir)),
        ])
        .spread(input);
        let answer = delegation::run(&op).map_err(|refusal| refused(&refusal))?;
        if let Some(rows) = answer.get("rows") {
            self.documents.put(&self.workspace, LEDGER, &rows.to_json(), now_millis())?;
        }
        Ok(answer)
    }

    fn jobs(&self) -> Result<Vec<Js>, Error> {
        Ok(match self.run("jobs.list", vec![])? {
            Js::Arr(jobs) => jobs,
            _ => Vec::new(),
        })
    }

    fn job(&self, id: &Js) -> Result<Option<Js>, Error> {
        Ok(self.jobs()?.into_iter().find(|job| job.prop("id") == *id))
    }

    /// Move the delivery of a job's result on; one that moved already stays.
    fn deliver(&self, id: &Js, next: Js) -> Result<(), Error> {
        let Some(job) = self.job(id)? else { return Ok(()) };
        let from = delivery_state(&job);
        if from == next.prop("state").js_string() {
            return Ok(());
        }
        let input = vec![("jobId", id.clone()), ("expected", Js::Str(from)), ("next", next)];
        self.run("jobs.delivery", input).map(drop)
    }

    fn chat(&self, of: &Js) -> Result<Option<Js>, Error> {
        let id = of.prop("processId").js_string();
        let chat = get_process_json(self.database, &id)?.as_deref().and_then(Js::parse);
        let owner = of.prop("workspaceId");
        Ok(chat.filter(|chat| chat.prop("metadata").prop("workspaceId") == owner))
    }

    fn task(&self, request: &str) -> Result<Option<Js>, Error> {
        let row = get_request_task_row(self.database, request)?;
        let task = row.as_ref().map(row_to_task).transpose()?;
        Ok(task.as_deref().and_then(Js::parse))
    }

    /// Store what is known now, and answer what Node has to do.
    fn step(&self, id: &Js, since: &Since) -> Result<Option<(Js, Step)>, Error> {
        let Some(mut job) = self.job(id)? else { return Ok(None) };
        let child = job.prop("child");
        let remote = job.prop("remote").truthy();
        if !job.prop("terminal").truthy() {
            // Another server's result comes through Node.
            if remote || child.prop("serverId").truthy() {
                return Ok(None);
            }
            let chat = self.chat(&child)?;
            let task = self.task(&child.prop("requestId").js_string())?;
            let request = Request {
                chat: chat.as_ref(),
                task: task.as_ref(),
                lost: job.prop("createdAt").js_string().as_str() < since.iso.as_str(),
                resumes_known: since.at.elapsed() >= RESUMES_KNOWN,
                server: &self.server()?,
            };
            let Some(end) = settled(&job, &request) else { return Ok(None) };
            let input =
                vec![("jobId", id.clone()), ("result", end.result), ("delivery", end.delivery)];
            self.run("jobs.recordResult", input)?;
            let Some(ended) = self.job(id)? else { return Ok(None) };
            job = ended;
        }
        let state = delivery_state(&job);
        if state == "queued" && !job.prop("replyTo").truthy() {
            let (name, parent) = (receipt(&job), job.prop("parent"));
            let chat = self.chat(&parent)?;
            match received(&name, chat.as_ref(), self.task(&name)?.as_ref()) {
                Received::Over(next) => return self.deliver(id, next).map(|()| None),
                Received::Waits => return Ok(None),
                // Nothing of it is left, so it goes again.
                Received::Missing => {}
            }
        } else if state != "pending" && state != "queued" {
            return Ok(None);
        }
        if job.prop("replyTo").truthy() {
            return Ok(Some((job, Step::Send)));
        }
        let outcome = job.prop("terminal").prop("result").prop("outcome").js_string();
        let notice = outcome == "cancelled" && !remote;
        let content = match notice {
            true => cancelled_notice(&job, &self.repo_name(&child.prop("workspaceId"))?),
            false => prompt(&job, &self.server()?),
        };
        Ok(Some((job, Step::Deliver { content, notice })))
    }

    fn server(&self) -> Result<String, Error> {
        identity::get_or_create(&self.data_dir).map_err(Error::InvalidArgument)
    }

    fn repo_name(&self, id: &Js) -> Result<String, Error> {
        let workspaces = match Js::parse(&get_workspaces_json(self.database)?) {
            Some(Js::Arr(workspaces)) => workspaces,
            _ => Vec::new(),
        };
        let own = workspaces.iter().find(|workspace| workspace.prop("id") == *id);
        let name = own.map(|workspace| workspace.prop("name")).filter(Js::truthy);
        Ok(name.unwrap_or_else(|| id.clone()).js_string())
    }
}
