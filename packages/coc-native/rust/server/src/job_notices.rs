//! Tells a chat app how the jobs it started ended: the Rust side of coc's
//! `server/messaging/job-notices.ts`. Each bridge posts through a
//! [`NoticeTransport`]; the [`JobLedger`] has what is still to be told.
//!
//! An end is saved before it is told, so a bridge that is not connected, or a
//! restart, only delays it. A notice whose fate is unknown is never sent
//! again.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;
use coc_native_core::messaging::job_notices::{Job, JobKey, JobLedger, JobResult, NewJob, Pending};
use coc_native_core::messaging::notices::{
    auto_compaction_detail, notice_line, AutoCompaction, Operation,
};
use coc_native_core::messaging::request_answer::{is_terminal, request_failure, FAILED};
use coc_native_core::processes::auto_compact::read_auto_compact;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;

use crate::chat_messages::values::text;
use crate::question_relay::{Origin, Place};
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::task_queues::Ended;
use crate::whatsapp_answers::Chats;

/// The chat a notice is about; a reply to the notice continues it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Owner {
    pub workspace_id: String,
    pub chat_id: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Notice {
    pub owner: Owner,
    pub repo: String,
    pub title: String,
    pub operation: Operation,
    /// `completed`, `failed`, `cancelled`, or `running` for a compaction that
    /// started.
    pub status: String,
    /// The answer of a job's parent, which the notice hands on.
    pub body: Option<String>,
    /// A fixed text, never a raw error.
    pub detail: Option<String>,
    /// The thread it belongs to; without one it starts its own.
    pub thread_id: Option<String>,
    /// The request whose answer it follows, which must still allow it
    /// ([`NoticeTransport::compaction_authority`]) before each part.
    pub follows: Option<String>,
}

impl Notice {
    /// `<repo> · <title> · ✅`. The bridge escapes it.
    pub fn line(&self) -> String {
        notice_line(&self.repo, &self.title, self.operation, &self.status)
    }
}

/// Whether the notice of an automatic compaction may be posted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Authority {
    Ready,
    /// Not before the answer it follows.
    Wait,
    /// Its request no longer belongs to the chat.
    Suppress,
}

#[async_trait]
pub trait NoticeTransport: Send + Sync {
    fn platform(&self) -> &'static str;

    /// Whether a notice can be posted to this chat now.
    fn connected(&self, chat_key: &str) -> bool;

    /// Posts a notice and answers the id of its message: `None` if surely
    /// nothing was sent, an error if nobody knows.
    async fn post(&self, chat_key: &str, notice: &Notice) -> Result<Option<String>, String>;

    /// Where the request came from whose answer, numbered `turn_index`, made
    /// `chat` compact itself. A bridge without such notices has none.
    fn compaction_place(&self, _chat: &Js, _turn_index: f64) -> Option<Place> {
        None
    }

    fn compaction_authority(&self, _place: &Place, _owner: &Owner) -> Authority {
        Authority::Suppress
    }
}

/// The chats and tasks the notices are about.
#[async_trait]
pub trait JobChats: Chats {
    /// Whether a task of this chat waits or runs.
    fn is_busy(&self, chat_id: &str) -> bool;

    /// The jobs that chats of a workspace gave to others.
    async fn delegations(&self, workspace_id: &str) -> Result<Vec<Js>, String>;
}

/// What a job's own notice does about the answer of its parent.
enum Policy {
    Send,
    Wait,
    Suppress,
}

#[derive(Clone)]
pub struct JobNotices(Arc<Shared>);

struct Shared {
    ledger: Mutex<JobLedger>,
    transports: Vec<Arc<dyn NoticeTransport>>,
    chats: Arc<dyn JobChats>,
    /// Held while a job's notices are posted, one after the other.
    posting: Mutex<HashMap<JobKey, Arc<tokio::sync::Mutex<()>>>>,
}

fn place(origin: &Js) -> Place {
    let thread = text(origin, "threadId");
    Place {
        chat_key: text(origin, "chatKey").into(),
        thread_id: (!thread.is_empty()).then(|| thread.to_owned()),
    }
}

/// Whether two saved origins name the same thread.
fn same_place(one: &Js, other: &Js) -> bool {
    text(one, "connector") == text(other, "connector") && place(one) == place(other)
}

fn number(value: &Js) -> Option<f64> {
    match value {
        Js::Num(number) => Some(*number),
        _ => None,
    }
}

fn string(value: &Js, key: &str) -> Option<String> {
    match value.get(key) {
        Some(Js::Str(text)) => Some(text.clone()),
        _ => None,
    }
}

/// A chat's state of compacting itself.
fn auto_compact(chat: &Js) -> Option<Js> {
    let metadata = Json::parse(&chat.prop("metadata").stringify()?)?;
    read_auto_compact(Some(&metadata))?;
    Some(chat.prop("metadata").prop("autoCompact"))
}

/// A task that compacts a chat by itself, not on request.
fn compacts_itself(task: &Js) -> bool {
    let payload = task.prop("payload");
    text(&payload, "kind") == "compact" && text(&payload, "trigger") == "auto"
}

fn chat_of(task: &Js) -> String {
    string(task, "processId")
        .or_else(|| string(&task.prop("payload"), "processId"))
        .unwrap_or_default()
}

impl JobNotices {
    pub fn new(
        data_dir: &str,
        transports: Vec<Arc<dyn NoticeTransport>>,
        chats: Arc<dyn JobChats>,
    ) -> Self {
        let ledger = Mutex::new(JobLedger::new(data_dir));
        Self(Arc::new(Shared { ledger, transports, chats, posting: Mutex::default() }))
    }

    fn ledger(&self) -> MutexGuard<'_, JobLedger> {
        self.0.ledger.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn transport(&self, platform: &str) -> Option<&Arc<dyn NoticeTransport>> {
        self.0.transports.iter().find(|transport| transport.platform() == platform)
    }

    async fn chat(&self, owner: &Owner) -> Result<Option<Js>, String> {
        let chat = self.0.chats.chat(&owner.chat_id).await?;
        Ok(chat.filter(|chat| text(&chat.prop("metadata"), "workspaceId") == owner.workspace_id))
    }

    async fn workspace_ids(&self) -> Result<Vec<String>, String> {
        let workspaces = self.0.chats.workspaces().await?;
        Ok(workspaces.iter().map(|workspace| text(workspace, "id").to_owned()).collect())
    }

    /// Tells `origin` of each turn of a job that ends from now on, or only of
    /// the task `task_id`.
    pub fn track(
        &self,
        owner: &Owner,
        origin: &Origin,
        task_id: Option<&str>,
    ) -> Result<(), String> {
        self.ledger().track(&NewJob {
            workspace_id: owner.workspace_id.clone(),
            chat_id: owner.chat_id.clone(),
            origin: origin.to_js(),
            task_id: task_id.map(str::to_owned),
            compacts_after: None,
        })
    }

    /// [`track`](Self::track) for a job that runs already: it may have ended
    /// before this call came.
    pub async fn track_running(
        &self,
        owner: &Owner,
        origin: &Origin,
        task_id: Option<&str>,
    ) -> Result<(), String> {
        self.track(owner, origin, task_id)?;
        let found = self.job_of(&owner.workspace_id, |job| {
            job.text("processId") == owner.chat_id && job.task().as_deref() == task_id
        })?;
        if let Some((key, _)) = found {
            self.catch_up(key).await?;
            self.post_soon(key);
        }
        Ok(())
    }

    /// Owes a job's result, worded by its parent. Saved when this returns.
    pub fn queue_result(&self, result: &JobResult) -> Result<(), String> {
        if self.ledger().queue_result(result)? {
            let platform = text(&result.origin, "connector").to_owned();
            let notices = self.clone();
            tokio::spawn(async move {
                if let Err(error) = notices.reconcile(Some(&platform)).await {
                    eprintln!("[job-notices] Could not deliver parent result: {error}");
                }
            });
        }
        Ok(())
    }

    /// Reads the jobs of every workspace, takes up what ended while this
    /// server did not run, and posts what is owed.
    pub async fn restore(&self) -> Result<(), String> {
        self.settle_past().await?;
        self.reconcile(None).await
    }

    /// The first half of [`restore`](Self::restore): nothing is posted.
    pub async fn settle_past(&self) -> Result<(), String> {
        for workspace in self.workspace_ids().await? {
            let jobs = self.ledger().jobs(Some(&workspace))?;
            for (key, _) in jobs {
                self.recover(key).await?;
            }
        }
        Ok(())
    }

    async fn recover(&self, key: JobKey) -> Result<(), String> {
        let Some(mut job) = self.ledger().get(key).cloned() else { return Ok(()) };
        if job.settle() {
            eprintln!("[job-notices] Notice send outcome unknown after restart; not resending");
            self.ledger().record(key, |job| {
                job.settle();
            })?;
        }
        self.catch_up(key).await
    }

    /// Owes the end of a job that nobody was told of here.
    async fn catch_up(&self, key: JobKey) -> Result<(), String> {
        let Some(job) = self.ledger().get(key).cloned() else { return Ok(()) };
        let known = match job.task() {
            Some(task) => job.knows(&task),
            None => job.has_history(),
        };
        if known || job.result().is_some() {
            return Ok(());
        }
        let owner = owner(&job);
        let chat = self.chat(&owner).await?;
        let (task, status) = match (job.task(), &chat) {
            (Some(id), chat) => {
                let compaction = chat.as_ref().map(|chat| chat.prop("metadata").prop("compaction"));
                let own = compaction.filter(|compaction| text(compaction, "taskId") == id);
                let status = match self.0.chats.task(&id) {
                    Some(task) => text(&task, "status").to_owned(),
                    None => own.map(|own| text(&own, "state").to_owned()).unwrap_or_default(),
                };
                (id, status)
            }
            (None, Some(chat)) if !self.0.chats.is_busy(&owner.chat_id) => {
                let first = string(&chat.prop("metadata"), "queueTaskId");
                let first = first.unwrap_or_else(|| first_task(&owner.chat_id).to_owned());
                (first, text(chat, "status").to_owned())
            }
            _ => return Ok(()),
        };
        if !is_terminal(&status) {
            return Ok(());
        }
        self.ledger().record(key, |job| {
            if !job.knows(&task) {
                job.owe(&task, &status);
            }
        })
    }

    /// Posts what is owed, of one bridge or of all: it connected, or an answer
    /// that a notice waited for was sent.
    pub async fn reconcile(&self, platform: Option<&str>) -> Result<(), String> {
        let jobs = self.ledger().jobs(None)?;
        for (key, job) in jobs {
            let owes = self.ledger().get(key).is_some_and(|job| !job.pending().is_empty());
            if owes && platform.is_none_or(|platform| job.platform() == platform) {
                self.post_owed(key).await?;
            }
        }
        Ok(())
    }

    /// A task joined a queue. Call these three in the order of the events.
    pub async fn added(&self, task: &Js) -> Result<(), String> {
        let payload = task.prop("payload");
        let repo = text(task, "repoId");
        let workspace = string(&payload, "workspaceId").unwrap_or_else(|| repo.to_owned());
        let owner = Owner { workspace_id: workspace, chat_id: chat_of(task) };
        if !compacts_itself(task)
            || owner.workspace_id.is_empty()
            || owner.chat_id.is_empty()
            || !(repo.is_empty() || repo == owner.workspace_id)
        {
            return Ok(());
        }
        let Some(chat) = self.chat(&owner).await? else { return Ok(()) };
        let evaluated =
            auto_compact(&chat).and_then(|state| number(&state.prop("lastEvaluatedTurnIndex")));
        let Some(turn_index) = evaluated else { return Ok(()) };
        let origin = self.0.transports.iter().find_map(|transport| {
            let place = transport.compaction_place(&chat, turn_index)?;
            Some(Origin { platform: transport.platform().into(), place })
        });
        let Some(origin) = origin else { return Ok(()) };
        self.ledger().track(&NewJob {
            workspace_id: owner.workspace_id,
            chat_id: owner.chat_id,
            origin: origin.to_js(),
            task_id: Some(text(task, "id").to_owned()),
            compacts_after: Some(turn_index),
        })
    }

    /// The job of a task, among those of its repository if it names one.
    fn job_of(
        &self,
        repo_id: &str,
        is_it: impl Fn(&Job) -> bool,
    ) -> Result<Option<(JobKey, Job)>, String> {
        let jobs = self.ledger().jobs(Some(repo_id).filter(|repo| !repo.is_empty()))?;
        Ok(jobs.into_iter().find(|(_, job)| is_it(job)))
    }

    /// A task began to run.
    pub async fn started(&self, task: &Js) -> Result<(), String> {
        if !compacts_itself(task) {
            return Ok(());
        }
        let (id, chat_id) = (text(task, "id"), chat_of(task));
        let to_tell = |job: &Job| !job.compaction_started() && !job.knows(id);
        let found = self.job_of(text(task, "repoId"), |job| {
            job.compacts_after().is_some()
                && job.task().as_deref() == Some(id)
                && job.text("processId") == chat_id
        })?;
        let Some((key, job)) = found.filter(|(_, job)| to_tell(job)) else { return Ok(()) };
        let chat = self.chat(&owner(&job)).await?.unwrap_or_default();
        let compaction = chat.prop("metadata").prop("compaction");
        let is_current = text(&compaction, "taskId") == id
            && matches!(text(&compaction, "state"), "queued" | "running");
        {
            let mut ledger = self.ledger();
            if !is_current || !ledger.get(key).is_some_and(to_tell) {
                return Ok(());
            }
            ledger.plan(key, |job| job.owe_start(id))?;
        }
        self.post_soon(key);
        Ok(())
    }

    /// A task will not run any more.
    pub fn ended(&self, task: &Ended) -> Result<(), String> {
        if !is_terminal(&task.status) {
            return Ok(());
        }
        let compacts = text(&task.payload, "kind") == "compact";
        let found = self.job_of(&task.repo_id, |job| {
            job.result().is_none()
                && job.text("processId") == task.chat_id
                && job.task().map_or(!compacts, |id| id == task.task_id)
        })?;
        let Some((key, _)) = found.filter(|(_, job)| !job.knows(&task.task_id)) else {
            return Ok(());
        };
        self.ledger().record(key, |job| job.owe(&task.task_id, &task.status))?;
        self.post_soon(key);
        Ok(())
    }

    fn post_soon(&self, key: JobKey) {
        let notices = self.clone();
        tokio::spawn(async move {
            if let Err(error) = notices.post_owed(key).await {
                eprintln!("[job-notices] Could not post a notice: {error}");
            }
        });
    }

    async fn post_owed(&self, key: JobKey) -> Result<(), String> {
        let turn = {
            let mut posting = self.0.posting.lock().unwrap_or_else(PoisonError::into_inner);
            posting.entry(key).or_default().clone()
        };
        let _turn = turn.lock().await;
        while self.post_next(key).await? {}
        Ok(())
    }

    /// Tells or drops the first notice a job owes; `false` if there is none or
    /// it has to wait.
    async fn post_next(&self, key: JobKey) -> Result<bool, String> {
        let Some(job) = self.ledger().get(key).cloned() else { return Ok(false) };
        let pending = job.pending();
        let Some(first) = pending.first() else { return Ok(false) };
        let place = place(&job.origin());
        let Some(transport) = self.transport(&job.platform()) else { return Ok(false) };
        if !transport.connected(&place.chat_key) {
            return Ok(false);
        }
        let ended = pending.iter().any(|entry| Some(&entry.task_id) == job.task().as_ref());
        if first.status == "running" && ended {
            // The outcome says it all.
            return self.ledger().plan(key, Job::drop_first).map(|()| true);
        }
        let notice = self.notice(&job, first).await?;
        let policy = match self.policy(&job, &first.task_id).await? {
            Policy::Send if job.compacts_after().is_some() => {
                match transport.compaction_authority(&place, &notice.owner) {
                    Authority::Ready => Policy::Send,
                    Authority::Wait => Policy::Wait,
                    Authority::Suppress => Policy::Suppress,
                }
            }
            // The removed Sentinel mirror left such jobs behind.
            Policy::Send if job.origin().prop("desktopMirror").truthy() => Policy::Suppress,
            policy => policy,
        };
        match policy {
            Policy::Wait => return Ok(false),
            Policy::Suppress => return self.ledger().plan(key, Job::drop_first).map(|()| true),
            Policy::Send => {}
        }
        // After a crash from here on nobody knows whether it was sent.
        self.ledger().plan(key, Job::send_first)?;
        let message = match transport.post(&place.chat_key, &notice).await {
            Ok(Some(message)) => Some(message),
            Ok(None) => {
                self.ledger().record(key, |job| job.not_sent(first))?;
                return Ok(false);
            }
            Err(error) => {
                eprintln!(
                    "[job-notices] {} notice outcome unknown; not resending: {error}",
                    job.platform()
                );
                None
            }
        };
        self.ledger().record(key, |job| job.sent(&first.task_id, message.as_deref()))?;
        Ok(true)
    }

    /// The first turn of a job that a chat gave to another is told by that
    /// chat's answer to its result. Later turns have their own notices.
    async fn policy(&self, job: &Job, task: &str) -> Result<Policy, String> {
        let (chat, origin) = (job.text("processId"), job.origin());
        if job.result().is_some() || job.task().is_some() || first_task(&chat) != task {
            return Ok(Policy::Send);
        }
        let is_it = |row: &Js| {
            let child = row.prop("child");
            !["serverId", "sessionId", "requestId"].iter().any(|key| child.prop(key).truthy())
                && text(&child, "workspaceId") == job.text("workspaceId")
                && text(&child, "processId") == chat
                && same_place(&row.prop("messagingOrigin"), &origin)
        };
        for workspace in self.workspace_ids().await? {
            let jobs = self.0.chats.delegations(&workspace).await?;
            let Some(delegation) = jobs.iter().find(|row| is_it(row)) else { continue };
            let delivery = delegation.prop("terminal").prop("delivery");
            let state = text(&delivery, "state");
            if state == "failed" {
                return Ok(Policy::Send);
            }
            if !matches!(state, "queued" | "delivered") {
                return Ok(Policy::Wait);
            }
            // Its answer counts once it is owed here, even if the delegation
            // does not know yet.
            let parent = delegation.prop("parent");
            let told = self.ledger().jobs(Some(&workspace))?.iter().any(|(_, row)| {
                row.result().is_some()
                    && row.text("taskId") == text(&delivery, "receiptId")
                    && row.text("processId") == text(&parent, "processId")
                    && same_place(&row.origin(), &origin)
            });
            return Ok(match state {
                _ if told => Policy::Suppress,
                "delivered" => Policy::Send,
                _ => Policy::Wait,
            });
        }
        Ok(Policy::Send)
    }

    async fn notice(&self, job: &Job, entry: &Pending) -> Result<Notice, String> {
        let owner = owner(job);
        let thread_id = place(&job.origin()).thread_id;
        if let Some(result) = job.result() {
            return Ok(Notice {
                owner,
                repo: text(&result, "repo").into(),
                title: text(&result, "title").into(),
                operation: Operation::Job,
                status: text(&result, "status").into(),
                body: Some(text(&result, "body").into()),
                detail: None,
                thread_id,
                follows: None,
            });
        }
        let chat = self.chat(&owner).await?;
        let workspaces = self.0.chats.workspaces().await?;
        let workspace = workspaces.iter().find(|of| text(of, "id") == owner.workspace_id);
        let repo = workspace.and_then(|of| string(of, "name"));
        let title = chat
            .as_ref()
            .and_then(|chat| string(chat, "title").or_else(|| string(chat, "customTitle")));
        let status = entry.status.clone();
        let compacts_itself = job.compacts_after().is_some();
        let (operation, detail) = match (compacts_itself, job.task()) {
            (true, _) => {
                let chat = chat.unwrap_or_default();
                (Operation::AutoCompaction, Some(compaction_detail(job, &status, &chat)))
            }
            (false, Some(_)) => {
                let detail = match &*status {
                    "completed" => "Context compacted.",
                    "cancelled" => "Queued compaction cancelled.",
                    _ => "Compaction failed. Later messages can continue.",
                };
                (Operation::Compaction, Some(detail.to_owned()))
            }
            (false, None) => {
                let failed = status == "failed";
                (Operation::Job, failed.then(|| failure(chat.as_ref())))
            }
        };
        Ok(Notice {
            repo: repo.unwrap_or_else(|| owner.workspace_id.clone()),
            title: title.unwrap_or_else(|| owner.chat_id.chars().take(8).collect()),
            owner,
            operation,
            status,
            body: None,
            detail,
            thread_id: thread_id.clone().filter(|_| operation == Operation::Compaction),
            follows: thread_id.filter(|_| compacts_itself),
        })
    }
}

fn owner(job: &Job) -> Owner {
    Owner { workspace_id: job.text("workspaceId"), chat_id: job.text("processId") }
}

/// The task that started a chat.
fn first_task(chat_id: &str) -> &str {
    chat_id.strip_prefix(QUEUE_PREFIX).unwrap_or(chat_id)
}

/// Why a turn failed, as far as it may be told.
fn failure(chat: Option<&Js>) -> String {
    let Some(chat) = chat else { return FAILED.into() };
    let turns = match chat.prop("conversationTurns") {
        Js::Arr(turns) => turns,
        _ => Vec::new(),
    };
    let last_user = turns.iter().rposition(|turn| text(turn, "role") == "user");
    let error = (text(chat, "status") == "failed").then(|| text(chat, "error"));
    request_failure(&turns, last_user, error)
}

fn compaction_detail(job: &Job, status: &str, chat: &Js) -> String {
    let compaction = chat.prop("metadata").prop("compaction");
    let own = job.task().as_deref() == Some(text(&compaction, "taskId"));
    let removed = |key: &str| number(&compaction.prop(key)).filter(|_| own);
    let state = auto_compact(chat).unwrap_or_default();
    let last = state.prop("lastResult");
    let follows = number(&last.prop("turnIndex")) == job.compacts_after();
    auto_compaction_detail(&AutoCompaction {
        status: status.into(),
        started: job.compaction_started(),
        messages_removed: removed("messagesRemoved"),
        tokens_removed: removed("tokensRemoved"),
        outcome: string(&last, "outcome").filter(|_| follows),
        paused: text(&state.prop("paused"), "reason") == "failures",
    })
}
