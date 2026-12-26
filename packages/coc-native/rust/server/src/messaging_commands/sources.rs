//! What the commands read, and the compaction they start.

use std::path::PathBuf;

use async_trait::async_trait;
use coc_native_core::messaging::status::{Compaction, ProviderQuota, QuotaWindow};
use coc_native_core::messaging::topics::{RemoteRepo, RemoteServer, Topic, REMOTE_TOPIC_LIMIT};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::store::process_ops::{
    get_all_processes_json, get_process_head_json, get_workspaces_json,
};
use serde::Deserialize;
use serde_json::json;

use super::remotes::RemoteFailure;
use super::topics;
use crate::agent_catalog::{self, AgentCatalog};
use crate::chat_database::ChatDatabase;
use crate::question_relay::Origin;
use crate::rpc::{self, Upstream};
use crate::services::agent_providers::recent_quota;
use crate::task_queues::{RepoQueue, TaskQueues};
use crate::workspace_directory::{rule, Directory};

const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

/// Why a chat was not compacted.
#[derive(Clone, Debug, PartialEq)]
pub enum CompactFailure {
    /// A turn runs or messages wait.
    Busy,
    /// Its provider can't.
    Unsupported,
    NoSession,
    Failed(String),
}

impl From<String> for CompactFailure {
    fn from(error: String) -> Self {
        CompactFailure::Failed(error)
    }
}

#[async_trait]
pub trait Sources: Send + Sync {
    fn data_dir(&self) -> Option<PathBuf>;
    async fn workspaces(&self) -> Result<Vec<Js>, String>;
    /// A chat without its turns.
    async fn chat(&self, id: &str) -> Result<Option<Js>, String>;
    /// `limit` of the chats of the day before `now`, from `offset` on, without
    /// their turns.
    async fn recent_chats(&self, now: f64, offset: usize, limit: usize) -> Result<Vec<Js>, String>;
    /// The tasks that wait or run in any queue.
    fn tasks(&self) -> Vec<Js>;
    async fn quota(&self) -> Result<Vec<ProviderQuota>, String>;
    /// The remote servers, and the repos of those that are online.
    async fn remotes(&self) -> Result<(Vec<RemoteServer>, Vec<RemoteRepo>), String>;
    /// The latest chats of a remote server's repo.
    async fn remote_topics(
        &self,
        server_id: &str,
        workspace_id: &str,
    ) -> Result<Vec<Topic>, RemoteFailure>;
    async fn compact(
        &self,
        chat_id: &str,
        instructions: &str,
        origin: Option<&Origin>,
    ) -> Result<Compaction, CompactFailure>;
}

/// This process's own. The agent's turns compact a chat.
pub struct OwnSources {
    pub chats: ChatDatabase,
    pub queues: TaskQueues,
    pub catalog: AgentCatalog,
    pub node: Upstream,
    pub remotes: Directory,
}

fn list(text: &str) -> Vec<Js> {
    match Js::parse(text) {
        Some(Js::Arr(items)) => items,
        _ => Vec::new(),
    }
}

/// What `messaging-compact` answers.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "outcome")]
enum Compacted {
    Queued,
    Running,
    #[serde(rename_all = "camelCase")]
    Done {
        tokens_before: Option<f64>,
        tokens_after: Option<f64>,
    },
    Busy,
    Unsupported,
    NoSession,
}

/// The registered servers, and the repos they list.
async fn own_remotes(
    directory: &Directory,
) -> Result<(Vec<RemoteServer>, Vec<RemoteRepo>), String> {
    let (rows, entries) = directory.remote_listings().await?;
    let text = |value: &Js, key: &str| value.prop(key).js_string();
    let servers = rows.iter().filter(|row| row.prop("serverId").truthy()).map(|row| RemoteServer {
        id: text(row, "serverId"),
        name: text(row, "server"),
        kind: text(row, "serverKind"),
        online: row.prop("online").truthy(),
    });
    let repos =
        entries.iter().filter(|entry| entry.prop("type") == Js::str("repo")).filter_map(|entry| {
            let key = rule("parseCloneKey", vec![("value", entry.prop("id"))]).ok()?;
            key.truthy().then(|| RemoteRepo {
                server_id: text(&key, "serverId"),
                workspace_id: text(&key, "workspaceId"),
                name: text(entry, "name"),
                online: entry.prop("online").truthy(),
                ..RemoteRepo::default()
            })
        });
    Ok((servers.collect(), repos.collect()))
}

#[async_trait]
impl Sources for OwnSources {
    fn data_dir(&self) -> Option<PathBuf> {
        self.chats.data_dir()
    }

    async fn workspaces(&self) -> Result<Vec<Js>, String> {
        Ok(list(&self.chats.transaction(get_workspaces_json).await?))
    }

    async fn chat(&self, id: &str) -> Result<Option<Js>, String> {
        let id = id.to_owned();
        let read = move |database: &_| get_process_head_json(database, &id, true);
        let chat = self.chats.transaction(read).await?;
        Ok(chat.as_deref().and_then(Js::parse))
    }

    async fn recent_chats(&self, now: f64, offset: usize, limit: usize) -> Result<Vec<Js>, String> {
        let filter = ProcessFilter {
            since: Some(iso_from_ms(now - DAY_MS)?),
            offset: Some(offset as i64),
            limit: Some(limit as i64),
            exclude_conversation: true,
            ..ProcessFilter::default()
        };
        let read = move |database: &_| get_all_processes_json(database, &filter, true);
        Ok(list(&self.chats.transaction(read).await?))
    }

    fn tasks(&self) -> Vec<Js> {
        let open = |queue: RepoQueue<'_>| -> Vec<Js> {
            queue.tasks.items().chain(queue.tasks.running()).cloned().collect()
        };
        self.queues.read(None, open).into_iter().flatten().collect()
    }

    async fn quota(&self) -> Result<Vec<ProviderQuota>, String> {
        let quota = recent_quota(&self.node, &self.catalog).await?;
        let provider = |provider: agent_catalog::ProviderQuota| ProviderQuota {
            id: provider.id,
            failed: provider.error.is_some_and(|error| !error.is_empty()),
            windows: provider
                .quota_types
                .into_iter()
                .map(|limit| QuotaWindow {
                    kind: limit.r#type,
                    unlimited: limit.is_unlimited_entitlement == Some(true),
                    remaining: limit.remaining_percentage,
                    reset_date: limit.reset_date,
                })
                .collect(),
        };
        Ok(quota.providers.into_iter().map(provider).collect())
    }

    async fn remotes(&self) -> Result<(Vec<RemoteServer>, Vec<RemoteRepo>), String> {
        own_remotes(&self.remotes).await
    }

    async fn remote_topics(
        &self,
        server_id: &str,
        workspace_id: &str,
    ) -> Result<Vec<Topic>, RemoteFailure> {
        let latest =
            self.remotes.latest_chats(server_id, workspace_id, REMOTE_TOPIC_LIMIT as i32);
        match latest.await.map_err(RemoteFailure::Failed)? {
            Some(chats) => Ok(chats.iter().map(topics::topic).collect()),
            None => Err(RemoteFailure::Offline),
        }
    }

    async fn compact(
        &self,
        chat_id: &str,
        instructions: &str,
        origin: Option<&Origin>,
    ) -> Result<Compaction, CompactFailure> {
        let origin = origin.map(|origin| {
            let mut value =
                json!({ "connector": origin.platform, "chatKey": origin.place.chat_key });
            if let Some(thread) = &origin.place.thread_id {
                value["threadId"] = json!(thread);
            }
            value
        });
        let body = json!({ "chatId": chat_id, "instructions": instructions, "origin": origin });
        let answer = rpc::query_and_wait(&self.node, "messaging-compact", &body).await;
        let answer = answer.map_err(|error| error.to_string())?;
        match serde_json::from_value(answer).map_err(|error| error.to_string())? {
            Compacted::Queued => Ok(Compaction::Queued(false)),
            Compacted::Running => Ok(Compaction::Queued(true)),
            Compacted::Done { tokens_before, tokens_after } => {
                Ok(Compaction::Done(tokens_before.zip(tokens_after)))
            }
            Compacted::Busy => Err(CompactFailure::Busy),
            Compacted::Unsupported => Err(CompactFailure::Unsupported),
            Compacted::NoSession => Err(CompactFailure::NoSession),
        }
    }
}
