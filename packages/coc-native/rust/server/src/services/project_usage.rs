//! `ProjectService.GetProjectUsage`: the tokens, pull requests, changed lines,
//! artifacts and files of a project, or of some chats of this server (how a
//! project's home server asks the server its thread runs on).
//!
//! The chats, their pull request bindings, artifacts and the files folder are
//! read here, and `coc_native_core::project_activity` does the sums. Node is
//! asked for what only it knows: the project's threads, with the answers of
//! the other servers they run on (`project-usage-threads`), and the last read
//! state of the chats' pull requests (`chat-pull-request-states`).

use std::collections::{HashMap, HashSet};
use std::path::Path;

use coc_api::v1::{
    GetProjectUsageRequest, GetProjectUsageResponse, ProjectUsageModel, ProjectUsageThread,
    TokenUsage,
};
use coc_native_core::canvas::store::CanvasStore;
use coc_native_core::dreams::now_millis;
use coc_native_core::forge_queue::to_task_id;
use coc_native_core::project_activity::chats::ProjectChats;
use coc_native_core::project_activity::{self, usage::folder_size};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::chat_context::files_root;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::process_reads::{get_token_usage_turns, ProcessFilter};
use coc_native_core::sqlite::{Database, Value as SqliteValue};
use coc_native_core::store::process_ops::get_all_processes_json;
use serde_json::{json, Value};

use super::project_changes::invalid;
use super::project_service::{items, not_found, string_list, text, with_database};
use super::server_stats::{token_usage_message, token_usage_of};
use super::{failed, node_query_failed, Registry};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::{date_if_set, int32, number};
use crate::chat_messages::{timestamp, Read};
use crate::rpc::{slow_query, Upstream};

pub const GET_PROJECT_USAGE: &str = "coc.v1.ProjectService/GetProjectUsage";

/// Most chat ids one call takes.
const MAX_CHAT_IDS: usize = 500;
const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
const WHAT: &str = "reading the project's usage";

pub(super) fn register(registry: &mut Registry, node: &Upstream, chats: &ChatDatabase) {
    let (node, chats) = (node.clone(), chats.clone());
    registry.register_unary(GET_PROJECT_USAGE, move |request| {
        let (node, chats) = (node.clone(), chats.clone());
        async move { usage(&node, &chats, request).await }
    });
}

async fn usage(
    node: &Upstream,
    chats: &ChatDatabase,
    request: GetProjectUsageRequest,
) -> Read<GetProjectUsageResponse> {
    if request.days < 0 {
        return Err(invalid("days must be 0 or more"));
    }
    let now = now_millis() as f64;
    let since = (request.days > 0).then(|| now - f64::from(request.days) * DAY_MS);
    let project = request.project_id;
    let summary = if project.is_empty() {
        if request.chat_ids.is_empty() {
            return Err(invalid("project_id or chat_ids is required"));
        }
        if request.chat_ids.len() > MAX_CHAT_IDS {
            return Err(invalid(format!("at most {MAX_CHAT_IDS} chat_ids")));
        }
        let ids = request.chat_ids;
        let found = with_database(chats, move |database, data_dir| {
            let filter = ProcessFilter { ids: Some(ids), ..Default::default() };
            let mut found = Found::new(None, None, since);
            found.add(database, filter, None)?;
            found.chats(database, &data_dir.to_string_lossy())
        });
        summed(node, found.await?).await?
    } else {
        let asked = project.clone();
        let group = with_database(chats, move |_, data_dir| {
            let known = is_group_id(&asked);
            let group = known.then(|| read_group(&data_dir.to_string_lossy(), &asked, false));
            group.flatten().ok_or_else(|| not_found(&asked))
        });
        let project_chat = text(&group.await?, "orchestratorProcessId");
        let ask = json!({ "projectId": project, "days": request.days });
        let threads = ask_node(node, "project-usage-threads", &ask).await?;
        let (local, servers) = (threads.prop("local"), threads.prop("servers"));
        let id = project.clone();
        let found = with_database(chats, move |database, data_dir| {
            let mut found = Found::new(Some(id.clone()), Some(project_chat), since);
            let mut seen = HashSet::from([String::new(), id.clone()]);
            found.add_workspace(database, &id, Js::Undef)?;
            // The last link to a workspace names it, as in a `Map`.
            let links: HashMap<String, Js> = items(&local)
                .iter()
                .filter(|thread| thread.prop("linkId").truthy())
                .map(|thread| (text(thread, "workspaceId"), thread.prop("linkId")))
                .collect();
            for thread in items(&local) {
                let workspace = text(thread, "workspaceId");
                if seen.insert(workspace.clone()) {
                    let link = links.get(&workspace).cloned().unwrap_or(Js::Undef);
                    found.add_workspace(database, &workspace, link)?;
                }
            }
            let data_dir = data_dir.to_string_lossy();
            let files = folder_size(Path::new(&files_root(&data_dir, &id)));
            Ok((found.chats(database, &data_dir)?, files))
        });
        let (found, (count, bytes)) = found.await?;
        run(vec![
            ("op", Js::str("mergeUsage")),
            ("local", summed(node, found).await?),
            ("servers", servers),
            ("fileCount", Js::Num(count as f64)),
            ("fileBytes", Js::Num(bytes as f64)),
        ])?
    };
    response(&summary, now)
}

fn run(op: Vec<(&str, Js)>) -> Read<Js> {
    project_activity::run(&Js::obj(op)).map_err(|error| failed(WHAT, error))
}

async fn ask_node(node: &Upstream, query: &str, ask: &Value) -> Read<Js> {
    let answer = slow_query(node, query, ask).await;
    let answer = answer.map_err(|error| node_query_failed(WHAT, error))?;
    Js::parse(&answer.to_string()).ok_or_else(|| failed(WHAT, "not JSON"))
}

/// The usage of the chats, with the state of their pull requests from Node.
async fn summed(node: &Upstream, mut chats: Vec<Js>) -> Read<Js> {
    let ids: Vec<String> = chats.iter().map(|chat| text(chat, "id")).collect();
    let states = ask_node(node, "chat-pull-request-states", &json!({ "chatIds": ids })).await?;
    for (chat, id) in chats.iter_mut().zip(&ids) {
        chat.set("pullRequests", states.prop(id));
    }
    run(vec![("op", Js::str("usageSummary")), ("chats", Js::Arr(chats))])
}

/// The chats that count, each with its workspace and the thread's link.
struct Found {
    project: Option<String>,
    /// The project's own chat; other chats in its folder are threads.
    project_chat: Option<String>,
    since: Option<f64>,
    seen: HashSet<String>,
    rows: Vec<(Js, String, Js)>,
}

impl Found {
    fn new(project: Option<String>, project_chat: Option<String>, since: Option<f64>) -> Self {
        Self { project, project_chat, since, seen: HashSet::new(), rows: Vec::new() }
    }

    fn add_workspace(&mut self, database: &Database, id: &str, link: Js) -> Read<()> {
        let filter = ProcessFilter { workspace_id: Some(id.to_owned()), ..Default::default() };
        self.add(database, filter, Some((id, link)))
    }

    /// `of`: the workspace and link of the chats; without it, a chat's own.
    fn add(
        &mut self,
        database: &Database,
        filter: ProcessFilter,
        of: Option<(&str, Js)>,
    ) -> Read<()> {
        let filter = ProcessFilter { exclude_conversation: true, ..filter };
        let rows = get_all_processes_json(database, &filter, false);
        let rows = rows.map_err(|error| failed(WHAT, error))?;
        let rows = Js::parse(&rows).ok_or_else(|| failed(WHAT, "the chats are not JSON"))?;
        for row in items(&rows) {
            if self.since.is_some_and(|since| active_at(row) < since)
                || !self.seen.insert(text(row, "id"))
            {
                continue;
            }
            let (workspace, link) = match &of {
                Some((workspace, link)) => ((*workspace).to_owned(), link.clone()),
                None => (text(&row.prop("metadata"), "workspaceId"), Js::Undef),
            };
            self.rows.push((row.clone(), workspace, link));
        }
        Ok(())
    }

    /// The chats as `usageSummary` reads them, without their pull requests.
    fn chats(self, database: &Database, data_dir: &str) -> Read<Vec<Js>> {
        let task = |id: String| to_task_id(&id).unwrap_or(id);
        let tasks: Vec<String> = self.rows.iter().map(|(row, ..)| task(text(row, "id"))).collect();
        let process_ids: Vec<String> = self.rows.iter().map(|(row, ..)| text(row, "id")).collect();
        let stored_turns = get_token_usage_turns(database, Some(&process_ids))
            .map_err(|error| failed(WHAT, error))?;
        let mut turns_by_process = HashMap::<String, Vec<Js>>::new();
        for row in stored_turns {
            let Some(process_id) = row.get("process_id").and_then(|value| match value {
                SqliteValue::Text(text) => Some(text.clone()),
                _ => None,
            }) else { continue };
            let Some(timestamp) = row.get("timestamp").and_then(|value| match value {
                SqliteValue::Text(text) => Some(text.clone()),
                _ => None,
            }) else { continue };
            let Some(usage) = row.get("token_usage").and_then(|value| match value {
                SqliteValue::Text(text) => Some(text),
                _ => None,
            }) else { continue };
            let usage = Js::parse(usage).ok_or_else(|| failed(WHAT, "a turn's token usage is not JSON"))?;
            let text = |key: &str| row.get(key).and_then(|value| match value {
                SqliteValue::Text(text) => Some(Js::Str(text.clone())),
                _ => None,
            }).unwrap_or(Js::Undef);
            turns_by_process.entry(process_id).or_default().push(Js::obj(vec![
                ("timestamp", Js::Str(timestamp)),
                ("tokenUsage", usage),
                ("model", text("model")),
                ("provider", text("provider")),
            ]));
        }
        let bound = ProjectChats::new(database.clone()).pull_request_counts(&tasks);
        let bound: HashMap<String, i64> =
            bound.map_err(|error| failed(WHAT, error))?.into_iter().collect();
        let artifacts = self.artifacts(data_dir);
        let is_project = |workspace: &str| self.project.as_deref() == Some(workspace);
        let chats = self.rows.iter().zip(&tasks).map(|((row, workspace, link), task)| {
            let id = text(row, "id");
            let own = is_project(workspace) && self.project_chat.as_deref() == Some(id.as_str());
            let meta = row.prop("metadata");
            Ok(Js::obj(vec![
                ("projectChat", Js::Bool(own)),
                ("customTitle", row.prop("customTitle")),
                ("title", row.prop("title")),
                ("promptPreview", row.prop("promptPreview")),
                ("workspaceId", Js::str(workspace)),
                ("startedAt", date_if_set(row, "startTime")?.map_or(Js::Undef, Js::Num)),
                ("linkId", link.clone()),
                ("model", meta.prop("model")),
                ("provider", meta.prop("provider")),
                ("usage", row.prop("cumulativeTokenUsage")),
                ("usageTurns", Js::Arr(turns_by_process.get(&id).cloned().unwrap_or_default())),
                ("boundPullRequests", Js::Num(bound.get(task).map_or(0.0, |n| *n as f64))),
                ("artifacts", Js::Num(artifacts.get(&id).copied().unwrap_or(0.0))),
                ("id", Js::Str(id)),
            ]))
        });
        chats.collect()
    }

    /// How many artifacts each chat published in these chats' workspaces.
    fn artifacts(&self, data_dir: &str) -> HashMap<String, f64> {
        let store = CanvasStore::new(data_dir);
        let workspaces: HashSet<&String> = self.rows.iter().map(|(_, id, _)| id).collect();
        let mut counts = HashMap::new();
        for workspace in workspaces.into_iter().filter(|id| !id.is_empty()) {
            // A folder on an unplugged drive leaves its artifacts uncounted.
            let found = store.list_artifacts_unrepaired(workspace, None).unwrap_or_else(|error| {
                eprintln!("[coc-server] artifacts not counted: {}", error.message);
                Vec::new()
            });
            for artifact in found {
                if let Some(chat) = artifact.get("processId").and_then(|id| id.as_str()) {
                    *counts.entry(chat.to_owned()).or_insert(0.0) += 1.0;
                }
            }
        }
        counts
    }
}

/// When a chat last did something; 0 when that is not known.
fn active_at(row: &Js) -> f64 {
    let at = ["lastEventAt", "endTime", "startTime"].into_iter();
    let at = at.map(|key| date_if_set(row, key)).find_map(|at| at.ok().flatten());
    at.unwrap_or(0.0)
}

fn tokens(usage: &Js) -> Read<TokenUsage> {
    let usage = usage.stringify().unwrap_or_default();
    token_usage_message(&serde_json::from_str(&usage).map_err(|error| failed(WHAT, error))?)
}

/// `fromProjectUsageResponse`: another server's answer as `mergeUsage` takes it.
pub(crate) fn answered(usage: &GetProjectUsageResponse) -> Result<Js, String> {
    let tokens = |usage: &Option<TokenUsage>| {
        let usage = token_usage_of(&usage.clone().unwrap_or_default());
        serde_json::to_value(usage).map(|usage| Js::from_value(&usage))
    };
    let count = |count: i32| Js::Num(count.into());
    let model = |row: &ProjectUsageModel| {
        Ok(Js::obj(vec![("model", Js::str(&row.model)), ("usage", tokens(&row.usage)?)]))
    };
    let thread = |row: &ProjectUsageThread| {
        let started = row.started_at.as_ref();
        let started = started.map(|at| at.seconds as f64 * 1000.0 + f64::from(at.nanos / 1_000_000));
        Ok(Js::obj(vec![
            ("chatId", Js::str(&row.chat_id)),
            ("title", Js::str(&row.title)),
            ("workspaceId", Js::str(&row.workspace_id)),
            ("model", Js::str(&row.model)),
            ("usage", tokens(&row.usage)?),
            ("pullRequests", count(row.pull_requests)),
            ("mergedPullRequests", count(row.merged_pull_requests)),
            ("linesAdded", count(row.lines_added)),
            ("linesRemoved", count(row.lines_removed)),
            ("artifacts", count(row.artifacts)),
            ("startedAt", started.map_or(Js::Undef, Js::Num)),
        ]))
    };
    let all = || {
        Ok::<_, serde_json::Error>(Js::obj(vec![
            ("total", tokens(&usage.total)?),
            ("models", Js::Arr(usage.models.iter().map(model).collect::<Result<_, _>>()?)),
            ("threads", Js::Arr(usage.threads.iter().map(thread).collect::<Result<_, _>>()?)),
        ]))
    };
    all().map_err(|error| error.to_string())
}

/// `toProjectUsageResponse`.
fn response(usage: &Js, now: f64) -> Read<GetProjectUsageResponse> {
    let count = |of: &Js, key: &str| int32(key, number(of, key).unwrap_or(0.0));
    let model = |row: &Js| {
        Ok(ProjectUsageModel { model: text(row, "model"), usage: Some(tokens(&row.prop("usage"))?) })
    };
    let thread = |row: &Js| {
        Ok(ProjectUsageThread {
            chat_id: text(row, "chatId"),
            title: text(row, "title"),
            workspace_id: text(row, "workspaceId"),
            server_id: text(row, "serverId"),
            server_label: text(row, "serverLabel"),
            project_chat: row.prop("projectChat").truthy(),
            model: text(row, "model"),
            usage: Some(tokens(&row.prop("usage"))?),
            pull_requests: count(row, "pullRequests")?,
            started_at: number(row, "startedAt").map(timestamp),
            link_id: text(row, "linkId"),
            merged_pull_requests: count(row, "mergedPullRequests")?,
            lines_added: count(row, "linesAdded")?,
            lines_removed: count(row, "linesRemoved")?,
            artifacts: count(row, "artifacts")?,
        })
    };
    Ok(GetProjectUsageResponse {
        total: Some(tokens(&usage.prop("total"))?),
        models: items(&usage.prop("models")).iter().map(model).collect::<Read<_>>()?,
        threads: items(&usage.prop("threads")).iter().map(thread).collect::<Read<_>>()?,
        thread_count: count(usage, "threadCount")?,
        pull_requests: count(usage, "pullRequests")?,
        uncounted_servers: string_list(usage, "uncountedServers"),
        file_count: count(usage, "fileCount")?,
        file_bytes: number(usage, "fileBytes").unwrap_or(0.0) as i64,
        generated_at: Some(timestamp(now)),
        merged_pull_requests: count(usage, "mergedPullRequests")?,
        lines_added: count(usage, "linesAdded")?,
        lines_removed: count(usage, "linesRemoved")?,
        artifacts: count(usage, "artifacts")?,
    })
}
