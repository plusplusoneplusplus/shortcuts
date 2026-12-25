//! `GetChat` and `ListMessages` while this process has the task queues: also for
//! a chat that waits in one without a record, and with what the queue knows of a
//! chat's task (its whole row, images, prompt, and the providers it can still go
//! to). Was the queue half of `getChat` in coc's `server/rpc/chat-service.ts`,
//! which Node still uses.

use std::sync::Arc;

use coc_api::v1::{
    Chat, GetChatRequest, GetChatResponse, ListMessagesRequest, ListMessagesResponse, MessageView,
    QueueTask,
};
use coc_native_core::queue_ops::create::PROVIDERS;
use coc_native_core::queue_ops::restart::{stands_alone, NOT_WAITING};
use coc_native_core::queue_support::image_blobs::load_images;
use coc_native_core::queue_support::task_prompt::resolve_task_prompt;
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::get_process_head_json;
use coc_native_core::transcripts::json::Json;

use super::chat_create::whole_chat;
use super::chat_queue::{add_bots, refuse, ChatQueue};
use super::chat_reads::{blocking, wants_record};
use super::queue_rows::{
    bot_control, first_task, queue_task, waiting_record, whole, Row, QUEUE_PREFIX,
};
use super::{Answer, Code};
use crate::chat_messages::values::{string, text, Read};
use crate::chats::Entry;
use crate::json::json_struct;

fn no_task() -> Answer {
    refuse(Code::NotFound, "Task not found")
}

impl ChatQueue {
    pub async fn get_chat(self: Arc<Self>, req: GetChatRequest) -> Read<GetChatResponse> {
        let task = req.id.strip_prefix(QUEUE_PREFIX).map(str::to_owned);
        let mut answer = match self.stored_or_waiting(&req, task.as_deref()).await? {
            Some(answer) => answer,
            None => {
                let queue = match &task {
                    Some(task) if req.include_queue_task => self.whole_task(task, -1).await?,
                    _ => None,
                };
                let missing = || refuse(Code::NotFound, format!("chat {} not found", req.id));
                let queue = Some(queue.ok_or_else(missing)?);
                let chat = Some(Chat { id: req.id, queue, ..Default::default() });
                return Ok(GetChatResponse { chat, children: Vec::new() });
            }
        };
        let (Some(task), Some(chat)) = (task, answer.chat.as_mut()) else { return Ok(answer) };
        if req.include_queue_task {
            let position = chat.queue.as_ref().map_or(-1, |queue| queue.position);
            if let Some(whole) = self.whole_task(&task, position).await? {
                chat.queue = Some(whole);
            }
        }
        if let Some(queue) = chat.queue.as_mut() {
            if req.include_queue_images {
                queue.images = self.images(&task).await?;
            }
            if req.include_resolved_prompt {
                let (id, tracked) = (task.clone(), self.tracked(&task).ok_or_else(no_task)?);
                let prompt = blocking(move || Ok(resolved_prompt(&id, &tracked))).await?;
                queue.resolved_prompt = Some(json_struct(&prompt));
            }
            if req.include_queue_providers {
                queue.provider_choices = self.provider_choices(&task).await?;
            }
        }
        Ok(answer)
    }

    async fn stored_or_waiting(
        &self,
        req: &GetChatRequest,
        task: Option<&str>,
    ) -> Read<Option<GetChatResponse>> {
        let stored = Arc::clone(&self.reads).find(req.clone()).await?;
        let (None, Some(task)) = (&stored, task) else { return Ok(stored) };
        if !wants_record(req) {
            let chat = self.waiting_chat(&req.id, task).await?;
            return Ok(chat.map(|chat| GetChatResponse { chat: Some(chat), children: vec![] }));
        }
        let Some(waiting) = self.tracked(task) else { return Ok(None) };
        if !req.workspace_id.is_empty() && text(&waiting, "repoId") != req.workspace_id {
            return Ok(None);
        }
        Arc::clone(&self.reads).record(req.clone(), Some(waiting_record(&waiting))).await
    }

    /// `ListMessages` for a chat without a record: one that waits in a queue, or
    /// ended there before it ran, has no messages yet.
    pub fn messages_of_waiting(
        &self,
        req: &ListMessagesRequest,
    ) -> Read<ListMessagesResponse> {
        let task = req.chat_id.strip_prefix(QUEUE_PREFIX).filter(|_| !req.pinned_only);
        // Only whole turns ask which repo the chat is of.
        let any_repo = req.view() != MessageView::Full || req.workspace_id.is_empty();
        let known = task
            .and_then(|task| self.tracked(task))
            .is_some_and(|task| any_repo || text(&task, "repoId") == req.workspace_id);
        if known {
            return Ok(ListMessagesResponse::default());
        }
        Err(refuse(Code::NotFound, format!("chat {} not found", req.chat_id)))
    }

    /// The task as a queue has it: waiting, running or ended there.
    fn tracked(&self, task: &str) -> Option<Js> {
        let found = self.queues.read(None, |queue| queue.tasks.task(task).cloned());
        found.into_iter().flatten().next()
    }

    /// All of a task but its images; one that no queue has any more is made up
    /// from its chat's record.
    async fn whole_task(&self, task: &str, position: i32) -> Read<Option<QueueTask>> {
        let shows_bot = self.context("", false).await?.bot_control;
        let tracked = self.tracked(task);
        let database = self.reads.store()?.database;
        let ids = [format!("{QUEUE_PREFIX}{task}"), task.to_owned()];
        blocking(move || {
            if let Some(task) = tracked {
                let mut row = Row { row: whole(&task), ..Row::of(&task) };
                if shows_bot {
                    add_bots(&database, std::slice::from_mut(&mut row))?;
                }
                return Ok(Some(queue_task(&row.row, position)));
            }
            for id in ids {
                let Some(chat) = whole_chat(get_process_head_json(&database, &id, false))? else {
                    continue;
                };
                let mut row = whole(&first_task(&chat));
                if let Some(bot) = bot_control(&Entry::whole(&chat)?).filter(|_| shows_bot) {
                    row.set("botControl", bot);
                }
                return Ok(Some(queue_task(&row, position)));
            }
            Ok(None)
        })
        .await
    }

    /// The images an old task keeps in a file, as data URLs.
    async fn images(&self, task: &str) -> Read<Vec<String>> {
        let payload = self.tracked(task).ok_or_else(no_task)?.prop("payload");
        let Some(file) = string(&payload, "imagesFilePath").filter(|file| !file.is_empty()) else {
            return Ok(Vec::new());
        };
        let file = file.to_owned();
        let images = blocking(move || Ok(load_images(&file))).await?;
        Ok(images.iter().filter_map(Json::as_str).map(str::to_owned).collect())
    }

    /// The providers a waiting chat can go to, `auto` first while CoC may pick one.
    async fn provider_choices(&self, task: &str) -> Read<Vec<String>> {
        let refused = |why| refuse(Code::FailedPrecondition, why);
        let waiting = || self.tracked(task).map(|task| {
            text(&task, "status") == "queued" && stands_alone(&task)
        });
        if !waiting().ok_or_else(no_task)? {
            return Err(refused(NOT_WAITING));
        }
        let auto = self.settings(&Js::obj(vec![])).await?.auto_routing;
        let mut choices: Vec<String> = auto.then(|| "auto".to_owned()).into_iter().collect();
        for provider in PROVIDERS {
            if self.why_unavailable(provider).await?.is_none() {
                choices.push(provider.to_owned());
            }
        }
        // It may have started meanwhile.
        match waiting() {
            Some(true) => Ok(choices),
            _ => Err(refused("Task is no longer queued")),
        }
    }
}

/// The prompt a task runs with; reads the files it names.
fn resolved_prompt(id: &str, task: &Js) -> Js {
    let payload = task.prop("payload").stringify().and_then(|payload| Json::parse(&payload));
    let prompt = resolve_task_prompt(id, string(task, "type"), payload.as_ref());
    Js::parse(&prompt.stringify()).unwrap_or_default()
}
