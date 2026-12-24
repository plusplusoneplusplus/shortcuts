//! Reads what somebody writes in the WhatsApp group: the Rust side of coc's
//! `server/messaging/whatsapp-command-router.ts`. A message answers a
//! question, is a command, or goes to a chat: the one it replies to, names or
//! selected, else a new one.
//!
//! Images may come before their instructions; they wait here.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use coc_native_core::connector::commands::{parse_command, ParsedCommand, Platform};
use coc_native_core::connector::whatsapp::chunk_text;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::messaging::control::{validate, Claim};
use coc_native_core::messaging::incoming_images::IncomingImages;
use coc_native_core::messaging::pending_images::{
    Added, Context, PendingImages, Refusal, Target, MAX_IMAGES,
};
use coc_native_core::messaging::whatsapp_receipts::{Receipt, ReceiptKey};
use coc_native_core::ralph::json::Js;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::{is_or_absent, WhatsAppAnswers, MESSAGE_LIMIT};
use crate::chat_messages::values::text;
use crate::incoming_images::{prepare, ImagesFailure, IncomingImage};
use crate::messaging_channel::SendFailure;
use crate::messaging_commands::{
    chat_workspace, queued_topic, Commands, CompactTarget, Request, Selection, Style, NO_WORKSPACE,
};
use crate::question_relay::{Handled, Origin, Place, QuestionRelay, Reply};
use crate::services::queue_rows::QUEUE_PREFIX;

const PLATFORM: &str = "whatsapp";

const NO_CHAT: &str = "Selected topic is unavailable. Run `list topics` or `create topic`.";
const RELEASED: &str = "Quoted topic binding is unavailable. Select a topic or create a new one.";
const NO_TEXT: &str = "Send a message to start a chat.";
const IMAGES_WITH_COMMAND: &str =
    "Send the images with chat instructions, separately from control commands.";
const IMAGES_WAIT: &str =
    "Images received. Send instructions in your next message (within 30 minutes).";
const UNCONFIRMED: &str = "WhatsApp request admission is unconfirmed; \
                           check the conversation before retrying.";
const QUEUED_ONLY: &str = "Request was queued, but its confirmation could not be completed.";
const IMAGES_AGAIN: &str = "Could not queue the request. Send the images again with instructions.";
const TRY_AGAIN: &str = "Could not queue the request. Please try again.";

/// A message of the group.
#[derive(Clone, Default)]
pub struct Message {
    pub chat: String,
    pub id: String,
    pub text: String,
    /// Written by the account CoC is paired with.
    pub from_me: bool,
    pub quoted: Option<String>,
    pub images: Vec<Arc<dyn IncomingImage>>,
}

/// What somebody asks of a chat.
#[derive(Clone, Debug, PartialEq)]
pub struct ChatRequest {
    /// The id its task gets, which also names it in its receipt.
    pub id: String,
    pub workspace_id: String,
    pub chat_id: String,
    /// Whether the chat is there already.
    pub follow_up: bool,
    pub text: String,
    /// Unset for plain text: a chat keeps its mode.
    pub mode: Option<String>,
    /// What the images add to the task.
    pub images: Vec<(&'static str, Js)>,
}

/// Where requests go.
#[async_trait]
pub trait RequestQueue: Send + Sync {
    /// Whether a chat belongs to the bridge that started it.
    async fn controls_chats(&self) -> Result<bool, String>;

    /// The chat of a project that takes what names no other.
    async fn project_chat(&self, workspace_id: &str) -> Result<Option<String>, String>;

    /// Queues a request. If chats have a bridge, a chat without one becomes
    /// WhatsApp's, and that of another refuses.
    async fn add(&self, request: &ChatRequest) -> Result<(), NotAdded>;
}

/// Why a request was not queued.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NotAdded {
    /// It surely did not get there, for this reason.
    Refused(String),
    /// Nobody knows.
    Unknown,
}

/// Answers the commands that every bridge has.
#[async_trait]
pub trait CommandReplies: Send + Sync {
    async fn reply(&self, command: &ParsedCommand, request: &Request<'_>)
        -> Result<String, String>;
}

#[async_trait]
impl CommandReplies for Commands {
    async fn reply(
        &self,
        command: &ParsedCommand,
        request: &Request<'_>,
    ) -> Result<String, String> {
        Commands::reply(self, command, request).await
    }
}

#[derive(Clone)]
pub struct WhatsAppRequests(Arc<Shared>);

struct Shared {
    data_dir: String,
    answers: WhatsAppAnswers,
    questions: QuestionRelay,
    commands: Arc<dyn CommandReplies>,
    queue: Arc<dyn RequestQueue>,
    state: Mutex<State>,
}

/// What is kept for one connection, and only here.
#[derive(Default)]
struct State {
    /// How often a connection ended.
    resets: u64,
    /// How often a command changed the selection.
    selections: u64,
    pending: PendingImages,
    /// The images of each batch of `pending`.
    images: HashMap<u32, Vec<Arc<dyn IncomingImage>>>,
    sources: Option<Sources>,
    /// Ends with the last message on its way to a chat: they go in order.
    last: Option<oneshot::Receiver<()>>,
}

/// The messages about images that wait. A reply to one is about the same chat.
struct Sources {
    target: Target,
    keep_selection: bool,
    ids: Vec<String>,
}

impl State {
    /// Forgets the images of batches that ended.
    fn drop_ended(&mut self) {
        for ended in self.pending.take_ended() {
            self.images.remove(&ended);
        }
    }
}

/// Why a message could not be handled.
#[derive(Debug)]
enum Failure {
    /// The sender is told these.
    Pending(Refusal),
    Images(ImagesFailure),
    /// Nobody knows whether the request is in its chat.
    Unconfirmed,
    /// Only logged by kind: it may say something of the message.
    Other,
}

impl From<Refusal> for Failure {
    fn from(refusal: Refusal) -> Self {
        Failure::Pending(refusal)
    }
}

impl From<ImagesFailure> for Failure {
    fn from(failure: ImagesFailure) -> Self {
        Failure::Images(failure)
    }
}

impl From<String> for Failure {
    fn from(_: String) -> Self {
        Failure::Other
    }
}

impl From<SendFailure> for Failure {
    fn from(_: SendFailure) -> Self {
        Failure::Other
    }
}

impl WhatsAppRequests {
    pub fn new(
        data_dir: &str,
        answers: WhatsAppAnswers,
        questions: QuestionRelay,
        commands: Arc<dyn CommandReplies>,
        queue: Arc<dyn RequestQueue>,
    ) -> Self {
        let (data_dir, state) = (data_dir.to_owned(), Mutex::default());
        Self(Arc::new(Shared { data_dir, answers, questions, commands, queue, state }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The connection ended: images that wait are forgotten, and messages
    /// still on their way go nowhere.
    pub fn reset(&self) {
        let mut state = self.state();
        let (resets, selections) = (state.resets + 1, state.selections);
        *state = State { resets, selections, ..State::default() };
    }

    /// Handles one message, until `stop`. Messages for chats go one after the
    /// other, in the order of these calls, however the answers are awaited;
    /// commands don't wait.
    pub fn handle(
        &self,
        message: Message,
        stop: CancellationToken,
    ) -> impl Future<Output = Result<(), String>> + Send + 'static {
        let command = parse_command(&message.text, Some(Platform::WhatsApp), false);
        let to_chat = command.kind != "invalid" && !command.is_control();
        // Dropped once this message is done, which is all the next waits for.
        let (done, over) = oneshot::channel::<()>();
        let (resets, before) = {
            let mut state = self.state();
            let before = if to_chat { state.last.replace(over) } else { None };
            (state.resets, before)
        };
        let requests = self.clone();
        async move {
            let _done = done;
            if let Some(before) = before {
                let _ = before.await;
            }
            requests.visit(command, &message, &stop, resets).await
        }
    }

    async fn visit(
        &self,
        command: ParsedCommand,
        message: &Message,
        stop: &CancellationToken,
        resets: u64,
    ) -> Result<(), String> {
        let shared = &*self.0;
        let is_wanted = !stop.is_cancelled()
            && self.state().resets == resets
            && message.from_me
            && !message.id.is_empty()
            && !message.chat.is_empty()
            && shared.answers.0.channel.chat_key().as_ref() == Some(&message.chat)
            && !shared.answers.receipts().is_known(&message.id);
        if !is_wanted {
            return Ok(());
        }
        let context = Context {
            platform: PLATFORM.into(),
            conversation_id: message.chat.clone(),
            thread_id: None,
            // Only the paired account gets this far, and it may have no name.
            sender_id: "paired-account".into(),
        };
        let (selections, had_images) = {
            let state = self.state();
            (state.selections, state.pending.has(&context).unwrap_or_default())
        };
        let mut visit = Visit {
            requests: self,
            message,
            stop,
            resets,
            selections,
            context,
            had_images,
            stage: "question-answer",
            admitted: false,
            took_images: false,
        };
        let command = visit.with_images(command);
        match visit.run(&command).await {
            Ok(()) => Ok(()),
            Err(failure) => visit.fail(&command, failure).await,
        }
    }
}

/// One message on its way.
struct Visit<'a> {
    requests: &'a WhatsAppRequests,
    message: &'a Message,
    stop: &'a CancellationToken,
    /// What [`State`] counted when it came.
    resets: u64,
    selections: u64,
    context: Context,
    /// Whether images waited for instructions.
    had_images: bool,
    /// What is being done, for the log.
    stage: &'static str,
    /// Whether the request is in its chat.
    admitted: bool,
    /// Whether it took the images that waited.
    took_images: bool,
}

/// The chat a message goes to.
struct Route {
    target: Target,
    /// A reply to a notice leaves the selection as it is.
    keep_selection: bool,
}

/// A command selects through this, so that waiting images are dropped.
struct Selecting<'a>(&'a Visit<'a>);

impl Selecting<'_> {
    fn moves(&self) -> Result<(), String> {
        let visit = self.0;
        visit.check().map_err(Refusal::message)?;
        let mut state = visit.requests.state();
        state.selections += 1;
        state.pending.discard(&visit.context).map_err(Refusal::message)?;
        state.drop_ended();
        state.sources = None;
        Ok(())
    }
}

impl Selection for Selecting<'_> {
    fn repo(&self) -> Option<String> {
        self.0.answers().receipts().selection().selected_repo().map(str::to_owned)
    }

    fn select_repo(&self, id: &str) -> Result<(), String> {
        self.moves()?;
        self.0.answers().receipts().selection().select_repo(id)
    }

    fn topic(&self, repo_id: &str) -> Option<String> {
        self.0.answers().receipts().selection().topic(repo_id).map(str::to_owned)
    }

    fn select_topic(&self, repo_id: &str, chat_id: Option<&str>) -> Result<(), String> {
        self.moves()?;
        self.0.answers().receipts().selection().select_topic(repo_id, chat_id)
    }
}

/// `[chat]` alone, which names the chat of a message's images.
fn only_chat(args: &str) -> Option<&str> {
    let id = args.strip_prefix('[')?.strip_suffix(']')?;
    (!id.is_empty() && !id.contains(']')).then(|| js_trim(id))
}

/// Whether a task waits or runs.
fn is_live(task: &Js) -> bool {
    matches!(text(task, "status"), "queued" | "running")
}

/// Whether this task is that of a request.
fn is_task_of(task: &Js, receipt: &Receipt) -> bool {
    let payload = task.prop("payload");
    let (id, workspace) = (receipt.text("taskId"), receipt.text("workspaceId"));
    let chat = receipt.text("processId");
    text(task, "id") == id
        && text(task, "type") == "chat"
        && text(task, "repoId") == workspace
        && text(task, "processId") == chat
        && text(&payload, "kind") == "chat"
        && text(&payload, "workspaceId") == workspace
        && text(&payload, "relayRequestId") == id
        && matches!(payload.prop("processId"), Js::Undef | Js::Str(_))
        && is_or_absent(text(&payload, "processId"), chat)
}

/// Whether the bridge that has a chat is WhatsApp; a chat without one is free.
fn is_free(control: &Js) -> bool {
    if matches!(control, Js::Undef) {
        return true;
    }
    let field = |key: &str| Some(text(control, key).to_owned()).filter(|text| !text.is_empty());
    let claim = Claim {
        keys: control.js_entries().into_iter().map(|(key, _)| key.clone()).collect(),
        state: field("state"),
        source: field("source"),
        controller_key: field("controllerKey"),
        controller_label: field("controllerLabel"),
        // Nothing here could say that a thread's address is right.
        has_thread_url: control.get("externalThreadUrl").is_some(),
        thread_url: None,
    };
    !claim.has_thread_url && validate(&claim).is_ok_and(|controller| controller.source == PLATFORM)
}

impl Visit<'_> {
    fn answers(&self) -> &WhatsAppAnswers {
        &self.requests.0.answers
    }

    fn now() -> f64 {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        now.as_millis() as f64
    }

    fn check(&self) -> Result<(), Refusal> {
        if self.stop.is_cancelled() || self.requests.state().resets != self.resets {
            return Err(Refusal::Cancelled);
        }
        Ok(())
    }

    /// Images are for the chat that was selected when they came.
    fn check_images(&self) -> Result<(), Refusal> {
        let with_images = self.had_images || !self.message.images.is_empty();
        if with_images && self.requests.state().selections != self.selections {
            return Err(Refusal::BindingChanged);
        }
        Ok(())
    }

    /// With images, a chat's name alone is no text for the chat.
    fn with_images(&self, command: ParsedCommand) -> ParsedCommand {
        let chat = only_chat(&command.args)
            .filter(|_| command.kind == "chat" && !self.message.images.is_empty());
        match chat.map(str::to_owned) {
            Some(chat) => ParsedCommand {
                kind: "chat-explicit".into(),
                chat_id: Some(chat),
                args: String::new(),
                ..command
            },
            None => command,
        }
    }

    async fn reply(&mut self, text: &str) -> Result<String, Failure> {
        self.check()?;
        let stage = std::mem::replace(&mut self.stage, "send-reply");
        let channel = self.answers().0.channel.clone();
        let sent = channel.send(text, Some(&self.message.id)).await?;
        self.stage = "record-reply";
        self.answers().receipts().selection().record_outbound(&sent)?;
        self.stage = stage;
        Ok(sent)
    }

    async fn react(&self) {
        let channel = self.answers().0.channel.clone();
        if channel.react(&self.message.id).await.is_err() {
            eprintln!("[whatsapp-messaging] Reaction failed");
        }
    }

    async fn chat(&self, id: &str, workspace: Option<&str>) -> Result<Option<Js>, String> {
        let chat = self.answers().0.chats.chat(id).await?;
        Ok(chat.filter(|chat| {
            let owner = chat.prop("metadata");
            workspace.is_none_or(|workspace| text(&owner, "workspaceId") == workspace)
        }))
    }

    async fn run(&mut self, command: &ParsedCommand) -> Result<(), Failure> {
        let message = self.message;
        let with_images = !message.images.is_empty();
        if command.kind != "git-status" && !with_images && !self.had_images {
            let reply = Reply {
                chat_key: message.chat.clone(),
                message_id: message.id.clone(),
                reply_to: message.quoted.clone(),
                text: message.text.clone(),
            };
            match self.requests.0.questions.answer(PLATFORM, &reply).await {
                Handled::No => {}
                Handled::Before => return Ok(()),
                Handled::Answered => {
                    self.react().await;
                    return Ok(());
                }
                Handled::Say(text) => return self.reply(&text).await.map(drop),
            }
        }
        let is_chat = command.kind != "invalid" && !command.is_control();
        if with_images && !is_chat {
            return self.reply(IMAGES_WITH_COMMAND).await.map(drop);
        }
        if command.kind == "invalid" {
            return self.reply(&Style::WHATSAPP.invalid()).await.map(drop);
        }
        if is_chat {
            self.go_to_chat(command).await
        } else {
            self.command(command).await
        }
    }

    async fn command(&mut self, command: &ParsedCommand) -> Result<(), Failure> {
        self.stage = "reserve-command";
        {
            // The same message may have come twice.
            let mut receipts = self.answers().receipts();
            if receipts.is_known(&self.message.id) {
                return Ok(());
            }
            receipts.selection().record_outbound(&self.message.id)?;
        }
        self.react().await;
        self.stage = "command";
        // A reply to an answer is about the chat of that answer.
        let compact_target = self.message.quoted.as_ref().and_then(|quoted| {
            let receipts = self.answers().receipts();
            let (_, receipt) = receipts.find(quoted)?;
            Some(CompactTarget {
                chat_id: receipt.text("processId").into(),
                workspace_id: Some(receipt.text("workspaceId").into()),
            })
        });
        let chat_key = self.message.chat.clone();
        let request = Request {
            style: Style::WHATSAPP,
            chat_key: &self.message.chat,
            selection: &Selecting(self),
            compact_target,
            origin: Some(Origin {
                platform: PLATFORM.into(),
                place: Place { chat_key, thread_id: None },
            }),
            now: Self::now(),
        };
        let commands = self.requests.0.commands.clone();
        let text = commands.reply(command, &request).await?;
        let parts = match &*command.kind {
            "git-status" | "list-topics" => chunk_text(&text, MESSAGE_LIMIT),
            _ => vec![text],
        };
        for part in parts {
            self.reply(&part).await?;
        }
        Ok(())
    }

    /// The chat a message goes to, or what to reply instead.
    async fn route(&self, command: &ParsedCommand) -> Result<Result<Route, String>, Failure> {
        let workspaces = self.answers().0.chats.workspaces().await?;
        self.check()?;
        let exists = |id: &str| workspaces.iter().any(|workspace| text(workspace, "id") == id);
        if let Some(id) = &command.chat_id {
            let chat = self.chat(id, None).await?;
            self.check()?;
            let found = chat.and_then(|chat| {
                let owner = text(&chat.prop("metadata"), "workspaceId").to_owned();
                let id = text(&chat, "id").to_owned();
                exists(&owner).then_some(Target { workspace_id: owner, chat_id: Some(id) })
            });
            return Ok(found
                .map(|target| Route { target, keep_selection: false })
                .ok_or_else(|| format!("Chat \"{id}\" not found.")));
        }
        if let Some(quoted) = &self.message.quoted {
            let receipts = self.answers().receipts();
            if let Some((_, receipt)) = receipts.find(quoted) {
                if receipt.released() {
                    return Ok(Err(RELEASED.into()));
                }
                let target = Target {
                    workspace_id: receipt.text("workspaceId").into(),
                    chat_id: Some(receipt.text("processId").into()),
                };
                let route = Route { target, keep_selection: receipt.flag("notice") };
                let known = exists(&route.target.workspace_id);
                return Ok(if known { Ok(route) } else { Err(NO_WORKSPACE.into()) });
            }
            let state = self.requests.state();
            let of = state.sources.as_ref().filter(|sources| sources.ids.contains(quoted));
            if let Some(sources) = of {
                let (target, keep_selection) = (sources.target.clone(), sources.keep_selection);
                let known = exists(&target.workspace_id);
                let route = Route { target, keep_selection };
                return Ok(if known { Ok(route) } else { Err(NO_WORKSPACE.into()) });
            }
        }
        let (repo, mut chat_id) = {
            let mut receipts = self.answers().receipts();
            let selection = receipts.selection();
            let repo = chat_workspace(&workspaces, selection.selected_repo());
            let Some(repo) = repo.map(|repo| text(repo, "id").to_owned()) else {
                return Ok(Err(NO_WORKSPACE.into()));
            };
            let chat = selection.topic(&repo).map(str::to_owned);
            (repo, chat)
        };
        if chat_id.is_none() && command.mode.is_none() && self.message.quoted.is_none() {
            chat_id = self.requests.0.queue.project_chat(&repo).await?;
            self.check()?;
        }
        let target = Target { workspace_id: repo, chat_id };
        Ok(Ok(Route { target, keep_selection: false }))
    }

    /// Whether the chat takes a request: it is saved, or its first task waits
    /// or runs.
    async fn is_available(&self, chat_id: &str, workspace: &str) -> Result<bool, Failure> {
        let chats = self.answers().0.chats.clone();
        let saved = self.chat(chat_id, Some(workspace)).await?.is_some();
        self.check()?;
        if saved {
            return Ok(true);
        }
        let first = chat_id.strip_prefix(QUEUE_PREFIX).and_then(|id| chats.task(id));
        let first = first
            .filter(|task| queued_topic(task).is_some_and(|topic| topic.workspace_id == workspace));
        let asked = || {
            let receipts = self.answers().receipts();
            let mut asked = receipts.entries().map(|(_, row)| row).filter(|row| {
                !row.released()
                    && row.text("processId") == chat_id
                    && row.text("workspaceId") == workspace
            });
            asked.find_map(|row| {
                let task = chats.task(row.text("taskId"));
                task.filter(|task| is_task_of(task, row) && is_live(task))
            })
        };
        let Some(task) = first.or_else(asked) else {
            // It may have been saved meanwhile.
            let saved = self.chat(chat_id, Some(workspace)).await?.is_some();
            self.check()?;
            return Ok(saved);
        };
        let controlled = self.requests.0.queue.controls_chats().await?;
        self.check()?;
        if controlled && !is_free(&task.prop("botControl")) {
            return Err(Failure::Other);
        }
        Ok(true)
    }

    async fn go_to_chat(&mut self, command: &ParsedCommand) -> Result<(), Failure> {
        self.stage = "chat-routing";
        let route = match self.route(command).await? {
            Ok(route) => route,
            Err(instead) => return self.reply(&instead).await.map(drop),
        };
        if command.args.is_empty() && self.message.images.is_empty() {
            return self.reply(NO_TEXT).await.map(drop);
        }
        if let Some(chat) = &route.target.chat_id {
            if !self.is_available(chat, &route.target.workspace_id).await? {
                return self.reply(NO_CHAT).await.map(drop);
            }
        }
        self.check_images()?;
        if command.args.is_empty() {
            return self.keep_images(route).await;
        }
        self.check()?;
        let images = self.take_images(&route.target)?;
        self.ask(command, route, images).await
    }

    /// Keeps the images of a message until their instructions come.
    async fn keep_images(&mut self, route: Route) -> Result<(), Failure> {
        let message = self.message;
        {
            let mut state = self.requests.state();
            let count = message.images.len();
            let now = Self::now();
            let added = state.pending.add(&self.context, &route.target, &message.id, count, now);
            state.drop_ended();
            let Added::Batch(batch) = added? else { return Ok(()) };
            state.images.entry(batch).or_default().extend(message.images.iter().cloned());
            if state.sources.as_ref().is_none_or(|sources| sources.target != route.target) {
                let Route { target, keep_selection } = route;
                state.sources = Some(Sources { target, keep_selection, ids: Vec::new() });
            }
            if let Some(sources) = &mut state.sources {
                sources.ids.push(message.id.clone());
            }
        }
        self.answers().receipts().selection().record_outbound(&message.id)?;
        let told = self.reply(IMAGES_WAIT).await?;
        self.check()?;
        self.check_images()?;
        if let Some(sources) = &mut self.requests.state().sources {
            sources.ids.push(told);
        }
        Ok(())
    }

    /// The images that waited for this message, then its own.
    fn take_images(&mut self, target: &Target) -> Result<TakenImages, Failure> {
        let own = &self.message.images;
        let mut state = self.requests.state();
        let now = Self::now();
        if state.pending.count(&self.context, target, now)? + own.len() > MAX_IMAGES {
            return Err(Refusal::BatchLimit.into());
        }
        let taken = state.pending.take(&self.context, target, now);
        state.drop_ended();
        let waited = taken?.and_then(|batch| state.images.remove(&batch)).unwrap_or_default();
        self.took_images = !waited.is_empty();
        let sources = if self.took_images { state.sources.take() } else { None };
        Ok(TakenImages {
            images: waited.into_iter().chain(own.iter().cloned()).collect(),
            messages: sources.map(|sources| sources.ids),
        })
    }

    async fn ask(
        &mut self,
        command: &ParsedCommand,
        route: Route,
        taken: TakenImages,
    ) -> Result<(), Failure> {
        let id = uuid::Uuid::new_v4().to_string();
        let Target { workspace_id, chat_id } = route.target;
        let request = ChatRequest {
            follow_up: chat_id.is_some(),
            chat_id: chat_id.unwrap_or_else(|| format!("{QUEUE_PREFIX}{id}")),
            workspace_id,
            text: command.args.clone(),
            mode: command.mode.clone(),
            images: Vec::new(),
            id,
        };
        let mut receipt = vec![
            ("groupJid", Js::str(&self.message.chat)),
            ("workspaceId", Js::str(&request.workspace_id)),
            ("processId", Js::str(&request.chat_id)),
            ("taskId", Js::str(&request.id)),
            ("inboundId", Js::str(&self.message.id)),
            ("outboundIds", Js::Arr(Vec::new())),
            ("nextPart", Js::Num(0.0)),
            ("status", Js::str("queued")),
        ];
        let messages = taken.messages.as_ref();
        receipt.extend(
            messages.map(|ids| ("sourceMessageIds", Js::Arr(ids.iter().map(Js::str).collect()))),
        );
        receipt.push(("admissionPending", Js::Bool(true)));
        let receipt = Receipt(Js::obj(receipt));

        self.stage = "chat-admission";
        let (chat, workspace) = (request.chat_id.clone(), request.workspace_id.clone());
        let task = request.id.clone();
        let Some(admitting) = self.answers().start_admission(receipt.clone())? else {
            return Ok(());
        };
        let key = admitting.key;
        self.admit(key, &receipt, request, &taken.images).await?;
        drop(admitting);
        self.admitted = true;
        self.stage = "post-admission";
        if !route.keep_selection {
            let mut receipts = self.answers().receipts();
            receipts.selection().select_topic(&workspace, Some(&chat))?;
        }
        // It may have ended before its receipt said that it was admitted.
        let answers = self.answers().clone();
        tokio::spawn(async move {
            if answers.finished(&task).await.is_err() {
                eprintln!("[whatsapp-answer-relay] Could not reconcile queued request");
            }
        });
        self.react().await;
        Ok(())
    }

    /// Queues a request that has a receipt. One that surely did not get there
    /// loses it, so that the message can be sent again.
    async fn admit(
        &self,
        key: ReceiptKey,
        receipt: &Receipt,
        mut request: ChatRequest,
        images: &[Arc<dyn IncomingImage>],
    ) -> Result<(), Failure> {
        let mut saved = None;
        let added = self.queue(&mut request, images, &mut saved).await;
        if let Err(failure) = added {
            let arrived = self.answers().arrived(receipt).await;
            if !arrived.map_err(|_| Failure::Unconfirmed)? {
                if matches!(failure, Failure::Unconfirmed) {
                    return Err(failure);
                }
                self.answers().receipts().discard(key).map_err(|_| Failure::Unconfirmed)?;
                if let Some(saved) = saved {
                    saved.discard();
                }
                return Err(failure);
            }
            eprintln!("[whatsapp-messaging] Request admitted but queue notification failed");
        }
        if !matches!(self.answers().settle(key).await, Ok(true)) {
            eprintln!("[whatsapp-bindings] Admission proof unavailable; receipt remains pending");
        }
        Ok(())
    }

    async fn queue(
        &self,
        request: &mut ChatRequest,
        images: &[Arc<dyn IncomingImage>],
        saved: &mut Option<IncomingImages>,
    ) -> Result<(), Failure> {
        self.check()?;
        let shared = &*self.requests.0;
        if !images.is_empty() {
            let prepared =
                prepare(&shared.data_dir, &request.workspace_id, images, self.stop).await?;
            request.images = prepared.task_fields();
            *saved = Some(prepared);
            self.check()?;
        }
        shared.queue.add(request).await.map_err(|failure| match failure {
            NotAdded::Refused(_) => Failure::Other,
            NotAdded::Unknown => Failure::Unconfirmed,
        })
    }

    /// Tells the sender what went wrong.
    async fn fail(&mut self, command: &ParsedCommand, failure: Failure) -> Result<(), String> {
        let lost_images = self.had_images
            && !command.args.is_empty()
            && matches!(failure, Failure::Pending(Refusal::Expired | Refusal::BindingChanged));
        if lost_images {
            self.requests.state().sources = None;
        }
        if !self.admitted && (self.took_images || lost_images) {
            self.answers().receipts().selection().record_outbound(&self.message.id)?;
        }
        if self.check().is_err() {
            return Ok(());
        }
        let text = match failure {
            Failure::Pending(refusal) => refusal.message(),
            Failure::Images(failure) => failure.message(),
            Failure::Unconfirmed | Failure::Other => {
                eprintln!(
                    "[whatsapp-messaging] Unable to handle inbound message: {} during {}",
                    command.kind, self.stage
                );
                match failure {
                    Failure::Unconfirmed => UNCONFIRMED,
                    _ if self.admitted => QUEUED_ONLY,
                    _ if self.took_images => IMAGES_AGAIN,
                    _ => TRY_AGAIN,
                }
                .to_owned()
            }
        };
        let replied = self.reply(&text).await;
        replied.map(drop).map_err(|_| "Could not reply to a WhatsApp message".to_owned())
    }
}

/// The images of a request, and the messages they came with.
struct TakenImages {
    images: Vec<Arc<dyn IncomingImage>>,
    messages: Option<Vec<String>>,
}
