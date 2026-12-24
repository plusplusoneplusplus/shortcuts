//! Changes to a chat when no Node server runs (`without_node`): the acts of
//! `chat-act` that copy or move it, change its settings, pad, note or
//! provider, settle its decision cards and remove a message that waits. The
//! rules are those of coc's `server/processes/chat-actions.ts`,
//! `chat-settings-ops.ts`, `chat-updates.ts`, `chat-message-ops.ts` and
//! `server/routes/queue-provider.ts`.
//!
//! What a change needs of the chat is read and written in one transaction,
//! with the chat's lock. The caller tells the pages.

use std::path::Path;
use std::sync::Arc;

use coc_native_core::notes_files::paths::{normalize_relative_note_path, note_section_path};
use coc_native_core::processes::auto_compact::{
    parse_auto_compact_settings, plan_resume_auto_compact, plan_save_auto_compact, StateWrite,
};
use coc_native_core::processes::chat_rules;
use coc_native_core::queue_ops::create::provider;
use coc_native_core::queue_ops::input::OpError;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::chat_pads::{ChatPads, PadError};
use coc_native_core::store::process_ops::{
    edit_pending_messages, fork_process, get_workspaces_json, ForkOptions, PendingMessageEdit,
};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

use crate::agent_tools::AgentTools;
use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, ChatLocks};
use crate::chat_messages::values::text;
use crate::live_config::LiveConfig;
use crate::own_providers::OwnProviders;
use crate::own_queues::OwnQueues;
use crate::running_work::{head, update};
use crate::stores::Stores;
use crate::task_queues::TaskQueues;
use crate::turn_end::{now_iso, to_value};

pub struct ChatEdits {
    chats: ChatDatabase,
    locks: ChatLocks,
    tasks: TaskQueues,
    queues: OwnQueues,
    settings: LiveConfig,
    tools: AgentTools,
    providers: Arc<OwnProviders>,
    data_dir: String,
}

/// Why a change was not made.
pub(crate) enum Fail {
    Refused { status: u16, code: Option<String>, message: String },
    Failed(String),
}

pub(crate) type Done = Result<Value, Fail>;

impl From<String> for Fail {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

impl From<Error> for Fail {
    fn from(error: Error) -> Self {
        Self::Failed(error.to_string())
    }
}

impl From<OpError> for Fail {
    fn from(OpError { status, message }: OpError) -> Self {
        Self::Refused { status, code: None, message }
    }
}

pub(crate) fn refused(status: u16, code: Option<&str>, message: impl Into<String>) -> Fail {
    Fail::Refused { status, code: code.map(str::to_owned), message: message.into() }
}

pub(crate) fn bad(message: impl Into<String>) -> Fail {
    refused(400, None, message)
}

/// The answer to a `chat-act` that came to `done`.
pub(crate) fn answered(done: Done) -> Result<Value, String> {
    match done {
        Ok(done) => Ok(json!({ "done": done })),
        Err(Fail::Refused { status, code, message }) => {
            Ok(json!({ "refused": { "status": status, "code": code, "message": message } }))
        }
        Err(Fail::Failed(error)) => Err(error),
    }
}

/// What the rule `op` of [`chat_rules`] says, unless it refuses.
pub(crate) fn rule(op: Vec<(&str, Js)>) -> Result<Js, Fail> {
    let said = chat_rules::run(&Js::obj(op))?;
    let error = said.prop("error");
    if !error.truthy() {
        return Ok(said);
    }
    let status = error.prop("status").to_number() as u16;
    let code = error.prop("code");
    let code = matches!(code, Js::Str(_)).then(|| code.js_string());
    Err(Fail::Refused { status, code, message: error.prop("message").js_string() })
}

/// `work` on `chat` in one transaction. The caller has the chat's lock.
pub(crate) async fn change_held<T: Send + 'static>(
    chats: &ChatDatabase,
    chat: &str,
    work: impl FnOnce(&Database, &str) -> Result<T, Fail> + Send + 'static,
) -> Result<T, Fail> {
    let database = chats.get().ok_or_else(|| "the chat database is not open".to_owned())?;
    let chat = chat.to_owned();
    let work = move || database.transaction_with(|| work(&database, &chat));
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())??
}

/// The record of `chat`, which has to be there.
pub(crate) fn found(database: &Database, chat: &str) -> Result<Js, Fail> {
    head(database, chat)?
        .ok_or_else(|| refused(404, Some("NOT_FOUND"), format!("chat {chat} not found")))
}

/// Store the whole `metadata` of `chat`.
pub(crate) fn save_metadata(database: &Database, chat: &str, metadata: Js) -> Result<(), Fail> {
    Ok(update(database, chat, vec![("metadata", metadata)])?)
}

/// The metadata of `chat`, for the rules that take it as [`Json`].
pub(crate) fn metadata_of(chat: &Js) -> Option<Json> {
    Json::parse(&chat.prop("metadata").stringify()?)
}

fn save_state(database: &Database, chat: &str, write: StateWrite) -> Done {
    let read = |json: &Json| Js::parse(&json.stringify()).unwrap_or(Js::Undef);
    save_metadata(database, chat, read(&write.metadata))?;
    Ok(to_value(&read(&write.state)))
}

fn workspace_of(chat: &Js) -> String {
    text(&chat.prop("metadata"), "workspaceId").to_owned()
}

fn fork(database: &Database, chat: &str) -> Done {
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_iso().js_string();
    fork_process(database, chat, &id, None, &ForkOptions::default(), &now)?;
    Ok(json!(id))
}

/// Copy `chat` into `workspace`, without its provider session, and archive it.
fn move_to(database: &Database, chat: &str, workspace: &str) -> Done {
    let now = found(database, chat)?;
    let mut metadata = Js::Obj(now.prop("metadata").spread_entries());
    if text(&metadata, "workspaceId") == workspace {
        return Err(bad("the chat is already in that workspace"));
    }
    if metadata.get("botControl").is_some() {
        return Err(bad("a bot-controlled conversation can't be moved"));
    }
    if ["running", "queued", "cancelling"].contains(&text(&now, "status")) {
        return Err(refused(409, None, "wait for the chat to finish before moving it"));
    }
    let target = get_workspaces_json(database)?;
    let Some(Js::Arr(all)) = Js::parse(&target) else {
        return Err(Fail::Failed("the repos can't be read".to_owned()));
    };
    let target = all.iter().find(|of| text(of, "id") == workspace);
    let target =
        target.ok_or_else(|| refused(404, None, format!("workspace {workspace} not found")))?;
    let id = uuid::Uuid::new_v4().to_string();
    let options = ForkOptions {
        workspace_id: Some(workspace.to_owned()),
        working_directory: Some(text(target, "rootPath").to_owned()),
        keep_title: true,
    };
    fork_process(database, chat, &id, None, &options, &now_iso().js_string())?;
    metadata.set("movedToProcessId", Js::str(&*id));
    metadata.set("movedToWorkspaceId", Js::str(workspace));
    update(database, chat, vec![("archived", Js::Bool(true)), ("metadata", metadata)])?;
    Ok(json!(id))
}

/// Point a chat about notes at another note.
fn retarget(database: &Database, data_dir: &str, chat: &str, args: &Value) -> Done {
    let bad = |message: &str| refused(400, Some("BAD_REQUEST"), message);
    let now = found(database, chat)?;
    let asked = args["notePath"].as_str().unwrap_or_default();
    if asked.is_empty() {
        let message = "Missing required fields: notePath";
        return Err(refused(400, Some("MISSING_FIELDS"), message));
    }
    let path = normalize_relative_note_path(asked)
        .ok_or_else(|| bad("notePath must be a relative path inside the notes root"))?;
    let mut metadata = Js::Obj(now.prop("metadata").spread_entries());
    let workspace = text(&metadata, "workspaceId");
    if workspace.is_empty() {
        return Err(bad("Process has no workspace; cannot resolve a notes root"));
    }
    // A Windows path with a drive takes the place of the root.
    let root = repo_data_path(data_dir, workspace, "notes");
    if !Path::new(&root).join(&path).starts_with(&root) {
        return Err(bad("notePath escapes the notes root"));
    }
    if text(&metadata, "noteChatScope") == "per-section" {
        let current = normalize_relative_note_path(text(&metadata, "notePath"));
        let bound = current.as_deref().and_then(note_section_path);
        if let Some(bound) = bound.filter(|bound| note_section_path(&path) != Some(bound)) {
            return Err(bad(&format!("notePath is outside this chat's section ({bound})")));
        }
    }
    let name = path.rsplit('/').next().unwrap_or(&path);
    let title = args["noteTitle"].as_str().filter(|title| !title.is_empty());
    let title = title.unwrap_or_else(|| name.strip_suffix(".md").unwrap_or(name)).to_owned();
    if metadata.prop("type").is_nullish() {
        metadata.set("type", Js::str("chat"));
    }
    metadata.set("notePath", Js::str(&*path));
    metadata.set("noteTitle", Js::str(&*title));
    save_metadata(database, chat, metadata)?;
    Ok(json!({ "notePath": path, "noteTitle": title }))
}

/// Merge `changes` into the chat's metadata; null removes a key.
fn patch(
    database: &Database,
    chat: &str,
    changes: Js,
    allows_browser: impl Fn(&str) -> Result<bool, String>,
) -> Done {
    let now = found(database, chat)?;
    let browser = match changes.prop("browserMode") {
        Js::Bool(true) => allows_browser(&workspace_of(&now))?,
        _ => false,
    };
    let planned = rule(vec![
        ("op", Js::str("chatPatch")),
        ("patch", Js::obj(vec![("metadata", changes)])),
        ("metadata", now.prop("metadata")),
        ("browserEnabled", Js::Bool(browser)),
    ])?;
    save_metadata(database, chat, planned.prop("metadata"))?;
    Ok(Value::Null)
}

fn auto_compact(database: &Database, chat: &str, settings: &Value) -> Done {
    let asked = Json::parse(&settings.to_string());
    let settings = parse_auto_compact_settings(asked.as_ref()).map_err(bad)?;
    let now = found(database, chat)?;
    let plan = plan_save_auto_compact(metadata_of(&now).as_ref(), settings, &now_iso().js_string());
    save_state(database, chat, plan)
}

fn resume_auto_compact(database: &Database, chat: &str) -> Done {
    let now = found(database, chat)?;
    let conflict = |code, message: &str| refused(409, Some(code), message);
    match plan_resume_auto_compact(metadata_of(&now).as_ref()) {
        Err(error) => Err(conflict("AUTO_COMPACT_UNSUPPORTED_STATE", error)),
        Ok(None) => Err(conflict(
            "AUTO_COMPACT_NOT_CONFIGURED",
            "Auto-compact is not configured for this chat.",
        )),
        Ok(Some(plan)) => save_state(database, chat, plan),
    }
}

impl ChatEdits {
    /// `None` unless this process owns the queues, the chats and the tools.
    pub fn new(
        stores: &Stores,
        queues: Option<OwnQueues>,
        providers: Arc<OwnProviders>,
        data_dir: &str,
    ) -> Option<Self> {
        Some(Self {
            chats: stores.chats.clone()?,
            locks: stores.chat_delivery.as_ref().map(ChatDelivery::locks).unwrap_or_default(),
            tasks: stores.queue.clone()?,
            queues: queues?,
            settings: stores.settings.clone()?,
            tools: stores.agent_tools.clone()?,
            providers,
            data_dir: data_dir.to_owned(),
        })
    }

    /// The answer to a `chat-act` that changes a chat; `None` for any other.
    pub async fn act(&self, body: &Value) -> Option<Result<Value, String>> {
        let (chat, args) = (body["chatId"].as_str()?, body["args"].clone());
        let done = match body["act"].as_str()? {
            "fork" => self.change(chat, fork).await,
            "move" => {
                let workspace = args["workspace"].as_str()?.trim().to_owned();
                self.change(chat, move |database, chat| move_to(database, chat, &workspace)).await
            }
            "note" => {
                let data_dir = self.data_dir.clone();
                let work = move |database: &_, chat: &_| retarget(database, &data_dir, chat, &args);
                self.change(chat, work).await
            }
            "patch" => {
                let (changes, queues) =
                    (Js::parse(args["metadata"].as_str()?)?, self.queues.clone());
                let allows = move |repo: &str| queues.allows_browser(repo);
                self.change(chat, move |database, chat| patch(database, chat, changes, allows))
                    .await
            }
            "auto-compact" => {
                self.change(chat, move |database, chat| auto_compact(database, chat, &args)).await
            }
            "resume-auto-compact" => self.change(chat, resume_auto_compact).await,
            "pad" => self.replace_pad(chat, args).await,
            "delete-queued" => self.delete_waiting(chat, args["message"].as_str()?).await,
            "queue-provider" => {
                self.set_provider(args["task"].as_str()?, args["provider"].as_str()?).await
            }
            "decide" => self.decide(chat, args).await,
            _ => return None,
        };
        Some(answered(done))
    }

    /// `work` on `chat` in one transaction, with its lock.
    async fn change(
        &self,
        chat: &str,
        work: impl FnOnce(&Database, &str) -> Done + Send + 'static,
    ) -> Done {
        let _held = self.locks.hold(chat).await;
        change_held(&self.chats, chat, work).await
    }

    /// Replace the chat's pad with what the person made of it.
    async fn replace_pad(&self, chat: &str, edit: Value) -> Done {
        let on = self.settings.feature("chatPad");
        let data_dir = self.data_dir.clone();
        let replaced = self.change(chat, move |database, chat| {
            let workspace = workspace_of(&found(database, chat)?);
            if !on || workspace.is_empty() {
                return Err(refused(404, Some("CHAT_PAD_DISABLED"), "Chat Pad is disabled."));
            }
            let pads = ChatPads::new(database.clone(), data_dir)?;
            let edited = pads.replace(&workspace, chat, &Js::from_value(&edit));
            let edited = edited.map_err(|error| match error {
                PadError::Invalid(message) => bad(message),
                PadError::Database(error) => error.into(),
            })?;
            match edited.prop("ok").truthy() {
                true => Ok(to_value(&edited.prop("pad"))),
                false => Err(refused(412, None, "Chat Pad has changed. Reload before saving.")),
            }
        });
        let pad = replaced.await?;
        self.chats.live_turns().pad_updated(chat, &Js::from_value(&pad), "user", Js::Arr(vec![]));
        Ok(pad)
    }

    /// Take a message that waits out of `chat`, and out of its queue.
    async fn delete_waiting(&self, chat: &str, message: &str) -> Done {
        let (_held, _) = self.locks.hold(chat).await;
        let task = format!("pending-{chat}-{message}");
        let queue = self.tasks.read(None, |queue| queue.tasks.task(&task).map(|_| queue.id));
        if let Some(queue) = queue.into_iter().flatten().next() {
            self.tasks.make(queue, "cancelTask", &[Js::str(&*task)])?;
        }
        let (chat, message) = (chat.to_owned(), message.to_owned());
        let remove = move |database: &Database| {
            edit_pending_messages(database, &chat, PendingMessageEdit::Remove(&message))
        };
        self.chats.transaction(remove).await?;
        Ok(Value::Null)
    }

    async fn set_provider(&self, task: &str, to: &str) -> Done {
        if to != "auto" {
            if provider(&Js::str(to)).is_none() {
                return Err(bad("Invalid provider"));
            }
            if let Value::String(why) = &self.providers.unavailable(to)?["unavailable"] {
                return Err(bad(why));
            }
        }
        self.queues.set_provider(task.to_owned(), to.to_owned()).await??;
        Ok(Value::Null)
    }

    /// Settle a decision card with the option the person picked; the message
    /// that tells the chat.
    async fn decide(&self, chat: &str, args: Value) -> Done {
        let args = Js::obj(vec![
            ("id", Js::from_value(&args["decision"])),
            ("chosen", Js::from_value(&args["chosen"])),
        ]);
        let context = Js::obj(vec![("processId", Js::str(chat))]);
        let said = self.tools.run_shared("decisions.answer", &args, context).await;
        said.map(|said| to_value(&said)).map_err(|error| refused(409, None, error.message))
    }
}
