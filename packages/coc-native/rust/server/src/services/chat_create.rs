//! `CreateChat`, for `chat_queue`: a new chat is a task put in its repo's
//! queue. The rules are those of coc's `server/rpc/chat-service.ts` and
//! `server/routes/queue-enqueue.ts`; the ones of the task itself are in core
//! `queue_ops::create`.
//!
//! Node answers what only it knows of the chat's settings (`queue-new-chat`)
//! and, while its queue goes first, puts the finished task in (`queue-add`).
//!
//! Left to Node: restarting a chat, summarizing chats, and dreams, whose
//! provider is chosen from the live quotas.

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
use coc_native_core::ralph::json::Js;
use serde::Deserialize;
use serde_json::{json, Value};

use super::chat_queue::{head, refuse, ChatQueue};
use super::chat_reads::blocking;
use super::queue_rows::{queue_task, whole, QUEUE_PREFIX};
use super::{failed, node_query_failed, Answer, Code};
use crate::chat_messages::values::{slice, string, text, timestamp, Read};
use crate::chats::GLOBAL_WORKSPACE;
use crate::json::struct_json;
use crate::rpc::{query_and_wait, slow_query};

/// The limits on files sent with one message.
const MAX_ATTACHMENTS: usize = 10;
const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;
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
fn attachments(sent: &[Attachment]) -> Read<Js> {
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

/// The message as it will be stored; only images come back with their bytes.
fn first_message(chat: &str, req: CreateChatRequest) -> Message {
    let part = |text| Part { id: "text-1".into(), kind: Some(Kind::Text(text)), ..Default::default() };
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
        parts: Some(req.text).filter(|text| !text.is_empty()).map(part).into_iter().collect(),
        attachments: req.attachments.into_iter().map(shown).collect(),
        ..Default::default()
    }
}

impl ChatQueue {
    pub async fn create(
        self: Arc<Self>,
        mut req: CreateChatRequest,
    ) -> Result<CreateChatResponse, Answer> {
        if let Some(task) = req.task.take() {
            let id = self.add_task(struct_json(&task)).await?;
            let chat = Some(self.new_chat(&id).await?);
            return Ok(CreateChatResponse { chat, message: None });
        }
        if !req.retry_chat_id.is_empty() || !req.summarize_chat_ids.is_empty() {
            return Err(Answer::Decline);
        }
        if js_trim(&req.text).is_empty() && req.attachments.is_empty() {
            return Err(invalid("text or an attachment is required"));
        }
        let project = match req.project_id.as_str() {
            "" => None,
            id => Some(self.project(id.to_owned()).await?),
        };
        let task = self.add_task(chat_task(&req, project.as_ref())?).await?;
        let id = format!("{QUEUE_PREFIX}{task}");
        let chat = match self.reads.light(id.clone()).await? {
            Some(light) => light.chat,
            None => starting_chat(id.clone(), &req, project.as_ref()),
        };
        Ok(CreateChatResponse { chat: Some(chat), message: Some(first_message(&id, req)) })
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

    /// Check a task, settle its settings and files, and queue it; answers its id.
    async fn add_task(&self, spec: Js) -> Read<String> {
        let clock = Local::now().format("%H:%M").to_string();
        let chain = uuid::Uuid::new_v4().to_string();
        let mut task = parse_task(&spec, &clock, &chain).map_err(invalid)?;
        drop(spec);
        if text(&task.prop("payload"), "kind") == "dream-run" {
            return Err(Answer::Decline);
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
        let starts = text(&payload, "kind") == "chat"
            && js_trim(text(&payload, "processId")).is_empty();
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

    /// The chat of a task just queued, with the whole task as `queue`.
    async fn new_chat(&self, task: &str) -> Read<Chat> {
        let id = format!("{QUEUE_PREFIX}{task}");
        let stored = self.reads.light(id.clone()).await?.map(|light| light.chat);
        let chat = match stored {
            Some(chat) => Some(chat),
            None => self.waiting_chat(&id, task).await?,
        };
        let state = ChatState::Working as i32;
        let mut chat = chat.unwrap_or_else(|| Chat { id, state, ..Default::default() });
        let row = self.queues.read(None, |queue| queue.tasks.task(task).map(whole));
        if let Some(row) = row.into_iter().flatten().next() {
            let position = chat.queue.as_ref().map_or(-1, |queue| queue.position);
            chat.queue = Some(queue_task(&row, position));
        }
        Ok(chat)
    }
}
