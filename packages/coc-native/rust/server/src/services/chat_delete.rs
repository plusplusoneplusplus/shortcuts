//! `DeleteChat` and `StopChat` of a waiting chat, for `chat_queue`. The rules
//! are those of coc's `server/processes/repo-chat-history-ops.ts` and
//! `server/rpc/chat-service.ts`.
//!
//! A deleted chat takes its finished tasks and every chat started from it
//! along. Node hears of each deleted chat (`chat-deleted`,
//! `server/processes/front-chat-events.ts`) and drops what it keeps for it.
//!
//! Left to Node: stopping a chat that has started, which ends its turn.

use std::collections::HashSet;
use std::sync::Arc;

use coc_api::v1::{
    Chat, ChatState, DeleteChatRequest, DeleteChatResponse, StopChatRequest, StopChatResponse,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::note_chat::unbind_task;
use coc_native_core::store::process::delete_process;
use coc_native_core::store::process_ops::get_all_processes_json;
use coc_native_core::store::queue::remove_finished_tasks_of;
use serde::Deserialize;
use serde_json::{json, Value};

use super::chat_queue::{head, refuse, workspace_of, ChatQueue};
use super::chat_reads::blocking;
use super::queue_rows::QUEUE_PREFIX;
use super::{failed, node_query_failed, Answer, Code};
use crate::chat_messages::values::{string, text, Read};
use crate::rpc::{query_as, send_event};

#[derive(Deserialize)]
struct Cancelled {
    cancelled: bool,
}

/// The chat a task runs in, if it names one.
pub fn chat_of(task: &Js) -> Option<String> {
    let own = task.prop("processId");
    let chat = if own.is_nullish() { task.prop("payload").prop("processId") } else { own };
    (!chat.is_nullish()).then(|| chat.js_string())
}

/// The chats started from `root`, and from those: nearest first.
fn started_from(database: &Database, root: &str) -> Read<Vec<Js>> {
    let mut seen = HashSet::from([root.to_owned()]);
    let mut found: Vec<Js> = Vec::new();
    let (mut parent, mut next) = (root.to_owned(), 0);
    loop {
        let filter = ProcessFilter {
            parent_process_id: Some(parent),
            exclude_conversation: true,
            ..Default::default()
        };
        let rows = get_all_processes_json(database, &filter, true)
            .map_err(|error| failed("reading the chats started from it", error))?;
        let Some(Js::Arr(rows)) = Js::parse(&rows) else {
            return Err(failed("reading the chats started from it", "not a JSON array"));
        };
        found.extend(rows.into_iter().filter(|chat| seen.insert(text(chat, "id").to_owned())));
        let Some(chat) = found.get(next) else { return Ok(found) };
        parent = text(chat, "id").to_owned();
        next += 1;
    }
}

/// What Node needs to know of a deleted chat to drop the rest of it.
fn remains(chat: &Js) -> Value {
    let orchestrator = chat.prop("metadata").get("orchestrator") == Some(&Js::Bool(true));
    json!({
        "id": text(chat, "id"),
        "rawStdoutFilePath": string(chat, "rawStdoutFilePath"),
        "metadata": { "workspaceId": workspace_of(chat), "orchestrator": orchestrator },
    })
}

impl ChatQueue {
    pub async fn stop(self: Arc<Self>, req: StopChatRequest) -> Result<StopChatResponse, Answer> {
        let task = req.id.strip_prefix(QUEUE_PREFIX).filter(|_| !req.force_fail);
        let task = task.ok_or(Answer::Decline)?;
        // Waits for the changes made so far.
        self.context("", false).await?;
        let (database, id) = (self.reads.store()?.database, req.id.clone());
        let started = blocking(move || Ok(head(&database, &id)?.is_some())).await?;
        let known = self.queues.read(None, |queue| queue.tasks.task(task).is_some());
        if started || !known.contains(&true) {
            return Err(Answer::Decline);
        }
        let done: Cancelled =
            query_as(&self.reads.node, "queue-cancel", &json!({ "task": task }))
                .await
                .map_err(|error| node_query_failed("cancelling the task", error))?;
        if !done.cancelled {
            return Err(refuse(Code::NotFound, "Task not found or not cancellable"));
        }
        eprintln!("[Queue] cancel task={task}");
        let chat = Chat { id: req.id, state: ChatState::Idle as i32, ..Default::default() };
        Ok(StopChatResponse { chat: Some(chat), ..Default::default() })
    }

    pub async fn delete(
        self: Arc<Self>,
        req: DeleteChatRequest,
    ) -> Result<DeleteChatResponse, Answer> {
        let id = req.id;
        let task = id.strip_prefix(QUEUE_PREFIX);
        self.context("", false).await?;
        let mut finished = Vec::new();
        for (queue, active, tasks) in self.queues.read(None, |queue| {
            let named = task.and_then(|task| queue.tasks.task(task));
            let open = |task: &Js| matches!(text(task, "status"), "queued" | "running");
            let runs = |task: &&Js| chat_of(task).as_deref() == Some(&id);
            let mut waiting = queue.tasks.items().chain(queue.tasks.running());
            let active = named.is_some_and(open) || waiting.any(|task| runs(&task));
            let mut tasks: Vec<String> =
                queue.tasks.history(None).filter(runs).map(|t| text(t, "id").to_owned()).collect();
            // Every finished run of the task the chat is named after.
            let own = queue.tasks.history(None).filter(|t| Some(text(t, "id")) == task);
            tasks.extend(own.filter(|task| !runs(task)).map(|t| text(t, "id").to_owned()));
            (queue.id, active, tasks)
        }) {
            if active {
                let message = "the chat is still running or queued";
                return Err(refuse(Code::FailedPrecondition, message));
            }
            finished.extend(tasks.into_iter().map(|task| (queue, task)));
        }
        let known = !finished.is_empty();
        for (queue, task) in finished {
            self.change(Some(queue), "removeHistoryEntry", json!([task])).await?;
        }
        // Older queue history kept a task's chat under its bare task id.
        let deleted = match self.delete_stored(&id).await? {
            false if !known => match task {
                Some(task) => self.delete_stored(task).await?,
                None => false,
            },
            stored => stored || known,
        };
        if !deleted {
            let message = match task {
                Some(_) => "History entry not found".to_owned(),
                None => format!("chat {id} not found"),
            };
            return Err(refuse(Code::NotFound, message));
        }
        let database = self.reads.store()?.database;
        blocking(move || {
            remove_finished_tasks_of(&database, &id)
                .map_err(|error| failed("deleting the chat's finished tasks", error))
        })
        .await?;
        Ok(DeleteChatResponse::default())
    }

    /// Delete a chat's record, those of the chats started from it and its
    /// binding to a note. Whether there was one.
    async fn delete_stored(&self, id: &str) -> Read<bool> {
        let (database, root) = (self.reads.store()?.database, id.to_owned());
        let gone = blocking(move || {
            let Some(chat) = head(&database, &root)? else { return Ok(Vec::new()) };
            let mut gone = started_from(&database, &root)?;
            gone.push(chat);
            let delete = || {
                for chat in &gone {
                    delete_process(&database, text(chat, "id"))?;
                }
                let workspace = gone.last().map(workspace_of).unwrap_or_default();
                match root.strip_prefix(QUEUE_PREFIX) {
                    Some(task) if !workspace.is_empty() => unbind_task(&database, &workspace, task),
                    _ => Ok(0),
                }
            };
            database.transaction(delete).map_err(|error| failed("deleting the chat", error))?;
            Ok(gone.iter().map(remains).collect())
        });
        let gone: Vec<Value> = gone.await?;
        for chat in &gone {
            send_event(&self.reads.node, "chat-deleted", &json!({ "chat": chat.to_string() })).await;
        }
        Ok(!gone.is_empty())
    }
}
