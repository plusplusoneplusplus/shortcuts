//! The commands that a person types in a chat app to look at this server and
//! to choose where the messages go: help, `quota`, `git status`, `compact`, and
//! the lists of repos, topics and remote servers. The Rust side of coc's
//! `server/messaging/messaging-commands.ts`, shared by the bridges.
//!
//! [`Commands::reply`] answers one command. What the person chose is the
//! bridge's ([`Selection`]), as are threads and sending the reply. The numbers
//! of a list are remembered here for each chat, so `select topic 2` means
//! what was shown.
//!
//! Not used yet: Node answers the commands.

mod git_status;
mod remotes;
mod sources;
mod topics;

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, PoisonError};

use coc_native_core::connector::commands::{
    help_segments, render_help, HelpSegment, ParsedCommand, Platform,
};
use coc_native_core::messaging::status::{compact_reply, quota_reply};
use coc_native_core::messaging::teams::{code_span, escape_markdown};
use coc_native_core::messaging::topics::{find_workspace, repo_list, RemoteRepo, Topic};
use coc_native_core::ralph::json::Js;

use crate::chat_messages::values::{string, text};
use crate::question_relay::Origin;
use crate::services::queue_rows::QUEUE_PREFIX;

pub use remotes::RemoteFailure;
pub use sources::{CompactFailure, OwnSources, Sources};
pub(crate) use topics::queued_topic;

/// The workspace of chats that belong to no repo.
const GLOBAL_WORKSPACE: &str = "global-workspace-00";
/// How many chats' lists are remembered.
const MAX_REMEMBERED: usize = 200;

pub const NO_WORKSPACE: &str =
    "❌ The Global workspace is unavailable. Use `list repos`, then `select repo <n|name>`.";
pub const CHAT_NOT_FOUND: &str = "Chat not found. Use `list topics` to pick one.";
const CHANNEL_CHAT_NOT_FOUND: &str =
    "The channel's chat is unavailable. Update the channel binding.";
const NO_TOPIC: &str = "❌ No topic selected. Use `list topics`, then `select topic <n>`.";
const NO_QUOTA: &str = "Quota data is unavailable.";

/// How an app shows names, ids and titles.
#[derive(Clone, Copy, Debug)]
pub struct Style {
    platform: Platform,
    /// A Teams channel with one repo and chat, where nothing can be selected.
    fixed_channel: bool,
}

impl Style {
    pub const TEAMS: Style = Style { platform: Platform::Teams, fixed_channel: false };
    pub const TEAMS_FIXED_CHANNEL: Style = Style { fixed_channel: true, ..Style::TEAMS };
    pub const WHATSAPP: Style = Style { platform: Platform::WhatsApp, fixed_channel: false };

    pub fn escape(self, text: &str) -> String {
        match self.platform {
            Platform::Teams => escape_markdown(text),
            Platform::WhatsApp => text.to_owned(),
        }
    }

    pub fn strong(self, text: &str) -> String {
        match self.platform {
            Platform::Teams => format!("**{}**", escape_markdown(text)),
            Platform::WhatsApp => text.to_owned(),
        }
    }

    fn code(self, text: &str) -> String {
        match self.platform {
            Platform::Teams => code_span(text),
            Platform::WhatsApp => text.to_owned(),
        }
    }

    fn list(self, segments: &[HelpSegment]) -> String {
        let (strong, code) = (|text: &str| self.strong(text), |text: &str| self.code(text));
        render_help(segments, Some(&strong), Some(&code), Some(&|text| self.escape(text)))
    }

    pub fn help(self) -> String {
        let segments = help_segments(Some(self.platform), self.fixed_channel);
        match self.platform {
            Platform::Teams => self.list(&segments),
            // Only the help has headings.
            Platform::WhatsApp => {
                render_help(&segments, Some(&|text| format!("*{text}*")), None, None)
            }
        }
    }

    /// The reply to a command that is not one.
    pub fn invalid(self) -> String {
        format!("Unknown command or invalid argument.\n\n{}", self.help())
    }
}

/// What a person chose in one chat. A choice that can't be made any more, or
/// saved, is an error, and then the command has no reply.
pub trait Selection: Send + Sync {
    fn repo(&self) -> Option<String>;
    fn select_repo(&self, workspace_id: &str) -> Result<(), String>;
    fn topic(&self, workspace_id: &str) -> Option<String>;
    /// `None`: the next message starts a new chat.
    fn select_topic(&self, workspace_id: &str, chat_id: Option<&str>) -> Result<(), String>;
}

/// The chat a `compact` is about.
#[derive(Clone, Debug)]
pub struct CompactTarget {
    pub chat_id: String,
    /// The repo the chat must be in.
    pub workspace_id: Option<String>,
}

/// Where a command came from.
pub struct Request<'a> {
    pub style: Style,
    /// Tells apart the chats and threads whose lists are remembered.
    pub chat_key: &'a str,
    pub selection: &'a dyn Selection,
    /// The chat that `compact` is about, instead of the selected topic.
    pub compact_target: Option<CompactTarget>,
    /// Where the end of a compaction is reported.
    pub origin: Option<Origin>,
    /// Milliseconds since 1970.
    pub now: f64,
}

/// How a list of local topics is shown.
pub struct TopicList<'a> {
    pub style: Style,
    pub verbose: bool,
    /// `/` where commands need one.
    pub prefix: &'a str,
    pub now: f64,
}

/// The lists last shown, by chat, the newest last.
struct Shown<T>(Mutex<VecDeque<(String, Vec<T>)>>);

impl<T> Default for Shown<T> {
    fn default() -> Self {
        Shown(Mutex::default())
    }
}

impl<T: Clone> Shown<T> {
    fn get(&self, chat_key: &str) -> Option<Vec<T>> {
        let chats = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        chats.iter().find(|(key, _)| key == chat_key).map(|(_, list)| list.clone())
    }

    fn set(&self, chat_key: &str, list: Vec<T>) {
        let mut chats = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        chats.retain(|(key, _)| key != chat_key);
        chats.push_back((chat_key.to_owned(), list));
        if chats.len() > MAX_REMEMBERED {
            chats.pop_front();
        }
    }
}

/// `(workspace, chat)`.
type ChatRef = (String, String);

/// One per bridge.
pub struct Commands {
    sources: Arc<dyn Sources>,
    topics: Shown<ChatRef>,
    remotes: Shown<RemoteRepo>,
}

/// The repo that chats and topics are of: the selected one while it exists,
/// else the Global workspace.
pub fn chat_workspace<'a>(workspaces: &'a [Js], selected: Option<&str>) -> Option<&'a Js> {
    let find = |id: &str| workspaces.iter().find(|workspace| text(workspace, "id") == id);
    selected.and_then(find).or_else(|| find(GLOBAL_WORKSPACE))
}

fn name_of(workspace: &Js) -> &str {
    string(workspace, "name").unwrap_or_else(|| text(workspace, "id"))
}

/// The title of a topic as replies name it.
pub fn topic_title(topic: &Topic) -> &str {
    topic.title.as_deref().or(topic.custom_title.as_deref()).unwrap_or(&topic.id)
}

impl Commands {
    pub fn new(sources: Arc<dyn Sources>) -> Self {
        Self { sources, topics: Shown::default(), remotes: Shown::default() }
    }

    /// The reply to a control command.
    pub async fn reply(
        &self,
        command: &ParsedCommand,
        request: &Request<'_>,
    ) -> Result<String, String> {
        let Request { style, chat_key, selection, now, .. } = *request;
        let verbose = command.verbose.unwrap_or(false);
        match &*command.kind {
            "help" => return Ok(style.help()),
            "quota" => return Ok(self.quota().await),
            "list-remotes" => return Ok(self.list_remotes(chat_key, style).await),
            "list-topics" if !command.args.is_empty() => {
                return Ok(self.remote_topics(chat_key, &command.args, style, verbose, now).await);
            }
            _ => {}
        }

        let workspaces = self.sources.workspaces().await?;
        let repo = selection.repo();
        let repo = chat_workspace(&workspaces, repo.as_deref()).map(|repo| text(repo, "id"));
        let selected = |id: &str| selection.topic(id).filter(|_| repo == Some(id));
        match &*command.kind {
            "git-status" => git_status::reply(workspaces, self.sources.data_dir(), style).await,
            "compact" => {
                let selected = || {
                    let workspace_id = repo?.to_owned();
                    let chat_id = selected(&workspace_id)?;
                    Some(CompactTarget { chat_id, workspace_id: Some(workspace_id) })
                };
                let target = request.compact_target.clone().or_else(selected);
                let Some(target) = target else { return Ok(NO_TOPIC.into()) };
                let origin = request.origin.as_ref();
                let not_found =
                    if style.fixed_channel { CHANNEL_CHAT_NOT_FOUND } else { CHAT_NOT_FOUND };
                Ok(self.compact(&target, &command.args, origin, style, not_found).await)
            }
            "list-repos" => {
                let row = |workspace: &Js| {
                    let name = name_of(workspace).to_owned();
                    let id = text(workspace, "id");
                    (name, string(workspace, "rootPath").unwrap_or(id).to_owned())
                };
                Ok(style.list(&repo_list(&workspaces.iter().map(row).collect::<Vec<_>>())))
            }
            "select-repo" => {
                let named = |workspace: &Js| {
                    let name = string(workspace, "name").map(str::to_owned);
                    (text(workspace, "id").to_owned(), name)
                };
                let named: Vec<_> = workspaces.iter().map(named).collect();
                let Some(index) = find_workspace(&named, &command.args) else {
                    return Ok("❌ Repo not found. Use `list repos` to see available repos.".into());
                };
                // Also for the current one: the next message starts a new chat.
                let id = &named[index].0;
                selection.select_repo(id)?;
                selection.select_topic(id, None)?;
                let name = style.strong(name_of(&workspaces[index]));
                Ok(format!("✅ Selected repo: {name}. Your next message starts a new chat."))
            }
            "list-topics" => {
                let list = TopicList { style, verbose, prefix: "", now };
                self.list_topics(&workspaces, chat_key, &selected, &list).await
            }
            "select-topic" => {
                let topic = self.find_topic(&workspaces, chat_key, &command.args, now).await?;
                let Some(topic) = topic else {
                    return Ok("❌ Topic not found, unavailable or ambiguous. \
                               Use `list topics -v`."
                        .into());
                };
                selection.select_repo(&topic.workspace_id)?;
                selection.select_topic(&topic.workspace_id, Some(&topic.id))?;
                Ok(format!("✅ Selected topic: {}", style.strong(topic_title(&topic))))
            }
            "create-topic" => {
                let Some(repo) = repo else { return Ok(NO_WORKSPACE.into()) };
                selection.select_topic(repo, None)?;
                Ok("✅ Ready for a new topic. Send a message to start.".into())
            }
            _ => Ok(style.invalid()),
        }
    }

    /// The plan usage of each agent provider.
    pub async fn quota(&self) -> String {
        match self.sources.quota().await {
            Ok(providers) => quota_reply(&providers),
            Err(error) => {
                eprintln!("[coc-server] the plan usage a chat asked for was not read: {error}");
                NO_QUOTA.into()
            }
        }
    }

    /// Compacts a chat and says so. Nothing is selected or sent to the chat.
    pub async fn compact(
        &self,
        target: &CompactTarget,
        instructions: &str,
        origin: Option<&Origin>,
        style: Style,
        not_found: &str,
    ) -> String {
        let compacted = async {
            let id = &target.chat_id;
            // A chat may be known by its task's id.
            let other = match id.strip_prefix(QUEUE_PREFIX) {
                Some(task) => task.to_owned(),
                None => format!("{QUEUE_PREFIX}{id}"),
            };
            let chat = match self.sources.chat(id).await? {
                Some(chat) => Some(chat),
                None => self.sources.chat(&other).await?,
            };
            let expected = target.workspace_id.as_deref();
            let owned = |chat: &Js| {
                expected.is_none_or(|id| text(&chat.prop("metadata"), "workspaceId") == id)
            };
            let Some(chat) = chat.filter(owned) else { return Ok(None) };
            let topic = topics::topic(&chat);
            let done = self.sources.compact(&topic.id, instructions, origin).await?;
            Ok(Some(compact_reply(&style.escape(topic_title(&topic)), done)))
        };
        let reply = match compacted.await {
            Ok(reply) => return reply.unwrap_or_else(|| not_found.into()),
            Err(CompactFailure::Busy) => {
                "Chat is busy — try compact again when the current turn finishes."
            }
            Err(CompactFailure::Unsupported) => "This chat's provider doesn't support compaction.",
            Err(CompactFailure::NoSession) => "This chat has no active session to compact yet.",
            Err(CompactFailure::Failed(error)) => {
                eprintln!("[coc-server] a chat was not compacted: {error}");
                "Could not compact this chat. Please try again later."
            }
        };
        reply.into()
    }
}
