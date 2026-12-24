//! Reads what somebody writes in the Teams channel: the Rust side of coc's
//! `server/messaging/teams-command-router.ts`, and of the order in which
//! `teams-messaging-handler.ts` looks at a message. A message answers a
//! question, is a command, or goes to the chat that the channel is bound to;
//! nothing can be selected in the channel.
//!
//! Images may come before their instructions; they wait here.
//!
//! Not used yet: Node reads the messages.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;
use coc_native_core::connector::commands::{parse_command, ParsedCommand, Platform};
use coc_native_core::connector::whatsapp::chunk_text;
use coc_native_core::executors::{is_js_whitespace, js_trim};
use coc_native_core::messaging::incoming_images::IncomingImages;
use coc_native_core::messaging::pending_images::{
    Added, Context, PendingImages, Refusal, Target as ImageTarget, MAX_IMAGES, TTL_MS,
};
use coc_native_core::messaging::teams::code_span;
use coc_native_core::messaging::teams_receipts::{Admission, Admitted};
use coc_native_core::messaging::teams_state::{ChannelBinding, ChannelIdentity};
use tokio_util::sync::CancellationToken;

use super::bindings::{BindingFailure, ChannelBindings};
use super::{Enabled, Target, TeamsAnswers};
use crate::incoming_images::{prepare, ImagesFailure, IncomingImage};
use crate::messaging_commands::{CompactTarget, Request, Selection, Style};
use crate::question_relay::{Handled, Origin, Place, QuestionRelay, Reply};
use crate::services::pull_request_cache::now_ms;
use crate::whatsapp_answers::requests::{ChatRequest, CommandReplies, NotAdded, RequestQueue};

const PLATFORM: &str = "teams";
/// The longest part of a long reply.
const PART_LIMIT: usize = 3000;
/// Instructions remembered after they took their images.
const MAX_CONSUMED: usize = 2000;

const BINDING_USAGE: &str = "Use `/binding show` or `/binding set <workspace-id> <chat-id>`.";
const BINDING_FAILED: &str =
    "Channel binding unavailable. Check the workspace, chat and Teams account.";
const NO_BINDING: &str = "No channel binding. Configure it in the dashboard or use \
                          `/binding set <workspace-id> <chat-id>`.";
const NOT_BOUND: &str = "Channel binding is not configured. Configure it in the dashboard or use \
                         `/binding set <workspace-id> <chat-id>`.";
const NO_TEXT: &str = "❌ Send a message to start a chat.";
const ANSWERS_OFF: &str =
    "Teams answer relay is unavailable. Enable it before using the channel binding.";
const IMAGES_WITH_COMMAND: &str =
    "Send the images with chat instructions, separately from control commands.";
const IMAGES_WAIT: &str = "Images received. Send instructions here within 30 minutes.";
const THREAD_FAILED: &str =
    "❌ Teams thread target is unavailable. Retry the command or question shortly.";
const UNCONFIRMED: &str =
    "❌ The request may be queued already. Check the conversation before retrying.";
const TRY_AGAIN: &str = "❌ Unable to accept the request. Please try again later.";

/// A message of the channel.
#[derive(Clone, Default)]
pub struct Message {
    pub channel: String,
    pub id: String,
    /// The first message of the thread it is a reply in.
    pub thread: Option<String>,
    pub text: String,
    pub sender_id: Option<String>,
    pub sender_name: Option<String>,
    /// Written by a bot, not a person.
    pub by_bot: bool,
    /// When it was written, in milliseconds since 1970.
    pub at: Option<f64>,
    /// It was written before CoC connected.
    pub is_replay: bool,
    /// It was only read again to learn what its thread had selected.
    pub is_selection_replay: bool,
    pub images: Vec<Arc<dyn IncomingImage>>,
}

impl Message {
    /// The thread that replies to it go in.
    fn root(&self) -> &str {
        self.thread.as_deref().unwrap_or(&self.id)
    }

    fn sender(&self) -> &str {
        self.sender_id.as_deref().unwrap_or_default()
    }

    /// `/binding`, and what follows it.
    fn binding_command(&self) -> Option<Vec<&str>> {
        let mut words = self.text.split(is_js_whitespace).filter(|word| !word.is_empty());
        let first = words.next()?;
        let name = first.strip_prefix('/').unwrap_or(first);
        name.eq_ignore_ascii_case("binding").then(|| words.collect())
    }

    fn command(&self) -> ParsedCommand {
        parse_command(&self.text, Some(Platform::Teams), true)
    }
}

/// The connection the messages come from.
#[async_trait]
pub trait RequestConnection: Send + Sync {
    /// The channel as the signed-in account sees it, while it is connected.
    fn identity(&self) -> Option<ChannelIdentity>;

    /// Whether this is the account CoC is signed in with.
    fn is_own_account(&self, sender_id: &str) -> bool;

    /// Shows on a message that CoC has read it.
    async fn react(&self, message_id: &str) -> Result<(), String>;

    /// Records what became of a message.
    fn event(&self, kind: &'static str);
}

/// What the messages go through.
pub struct Parts {
    pub data_dir: String,
    pub answers: TeamsAnswers,
    pub questions: QuestionRelay,
    pub commands: Arc<dyn CommandReplies>,
    pub queue: Arc<dyn RequestQueue>,
    pub connection: Arc<dyn RequestConnection>,
    pub bindings: Arc<ChannelBindings>,
    /// Whether CoC reacts to every message it reads, as the settings say now.
    pub reacts: Enabled,
}

#[derive(Clone)]
pub struct TeamsRequests(Arc<Shared>);

struct Shared {
    parts: Parts,
    state: Mutex<State>,
}

/// What is kept for one connection, and only here.
#[derive(Default)]
struct State {
    /// Ends with the connection.
    stop: CancellationToken,
    pending: PendingImages,
    /// The images of each batch of `pending`.
    images: HashMap<u32, Vec<Arc<dyn IncomingImage>>>,
    frames: Vec<Frame>,
    /// Instructions that took their images, and when each is forgotten. One
    /// that comes again must not go to the chat without them.
    consumed: VecDeque<([String; 4], f64)>,
    /// Messages of a thread, or of one person outside threads, go in order.
    turns: HashMap<[String; 3], Arc<tokio::sync::Mutex<()>>>,
}

/// Images sent outside a thread. Their instructions may come outside one too,
/// or as a reply to any of them.
#[derive(Clone)]
struct Frame {
    context: Context,
    target: ImageTarget,
    roots: Vec<String>,
    /// The sender's newest, which messages outside a thread are about.
    is_latest: bool,
}

impl State {
    /// Forgets the images of batches that ended.
    fn drop_ended(&mut self) {
        for ended in self.pending.take_ended() {
            self.images.remove(&ended);
        }
        let pending = &self.pending;
        self.frames.retain(|frame| pending.has(&frame.context).unwrap_or_default());
    }

    fn frame(&mut self, message: &Message) -> Option<&mut Frame> {
        self.frames.iter_mut().find(|frame| {
            let is_meant = match &message.thread {
                Some(thread) => frame.roots.contains(thread),
                None => frame.is_latest,
            };
            is_meant
                && frame.context.conversation_id == message.channel
                && frame.context.sender_id == message.sender()
        })
    }

    /// Where the images that a message is about wait.
    fn context(&mut self, message: &Message) -> Context {
        self.frame(message).map(|frame| frame.context.clone()).unwrap_or_else(|| Context {
            platform: PLATFORM.into(),
            conversation_id: message.channel.clone(),
            thread_id: message.thread.clone(),
            sender_id: message.sender().into(),
        })
    }

    fn has_images_for(&mut self, message: &Message) -> bool {
        let context = self.context(message);
        self.pending.has(&context).unwrap_or_default()
    }

    fn was_consumed(&mut self, message: &Message) -> bool {
        let now = now_ms();
        self.consumed.retain(|(_, forgotten_at)| *forgotten_at > now);
        let key = instruction_key(message);
        self.consumed.iter().any(|(consumed, _)| *consumed == key)
    }

    /// Whether a message says what to do with images that came before it.
    fn is_instruction(&mut self, message: &Message) -> bool {
        let command = message.command();
        !message.sender().is_empty()
            && !message.by_bot
            && !message.is_replay
            && !message.is_selection_replay
            && matches!(&*command.kind, "chat" | "chat-explicit")
            && !command.args.is_empty()
            && (self.has_images_for(message) || self.was_consumed(message))
    }
}

fn instruction_key(message: &Message) -> [String; 4] {
    let thread = message.thread.clone().unwrap_or_default();
    [message.channel.clone(), thread, message.sender().into(), message.id.clone()]
}

/// Why a message could not be handled.
#[derive(Debug)]
enum Failure {
    /// The sender is told this.
    Told(String),
    /// The sender is told that something failed.
    Other(String),
    /// Nobody knows whether the request was queued.
    Unconfirmed,
}

impl From<Refusal> for Failure {
    fn from(refusal: Refusal) -> Self {
        Failure::Told(refusal.message())
    }
}

impl From<ImagesFailure> for Failure {
    fn from(failure: ImagesFailure) -> Self {
        Failure::Told(failure.message())
    }
}

impl From<BindingFailure> for Failure {
    fn from(failure: BindingFailure) -> Self {
        match failure {
            BindingFailure::Failed(error) => Failure::Other(error),
            unavailable => Failure::Told(unavailable.message()),
        }
    }
}

impl From<String> for Failure {
    fn from(error: String) -> Self {
        Failure::Other(error)
    }
}

/// The channel has one chat, so nothing is selected.
struct Fixed;

impl Selection for Fixed {
    fn repo(&self) -> Option<String> {
        None
    }

    fn select_repo(&self, _: &str) -> Result<(), String> {
        Err("Nothing can be selected in this channel".into())
    }

    fn topic(&self, _: &str) -> Option<String> {
        None
    }

    fn select_topic(&self, _: &str, _: Option<&str>) -> Result<(), String> {
        Err("Nothing can be selected in this channel".into())
    }
}

impl TeamsRequests {
    pub fn new(parts: Parts) -> Self {
        Self(Arc::new(Shared { parts, state: Mutex::default() }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The connection ended: images that wait are forgotten, and messages
    /// still on their way go nowhere.
    pub fn reset(&self) {
        let ended = std::mem::take(&mut *self.state());
        ended.stop.cancel();
    }

    /// Handles one message. The answers must have been
    /// [restored](TeamsAnswers::restore) before.
    pub async fn handle(&self, message: &Message) -> Result<(), String> {
        let thread = message.thread.clone();
        let sender = message.sender_id.clone().or(message.sender_name.clone());
        let sender = if thread.is_some() { None } else { sender };
        let key = [message.channel.clone(), thread.unwrap_or_default(), sender.unwrap_or_default()];
        let (stop, turn) = {
            let mut state = self.state();
            // Nobody has or waits for a turn that is only kept here.
            state.turns.retain(|_, turn| Arc::strong_count(turn) > 1);
            (state.stop.clone(), state.turns.entry(key).or_default().clone())
        };
        let _turn = turn.lock().await;
        let parts = &self.0.parts;
        let target = parts.answers.0.channel.target();
        let Some(target) = target.filter(|target| target.channel == message.channel) else {
            return Ok(());
        };
        let visit = Visit { requests: self, parts, message, target, stop };
        if visit.stop.is_cancelled() || visit.is_known() {
            return Ok(());
        }
        visit.show_read();
        if visit.answers_question().await? {
            return Ok(());
        }
        let _exclusive = parts.bindings.exclusive().await;
        if !visit.stop.is_cancelled() {
            visit.route().await;
        }
        Ok(())
    }
}

/// One message on its way.
struct Visit<'a> {
    requests: &'a TeamsRequests,
    parts: &'a Parts,
    message: &'a Message,
    target: Target,
    stop: CancellationToken,
}

impl Visit<'_> {
    fn ids<'a>(&'a self, id: &'a str) -> [&'a str; 3] {
        [&self.target.team, &self.target.channel, id]
    }

    fn is_known(&self) -> bool {
        let answers_only = !(self.parts.answers.0.enabled)();
        self.parts.answers.receipts().has_message(self.ids(&self.message.id), answers_only)
    }

    fn is_known_command(&self) -> bool {
        let thread = self.ids(self.message.root());
        self.parts.answers.receipts().has_command(thread, &self.message.id)
    }

    /// Whether this is the first time a command comes.
    fn take_command(&self) -> Result<bool, String> {
        if self.is_known_command() {
            return Ok(false);
        }
        let thread = self.ids(self.message.root());
        self.parts.answers.receipts().record_command(thread, &self.message.id)?;
        Ok(true)
    }

    /// Reacts to the message, if CoC does that with all it reads.
    fn show_read(&self) {
        let message = self.message;
        let is_in_thread = message.thread.as_ref().is_none_or(|thread| {
            let Target { team, channel } = &self.target;
            (self.parts.answers.0.enabled)()
                && self.parts.answers.receipts().thread_roots(team, channel).contains(thread)
        });
        let is_command = message.thread.is_some() && self.is_known_command();
        if (self.parts.reacts)()
            && !js_trim(&message.text).is_empty()
            && !message.by_bot
            && !message.is_replay
            && !is_command
            && is_in_thread
        {
            let (connection, id) = (self.parts.connection.clone(), message.id.clone());
            tokio::spawn(async move { react(&*connection, &id).await });
        }
    }

    /// Hands the message to the question it answers, if there is one.
    async fn answers_question(&self) -> Result<bool, String> {
        let message = self.message;
        let is_answer = (self.parts.answers.0.enabled)()
            && !message.text.is_empty()
            && message.images.is_empty()
            && !message.by_bot
            && !message.is_replay
            && !message.is_selection_replay
            && message.binding_command().is_none()
            && message.command().kind == "chat"
            // Also without the slash that commands need in a channel.
            && parse_command(&message.text, None, false).kind != "git-status"
            && !self.requests.state().is_instruction(message);
        if !is_answer {
            return Ok(false);
        }
        let reply = Reply {
            chat_key: self.target.chat_key(),
            message_id: message.id.clone(),
            reply_to: message.thread.clone(),
            text: message.text.clone(),
        };
        let answers = &self.parts.answers;
        match self.parts.questions.answer(PLATFORM, &reply).await {
            Handled::No => return Ok(false),
            Handled::Before => {}
            Handled::Answered => {
                if !(self.parts.reacts)() {
                    react(&*self.parts.connection, &message.id).await;
                }
            }
            Handled::Say(text) => {
                let said = answers.post(&self.target, &text, false, Some(message.root())).await;
                said.map_err(super::SendFailure::message)?;
            }
        }
        if let Some((thread, at)) = message.thread.as_ref().zip(message.at) {
            answers.receipts().record_seen(self.ids(thread), &message.id, at)?;
        }
        Ok(true)
    }

    /// Replies in the thread of the message. A reply that Teams does not take
    /// is only logged: there is no other way to tell the sender.
    async fn reply(&self, text: &str) {
        self.parts.connection.event("reply-attempt");
        let sent = self.parts.answers.post(&self.target, text, false, Some(self.message.root()));
        if let Err(failure) = sent.await {
            eprintln!("[teams-messaging] Failed to send reply: {}", failure.message());
        }
    }

    /// The binding of the channel, while the connection stays the same.
    async fn binding(&self) -> Result<Option<ChannelBinding>, BindingFailure> {
        let connection = &self.parts.connection;
        let Some(identity) = connection.identity() else { return Ok(None) };
        if identity.channel_id != self.message.channel {
            return Ok(None);
        }
        let found = self.parts.bindings.resolve(&identity).await?;
        let is_current = connection.identity().as_ref() == Some(&identity);
        Ok(found.filter(|_| is_current).map(|(binding, _)| binding))
    }

    async fn route(&self) {
        let message = self.message;
        let (is_consumed, is_instruction, has_images) = {
            let mut state = self.requests.state();
            let is_instruction = state.is_instruction(message);
            let waits = message.thread.is_some() && state.has_images_for(message);
            (state.was_consumed(message), is_instruction, waits)
        };
        if message.by_bot || message.is_selection_replay || is_consumed {
            return;
        }
        let with_images = !message.images.is_empty();
        if let Some(words) = message.binding_command() {
            if !with_images && !message.is_replay {
                self.binding_command(&words).await;
            }
            return;
        }
        if message.is_replay && (with_images || has_images) {
            return;
        }
        let Err(failure) = self.request(is_instruction).await else { return };
        if self.stop.is_cancelled() {
            return;
        }
        self.parts.connection.event("dispatch-failed");
        let text = match failure {
            Failure::Told(text) => text,
            Failure::Unconfirmed => UNCONFIRMED.into(),
            Failure::Other(error) => {
                eprintln!("[teams-messaging] Unable to handle a message: {error}");
                if message.thread.is_some() && (self.parts.answers.0.enabled)() {
                    THREAD_FAILED.into()
                } else if with_images || is_instruction {
                    TRY_AGAIN.into()
                } else {
                    format!("❌ Error: {error}")
                }
            }
        };
        self.reply(&text).await;
    }

    async fn binding_command(&self, words: &[&str]) {
        let set = match words {
            [show] if show.eq_ignore_ascii_case("show") => None,
            [set, workspace, chat] if set.eq_ignore_ascii_case("set") => Some((*workspace, *chat)),
            _ => return self.reply(BINDING_USAGE).await,
        };
        let done = async {
            if !self.take_command()? {
                return Ok(None);
            }
            if let Some((workspace, chat)) = set {
                self.bind(workspace, chat).await?;
            }
            let binding = self.binding().await.map_err(BindingFailure::message)?;
            Ok::<_, String>(Some(binding.map_or(NO_BINDING.into(), |binding| {
                let [workspace, chat] =
                    [&binding.workspace_id, &binding.process_id].map(|id| code_span(id));
                format!("Channel binding: {workspace} / {chat}.")
            })))
        };
        match done.await {
            Ok(None) => {}
            Ok(Some(text)) => self.reply(&text).await,
            Err(error) => {
                eprintln!("[teams-messaging] Channel binding command failed: {error}");
                self.reply(BINDING_FAILED).await;
            }
        }
    }

    /// Only the account CoC is signed in with may say where messages go.
    async fn bind(&self, workspace: &str, chat: &str) -> Result<(), String> {
        let connection = &self.parts.connection;
        let identity = connection.identity().filter(|of| of.channel_id == self.message.channel);
        let is_own = connection.is_own_account(self.message.sender());
        let identity =
            identity.filter(|_| is_own).ok_or("Teams binding authorization unavailable.")?;
        let is_current = || connection.identity().as_ref() == Some(&identity);
        let binding = ChannelBinding {
            identity: identity.clone(),
            workspace_id: workspace.into(),
            process_id: chat.into(),
        };
        self.parts.bindings.bind(&binding, is_current).await.map_err(BindingFailure::message)
    }

    async fn request(&self, is_instruction: bool) -> Result<(), Failure> {
        let message = self.message;
        let command = message.command();
        if message.images.is_empty() && !is_instruction {
            return self.run(&command, Vec::new()).await;
        }
        if command.kind == "invalid" || command.is_control() {
            self.reply(IMAGES_WITH_COMMAND).await;
            return Ok(());
        }
        // `[chat]` alone names a chat, which the channel has already.
        let names_chat = message.thread.is_none() && command.kind == "chat" && {
            let id = command.args.strip_prefix('[').and_then(|args| args.strip_suffix(']'));
            id.is_some_and(|id| !id.is_empty() && !id.contains(']'))
        };
        if !message.images.is_empty() && (command.args.is_empty() || names_chat) {
            return self.keep_images().await;
        }
        let images = if is_instruction { self.take_images().await? } else { Vec::new() };
        self.run(&command, images).await
    }

    /// The chat that images are for.
    async fn image_target(&self) -> Result<ImageTarget, Failure> {
        let binding = self.binding().await?.ok_or(BindingFailure::Unavailable)?;
        if self.stop.is_cancelled() {
            return Err(Refusal::Cancelled.into());
        }
        Ok(ImageTarget { workspace_id: binding.workspace_id, chat_id: Some(binding.process_id) })
    }

    /// Keeps the images of a message until their instructions come.
    async fn keep_images(&self) -> Result<(), Failure> {
        let message = self.message;
        if message.thread.is_none() && self.is_known_command() {
            return Ok(());
        }
        let target = self.image_target().await?;
        {
            let mut state = self.requests.state();
            let is_new = message.thread.is_none()
                && state.frame(message).is_none_or(|frame| frame.target != target);
            let mut context = state.context(message);
            if is_new {
                context.thread_id = Some(message.id.clone());
            }
            let count = message.images.len();
            let added = state.pending.add(&context, &target, &message.id, count, now_ms());
            state.drop_ended();
            let Added::Batch(batch) = added? else { return Ok(()) };
            state.images.entry(batch).or_default().extend(message.images.iter().cloned());
            if is_new {
                if let Some(older) = state.frame(message) {
                    older.is_latest = false;
                }
                state.frames.push(Frame { context, target, roots: Vec::new(), is_latest: true });
            }
            if message.thread.is_none() {
                if let Some(frame) = state.frame(message) {
                    frame.roots.push(message.id.clone());
                }
            }
        }
        self.reply(IMAGES_WAIT).await;
        Ok(())
    }

    /// The images that waited for this message.
    async fn take_images(&self) -> Result<Vec<Arc<dyn IncomingImage>>, Failure> {
        let message = self.message;
        let target = self.image_target().await?;
        let mut state = self.requests.state();
        let (context, now) = (state.context(message), now_ms());
        if state.pending.count(&context, &target, now)? + message.images.len() > MAX_IMAGES {
            return Err(Refusal::BatchLimit.into());
        }
        state.consumed.push_back((instruction_key(message), now + TTL_MS));
        if state.consumed.len() > MAX_CONSUMED {
            state.consumed.pop_front();
        }
        let taken = state.pending.take(&context, &target, now);
        state.drop_ended();
        Ok(taken?.and_then(|batch| state.images.remove(&batch)).unwrap_or_default())
    }

    /// Does what a message says; `images` came before it.
    async fn run(
        &self,
        command: &ParsedCommand,
        images: Vec<Arc<dyn IncomingImage>>,
    ) -> Result<(), Failure> {
        let style = Style::TEAMS_FIXED_CHANNEL;
        if command.kind != "chat" {
            self.parts.connection.event("dispatch-command");
            if !self.take_command()? {
                return Ok(());
            }
        }
        if !matches!(&*command.kind, "chat" | "help" | "quota" | "git-status" | "compact") {
            self.reply(&format!("❌ {}", style.invalid())).await;
            return Ok(());
        }
        let is_about_chat = matches!(&*command.kind, "chat" | "compact");
        let binding = if is_about_chat { self.binding().await? } else { None };
        if is_about_chat && binding.is_none() {
            self.reply(NOT_BOUND).await;
            return Ok(());
        }
        if let Some(binding) = binding.as_ref().filter(|_| command.kind == "chat") {
            return self.go_to_chat(command, binding, images).await;
        }
        let chat_key = self.target.chat_key();
        let request = Request {
            style,
            chat_key: &chat_key,
            selection: &Fixed,
            compact_target: binding.map(|binding| CompactTarget {
                chat_id: binding.process_id,
                workspace_id: Some(binding.workspace_id),
            }),
            origin: Some(Origin {
                platform: PLATFORM.into(),
                place: Place {
                    chat_key: chat_key.clone(),
                    thread_id: Some(self.message.root().into()),
                },
            }),
            now: now_ms(),
        };
        let text = self.parts.commands.reply(command, &request).await?;
        let parts = match &*command.kind {
            "git-status" => chunk_text(&text, PART_LIMIT),
            _ => vec![text],
        };
        for part in parts {
            self.reply(&part).await;
        }
        Ok(())
    }

    async fn go_to_chat(
        &self,
        command: &ParsedCommand,
        binding: &ChannelBinding,
        waited: Vec<Arc<dyn IncomingImage>>,
    ) -> Result<(), Failure> {
        let answers = &self.parts.answers;
        if command.args.is_empty() {
            self.reply(NO_TEXT).await;
            return Ok(());
        }
        if !(answers.0.enabled)() {
            self.reply(ANSWERS_OFF).await;
            return Ok(());
        }
        let ChannelBinding { workspace_id, process_id, .. } = binding;
        let request = ChatRequest {
            id: uuid::Uuid::new_v4().to_string(),
            workspace_id: workspace_id.clone(),
            chat_id: process_id.clone(),
            follow_up: true,
            text: command.args.clone(),
            mode: command.mode.clone(),
            images: Vec::new(),
        };
        let admitted = {
            let admission = Admission {
                workspace_id: workspace_id.clone(),
                team_id: self.target.team.clone(),
                channel_id: self.target.channel.clone(),
                message_id: self.message.id.clone(),
                root_id: self.message.root().into(),
                task_id: request.id.clone(),
                process_id: process_id.clone(),
                request_id: Some(request.id.clone()),
                admission_only: false,
                pending: false,
            };
            answers.receipts().admit(&admission, now_ms())?
        };
        let Admitted::New(file) = admitted else { return Ok(()) };
        let images: Vec<_> = waited.into_iter().chain(self.message.images.clone()).collect();
        self.admit(&file, binding, request, &images).await?;
        self.parts.connection.event("dispatch-follow-up");
        let acknowledged = answers.acknowledged_message(self.ids(&self.message.id)).await;
        if let Err(error) = acknowledged {
            eprintln!("[teams-messaging] Could not reconcile an admitted request: {error}");
        }
        Ok(())
    }

    /// Queues a request that has a receipt. One that surely did not get there
    /// loses it, so that the message can be sent again.
    async fn admit(
        &self,
        file: &str,
        binding: &ChannelBinding,
        mut request: ChatRequest,
        images: &[Arc<dyn IncomingImage>],
    ) -> Result<(), Failure> {
        let mut saved = None;
        let queued = self.queue(binding, &mut request, images, &mut saved).await;
        let Err(failure) = queued else { return Ok(()) };
        let answers = &self.parts.answers;
        let receipt = answers.receipts().get(file).map(super::Request::from);
        let arrived = match &receipt {
            Some(receipt) => answers.arrived(receipt).await?,
            None => false,
        };
        if arrived {
            eprintln!("[teams-messaging] Follow-up observer failed; admission retained");
            return Ok(());
        }
        // The message must not be sent again while this one may be queued.
        if matches!(failure, Failure::Unconfirmed) {
            return Err(failure);
        }
        if let Some(saved) = saved {
            saved.discard();
        }
        answers.receipts().discard(file)?;
        Err(failure)
    }

    async fn queue(
        &self,
        binding: &ChannelBinding,
        request: &mut ChatRequest,
        images: &[Arc<dyn IncomingImage>],
        saved: &mut Option<IncomingImages>,
    ) -> Result<(), Failure> {
        if !images.is_empty() {
            let prepared =
                prepare(&self.parts.data_dir, &request.workspace_id, images, &self.stop).await?;
            request.images = prepared.task_fields();
            *saved = Some(prepared);
        }
        // Downloads take a while.
        let is_current = self.binding().await?.as_ref() == Some(binding);
        if !is_current || self.stop.is_cancelled() {
            return Err("Teams channel binding changed during admission.".to_owned().into());
        }
        self.parts.queue.add(request).await.map_err(|failure| match failure {
            NotAdded::Refused(error) => Failure::Other(error),
            NotAdded::Unknown => Failure::Unconfirmed,
        })
    }
}

async fn react(connection: &dyn RequestConnection, message_id: &str) {
    if let Err(error) = connection.react(message_id).await {
        eprintln!("[teams-messaging] Teams Like reaction unavailable or failed: {error}");
    }
}
