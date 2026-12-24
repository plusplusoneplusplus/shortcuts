//! Pausing and resuming a project (`UpdateProject` with `paused_at`),
//! `RestartProjectChat` and `ResetProjectChat`. The rules are those of coc's
//! `server/workspaces/project-pause.ts`.
//!
//! Which chats run, and whether the project chat may be reset, is read here,
//! and the pause and the reset are written here. Turns and their queues are
//! still Node's, so it is asked to hold or release a queue (`project-queue`)
//! and to stop, continue or close a chat (`project-chat`), one at a time. While
//! a chat is reset, Node keeps every message and turn of it waiting (the stream
//! `chat-hold`). At its start Node holds the queues of paused projects again.

use coc_api::v1::{
    ResetProjectChatRequest, ResetProjectChatResponse, RestartProjectChatRequest,
    RestartProjectChatResponse,
};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::process_reads::{get_process_summaries, ProcessFilter};
use coc_native_core::sqlite::Value as SqlValue;
use coc_native_core::store::process_ops::{get_process_head_json, reset_conversation, ResetStart};
use serde::Deserialize;
use serde_json::{json, Value};

use super::project_changes::{invalid, run_op, strings, Changes};
use super::project_service::{items, not_found, string_list, text, with_database, Known};
use super::sandbox_writes::detached;
use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::chat_messages::Read;
use crate::rpc::{query_and_wait, query_as, send_event, stream_and_wait, RpcError};

const RESUMED: &str =
    "The project was paused while you were working and has now resumed. Continue where you left off.";
const FINISHED: [&str; 3] = ["completed", "failed", "cancelled"];
const RUNNING: [&str; 2] = ["running", "cancelling"];

pub(super) fn register(registry: &mut Registry, changes: &Changes) {
    let of = changes.clone();
    registry.register_unary(
        "coc.v1.ProjectService/RestartProjectChat",
        move |request: RestartProjectChatRequest| {
            let of = of.clone();
            detached(async move {
                of.restart_chat(&request.project_id).await?;
                Ok(RestartProjectChatResponse {})
            })
        },
    );
    let of = changes.clone();
    registry.register_unary(
        "coc.v1.ProjectService/ResetProjectChat",
        move |request: ResetProjectChatRequest| {
            let of = of.clone();
            detached(async move {
                of.reset_chat(&request.project_id).await?;
                Ok(ResetProjectChatResponse {})
            })
        },
    );
}

/// How Node did what it was asked: `failed` says why it could not.
#[derive(Deserialize)]
struct Done {
    failed: Option<String>,
}

/// What Node knows of a chat it holds.
#[derive(Deserialize)]
struct Held {
    /// A turn of it is queued or running.
    active: bool,
}

fn precondition(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::FailedPrecondition, message).into()
}

fn cannot_reset(error: RpcError) -> Answer {
    node_query_failed("holding the project chat", error)
}

impl Changes {
    /// Holds the queues of the project and of its sandboxes here, then stops
    /// their running chats and remembers them.
    pub(super) async fn pause(&self, project: &str) -> Result<(), Answer> {
        let workspaces = self.workspaces(project).await?;
        // New turns are held first, so none starts between the stop and the hold.
        for workspace in &workspaces {
            self.hold_queue(workspace, true).await?;
        }
        let mut stopped = Vec::new();
        for workspace in &workspaces {
            for chat in self.running(workspace).await? {
                match self.chat(json!({ "chatId": chat, "action": "stop" })).await? {
                    None => stopped.push(chat),
                    Some(why) => eprintln!("[coc-server] pausing: {chat} was not stopped: {why}"),
                }
            }
        }
        let id = project.to_owned();
        let chat = with_database(&self.chats, move |database, data_dir| {
            let group =
                Known::read(database, data_dir)?.group(&id).ok_or_else(|| not_found(&id))?;
            Ok(text(&group, "orchestratorProcessId"))
        })
        .await?;
        if !chat.is_empty() {
            if let Err(error) = self.close(&chat).await {
                eprintln!("[coc-server] pausing: {chat} warm process was not closed: {error:?}");
            }
        }
        let (queues, chats) = (workspaces.len(), stopped.len());
        let state = Js::obj(vec![
            ("pausedAt", Js::Str(iso_from_millis(now_millis()))),
            ("pausedChats", strings(stopped)),
        ]);
        self.set_paused(project, state).await?;
        eprintln!(
            "[coc-server] paused {project}: {queues} queue(s), {chats} chat(s) stopped"
        );
        Ok(())
    }

    /// Releases the queues and has each chat that was stopped continue.
    pub(super) async fn resume(&self, project: &str) -> Result<(), Answer> {
        let workspaces = self.workspaces(project).await?;
        let before = self.set_paused(project, Js::Null).await?;
        for workspace in &workspaces {
            self.hold_queue(workspace, false).await?;
        }
        let mut continued = 0;
        for chat in string_list(&before, "pausedChats") {
            let ask = json!({ "chatId": chat, "action": "continue", "content": RESUMED });
            match self.chat(ask).await? {
                None => continued += 1,
                Some(why) => eprintln!("[coc-server] resuming: {chat} did not continue: {why}"),
            }
        }
        eprintln!("[coc-server] resumed {project}: {continued} chat(s) continued");
        Ok(())
    }

    /// Stops the project chat's turn and closes its warm process, so its next
    /// turn starts a new one on the same session.
    async fn restart_chat(&self, project: &str) -> Result<(), Answer> {
        let chat = self.project_chat(project).await?;
        if self.running(project).await?.contains(&chat) {
            if let Some(why) = self.chat(json!({ "chatId": chat, "action": "stop" })).await? {
                return Err(precondition(why));
            }
        }
        self.close(&chat).await?;
        eprintln!("[coc-server] restarted project chat {chat} of {project}");
        Ok(())
    }

    /// Clears the project chat's transcript and session in place. Its next turn
    /// starts on the model the project picks for its chat, when it picks one.
    async fn reset_chat(&self, project: &str) -> Result<(), Answer> {
        let chat = self.project_chat(project).await?;
        let hold = stream_and_wait(&self.node, "chat-hold", &json!({ "chatId": chat })).await;
        let mut hold = hold.map_err(cannot_reset)?;
        let held: Held = hold.next().await.map_err(cannot_reset)?;
        let (id, of) = (chat.clone(), project.to_owned());
        let start = with_database(&self.chats, move |database, data_dir| {
            let project = Known::read(database, data_dir)?.group(&of);
            let project = project.ok_or_else(|| not_found(&of))?;
            if text(&project, "orchestratorProcessId") != id {
                return Err(precondition("the project chat has changed; retry reset"));
            }
            if project.prop("pausedAt").truthy() {
                return Err(precondition("resume the project before resetting its conversation"));
            }
            let head = get_process_head_json(database, &id, true)
                .map_err(|error| failed("reading the project chat", error))?;
            let head = head.as_deref().and_then(Js::parse).unwrap_or(Js::Undef);
            if text(&head.prop("metadata"), "workspaceId") != of {
                return Err(precondition("the project chat is unavailable"));
            }
            if held.active || !is_idle(&head) {
                return Err(precondition(
                    "the orchestrator must be idle with no queued messages before resetting",
                ));
            }
            Ok(start(&project))
        })
        .await?;
        self.close(&chat).await?;
        let id = chat.clone();
        let reset = with_database(&self.chats, move |database, _| {
            reset_conversation(database, &id, start.as_ref())
                .map_err(|error| failed("resetting the project chat", error))
        });
        if !reset.await? {
            return Err(precondition("the project chat is unavailable"));
        }
        // Node hears of it before the chat's next message is let in.
        let changed = json!({ "chatId": chat, "change": "updated" });
        send_event(&self.node, "chat-changed", &changed).await;
        drop(hold);
        eprintln!("[coc-server] reset project chat {chat} of {project}");
        Ok(())
    }

    async fn project_chat(&self, project: &str) -> Read<String> {
        if project.is_empty() {
            return Err(invalid("project_id is required"));
        }
        let of = project.to_owned();
        let project = with_database(&self.chats, move |database, data_dir| {
            let known = is_group_id(&of).then(|| Known::read(database, data_dir)).transpose()?;
            known.and_then(|known| known.group(&of)).ok_or_else(|| not_found(&of))
        });
        let chat = text(&project.await?, "orchestratorProcessId");
        if chat.is_empty() {
            return Err(precondition("the project chat has not started yet"));
        }
        Ok(chat)
    }

    /// The project's own workspace and its sandboxes on this server.
    async fn workspaces(&self, project: &str) -> Read<Vec<String>> {
        query_as(&self.node, "project-workspaces", &json!({ "projectId": project }))
            .await
            .map_err(|error| node_query_failed("reading the project's threads", error))
    }

    async fn running(&self, workspace: &str) -> Read<Vec<String>> {
        let filter = ProcessFilter {
            workspace_id: Some(workspace.to_owned()),
            statuses: Some(RUNNING.map(str::to_owned).into()),
            ..Default::default()
        };
        with_database(&self.chats, move |database, _| {
            let page = get_process_summaries(database, &filter)
                .map_err(|error| failed("reading the running chats", error))?;
            let ids = page.rows.iter().filter_map(|row| match row.get("id") {
                Some(SqlValue::Text(id)) => Some(id.clone()),
                _ => None,
            });
            Ok(ids.collect())
        })
        .await
    }

    async fn set_paused(&self, project: &str, state: Js) -> Read<Js> {
        let project = project.to_owned();
        self.alone(move |_, known| run_op(known, "setPaused", &project, vec![("input", state)]))
            .await
    }

    async fn hold_queue(&self, workspace: &str, paused: bool) -> Result<(), Answer> {
        let ask = json!({ "workspaceId": workspace, "paused": paused });
        if let Some(why) = self.ask("project-queue", ask).await? {
            let what = if paused { "held" } else { "released" };
            eprintln!("[coc-server] the queue of {workspace} was not {what}: {why}");
        }
        Ok(())
    }

    async fn close(&self, chat: &str) -> Result<(), Answer> {
        match self.chat(json!({ "chatId": chat, "action": "close" })).await? {
            Some(why) => Err(precondition(why)),
            None => Ok(()),
        }
    }

    async fn chat(&self, ask: Value) -> Read<Option<String>> {
        self.ask("project-chat", ask).await
    }

    /// Has Node do something: why it could not, or `None` once it is done. Only
    /// a Node that does not answer is an error.
    async fn ask(&self, name: &str, ask: Value) -> Read<Option<String>> {
        let what = "pausing or resuming the project";
        let done = query_and_wait(&self.node, name, &ask).await;
        let done = done.map_err(|error| node_query_failed(what, error))?;
        let done: Done = serde_json::from_value(done).map_err(|error| failed(what, error))?;
        Ok(done.failed)
    }
}

/// Nothing runs, waits or is asked in the chat.
fn is_idle(chat: &Js) -> bool {
    let compaction = text(&chat.prop("metadata").prop("compaction"), "state");
    FINISHED.contains(&&*text(chat, "status"))
        && items(&chat.prop("pendingMessages")).is_empty()
        && items(&chat.prop("pendingAskUser")).is_empty()
        && !chat.prop("pendingAskUserAnswer").truthy()
        && !["queued", "running"].contains(&&*compaction)
}

/// The model the project picks for its chat; a fresh session can start anywhere.
fn start(project: &Js) -> Option<ResetStart> {
    let pick = project.prop("models").prop("orchestrator");
    let provider = text(&pick, "provider");
    if provider.is_empty() || pick.prop("autoProviderRouting").truthy() {
        return None;
    }
    let set = |key| Some(text(&pick, key)).filter(|value| !value.is_empty());
    Some(ResetStart {
        provider,
        model: set("model"),
        reasoning_effort: set("reasoningEffort"),
    })
}
