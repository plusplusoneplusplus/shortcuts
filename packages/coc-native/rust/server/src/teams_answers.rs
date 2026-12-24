//! Sends the answer to each request that came from the Teams channel back to
//! its thread: the Rust side of coc's
//! `server/messaging/teams-answer-relay.ts`. The requests are the
//! [`TeamsReceipts`], and [`teams_delivery`] decides what each message says.
//!
//! An answer longer than a message goes in parts, and each is recorded before
//! and after it is sent. A part whose fate is unknown is never sent again; one
//! that Teams refused is tried again later, a few times.
//!
//! Not used yet: Node answers until it no longer reads the receipts itself.
//! It also takes on the requests and gives chats up, both under the lock it
//! has for each chat.
//!
//! [`teams_delivery`]: coc_native_core::messaging::teams_delivery

mod notices;
mod questions;

use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::messaging::request_answer::{
    is_terminal, request_answer, request_failure, request_turn, CANCELLED, EMPTY,
};
use coc_native_core::messaging::teams::format_outbound;
use coc_native_core::messaging::teams_delivery::{outcome, Outcome, RequestState, Step};
use coc_native_core::messaging::teams_receipts::{EndedTask, Receipt, TeamsReceipts};
use coc_native_core::ralph::json::Js;
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

use crate::chat_messages::values::text;
use crate::services::pull_request_cache::now_ms;
use crate::task_queues::Ended;
use crate::whatsapp_answers::{start, Chats, OwnChats};

/// The longest name of a repo and chat, in UTF-16 units.
const SOURCE_LIMIT: usize = 140;

/// The channel CoC writes to.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub team: String,
    pub channel: String,
}

impl Target {
    /// How questions and notices name it.
    pub fn chat_key(&self) -> String {
        format!("{}\0{}", self.team, self.channel)
    }

    fn of(receipt: &Receipt) -> Self {
        let [team, channel] =
            ["teamId", "channelId"].map(|key| receipt.text(key).unwrap_or_default().to_owned());
        Self { team, channel }
    }
}

/// Why a message was not sent, or may not have been.
#[derive(Clone, Debug, PartialEq)]
pub enum SendFailure {
    /// Nothing left this server.
    NotSent,
    /// Teams did not take it; it may be sent again after the delay.
    Refused { message: String, retry_after_ms: Option<f64> },
    /// It may have arrived, so it is never sent again.
    Unknown(String),
}

impl SendFailure {
    fn message(self) -> String {
        match self {
            Self::NotSent => "Teams channel is unavailable".into(),
            Self::Refused { message, .. } | Self::Unknown(message) => message,
        }
    }
}

#[async_trait]
pub trait TeamsChannel: Send + Sync {
    /// The channel, while messages can be sent to it.
    fn target(&self) -> Option<Target>;

    /// Posts `html` to `target`, as a reply in the thread `root` starts if one
    /// is named, and answers its id.
    async fn send(
        &self,
        target: &Target,
        html: &str,
        root: Option<&str>,
    ) -> Result<String, SendFailure>;
}

/// The chats and tasks the requests went to.
pub trait RequestChats: Chats {
    /// The tasks that carry a follow-up, ended ones too.
    fn request_tasks(&self, request_id: &str) -> Vec<Js>;
}

impl RequestChats for OwnChats {
    fn request_tasks(&self, request_id: &str) -> Vec<Js> {
        let of_queue = self.queues.read(None, |queue| {
            let tasks = queue.tasks.items().chain(queue.tasks.running());
            let tasks = tasks.chain(queue.tasks.history(None));
            tasks.filter(|task| carries(task, request_id)).cloned().collect::<Vec<_>>()
        });
        of_queue.into_iter().flatten().collect()
    }
}

fn carries(task: &Js, request_id: &str) -> bool {
    text(&task.prop("payload"), "relayRequestId") == request_id
}

/// Whether answers go to Teams, as the settings say now.
pub type Enabled = Box<dyn Fn() -> bool + Send + Sync>;

#[derive(Clone)]
pub struct TeamsAnswers(Arc<Shared>);

struct Shared {
    receipts: Mutex<TeamsReceipts>,
    channel: Arc<dyn TeamsChannel>,
    chats: Arc<dyn RequestChats>,
    enabled: Enabled,
    /// The files of the receipts whose answer is being sent.
    active: Mutex<HashSet<String>>,
    /// Counts the retries that were planned; only the last one happens.
    retry: AtomicU64,
}

/// Ends a try to send an answer, also one that failed.
struct Sending<'a>(&'a Shared, String);

impl Drop for Sending<'_> {
    fn drop(&mut self) {
        self.0.receipts().end_answer(&self.1);
        self.0.active().remove(&self.1);
    }
}

impl Shared {
    fn receipts(&self) -> MutexGuard<'_, TeamsReceipts> {
        self.receipts.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn active(&self) -> MutexGuard<'_, HashSet<String>> {
        self.active.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The channel, while answers can go to it.
    fn target(&self) -> Option<Target> {
        self.channel.target().filter(|_| (self.enabled)())
    }

    fn reaches(&self, target: &Target) -> bool {
        self.target().as_ref() == Some(target)
    }
}

/// What a receipt says of its request.
struct Request {
    file: String,
    workspace_id: String,
    chat_id: String,
    task_id: String,
    /// Absent for the request that started the chat.
    request_id: Option<String>,
    ended: bool,
    target: Target,
    root: String,
}

impl From<&Receipt> for Request {
    fn from(receipt: &Receipt) -> Self {
        let of = |key: &str| receipt.text(key).unwrap_or_default().to_owned();
        Self {
            file: receipt.file.clone(),
            workspace_id: of("workspaceId"),
            chat_id: of("processId"),
            task_id: of("taskId"),
            request_id: receipt.text("requestId").map(str::to_owned),
            ended: receipt.text("terminalStatus").is_some(),
            target: Target::of(receipt),
            root: of("rootId"),
        }
    }
}

impl Request {
    fn has_task(&self, task: &Js) -> bool {
        text(task, "repoId") == self.workspace_id && text(task, "processId") == self.chat_id
    }

    /// Where the user asked: a chat begins with the request that started it.
    fn turn(&self, turns: &[Js]) -> Option<usize> {
        match &self.request_id {
            Some(id) => request_turn(turns, id),
            None => turns.first().filter(|turn| text(turn, "role") == "user").map(|_| 0),
        }
    }
}

fn turns(chat: Option<&Js>) -> Vec<Js> {
    match chat.map(|chat| chat.prop("conversationTurns")) {
        Some(Js::Arr(turns)) => turns,
        _ => Vec::new(),
    }
}

fn string(value: &Js, key: &str) -> Option<String> {
    match value.get(key) {
        Some(Js::Str(text)) => Some(text.clone()),
        _ => None,
    }
}

impl TeamsAnswers {
    pub fn new(
        receipts: TeamsReceipts,
        channel: Arc<dyn TeamsChannel>,
        chats: Arc<dyn RequestChats>,
        enabled: Enabled,
    ) -> Self {
        let (receipts, active) = (Mutex::new(receipts), Mutex::default());
        let retry = AtomicU64::default();
        Self(Arc::new(Shared { receipts, channel, chats, enabled, active, retry }))
    }

    pub fn receipts(&self) -> MutexGuard<'_, TeamsReceipts> {
        self.0.receipts()
    }

    /// Posts `text`, which is Markdown unless it is `html`, and remembers a
    /// reply as CoC's own.
    pub async fn post(
        &self,
        target: &Target,
        text: &str,
        html: bool,
        root: Option<&str>,
    ) -> Result<String, SendFailure> {
        let sent = self.0.channel.send(target, &format_outbound(text, html), root).await?;
        if let Some(root) = root.filter(|_| (self.0.enabled)()) {
            let thread = [&*target.team, &*target.channel, root];
            self.receipts().record_sent(thread, &sent).map_err(SendFailure::Unknown)?;
        }
        Ok(sent)
    }

    /// Reads the receipts of every workspace, and settles what a crash cut
    /// off: a request that did not arrive in its chat, or an answer that may
    /// have been sent, needs a person to look.
    pub async fn restore(&self) -> Result<(), String> {
        let workspaces = self.0.chats.workspaces().await?;
        let ids: Vec<_> = workspaces.iter().map(|of| text(of, "id").to_owned()).collect();
        self.receipts().load(&ids, now_ms())?;
        let unsettled: Vec<_> = {
            let receipts = self.receipts();
            let admitting = |receipt: &Receipt| receipt.text("status") == Some("admitting");
            let unsettled = receipts.unsettled().into_iter();
            unsettled.map(|receipt| (Request::from(receipt), admitting(receipt))).collect()
        };
        for (request, admitting) in unsettled {
            let arrived = admitting && self.arrived(&request).await?;
            if admitting && !arrived {
                eprintln!(
                    "[teams-answer-relay] Admission outcome ambiguous; \
                     manual reconciliation required"
                );
            }
            let status = if arrived { "awaiting" } else { "ambiguous" };
            self.receipts().update(&request.file, status, Vec::new())?;
        }
        self.reconcile().await?;
        self.schedule_retry();
        Ok(())
    }

    /// Its task is there or ended, or its message is in the chat.
    async fn arrived(&self, request: &Request) -> Result<bool, String> {
        let chats = &self.0.chats;
        let chat = chats.chat(&request.chat_id).await?;
        let chat = chat.filter(|chat| self.is_its_chat(request, chat));
        let of_request = |id: &String| {
            let turns = turns(chat.as_ref());
            request_turn(&turns, id).is_some()
                || chats.request_tasks(id).iter().any(|task| request.has_task(task))
        };
        let starts = || {
            let started = |chat: &Js| text(&chat.prop("metadata"), "queueTaskId").to_owned();
            chat.as_ref().map(started).as_ref() == Some(&request.task_id)
                || chats.task(&request.task_id).is_some_and(|task| request.has_task(&task))
        };
        Ok(request.ended || request.request_id.as_ref().map_or_else(starts, of_request))
    }

    /// Whether a chat stored under the request's id is in its repo.
    fn is_its_chat(&self, request: &Request, chat: &Js) -> bool {
        text(chat, "id") == request.chat_id
            && text(&chat.prop("metadata"), "workspaceId") == request.workspace_id
    }

    /// Answers each request as its task ends.
    pub async fn follow(self, mut ended: mpsc::UnboundedReceiver<Ended>) {
        while let Some(task) = ended.recv().await {
            if !is_terminal(&task.status) {
                continue;
            }
            let saved = self.receipts().task_ended(&EndedTask {
                request_id: string(&task.payload, "relayRequestId"),
                id: task.task_id.clone(),
                workspace_id: Some(task.repo_id),
                process_id: Some(task.chat_id.clone()),
                status: task.status,
            });
            if let Err(error) = saved {
                eprintln!("[teams-answer-relay] Failed to persist terminal receipt: {error}");
            }
            let answers = self.clone();
            tokio::spawn(async move {
                if let Err(error) = answers.finished(&task.chat_id, &task.task_id).await {
                    eprintln!("[teams-answer-relay] Failed to reconcile terminal task: {error}");
                }
            });
        }
    }

    /// Sends the answers of a chat whose task ended. Those to its earlier
    /// requests may have waited for it.
    pub async fn finished(&self, chat_id: &str, task_id: &str) -> Result<(), String> {
        let mut tasks = self.receipts().tasks_of(chat_id);
        if !tasks.iter().any(|id| id == task_id) {
            tasks.push(task_id.to_owned());
        }
        for task in tasks {
            self.deliver_due(Some(&task)).await?;
        }
        Ok(())
    }

    /// Teams connected: sends what it could not take until now.
    pub async fn reconnected(&self) -> Result<(), String> {
        self.reconcile().await?;
        self.schedule_retry();
        Ok(())
    }

    /// Sends every answer that can be sent now.
    pub async fn reconcile(&self) -> Result<(), String> {
        self.deliver_due(None).await
    }

    /// The queue took a task's requests on.
    pub async fn acknowledged(&self, task_id: &str) -> Result<(), String> {
        self.receipts().acknowledge_task(task_id)?;
        self.deliver_due(Some(task_id)).await
    }

    /// A chat took on the request of a message.
    pub async fn acknowledged_message(&self, message: [&str; 3]) -> Result<(), String> {
        let tasks = self.receipts().acknowledge_message(message)?;
        for task in tasks {
            self.deliver_due(Some(&task)).await?;
        }
        Ok(())
    }

    async fn deliver_due(&self, task: Option<&str>) -> Result<(), String> {
        let mut last = 0;
        while self.0.target().is_some() {
            let Some((sending, request)) = self.next_due(&mut last, task) else { break };
            self.deliver(&request).await?;
            drop(sending);
        }
        Ok(())
    }

    /// The next request to answer after `last` that nobody answers yet.
    fn next_due(&self, last: &mut u64, task: Option<&str>) -> Option<(Sending<'_>, Request)> {
        let (receipts, now) = (self.receipts(), now_ms());
        loop {
            let (id, receipt) = receipts.next_due(*last, task, now)?;
            *last = id;
            // Its events may come together; the first one that gets here sends.
            if self.0.active().insert(receipt.file.clone()) {
                return Some((Sending(&self.0, receipt.file.clone()), receipt.into()));
            }
        }
    }

    async fn deliver(&self, request: &Request) -> Result<(), String> {
        let chats = &self.0.chats;
        let task = match &request.request_id {
            None => chats.task(&request.task_id),
            Some(id) => match chats.task(&request.task_id).filter(|task| carries(task, id)) {
                Some(task) => Some(task),
                None => chats.request_tasks(id).into_iter().find(|task| request.has_task(task)),
            },
        };
        if let Some(task) = &task {
            let of = text(task, "processId");
            let early = request.request_id.is_none() && of.is_empty();
            if text(task, "repoId") != request.workspace_id || !early && of != request.chat_id {
                return Ok(());
            }
            if request.request_id.is_some() && !request.ended {
                self.receipts().task_ended(&EndedTask {
                    id: text(task, "id").into(),
                    workspace_id: Some(request.workspace_id.clone()),
                    process_id: Some(request.chat_id.clone()),
                    request_id: request.request_id.clone(),
                    status: text(task, "status").into(),
                })?;
            }
        }
        let chat = chats.chat(&request.chat_id).await?;
        if let Some(chat) = &chat {
            let started = text(&chat.prop("metadata"), "queueTaskId") == request.task_id;
            if !self.is_its_chat(request, chat) || request.request_id.is_none() && !started {
                return Ok(());
            }
        }
        let turns = turns(chat.as_ref());
        let user = request.turn(&turns);
        let answer = request_answer(&turns, user).and_then(|turn| string(turn, "content"));
        let status = |value: &Js| text(value, "status").to_owned();
        let (task_status, chat_status) = (task.as_ref().map(status), chat.as_ref().map(status));
        let ended = {
            let receipts = self.receipts();
            let receipt = receipts.get(&request.file);
            receipt.and_then(|receipt| receipt.text("terminalStatus")).map(str::to_owned)
        };
        let after = turns.iter().skip(user.map_or(0, |user| user + 1));
        let settled = outcome(&RequestState {
            follow_up: request.request_id.is_some(),
            task_status: task_status.as_deref(),
            receipt_status: ended.as_deref(),
            chat_status: chat_status.as_deref(),
            turn_found: user.is_some(),
            answered: answer.is_some(),
            closed: { after }.any(|turn| text(turn, "role") == "user"),
        });
        let words = match settled {
            Outcome::Wait => return Ok(()),
            Outcome::Cancelled => CANCELLED.to_owned(),
            Outcome::Failed => {
                let failed = chat.as_ref().filter(|_| chat_status.as_deref() == Some("failed"));
                let error = failed.and_then(|chat| string(chat, "error"));
                request_failure(&turns, user, error.as_deref())
            }
            Outcome::Answer => {
                answer.filter(|answer| !js_trim(answer).is_empty()).unwrap_or_else(|| EMPTY.into())
            }
        };
        self.send_answer(request, chat.as_ref(), &words).await
    }

    async fn send_answer(
        &self,
        request: &Request,
        chat: Option<&Js>,
        words: &str,
    ) -> Result<(), String> {
        let file = &*request.file;
        let first = |receipts: &mut TeamsReceipts, source: Option<&str>| {
            receipts.start_answer(file, words, source)
        };
        let next =
            |receipts: &mut TeamsReceipts, source: Option<&str>| receipts.next_part(file, source);
        let mut step = self.step(request, chat, first).await?;
        while let Step::Send(part) = step {
            if !self.0.reaches(&request.target) {
                return self.receipts().update(file, "awaiting", Vec::new());
            }
            match self.post(&request.target, &part, true, Some(&request.root)).await {
                Ok(sent) => {
                    if !self.receipts().part_sent(file, &sent, now_ms())? {
                        eprintln!(
                            "[teams-answer-relay] Send confirmation missing; \
                             manual reconciliation required"
                        );
                        return Ok(());
                    }
                }
                Err(failure) => return self.send_failed(file, failure),
            }
            step = self.step(request, chat, next).await?;
        }
        if let Step::Stopped(why) = step {
            eprintln!("[teams-answer-relay] {why}");
        }
        Ok(())
    }

    /// What comes next, with the name of the repo and chat if it is needed.
    async fn step(
        &self,
        request: &Request,
        chat: Option<&Js>,
        ask: impl Fn(&mut TeamsReceipts, Option<&str>) -> Result<Step, String>,
    ) -> Result<Step, String> {
        if !self.0.reaches(&request.target) {
            return Ok(Step::Done);
        }
        let step = ask(&mut self.receipts(), None)?;
        if step != Step::NameSource {
            return Ok(step);
        }
        let source = self.source(request, chat).await?;
        if !self.0.reaches(&request.target) {
            return Ok(Step::Done);
        }
        let step = ask(&mut self.receipts(), Some(&source))?;
        Ok(step)
    }

    /// The repo and chat an answer came from.
    async fn source(&self, request: &Request, chat: Option<&Js>) -> Result<String, String> {
        let workspaces = self.0.chats.workspaces().await?;
        let of = workspaces.iter().find(|of| text(of, "id") == request.workspace_id);
        let repo = of.and_then(|of| string(of, "name")).unwrap_or_else(|| "unavailable".into());
        let title = chat.and_then(|chat| string(chat, "title").or(string(chat, "customTitle")));
        let title =
            title.unwrap_or_else(|| format!("{:x}", Sha256::digest(&request.chat_id))[..8].into());
        Ok(start(&format!("Repo {repo} · Chat {title}"), SOURCE_LIMIT))
    }

    fn send_failed(&self, file: &str, failure: SendFailure) -> Result<(), String> {
        let retry_after = match failure {
            SendFailure::NotSent => None,
            SendFailure::Refused { retry_after_ms, .. } => retry_after_ms,
            SendFailure::Unknown(_) => {
                eprintln!(
                    "[teams-answer-relay] Send outcome ambiguous; manual reconciliation required"
                );
                return self.receipts().update(file, "ambiguous", Vec::new());
            }
        };
        let again = self.receipts().refused(file, retry_after, now_ms())?;
        if again {
            self.schedule_retry();
        } else {
            eprintln!("[teams-answer-relay] Definite send rejection exceeded retry budget");
        }
        Ok(())
    }

    /// Tries again when the first refused answer is due.
    fn schedule_retry(&self) {
        let retry = self.0.retry.fetch_add(1, Ordering::SeqCst) + 1;
        let Some(at) = self.receipts().next_retry().filter(|_| (self.0.enabled)()) else { return };
        let wait = Duration::from_millis((at - now_ms()).max(1.0) as u64);
        let answers = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            if answers.0.retry.load(Ordering::SeqCst) != retry {
                return;
            }
            if let Err(error) = answers.reconcile().await {
                eprintln!("[teams-answer-relay] Retry reconciliation failed: {error}");
            }
        });
    }
}
