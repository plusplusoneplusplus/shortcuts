//! `CreateChat`, for `chat_queue`: a new chat is a task put in its repo's
//! queue. The rules are those of coc's `server/rpc/chat-service.ts` and
//! `server/routes/queue-enqueue.ts`; the ones of the task itself are in core
//! `queue_ops::create`, and those of a restart or a summary in
//! `queue_ops::restart`.
//!
//! Node answers what only it knows of the chat's settings (`queue-new-chat`)
//! and, while its queue goes first, puts the finished task in (`queue-add`).
//!
//! Left to Node: dreams, whose provider is chosen from the live quotas.

use std::sync::Arc;

use base64::prelude::{Engine, BASE64_STANDARD};
use chrono::Local;
use coc_api::v1::part::Kind;
use coc_api::v1::{
    Attachment, Chat, ChatKind, ChatMode, ChatState, CreateChatRequest, CreateChatResponse,
    Message, Part, Role,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::queue_ops::create::{
    parse_task, prepare_chat, provider, save_attachments, Settings,
};
use coc_native_core::queue_ops::restart::{
    asked_provider, check_summary, restart, summary, Source,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error as SqliteError, Parameters, Value as SqliteValue};
use coc_native_core::store::process_ops::{get_process_head_json, get_process_json};
use serde::Deserialize;
use serde_json::{json, Value};

use super::chat_edits::restore_attachments;
use super::chat_queue::{head, refuse, refused, ChatQueue};
use super::chat_reads::blocking;
use super::chat_service::History;
use super::chat_updates::save;
use super::queue_rows::{first_task, queue_task, whole, QUEUE_PREFIX};
use super::{failed, node_query_failed, Answer, Code};
use crate::chat_messages::values::{slice, string, text, timestamp, Read};
use crate::chats::GLOBAL_WORKSPACE;
use crate::json::struct_json;
use crate::rpc::{query_and_wait, send_event, slow_query};

/// The limits on files sent with one message.
const MAX_ATTACHMENTS: usize = 10;
pub(super) const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;
const TITLE_LENGTH: usize = 80;
const PREVIEW_LENGTH: usize = 200;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewChat {
    auto_routing: bool,
    default_provider: String,
    browser: bool,
    /// The tiers set for the chat's provider.
    tiers: Value,
    /// The provider's models; null when not asked for or not to be had.
    models: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Added {
    Id(String),
    Refused(String),
}

fn invalid(message: impl Into<String>) -> Answer {
    refuse(Code::InvalidArgument, message)
}

fn from_node(value: &Value) -> Js {
    Js::parse(&value.to_string()).unwrap_or(Js::Undef)
}

/// The files as the task keeps them, `{name, mimeType, size, dataUrl}`.
pub(super) fn attachments(sent: &[Attachment]) -> Read<Js> {
    if sent.len() > MAX_ATTACHMENTS {
        return Err(invalid(format!("at most {MAX_ATTACHMENTS} attachments per message")));
    }
    let files = sent.iter().map(|file| {
        if file.name.is_empty() {
            return Err(invalid("an attachment needs a name"));
        }
        if file.data.len() > MAX_ATTACHMENT_BYTES {
            return Err(invalid(format!("{} is over 10 MB", file.name)));
        }
        let mime_type = match file.mime_type.as_str() {
            "" => "application/octet-stream",
            mime_type => mime_type,
        };
        let data = BASE64_STANDARD.encode(&file.data);
        Ok(Js::obj(vec![
            ("name", Js::str(&*file.name)),
            ("mimeType", Js::str(mime_type)),
            ("size", Js::Num(file.data.len() as f64)),
            ("dataUrl", Js::Str(format!("data:{mime_type};base64,{data}"))),
        ]))
    });
    Ok(Js::Arr(files.collect::<Read<_>>()?))
}

fn restart_files(database: &Database, id: &str) -> Read<Option<(String, Vec<Attachment>)>> {
    let first = database.prepare(
        "SELECT turn_index FROM conversation_turns WHERE process_id = ? AND role = 'user' AND deleted_at IS NULL ORDER BY turn_index LIMIT 1",
    ).get(&Parameters::Positional(vec![SqliteValue::Text(id.to_owned())]))
        .map_err(|error| failed("reading the original message", error))?;
    let Some(SqliteValue::Integer(index)) = first.and_then(|mut row| row.remove("turn_index"))
    else {
        return Ok(None);
    };
    let index =
        i32::try_from(index).map_err(|error| failed("reading the original message", error))?;
    let page = History::read(database, id, "", 1, Some(i64::from(index) + 1))?
        .ok_or_else(|| refuse(Code::NotFound, "The original chat is unavailable"))?;
    let Some(turn) = page.turns.last() else { return Ok(None) };
    let context = text(turn, "attachmentContext");
    if context.is_empty() {
        return Ok(None);
    }
    if !text(turn, "content").ends_with(context) {
        return Err(refuse(
            Code::FailedPrecondition,
            "The original attachments are unavailable for retry",
        ));
    }
    let files = restore_attachments(database, id, index, turn)?;
    Ok(Some((context.to_owned(), files)))
}

/// The project a new chat goes into.
struct Project {
    /// Its live orchestrator chat, which a new chat becomes a thread of.
    orchestrator: Option<String>,
}

/// The task of a chat that starts from a message.
fn chat_task(req: &CreateChatRequest, project: Option<&Project>) -> Read<Js> {
    let mode = match req.mode() {
        ChatMode::Ask => "ask",
        ChatMode::Ralph => "ralph",
        ChatMode::Autopilot | ChatMode::Unspecified => "autopilot",
    };
    let workspace = [&*req.repo_id, &*req.project_id, GLOBAL_WORKSPACE];
    let workspace = workspace.into_iter().find(|id| !id.is_empty()).unwrap_or_default();
    let mut payload = Js::obj(vec![
        ("kind", Js::str("chat")),
        ("mode", Js::str(mode)),
        ("prompt", Js::str(&*req.text)),
        ("workspaceId", Js::str(workspace)),
    ]);
    if !req.attachments.is_empty() {
        payload.set("attachments", attachments(&req.attachments)?);
    }
    let mut context = Js::obj(vec![]);
    let mut settings = vec![("customTitle", &req.title)];
    match &req.model {
        Some(model) if model.auto => {
            let routing = Js::obj(vec![("requested", Js::Bool(true))]);
            context.set("autoProviderRouting", routing);
        }
        Some(model) => settings.extend([
            ("provider", &model.provider),
            ("model", &model.model),
            ("reasoningEffort", &model.effort),
        ]),
        None => {}
    }
    for (key, value) in settings.into_iter().filter(|(_, value)| !value.is_empty()) {
        payload.set(key, Js::str(&**value));
    }
    if req.repo_id.is_empty() && project.is_some_and(|project| project.orchestrator.is_none()) {
        context.set("orchestrator", Js::Bool(true));
    }
    if !req.skills.is_empty() {
        context.set("skills", Js::Arr(req.skills.iter().map(|skill| Js::str(&**skill)).collect()));
    }
    if !context.js_entries().is_empty() {
        payload.set("context", context);
    }
    Ok(Js::obj(vec![
        ("type", Js::str("chat")),
        ("priority", Js::str("normal")),
        ("payload", payload),
    ]))
}

/// The chat while it has no record of its own.
fn starting_chat(id: String, req: &CreateChatRequest, project: Option<&Project>) -> Chat {
    let orchestrator = project.and_then(|project| project.orchestrator.clone());
    let kind = match (project, &orchestrator) {
        (None, _) => ChatKind::Chat,
        (Some(_), None) => ChatKind::ProjectChat,
        (Some(_), Some(_)) => ChatKind::Thread,
    };
    let named = req.attachments.first().map_or("", |file| &*file.name);
    let title = [&*req.title, &*slice(&req.text, TITLE_LENGTH), named, "Untitled chat"]
        .into_iter()
        .find(|title| !title.is_empty())
        .unwrap_or_default()
        .to_owned();
    let now = Some(timestamp(now_millis() as f64));
    Chat {
        id,
        kind: kind as i32,
        state: ChatState::Working as i32,
        title,
        project_id: req.project_id.clone(),
        repo_id: req.repo_id.clone(),
        model: req.model.clone(),
        parent_chat_id: orchestrator.unwrap_or_default(),
        preview: slice(&req.text, PREVIEW_LENGTH).into_owned(),
        created_at: now,
        updated_at: now,
        mode: match req.mode() {
            ChatMode::Unspecified => ChatMode::Autopilot,
            mode => mode,
        } as i32,
        ..Default::default()
    }
}

/// The parts of a message that is only text.
pub(super) fn text_parts(text: String) -> Vec<Part> {
    let part =
        |text| Part { id: "text-1".into(), kind: Some(Kind::Text(text)), ..Default::default() };
    Some(text).filter(|text| !text.is_empty()).map(part).into_iter().collect()
}

/// The message as it will be stored; only images come back with their bytes.
fn first_message(chat: &str, req: CreateChatRequest) -> Message {
    let shown = |file: Attachment| Attachment {
        size_bytes: file.data.len() as i64,
        data: if file.mime_type.starts_with("image/") { file.data } else { Default::default() },
        name: file.name,
        mime_type: file.mime_type,
        ..Default::default()
    };
    Message {
        id: "t0".into(),
        chat_id: chat.to_owned(),
        role: Role::User as i32,
        created_at: Some(timestamp(now_millis() as f64)),
        parts: text_parts(req.text),
        attachments: req.attachments.into_iter().map(shown).collect(),
        ..Default::default()
    }
}

/// A chat's record as the store read it.
fn whole_chat(read: Result<Option<String>, SqliteError>) -> Read<Option<Js>> {
    let chat = read.map_err(|error| failed("reading a chat", error))?;
    let parsed = |chat: String| {
        Js::parse(&chat).ok_or_else(|| failed("reading a chat", "its record is not JSON"))
    };
    chat.map(parsed).transpose()
}

impl ChatQueue {
    pub async fn create(
        self: Arc<Self>,
        mut req: CreateChatRequest,
    ) -> Result<CreateChatResponse, Answer> {
        if let Some(task) = req.task.take() {
            let id = self.add_task(struct_json(&task), None).await?;
            let chat = Some(self.new_chat(&id, true).await?);
            return Ok(CreateChatResponse { chat, message: None });
        }
        if !req.retry_chat_id.is_empty() {
            return self.restart(req).await;
        }
        if !req.summarize_chat_ids.is_empty() {
            return self.summarize(req).await;
        }
        if js_trim(&req.text).is_empty() && req.attachments.is_empty() {
            return Err(invalid("text or an attachment is required"));
        }
        let project = match req.project_id.as_str() {
            "" => None,
            id => Some(self.project(id.to_owned()).await?),
        };
        let task = self.add_task(chat_task(&req, project.as_ref())?, None).await?;
        let id = format!("{QUEUE_PREFIX}{task}");
        let chat = match self.reads.light(id.clone()).await? {
            Some(light) => light.chat,
            None => starting_chat(id.clone(), &req, project.as_ref()),
        };
        Ok(CreateChatResponse { chat: Some(chat), message: Some(first_message(&id, req)) })
    }

    /// Start a failed or cancelled chat again, as a new one.
    async fn restart(&self, req: CreateChatRequest) -> Result<CreateChatResponse, Answer> {
        let asked = asked_provider(&req.model.unwrap_or_default().provider).map_err(refused)?;
        let id = req.retry_chat_id;
        let failed = self.source(id.strip_prefix(QUEUE_PREFIX).unwrap_or(&id)).await?;
        let failed = failed.ok_or_else(|| refuse(Code::NotFound, "Task not found"))?;
        // A later turn failed: what starts again is the chat it belongs to.
        let mut source = failed.clone();
        if let Some(chat) = failed.follows() {
            let first = self.source(chat.strip_prefix(QUEUE_PREFIX).unwrap_or(&chat)).await?;
            if let Some(first) = first {
                source = first;
                source.task.set("status", failed.task.prop("status"));
            }
        }
        let again = restart(&source, &failed, asked.as_deref()).map_err(refused)?;
        if let Some(provider) = asked.filter(|_| again.switches) {
            self.check_provider(&provider).await?;
        }
        let mut spec = again.spec;
        let mut payload = spec.prop("payload");
        let old_context = text(&source.task.prop("payload"), "attachmentContext").to_owned();
        let source_id = source.chat.as_ref().map(|chat| text(chat, "id").to_owned());
        if let Some(id) = source_id.filter(|id| !id.is_empty()) {
            let database = self.reads.store()?.database;
            let restored = blocking(move || restart_files(&database, &id)).await?;
            if let Some((context, files)) = restored {
                let prompt = text(&payload, "prompt");
                let typed = prompt.strip_suffix(&context).ok_or_else(|| {
                    refuse(
                        Code::FailedPrecondition,
                        "The original attachments are unavailable for retry",
                    )
                })?;
                payload.set("prompt", Js::Str(typed.to_owned()));
                payload.set("attachments", attachments(&files)?);
                payload.remove("images");
            } else if !old_context.is_empty() {
                return Err(refuse(
                    Code::FailedPrecondition,
                    "The original attachments are unavailable for retry",
                ));
            }
        } else if !old_context.is_empty() {
            return Err(refuse(
                Code::FailedPrecondition,
                "The original attachments are unavailable for retry",
            ));
        }
        spec.set("payload", payload.clone());
        let own = payload.prop("provider");
        let own = provider(&own).map(str::to_owned);
        let is_chat = text(&payload, "kind") == "chat";
        let task = self.add_task(spec, None).await?;
        if let Some(chat) = source.chat.filter(|_| is_chat) {
            self.link_restart(&chat, &task, own).await;
        }
        let chat = self.new_chat(&task, true).await?;
        Ok(CreateChatResponse { chat: Some(chat), message: None })
    }

    /// A task as its queue has it, else as its chat's record tells.
    async fn source(&self, task: &str) -> Read<Option<Source>> {
        let queued = self.queues.read(None, |queue| queue.tasks.task(task).cloned());
        let queued = queued.into_iter().flatten().next();
        let database = self.reads.store()?.database;
        let ids = [format!("{QUEUE_PREFIX}{task}"), task.to_owned()];
        blocking(move || {
            let mut chat = None;
            for id in ids {
                chat = match chat {
                    None => whole_chat(get_process_head_json(&database, &id, false))?,
                    chat => chat,
                };
            }
            let task = queued.or_else(|| chat.as_ref().map(first_task));
            Ok(task.map(|task| Source { task, chat }))
        })
        .await
    }

    async fn check_provider(&self, provider: &str) -> Read<()> {
        let what = "asking Node whether the provider is there";
        let body = json!({ "provider": provider });
        let answer = slow_query(&self.reads.node, "queue-provider", &body)
            .await
            .map_err(|error| node_query_failed(what, error))?;
        match answer.get("unavailable") {
            Some(Value::Null) => Ok(()),
            Some(Value::String(why)) => Err(invalid(why)),
            _ => Err(failed(what, "it did not say")),
        }
    }

    /// Name the new chat on the one it replaces. The new one runs already, so
    /// a failure here is only logged.
    async fn link_restart(&self, chat: &Js, task: &str, provider: Option<String>) {
        let id = text(chat, "id").to_owned();
        let mut link = Js::obj(vec![("processId", Js::Str(format!("{QUEUE_PREFIX}{task}")))]);
        if let Some(provider) = provider {
            link.set("provider", Js::Str(provider));
        }
        let store = self.reads.store();
        let linked = async {
            let database = store?.database;
            let id = id.clone();
            blocking(move || {
                let write = || {
                    let Some(chat) = head(&database, &id)? else { return Ok(()) };
                    let mut metadata = Js::Obj(chat.prop("metadata").spread_entries());
                    metadata.set("restartedAs", link);
                    save(&database, &id, Js::obj(vec![("metadata", metadata)]))
                };
                database
                    .transaction_with(write)
                    .map_err(|error| failed("linking a restarted chat to its new one", error))?
            })
            .await
        };
        // What failed is in the log already.
        if linked.await.is_ok() {
            let body = json!({ "chatId": id, "change": "updated" });
            send_event(&self.reads.node, "chat-changed", &body).await;
        }
    }

    /// Start an Ask chat that summarizes others.
    async fn summarize(&self, req: CreateChatRequest) -> Result<CreateChatResponse, Answer> {
        check_summary(&req.summarize_chat_ids, &req.project_id).map_err(refused)?;
        let database = self.reads.store()?.database;
        let spec = blocking(move || {
            let mut chats = Vec::new();
            for id in &req.summarize_chat_ids {
                let id = js_trim(id);
                let id = id.strip_prefix(QUEUE_PREFIX).unwrap_or(id);
                let id = format!("{QUEUE_PREFIX}{id}");
                chats.extend(whole_chat(get_process_json(&database, &id))?);
            }
            let asked = req.summarize_chat_ids.len();
            summary(&chats, asked, &req.project_id, &req.text, req.lens_chat).map_err(refused)
        })
        .await?;
        let task = self.add_task(spec, None).await?;
        let chat = self.new_chat(&task, false).await?;
        Ok(CreateChatResponse { chat: Some(chat), message: None })
    }

    async fn project(&self, id: String) -> Read<Project> {
        let store = self.reads.store()?;
        let database = store.database.clone();
        let (orchestrator, stored) = blocking(move || {
            let missing = || refuse(Code::NotFound, format!("project {id} not found"));
            let group = store.workspace(&id)?.group.ok_or_else(missing)?;
            let orchestrator = string(&group, "orchestratorProcessId").unwrap_or_default();
            let stored = !orchestrator.is_empty() && head(&database, orchestrator)?.is_some();
            Ok((orchestrator.to_owned(), stored))
        })
        .await?;
        let waits = || {
            let Some(task) = orchestrator.strip_prefix(QUEUE_PREFIX) else { return false };
            self.queues.read(None, |queue| queue.tasks.task(task).is_some()).contains(&true)
        };
        let live = stored || waits();
        Ok(Project { orchestrator: live.then_some(orchestrator) })
    }

    /// Check a task, settle its settings and files, and queue it; answers its
    /// id. `spec` is the request coc's `validateAndParseTask` takes; its
    /// `repoId` or `payload.workspaceId` says whose queue it goes to.
    ///
    /// `once`: the id the task gets. Nothing is queued when there is a task or
    /// a chat of that id already, so a caller that can't tell whether it got
    /// this far asks again with the same one.
    pub(super) async fn add_task(&self, spec: Js, once: Option<&str>) -> Read<String> {
        if let Some(id) = once {
            if self.is_known(id).await? {
                return Ok(id.to_owned());
            }
        }
        match (self.add_new_task(spec, once).await, once) {
            // Something after the queue took it can still fail: it is queued.
            (Err(_), Some(id)) if self.is_known(id).await? => Ok(id.to_owned()),
            (added, _) => added,
        }
    }

    /// Whether a queue has the task, or its chat is stored.
    async fn is_known(&self, task: &str) -> Read<bool> {
        // Waits for the changes made so far.
        self.context("", false).await?;
        if self.queues.read(None, |queue| queue.tasks.task(task).is_some()).contains(&true) {
            return Ok(true);
        }
        let database = self.reads.store()?.database;
        let id = format!("{QUEUE_PREFIX}{task}");
        blocking(move || Ok(head(&database, &id)?.is_some())).await
    }

    async fn add_new_task(&self, spec: Js, id: Option<&str>) -> Read<String> {
        let clock = Local::now().format("%H:%M").to_string();
        let chain = uuid::Uuid::new_v4().to_string();
        let mut task = parse_task(&spec, &clock, &chain).map_err(invalid)?;
        drop(spec);
        if text(&task.prop("payload"), "kind") == "dream-run" {
            return Err(Answer::Decline);
        }
        if let Some(id) = id {
            task.set("id", Js::str(id));
        }
        let settings = self.settings(&task).await?;
        let task = blocking(move || {
            prepare_chat(&mut task, &settings).map_err(invalid)?;
            let mut payload = task.prop("payload");
            save_attachments(&mut payload, &std::env::temp_dir()).map_err(invalid)?;
            task.set("payload", payload);
            task.stringify().ok_or_else(|| failed("creating the chat", "its task is empty"))
        })
        .await?;
        // As text, for the order of its keys.
        let added = query_and_wait(&self.reads.node, "queue-add", &json!({ "task": task }))
            .await
            .map_err(|error| node_query_failed("adding the chat to its queue", error))?;
        match serde_json::from_value(added) {
            Ok(Added::Id(id)) => Ok(id),
            Ok(Added::Refused(why)) => Err(invalid(why)),
            Err(error) => Err(failed("adding the chat to its queue", error)),
        }
    }

    async fn settings(&self, task: &Js) -> Read<Settings> {
        let (payload, config) = (task.prop("payload"), task.prop("config"));
        let own = payload.prop("provider");
        let starts =
            text(&payload, "kind") == "chat" && js_trim(text(&payload, "processId")).is_empty();
        let body = json!({
            "workspaceId": string(&payload, "workspaceId"),
            "provider": provider(&own),
            "starts": starts,
            // An effort tier takes its model from what the provider has.
            "models": config.prop("effortTier").truthy() && text(&config, "model").is_empty(),
        });
        let what = "asking Node for a new chat's settings";
        let answer = slow_query(&self.reads.node, "queue-new-chat", &body)
            .await
            .map_err(|error| node_query_failed(what, error))?;
        let known: NewChat = serde_json::from_value(answer).map_err(|error| failed(what, error))?;
        Ok(Settings {
            auto_routing: known.auto_routing,
            default_provider: known.default_provider,
            browser: known.browser,
            tiers: from_node(&known.tiers),
            models: Some(from_node(&known.models)).filter(|models| matches!(models, Js::Arr(_))),
        })
    }

    /// The chat of a task just queued; `with_task`: `queue` has all of the task.
    async fn new_chat(&self, task: &str, with_task: bool) -> Read<Chat> {
        let id = format!("{QUEUE_PREFIX}{task}");
        let stored = self.reads.light(id.clone()).await?.map(|light| light.chat);
        let chat = match stored {
            Some(chat) => Some(chat),
            None => self.waiting_chat(&id, task).await?,
        };
        let state = ChatState::Working as i32;
        let mut chat = chat.unwrap_or_else(|| Chat { id, state, ..Default::default() });
        if !with_task {
            return Ok(chat);
        }
        let row = self.queues.read(None, |queue| queue.tasks.task(task).map(whole));
        if let Some(row) = row.into_iter().flatten().next() {
            let position = chat.queue.as_ref().map_or(-1, |queue| queue.position);
            chat.queue = Some(queue_task(&row, position));
        }
        Ok(chat)
    }
}
