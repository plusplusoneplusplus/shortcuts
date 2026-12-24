//! What the project calls (`services/project_changes.rs`, `project_pause.rs`)
//! ask of Node, when no Node server runs (`own_answers`): the rules a change
//! keeps to, and pausing a project and resetting its chat. The queues of the
//! paused projects are held again at a start. Coc's
//! `workspaces/front-projects.ts` and `workspaces/project-pause.ts`.

use std::collections::HashSet;
use std::sync::Arc;

use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_project;
use coc_native_core::repo_groups::values::is_group_id;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::chat_delivery::ChatLocks;
use crate::own_answers::OwnAnswers;
use crate::own_projects::Projects;
use crate::own_queues::OwnQueues;
use crate::services::chat_service::SEND_MESSAGE;
use crate::services::sandbox_service::blocking;
use crate::services::sandbox_threads::LOCAL;
use crate::services::{Answer, Codec};

/// `{ failed }`: why something was not done, or null.
fn done(work: Result<(), String>) -> Value {
    json!({ "failed": work.err() })
}

impl Projects {
    /// The project's own workspace and its sandboxes on this server.
    async fn workspaces(&self, project: &str) -> Vec<String> {
        let mut all = vec![project.to_owned()];
        let threads = self.threads(project).await.unwrap_or_else(|error| {
            eprintln!("[coc-server] cannot read the threads of {project}: {error}");
            Vec::new()
        });
        let here = threads.iter().filter(|thread| thread.prop("serverId") == Js::str(LOCAL));
        all.extend(here.filter_map(|thread| match thread.prop("workspaceId") {
            Js::Str(id) if !id.is_empty() => Some(id),
            _ => None,
        }));
        let mut seen = HashSet::new();
        all.retain(|id| seen.insert(id.clone()));
        all
    }
}

impl OwnAnswers {
    /// The answer to a `project-…` query; `None` for a body that is none.
    pub(crate) async fn project(&self, name: &str, body: &Value) -> Option<Result<Value, String>> {
        let given = |key: &str| body[key].as_str();
        Some(Ok(match name {
            "project-rules" => {
                let features = self.stores.settings.as_ref()?.snapshot()?.config.prop("features");
                let servers = self.stores.remote_servers.as_ref();
                let servers = servers.map(|servers| servers.list()).unwrap_or_default();
                let ids: Vec<_> = servers.iter().map(|one| one.prop("id").to_json()).collect();
                json!({
                    "exclusiveWriter": features.prop("repoGroupExclusiveWriter") == Js::Bool(true),
                    "serverIds": ids,
                })
            }
            "project-workspaces" => {
                json!(self.turn_tools.projects.workspaces(given("projectId")?).await)
            }
            "project-queue" => {
                let (workspace, paused) = (given("workspaceId")?, body["paused"].as_bool()?);
                done(self.queues.as_ref()?.hold(workspace, paused).await)
            }
            "project-chat" => {
                let chat = given("chatId")?;
                match given("action")? {
                    "stop" => done(self.stop_chat(chat.to_owned()).await),
                    "close" => {
                        if let Some(turns) = self.ends.as_ref()?.turns.get() {
                            turns.close(chat).await;
                        }
                        done(Ok(()))
                    }
                    "continue" => done(self.say(chat, given("content")?).await),
                    _ => return None,
                }
            }
            _ => return None,
        }))
    }

    /// Queue a message to `chat`, as if its person had written it.
    async fn say(&self, chat: &str, content: &str) -> Result<(), String> {
        let send = self.served.get().and_then(|served| served.handler(SEND_MESSAGE));
        let send = send.ok_or("this server does not send messages to chats")?;
        let ask = json!({ "chatId": chat, "text": content, "delivery": "DELIVERY_MODE_QUEUE" });
        match send(Codec::Json, Bytes::from(ask.to_string())).await {
            Answer::Message(_) => Ok(()),
            Answer::Error(error) => Err(error.message),
            Answer::Decline => Err("this server can't send this message".to_owned()),
        }
    }

    /// The stream `chat-hold`: every message and turn of a chat waits while it
    /// is followed. Its one line says whether a turn is queued or running.
    pub(crate) fn hold_chat(
        self: &Arc<Self>,
        body: &Value,
    ) -> Option<mpsc::UnboundedReceiver<Value>> {
        let chat = body["chatId"].as_str()?.to_owned();
        self.ends.as_ref()?;
        let locks: ChatLocks = self.stores.chat_delivery.as_ref()?.locks();
        let (send, lines) = mpsc::unbounded_channel();
        let own = Arc::clone(self);
        tokio::spawn(async move {
            let (_held, _) = tokio::select! {
                held = locks.hold(&chat) => held,
                () = send.closed() => return,
            };
            let active = own.ends.as_ref().is_some_and(|ends| ends.is_active(&chat));
            let _ = send.send(json!({ "active": active }));
            send.closed().await;
        });
        Some(lines)
    }

    /// Hold the queues of the paused projects, before any queue starts a task.
    pub(crate) async fn hold_paused(&self, queues: &OwnQueues) -> Result<(), String> {
        let known = queues.workspace_ids().await?;
        let data_dir = self.data_dir.clone();
        let paused = blocking(move || {
            let paused = |id: &String| {
                let project = is_group_id(id).then(|| read_project(&data_dir, id, false));
                project.flatten().is_some_and(|project| project.prop("pausedAt").truthy())
            };
            Ok(known.into_iter().filter(paused).collect::<Vec<_>>())
        });
        for project in paused.await? {
            for workspace in self.turn_tools.projects.workspaces(&project).await {
                if let Err(error) = queues.hold(&workspace, true).await {
                    eprintln!("[coc-server] cannot hold the queue of {workspace}: {error}");
                }
            }
        }
        Ok(())
    }
}
