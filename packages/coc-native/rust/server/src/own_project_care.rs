//! What looks after the projects when no Node server runs (`without_node`):
//! which threads their usage counts (coc's `server/workspaces/project-usage.ts`),
//! what the daily archiving asks (`project-upkeep.ts`), and the stream
//! `project-chat-changes` that their notifications are made from
//! (`project-notifications.ts`).

use std::sync::Arc;
use std::time::Duration;

use coc_api::v1::{GetProjectUsageRequest, GetProjectUsageResponse};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_process_head_json;
use futures_util::future::join_all;
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};

use crate::own_changes::OwnChanges;
use crate::own_projects::Projects;
use crate::peer_rpc_client::PeerClient;
use crate::services::project_service::{items, text};
use crate::services::project_usage::{answered, GET_PROJECT_USAGE};
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::services::sandbox_service::blocking;
use crate::services::sandbox_threads::LOCAL;
use crate::stores::Stores;

/// How long another server gets to say what its threads used.
const USAGE_WAIT: Duration = Duration::from_secs(15);
/// Lines a follower may fall behind before its stream ends.
const WAITING: usize = 1024;

pub struct ProjectCare {
    projects: Projects,
    /// The lines that say more than that a chat of this server changed.
    lines: broadcast::Sender<Value>,
}

impl ProjectCare {
    pub fn new(projects: Projects) -> Self {
        Self { projects, lines: broadcast::Sender::new(WAITING) }
    }

    fn stores(&self) -> &Stores {
        &self.projects.stores
    }

    fn changes(&self) -> &Arc<OwnChanges> {
        &self.projects.changes
    }

    /// The answer to the query `name`; `None` for one that isn't for here.
    pub async fn answer(&self, name: &str, body: &Value) -> Option<Result<Value, String>> {
        Some(match name {
            "project-usage-threads" => {
                let days = body["days"].as_i64().and_then(|days| i32::try_from(days).ok())?;
                self.usage_threads(body["projectId"].as_str()?, days).await
            }
            "thread-archive-settings" => {
                let config = self.stores().settings.as_ref()?.snapshot()?.config;
                let archive = config.prop("chat").prop("resolvedThreadArchive");
                Ok(json!({
                    "enabled": archive.prop("enabled") == Js::Bool(true),
                    "days": archive.prop("days").to_number(),
                }))
            }
            "active-chats" => Ok(self.active_chats()?),
            _ => return None,
        })
    }

    /// Hear the event `name`; false when it isn't for here.
    pub fn hear(&self, name: &str, body: &Value) -> bool {
        match name {
            "thread-reminders-due" => {
                let project = &body["projectId"];
                let threads = body["threadIds"].as_str().unwrap_or_default();
                let threads: Value = serde_json::from_str(threads).unwrap_or_else(|_| json!([]));
                self.changes().tell("project-changed", &json!({ "projectId": project }));
                self.say(json!({
                    "kind": "reminders", "projectId": project, "threadIds": threads,
                }));
            }
            "sandbox-thread-chat" => {
                let chat = Js::parse(body["chat"].as_str().unwrap_or_default());
                let given = |key: &str| body[key].as_str().unwrap_or_default();
                if let Some(chat) = chat {
                    self.listed_chat(given("projectId"), given("id"), &chat);
                }
            }
            _ => return false,
        }
        true
    }

    /// `sandbox-threads-listed`: a list of the project's threads was made, with
    /// the chats that other servers told of.
    pub fn listed(&self, body: &Value) {
        let rows = Js::parse(body["rows"].as_str().unwrap_or_default()).unwrap_or(Js::Undef);
        for row in items(&rows) {
            let chat = row.prop("chat");
            if chat.truthy() {
                let project = body["projectId"].as_str().unwrap_or_default();
                self.listed_chat(project, &text(row, "id"), &chat);
            }
        }
    }

    /// The chat of the thread `link`, as another server lists it now.
    fn listed_chat(&self, project: &str, link: &str, chat: &Js) {
        let continues = ["restartResumeAt", "usageLimitRetryAt"];
        let continues = continues.iter().any(|key| chat.prop(key).truthy());
        let status = match text(chat, "status") {
            // It goes on by itself, so it is not a failure yet.
            status if status == "failed" && continues => "running".to_owned(),
            status => status,
        };
        let title = [text(chat, "title"), text(chat, "promptPreview")];
        let count = |key: &str| match chat.prop(key) {
            Js::Num(count) => count,
            _ => 0.0,
        };
        self.say(json!({
            "kind": "remote",
            "chat": {
                "projectId": project,
                "linkId": link,
                "chatId": text(chat, "processId"),
                "linkChat": true,
                "title": title.into_iter().find(|title| !title.is_empty()).unwrap_or_default(),
                "status": status,
                "endTime": text(chat, "endTime"),
                "asks": count("pendingAskUserCount"),
                "openDecisions": count("openDecisionCount"),
                "lastReplyPreview": text(chat, "lastReplyPreview"),
            },
        }));
    }

    fn say(&self, line: Value) {
        // An error means that nobody follows now.
        let _ = self.lines.send(line);
    }

    /// The lines of the stream `project-chat-changes`: how each chat that
    /// changed is now, and what [`Self::hear`] and [`Self::listed`] add. It ends
    /// for a reader that falls behind, which then knows that it missed some.
    pub fn follow(&self) -> Option<mpsc::UnboundedReceiver<Value>> {
        let database = self.stores().chats.as_ref()?.get()?;
        let (mut changes, mut lines) = (self.changes().follow(), self.lines.subscribe());
        let (to, follower) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let said = tokio::select! {
                    line = lines.recv() => match line {
                        Ok(line) => vec![line],
                        Err(_) => return,
                    },
                    signals = changes.recv() => {
                        let Ok(signals) = signals else { return };
                        let chats = signals.iter().filter(|signal| signal.topic == "chats");
                        let ids: Vec<String> =
                            chats.flat_map(|signal| signal.ids.iter().flatten()).cloned().collect();
                        if ids.is_empty() {
                            continue;
                        }
                        let database = database.clone();
                        let read = blocking(move || {
                            ids.iter().filter_map(|id| state(&database, id).transpose()).collect()
                        });
                        match read.await {
                            Ok(lines) => lines,
                            Err(error) => {
                                eprintln!("[coc-server] cannot read a chat that changed: {error}");
                                return;
                            }
                        }
                    }
                    () = to.closed() => return,
                };
                if said.into_iter().any(|line| to.send(line).is_err()) {
                    return;
                }
            }
        });
        Some(follower)
    }

    /// The chats whose task waits or runs, of any project: a chat is in one.
    fn active_chats(&self) -> Option<Value> {
        let chats = |task: &Js| {
            let own = format!("{QUEUE_PREFIX}{}", text(task, "id"));
            [text(task, "processId"), text(&task.prop("payload"), "processId"), own]
        };
        let ids = self.stores().queue.as_ref()?.read(None, |queue| {
            queue.tasks.items().chain(queue.tasks.running()).flat_map(chats).collect::<Vec<_>>()
        });
        Some(ids.into_iter().flatten().filter(|id| !id.is_empty()).collect())
    }

    /// The threads that the usage of `project` counts, those on other servers
    /// with that server's answer. A server that gives none is told as such.
    async fn usage_threads(&self, project: &str, days: i32) -> Result<Value, String> {
        let threads = self.projects.threads(project).await?;
        let (local, remote): (Vec<Js>, Vec<Js>) =
            threads.into_iter().partition(|thread| text(thread, "serverId") == LOCAL);
        let local = local.iter().filter(|thread| thread.prop("workspaceId").truthy());
        let local = local.map(|thread| {
            json!({ "workspaceId": text(thread, "workspaceId"), "linkId": text(thread, "id") })
        });
        let mut servers: Vec<(String, Vec<Js>)> = Vec::new();
        for thread in remote.into_iter().filter(|thread| thread.prop("processId").truthy()) {
            let id = text(&thread, "serverId");
            match servers.iter_mut().find(|(server, _)| *server == id) {
                Some((_, threads)) => threads.push(thread),
                None => servers.push((id, vec![thread])),
            }
        }
        let servers = servers.iter().map(|(server, threads)| async move {
            let usage = match self.usage_there(server, threads, days).await {
                Ok(usage) => usage,
                Err(error) => {
                    eprintln!("[coc-server] cannot count what threads elsewhere used: {error}");
                    Js::Undef
                }
            };
            let label = Some(text(&threads[0], "serverLabel")).filter(|label| !label.is_empty());
            Js::obj(vec![
                ("label", Js::Str(label.unwrap_or_else(|| server.clone()))),
                ("usage", usage),
                ("threads", Js::Arr(threads.iter().map(counted).collect())),
            ])
        });
        let servers = Js::Arr(join_all(servers).await).stringify().unwrap_or_default();
        let servers: Value = serde_json::from_str(&servers).map_err(|error| error.to_string())?;
        Ok(json!({ "local": local.collect::<Vec<_>>(), "servers": servers }))
    }

    /// What the chats of `threads` used, as the server they run on says.
    async fn usage_there(&self, server: &str, threads: &[Js], days: i32) -> Result<Js, String> {
        let (servers, links) = (&self.stores().remote_servers, &self.stores().peer_channel);
        let (Some(servers), Some(links)) = (servers, links) else {
            return Err("this server does not keep the links to other servers".into());
        };
        if !threads.iter().any(|thread| thread.prop("baseUrl").truthy()) {
            return Err(format!("{server} is offline"));
        }
        let server = servers.with_connection(server).ok_or("the server is no longer known")?;
        let client = PeerClient::new(links, &server, USAGE_WAIT).map_err(|error| error.message)?;
        let chat_ids = threads.iter().map(|thread| text(thread, "processId")).collect();
        let asked = GetProjectUsageRequest { chat_ids, days, ..Default::default() };
        let usage = client.call::<GetProjectUsageResponse>(GET_PROJECT_USAGE, &asked).await;
        answered(&usage.map_err(|error| error.message)?)
    }
}

/// A thread on another server, as the sums take it.
fn counted(thread: &Js) -> Js {
    let pull_requests = thread.prop("pullRequests");
    let pull_requests = items(&pull_requests);
    let merged = pull_requests.iter().filter(|one| text(one, "state") == "merged").count();
    Js::obj(vec![
        ("linkId", thread.prop("id")),
        ("serverId", thread.prop("serverId")),
        ("processId", thread.prop("processId")),
        ("title", thread.prop("title")),
        ("pullRequests", Js::Num(pull_requests.len() as f64)),
        ("mergedPullRequests", Js::Num(merged as f64)),
    ])
}

/// The line of a chat of this server; `None` when it is gone.
fn state(database: &Database, id: &str) -> Result<Option<Value>, String> {
    let head = get_process_head_json(database, id, true).map_err(|error| error.to_string())?;
    let Some(chat) = head.as_deref().and_then(Js::parse) else { return Ok(None) };
    let decisions = chat.prop("decisions");
    let open = items(&decisions).iter().filter(|card| text(card, "state") == "open");
    Ok(Some(json!({
        "kind": "chat",
        "id": id,
        "status": text(&chat, "status"),
        "asks": items(&chat.prop("pendingAskUser")).len(),
        "openDecisionIds": open.map(|card| text(card, "id")).collect::<Vec<_>>(),
    })))
}
