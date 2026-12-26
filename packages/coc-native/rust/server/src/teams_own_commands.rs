//! `@coc` commands that the user writes in their own Teams chats, while the
//! `teamsIc3OwnCommands` feature is on: each Teams chat gets one Ask chat in
//! the workspace of `teamsRouting`, and the answers go back as the user. For
//! `node` this is coc's `server/messaging/teams-ic3-own-commands-runtime.ts`.
//!
//! Teams' live notifications say which chat changed, and all chats are read
//! once a minute as well. A command counts once, from the moment this started:
//! older messages are never commands. It is remembered before it is queued, so
//! a failure there is not tried again.
//!
//! Everything starts anew when the feature, the workspace or the region
//! changes. The commands are queued here ([`crate::teams_launches`]) when this
//! process has the chats' locks, and else by Node (`teams-own-command`).

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use chrono::{SecondsFormat, Utc};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::messaging::request_answer::{
    is_terminal, request_answer, request_turn, CANCELLED, EMPTY, FAILED,
};
use coc_native_core::messaging::teams_history::CommandHistory;
use coc_native_core::messaging::teams_own_commands::{
    command_prompt, refusal, reply_parts, Reader as Reading, ReplyTo,
};
use coc_native_core::messaging::teams_reactions::is_command_chat;
use coc_native_core::preferences::Val;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use teams::notifications::ChangeHint;
use teams::{Account, Author, ChatKind, Conversation, ConversationRef, ErrorCode, MessageDetail};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::{sleep_until, Instant};
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::chat_messages::values::text;
use crate::rpc;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::services::Code;
use crate::task_queues::Ended;
use crate::teams_chats::client::{ChatClient, Failure};
use crate::teams_chats::region;
use crate::teams_connection::{follow_notifications, notifications_json, TeamsConnection};
use crate::teams_launches::{Launches, OwnCommand};
use crate::teams_replies::{Compliance, NotSent, SourceChat, Trigger, Workplace};
use crate::whatsapp_answers::Chats;

const FEATURE: &str = "teamsIc3OwnCommands";
/// The user's chat with themselves.
const SELF_CHAT: &str = "48:notes";
/// The newest messages of a chat that are looked at.
const MAX_MESSAGES: usize = 30;
/// With more changed chats than this, all are read.
const MAX_WAKES: usize = 64;
const MAX_CHAT_PAGES: usize = 100;
/// Pages of a thread, and of its chat, sent along with a command.
const MAX_HISTORY_PAGES: usize = 5;
const HISTORY_TIMEOUT: Duration = Duration::from_secs(30);
/// Between two readings of all chats, and after a failure.
const PAUSE: Duration = Duration::from_secs(60);
/// Until a changed chat that could not be read is read again.
const WAKE_RETRY: Duration = Duration::from_secs(30);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

// Status.

/// How it goes, as Admin shows it (`TeamsIc3ConnectivityStatus`).
#[derive(Clone)]
pub struct OwnCommandsStatus(Arc<Mutex<Shown>>);

struct Shown {
    state: &'static str,
    checked_at: Option<String>,
    connected_at: Option<String>,
    error: Option<Trouble>,
    /// The last reply that the compliance check held back.
    compliance: Option<Value>,
    notifications: (&'static str, Option<&'static str>),
}

impl Default for OwnCommandsStatus {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(Shown {
            state: "disabled",
            checked_at: None,
            connected_at: None,
            error: None,
            compliance: None,
            notifications: ("disabled", None),
        })))
    }
}

impl OwnCommandsStatus {
    pub fn shown(&self) -> Value {
        let shown = lock(&self.0);
        let mut status =
            json!({ "state": shown.state, "trouter": notifications_json(shown.notifications) });
        let mut set = |key: &str, value: Option<Value>| {
            if let Some(value) = value {
                status[key] = value;
            }
        };
        set("lastCheckedAt", shown.checked_at.as_ref().map(|at| json!(at)));
        set("lastConnectedAt", shown.connected_at.as_ref().map(|at| json!(at)));
        if let Some(error) = &shown.error {
            set("error", Some(json!(error.code)));
            set("errorAt", Some(json!(error.at)));
            set("errorStage", Some(json!(error.stage)));
            set("errorHttpStatus", error.status.map(|status| json!(status)));
        }
        set("outboundCompliance", shown.compliance.clone());
        status
    }

    /// The status, for a part that runs until `stop`. `None` once it was
    /// stopped: what it still finds out must not cover what comes after it.
    fn of(&self, stop: &CancellationToken) -> Option<MutexGuard<'_, Shown>> {
        // Asked under the lock, as `restart` comes after the stop.
        let shown = lock(&self.0);
        (!stop.is_cancelled()).then_some(shown)
    }

    fn restart(&self, state: &'static str) {
        let mut shown = lock(&self.0);
        let compliance = shown.compliance.take();
        let notifications = (state, None);
        let (checked_at, connected_at, error) = (None, None, None);
        *shown = Shown { state, checked_at, connected_at, error, compliance, notifications };
    }
}

/// Why something failed, without anything from Teams' answer.
#[derive(Clone, Debug)]
struct Trouble {
    stage: &'static str,
    code: String,
    status: Option<u16>,
    retry_after: Option<Duration>,
    at: String,
}

impl Trouble {
    /// Something other than a request to Teams.
    fn other(stage: &'static str) -> Self {
        let code = "ConfigurationOrConnection".into();
        Self { stage, code, status: None, retry_after: None, at: now() }
    }

    fn of(failure: &Failure, stage: &'static str) -> Self {
        let error = failure.error.as_ref();
        let code = match error {
            Some(error) => format!("{:?}", error.code),
            None if failure.code == Code::DeadlineExceeded => "Timeout".into(),
            None => "Cancelled".into(),
        };
        Self {
            code,
            status: error.and_then(|e| e.status).filter(|status| (400..600).contains(status)),
            retry_after: error.and_then(|e| e.retry_after),
            ..Self::other(stage)
        }
    }

    fn is(&self, code: ErrorCode) -> bool {
        self.code == format!("{code:?}")
    }

    fn log(&self) {
        let status = self.status.map_or_else(String::new, |status| format!(", HTTP {status}"));
        eprintln!(
            "[teams-own-commands] Reading failed ({}, stage: {}{status}). Check the configured \
             workspace and the Azure CLI sign-in.",
            self.code, self.stage
        );
    }
}

// The parts that follow the settings.

pub struct Parts {
    pub teams: TeamsConnection,
    pub chats: Arc<dyn Chats>,
    /// Queues here in place of Node.
    pub launches: Option<Launches>,
    pub compliance: Compliance,
    pub status: OwnCommandsStatus,
}

#[derive(Clone)]
pub struct OwnCommands(Arc<Parts>);

/// What a start depends on.
#[derive(PartialEq)]
struct Wanted {
    on: bool,
    workspace_id: String,
    region: Option<String>,
}

impl OwnCommands {
    pub fn new(parts: Parts) -> Self {
        Self(Arc::new(parts))
    }

    fn wanted(&self) -> Wanted {
        let settings = &self.0.compliance.settings;
        let routing = settings.snapshot().map(|snapshot| snapshot.config.prop("teamsRouting"));
        Wanted {
            on: settings.feature(FEATURE),
            workspace_id: routing.map(|r| text(&r, "workspaceId").into()).unwrap_or_default(),
            region: self.0.teams.ic3_region(),
        }
    }

    /// Follows the settings, and the tasks as they end.
    pub async fn run(self, mut ended: mpsc::UnboundedReceiver<Ended>) {
        let mut settings = self.0.compliance.settings.changes();
        let mut teams = self.0.teams.changes();
        let mut current: Option<(Wanted, Option<(Answers, DropGuard)>)> = None;
        loop {
            let wanted = self.wanted();
            if current.as_ref().is_none_or(|(running, _)| *running != wanted) {
                // What the last one still did ends first.
                drop(current.take());
                self.0.status.restart(if wanted.on { "connecting" } else { "disabled" });
                let started = wanted.on.then(|| self.start(&wanted));
                current = Some((wanted, started));
            }
            tokio::select! {
                changed = settings.changed() => if changed.is_err() { return },
                changed = teams.changed() => if changed.is_err() { return },
                task = ended.recv() => {
                    let Some(task) = task else { return };
                    if let Some((_, Some((answers, _)))) = &current {
                        answers.finished(&task.into());
                    }
                }
            }
        }
    }

    fn start(&self, wanted: &Wanted) -> (Answers, DropGuard) {
        let stop = CancellationToken::new();
        let answers = Answers(Arc::new(AnswersShared {
            parts: self.0.clone(),
            stop: stop.clone(),
            pending: Mutex::default(),
            sending: Mutex::default(),
        }));
        let (wake, hints) = mpsc::unbounded_channel();
        let reader = Reader {
            parts: self.0.clone(),
            answers: answers.clone(),
            stop: stop.clone(),
            workspace_id: wanted.workspace_id.clone(),
            region: wanted.region.clone(),
            since: Utc::now().timestamp_millis(),
            source: None,
            wake,
            hints,
            done: HashSet::new(),
            wakes: Vec::new(),
            reconcile: true,
            retry_at: Instant::now(),
            next_full: Instant::now(),
            trouble: None,
        };
        tokio::spawn(reader.run());
        (answers, stop.drop_guard())
    }
}

// Reading.

struct Reader {
    parts: Arc<Parts>,
    answers: Answers,
    stop: CancellationToken,
    workspace_id: String,
    region: Option<String>,
    /// Messages up to this time are not commands.
    since: i64,
    /// The signed-in account, which stays the only one.
    source: Option<(Arc<ChatClient>, Account)>,
    wake: mpsc::UnboundedSender<ChangeHint>,
    hints: mpsc::UnboundedReceiver<ChangeHint>,
    /// The commands that were seen.
    done: HashSet<String>,
    /// The chats that changed, first come first.
    wakes: Vec<String>,
    /// Whether to read all chats at once.
    reconcile: bool,
    retry_at: Instant,
    next_full: Instant,
    /// The last failure of this round.
    trouble: Option<Trouble>,
}

/// One round's workspace and account.
struct Round {
    client: Arc<ChatClient>,
    account: Account,
    region: String,
    folder: String,
}

impl Reader {
    async fn run(mut self) {
        let stop = self.stop.clone();
        let reading = async {
            loop {
                let now = Instant::now();
                let due = !self.wakes.is_empty() || self.reconcile;
                let next = if due { now } else { self.next_full };
                tokio::select! {
                    biased;
                    hint = self.hints.recv() => match hint {
                        Some(hint) => self.heard(hint),
                        None => return,
                    },
                    _ = sleep_until(next.max(self.retry_at)) => self.read().await,
                }
            }
        };
        tokio::select! {
            biased;
            _ = stop.cancelled() => {}
            _ = reading => {}
        }
    }

    fn remember(&mut self, chat_id: String) {
        if !self.wakes.contains(&chat_id) {
            self.wakes.push(chat_id);
        }
        if self.wakes.len() > MAX_WAKES {
            self.wakes.clear();
            self.reconcile = true;
        }
    }

    fn heard(&mut self, hint: ChangeHint) {
        match hint {
            ChangeHint::Changed { conversation, .. } => {
                if is_command_chat(conversation.as_str()) {
                    self.remember(conversation.as_str().to_owned());
                }
            }
            ChangeHint::Reconcile(_) => self.reconcile = true,
            _ => {}
        }
    }

    /// One round: the chats that changed, or all.
    async fn read(&mut self) {
        let all = std::mem::take(&mut self.reconcile) || Instant::now() >= self.next_full;
        self.trouble = None;
        if let Err(trouble) = self.round(all).await {
            trouble.log();
            self.reconcile |= all;
            let wait = trouble.retry_after.unwrap_or_default().max(PAUSE);
            self.retry_at = Instant::now() + wait;
            let Some(mut shown) = self.parts.status.of(&self.stop) else { return };
            shown.state = "error";
            shown.checked_at = Some(trouble.at.clone());
            shown.error = Some(trouble);
        }
    }

    /// Shows that a request went through, or not.
    fn checked(&mut self, trouble: Option<Trouble>) {
        let went_through = trouble.is_none();
        self.trouble = trouble.or(self.trouble.take());
        let Some(mut shown) = self.parts.status.of(&self.stop) else { return };
        shown.checked_at = Some(now());
        if went_through {
            shown.connected_at = shown.checked_at.clone();
        }
        shown.state = if self.trouble.is_some() { "degraded" } else { "connected" };
        shown.error = self.trouble.clone();
    }

    async fn round(&mut self, all: bool) -> Result<(), Trouble> {
        let setup = |_| Trouble::other("setup");
        let workspaces = self.parts.chats.workspaces().await.map_err(setup)?;
        let usable = |workspace: &&Js| {
            text(workspace, "id") == self.workspace_id
                && (!workspace.prop("virtual").truthy() || is_group_id(&self.workspace_id))
                && Path::new(text(workspace, "rootPath")).is_absolute()
        };
        let folder = workspaces.iter().find(usable).map(|w| text(w, "rootPath").to_owned());
        let (Some(folder), Some(name)) = (folder, self.region.clone()) else {
            return Err(Trouble::other("setup"));
        };
        let (client, account) = self.sign_in(&name).await?;
        let round = Round { client, account, region: name, folder };
        self.read_changed(&round).await?;
        if !all {
            return Ok(());
        }
        self.read_chat(&round, SELF_CHAT, false).await?;
        let mut read = HashSet::from([SELF_CHAT.to_owned()]);
        let mut cursor = None;
        for _ in 0..MAX_CHAT_PAGES {
            let page = round.client.chats(cursor).await;
            let page = page.map_err(|failure| Trouble::of(&failure, "discovery"))?;
            self.checked(None);
            self.read_changed(&round).await?;
            for chat in page.items {
                let id = chat_id(&chat.reference).to_owned();
                if read.insert(id.clone()) {
                    self.read_chat(&round, &id, false).await?;
                    self.read_changed(&round).await?;
                }
            }
            cursor = page.next;
            if cursor.is_none() {
                self.next_full = Instant::now() + PAUSE;
                return Ok(());
            }
        }
        Err(Trouble::other("discovery"))
    }

    /// The account, signed in on the first round.
    async fn sign_in(&mut self, name: &str) -> Result<(Arc<ChatClient>, Account), Trouble> {
        if let Some(source) = &self.source {
            return Ok(source.clone());
        }
        let network = self.parts.teams.network().ok_or_else(|| Trouble::other("connect"))?;
        let signed_in = ChatClient::sign_in(region(name), network).await;
        let (client, account) = signed_in.map_err(|failure| Trouble::of(&failure, "connect"))?;
        let client = Arc::new(client);
        let (chats, wake, stop) = (client.clone(), self.wake.clone(), self.stop.clone());
        let status = self.parts.status.clone();
        tokio::spawn(async move {
            let heard = |hint| {
                let _ = wake.send(hint);
            };
            let shown = |notifications| {
                if let Some(mut status) = status.of(&stop) {
                    status.notifications = notifications;
                }
            };
            tokio::select! {
                biased;
                _ = stop.cancelled() => {}
                _ = follow_notifications(&chats, heard, shown) => {}
            }
        });
        Ok(self.source.insert((client, account)).clone())
    }

    /// Reads the chats that Teams said had changed.
    async fn read_changed(&mut self, round: &Round) -> Result<(), Trouble> {
        while let Ok(hint) = self.hints.try_recv() {
            self.heard(hint);
        }
        if Instant::now() < self.retry_at {
            return Ok(());
        }
        for chat_id in self.wakes.clone() {
            self.wakes.retain(|waiting| *waiting != chat_id);
            let read = self.read_chat(round, &chat_id, true).await;
            if !matches!(read, Ok(true)) {
                self.remember(chat_id);
                read?;
                self.retry_at = Instant::now() + WAKE_RETRY;
                return Ok(());
            }
        }
        Ok(())
    }

    /// Whether the chat was read. Being asked to slow down ends the round.
    async fn read_chat(
        &mut self,
        round: &Round,
        chat_id: &str,
        notified: bool,
    ) -> Result<bool, Trouble> {
        let Err(trouble) = self.read_messages(round, chat_id).await else { return Ok(true) };
        // A notification may be about a kind of chat that has no commands.
        if notified && chat_id != SELF_CHAT && trouble.is(ErrorCode::Unsupported) {
            return Ok(true);
        }
        if trouble.is(ErrorCode::RateLimited) {
            return Err(trouble);
        }
        trouble.log();
        self.checked(Some(trouble));
        Ok(false)
    }

    async fn read_messages(&mut self, round: &Round, chat_id: &str) -> Result<(), Trouble> {
        let stage = if chat_id == SELF_CHAT { "selfRead" } else { "chatRead" };
        let page = round.client.history(chat_id, None, None).await;
        let page = page.map_err(|failure| Trouble::of(&failure, stage))?;
        self.checked(None);
        let newest = page.items.iter().take(MAX_MESSAGES);
        for detail in newest.collect::<Vec<_>>().into_iter().rev() {
            if detail.metadata.created_at.timestamp_millis() <= self.since {
                continue;
            }
            let kind = match detail.chat_kind {
                _ if chat_id == SELF_CHAT => "self",
                Some(kind) => kind_name(kind),
                None => return Err(Trouble::other("messageProcessing")),
            };
            let message = message(chat_id, detail);
            let reading = Reading {
                tenant_id: round.account.tenant.as_str(),
                user_id: round.account.user.as_str(),
                chat_id,
                chat_kind: kind,
            };
            if refusal(&reading, &message).is_some() {
                continue;
            }
            let Some(prompt) = command_prompt(&detail.text, detail.untrusted_html.as_deref())
            else {
                continue;
            };
            let (tenant, user) = (reading.tenant_id, reading.user_id);
            let message_id = detail.metadata.reference.id().as_str();
            let id = hashed("ic3-command-", [tenant, user, chat_id, message_id]);
            if self.done.contains(&id) {
                continue;
            }
            let prompt = with_history(&round.client, &message, detail, &prompt).await?;
            let command = Command {
                conversation_id: hashed("ic3-chat-", [tenant, user, &self.workspace_id, chat_id]),
                id: id.clone(),
                workspace_id: self.workspace_id.clone(),
                folder: round.folder.clone(),
                chat: SourceChat {
                    client: round.client.clone(),
                    account: round.account.clone(),
                    region: round.region.clone(),
                    chat_id: chat_id.to_owned(),
                },
                quote: matches!(kind, "self" | "meeting"),
                root: detail.root_message_id.as_ref().map(|id| id.as_str().to_owned()),
                trigger: Trigger {
                    kind: "mention",
                    message_id: message_id.to_owned(),
                    text: detail.text.clone(),
                    html: detail.untrusted_html.clone(),
                },
            };
            self.answers.ask(command, &prompt).await?;
            self.done.insert(id);
        }
        Ok(())
    }
}

fn chat_id(reference: &ConversationRef) -> &str {
    let Conversation::Chat(id) = reference.conversation() else { return "" };
    id.as_str()
}

fn hashed(prefix: &str, parts: [&str; 4]) -> String {
    format!("{prefix}{:x}", Sha256::digest(json!(parts).to_string()))
}

fn kind_name(kind: ChatKind) -> &'static str {
    match kind {
        ChatKind::OneOnOne => "oneOnOne",
        ChatKind::Group => "group",
        ChatKind::Meeting => "meeting",
    }
}

/// A message as the core reads it, in the shape of the Node binding's
/// `TeamsIc3Message`.
pub(crate) fn message(chat_id: &str, detail: &MessageDetail) -> Val {
    let metadata = &detail.metadata;
    let (kind, author) = match &metadata.author {
        Some(Author::User(id)) => ("user", Some(id.as_str())),
        Some(Author::Application(id)) => ("application", Some(&**id)),
        None => ("unknown", None),
    };
    let text = |text: &str| Some(Val::Str(text.to_owned()));
    let fields = [
        ("chatId", text(chat_id)),
        ("chatKind", detail.chat_kind.and_then(|kind| text(kind_name(kind)))),
        ("rootMessageId", detail.root_message_id.as_ref().and_then(|id| text(id.as_str()))),
        ("messageId", text(metadata.reference.id().as_str())),
        ("createdAt", text(&metadata.created_at.to_rfc3339())),
        ("modifiedAt", text(&metadata.modified_at.to_rfc3339())),
        ("deleted", Some(Val::Bool(metadata.deleted))),
        ("authorKind", text(kind)),
        ("authorId", author.and_then(text)),
        ("text", text(&detail.text)),
        ("textTruncated", Some(Val::Bool(detail.text_truncated))),
        ("untrustedHtml", detail.untrusted_html.as_deref().and_then(text)),
        ("htmlTruncated", Some(Val::Bool(detail.html_truncated))),
    ];
    let set = |(key, value): (&str, Option<Val>)| Some((key.to_owned(), value?));
    Val::Obj(fields.into_iter().filter_map(set).collect())
}

/// The prompt, after the thread the command was written in, if any.
async fn with_history(
    client: &ChatClient,
    command: &Val,
    detail: &MessageDetail,
    prompt: &str,
) -> Result<String, Trouble> {
    const STAGE: &str = "messageProcessing";
    let unfit = |_: &str| Trouble::other(STAGE);
    let Some(mut history) = CommandHistory::new(command).map_err(unfit)? else {
        return Ok(prompt.to_owned());
    };
    let chat_id = chat_id(detail.metadata.reference.conversation());
    let root = detail.root_message_id.as_ref().map(|root| root.as_str());
    let read = async {
        for root in [root, None] {
            let mut cursor = None;
            for _ in 0..MAX_HISTORY_PAGES {
                let page = client.history(chat_id, root, cursor).await;
                let page = page.map_err(|failure| Trouble::of(&failure, STAGE))?;
                let items: Vec<Val> = page.items.iter().map(|m| message(chat_id, m)).collect();
                let (count, more) = (page.raw_count as f64, page.next.is_some());
                let on = match root {
                    Some(_) => history.add_thread(&items, count, more),
                    None => history.add_chat(&items, count, more),
                };
                cursor = page.next.filter(|_| on == Ok(true));
                on.map_err(unfit)?;
                if cursor.is_none() {
                    break;
                }
            }
            if root.is_none() || !history.end_thread().map_err(unfit)? {
                break;
            }
        }
        history.prompt(prompt).map_err(unfit)
    };
    let read = tokio::time::timeout(HISTORY_TIMEOUT, read).await;
    read.unwrap_or_else(|_| Err(Trouble::other(STAGE)))
}

// Answers.

/// A command on its way to its chat, and to its answer.
struct Command {
    id: String,
    /// The first task of the CoC chat that the Teams chat has.
    conversation_id: String,
    workspace_id: String,
    folder: String,
    chat: SourceChat,
    /// Whether the reply quotes the command; else it goes in its thread.
    quote: bool,
    root: Option<String>,
    trigger: Trigger,
}

/// A task that ended.
struct Finished {
    id: String,
    repo_id: String,
    status: String,
    payload: Js,
}

impl From<Ended> for Finished {
    fn from(task: Ended) -> Self {
        let Ended { task_id: id, repo_id, status, payload, .. } = task;
        Self { id, repo_id, status, payload }
    }
}

#[derive(Clone)]
struct Answers(Arc<AnswersShared>);

struct AnswersShared {
    parts: Arc<Parts>,
    stop: CancellationToken,
    /// The commands that wait for their task's end.
    pending: Mutex<HashMap<String, Command>>,
    /// The last reply of each chat; the next one waits for it.
    sending: Mutex<HashMap<String, JoinHandle<()>>>,
}

impl Answers {
    /// Queues a command. Nobody knows whether one that failed is queued, so it
    /// is not tried again. One the account may no longer answer, as the Azure
    /// CLI signed in as another since the read, waits for the next read.
    async fn ask(&self, command: Command, prompt: &str) -> Result<(), Trouble> {
        let (id, chat_id) = (command.id.clone(), command.conversation_id.clone());
        if let Err(failure) = command.chat.acknowledge(&command.trigger.message_id).await {
            let trouble = Trouble::of(&failure, "chatRead");
            if trouble.is(ErrorCode::Authentication) {
                return Err(trouble);
            }
            eprintln!("[teams-own-commands] Could not mark {id} as seen ({})", trouble.code);
        }
        let workspace_id = command.workspace_id.clone();
        lock(&self.0.pending).insert(id.clone(), command);
        let queued = match &self.0.parts.launches {
            Some(launches) => {
                let (id, workspace_id, conversation_id) = (&*id, &*workspace_id, &*chat_id);
                let command = OwnCommand { id, workspace_id, conversation_id, prompt };
                launches.own_command(&command).await
            }
            None => {
                let input = json!({
                    "workspaceId": workspace_id, "id": id, "prompt": prompt,
                    "conversationId": chat_id,
                });
                let body = json!({ "input": input.to_string() });
                let node = &self.0.parts.compliance.node;
                let queued = rpc::query_and_wait(node, "teams-own-command", &body).await;
                queued.map(drop).map_err(|error| error.to_string())
            }
        };
        if let Err(error) = queued {
            lock(&self.0.pending).remove(&id);
            eprintln!("[teams-own-commands] Could not queue {id}: {error}");
            return Ok(());
        }
        // It may have been queued, and ended, before it was asked for here.
        let chats = &self.0.parts.chats;
        if let Some(task) = chats.task(&id).or_else(|| chats.task(&chat_id)) {
            let field = |key: &str| text(&task, key).to_owned();
            self.finished(&Finished {
                id: field("id"),
                repo_id: field("repoId"),
                status: field("status"),
                payload: task.prop("payload"),
            });
        }
        Ok(())
    }

    /// Sends the answer of a command whose task ended, after the ones before.
    fn finished(&self, task: &Finished) {
        if !is_terminal(&task.status) {
            return;
        }
        let command = lock(&self.0.pending).remove(text(&task.payload, "relayRequestId"));
        let Some(command) = command else { return };
        let mut chat = task.payload.prop("processId");
        if chat.is_nullish() {
            chat = Js::str(format!("{QUEUE_PREFIX}{}", task.id));
        }
        let own = task.repo_id == command.workspace_id
            && text(&task.payload, "mode") == "ask"
            && chat == Js::str(format!("{QUEUE_PREFIX}{}", command.conversation_id));
        let status = task.status.clone();
        let mut sending = lock(&self.0.sending);
        sending.retain(|_, reply| !reply.is_finished());
        let before = sending.remove(&command.conversation_id);
        let (answers, key) = (self.clone(), command.conversation_id.clone());
        let reply = tokio::spawn(async move {
            let reply = async {
                if let Some(before) = before {
                    let _ = before.await;
                }
                if own {
                    answers.reply(&command, &status).await;
                } else {
                    eprintln!("[teams-own-commands] {} ran in another chat", command.id);
                }
            };
            tokio::select! {
                biased;
                _ = answers.0.stop.cancelled() => {}
                _ = reply => {}
            }
        });
        sending.insert(key, reply);
    }

    async fn reply(&self, command: &Command, status: &str) {
        let failed = |why: &str| {
            eprintln!("[teams-own-commands] Could not answer {}: {why}", command.id);
        };
        let answer = match status {
            "failed" => FAILED.to_owned(),
            "cancelled" => CANCELLED.to_owned(),
            _ => match self.answer(command).await {
                Ok(answer) => answer,
                Err(error) => return failed(&error),
            },
        };
        let reply_to = ReplyTo {
            quote: command.quote,
            message_id: &command.trigger.message_id,
            root_message_id: command.root.as_deref(),
            text: &command.trigger.text,
        };
        let Ok(parts) = reply_parts(&reply_to, &command.id, &answer) else {
            return failed("the message can't be replied to");
        };
        let root = command.root.as_deref().unwrap_or(&command.trigger.message_id);
        let root = (!command.quote).then_some(root);
        let at = Workplace { workspace_id: &command.workspace_id, folder: &command.folder };
        let compliance = &self.0.parts.compliance;
        let sent = compliance.deliver(&command.chat, &command.trigger, &at, &parts, root).await;
        let Err(refused) = sent else { return };
        match (refused.compliance(), &refused) {
            (Some((state, reason)), _) => {
                failed(&reason);
                let held = json!({ "state": state, "reason": reason, "checkedAt": now() });
                lock(&self.0.parts.status.0).compliance = Some(held);
            }
            (None, NotSent::Failed(failure)) => {
                failed(&Trouble::of(failure, "messageProcessing").code);
            }
            (None, _) => {}
        }
    }

    /// The answer to a command, from its chat.
    async fn answer(&self, command: &Command) -> Result<String, String> {
        let chat_id = format!("{QUEUE_PREFIX}{}", command.conversation_id);
        let chat = self.0.parts.chats.chat(&chat_id).await?.ok_or("its chat is gone")?;
        let metadata = chat.prop("metadata");
        if text(&metadata, "workspaceId") != command.workspace_id
            || text(&metadata, "queueTaskId") != command.conversation_id
            || text(&chat, "type") != "chat"
        {
            return Err("its chat belongs to something else".into());
        }
        let Js::Arr(turns) = chat.prop("conversationTurns") else {
            return Err("its chat has no turns".into());
        };
        let set = |turn: &Js, key: &str| turn.prop(key).truthy();
        let asked = request_turn(&turns, &command.id)
            .filter(|at| !set(&turns[*at], "historical") && !set(&turns[*at], "displayOnly"))
            .ok_or("its chat does not have it")?;
        let answer = request_answer(&turns, Some(asked)).filter(|turn| {
            let content = text(turn, "content");
            !set(turn, "historical")
                && !set(turn, "interruptionReason")
                && !content.starts_with("Error: ")
                && !js_trim(content).is_empty()
        });
        Ok(answer.map_or_else(|| EMPTY.to_owned(), |turn| text(turn, "content").to_owned()))
    }
}
