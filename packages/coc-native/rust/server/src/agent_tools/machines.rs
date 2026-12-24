//! What the tools for the machines chats run on do: the servers and their room
//! (`list_remote_servers`), the link to one (`update_remote_server`), the
//! sandboxes on them (`manage_sandbox`, `add_sandbox_repo`) and the repos and
//! projects they hold (`list_workspaces`, and every tool that finds one by
//! name). Other servers are asked over the event channel only
//! ([`crate::peer_rpc_client`]).
//!
//! An operation is answered here when this process owns all it takes
//! ([`Machines`]), else by Node: coc's `servers/server-list.ts`,
//! `server-actions.ts`, `sandbox-actions.ts` and `workspace-directory.ts`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_api::v1::{
    DeleteSandboxRequest, DeleteSandboxResponse, GetSandboxCapacityRequest,
    GetSandboxCapacityResponse, GetSandboxRequest, GetSandboxResponse, ListSandboxesRequest,
    ListSandboxesResponse, Sandbox, SandboxCapacityState, SandboxChat, SandboxCloseCheck,
    SandboxPullRequest, SandboxState, UpdateSandboxRequest, UpdateSandboxResponse,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::{self, identity};
use coc_native_core::repo_groups::file::read;
use coc_native_core::repo_groups::values::is_group_id;
use futures_util::future::join_all;
use futures_util::{stream, StreamExt};
use prost_types::{FieldMask, Timestamp};
use serde_json::json;
use tokio::time::Instant;

use super::{off_thread, text, BoundHost, ToolError, ToolResult};
use crate::peer_links::PeerLinks;
use crate::peer_rpc_client::{CallError, PeerClient};
use crate::remote_servers::RemoteServers;
use crate::sandboxes::Sandboxes;
use crate::services::sandbox_reads::Reads;
use crate::services::sandbox_service::{
    list_sandboxes, DELETE_SANDBOX, GET_CAPACITY, GET_SANDBOX, LIST_SANDBOXES, UPDATE_SANDBOX,
};
use crate::services::{repo_status, Answer};

/// How long a listing waits for another server.
const LIST_WAIT: Duration = Duration::from_secs(4);
/// How long another server may take to list or change its sandboxes.
const SANDBOX_WAIT: Duration = Duration::from_secs(20);
/// One deadline for every Git status a list shows, and how many are read at once.
const GIT_WAIT: Duration = Duration::from_secs(4);
const GIT_AT_ONCE: usize = 4;
/// Between two actions on one server's link.
const ACTION_EVERY_MS: f64 = 30_000.0;

const LOCAL: &str = "local";
const LIST_REPOS: &str = "coc.v1.ProjectService/ListRepos";
const GET_PROJECT: &str = "coc.v1.ProjectService/GetProject";

/// The machines that this process owns; Node has the others.
#[derive(Clone, Default)]
pub struct Machines {
    pub sandboxes: Option<Sandboxes>,
    pub servers: Option<RemoteServers>,
    pub peers: Option<PeerLinks>,
    pub kept: Arc<Kept>,
}

/// Kept between calls.
#[derive(Default)]
pub struct Kept {
    /// What each server listed last, shown while it can't be reached.
    listed: Mutex<HashMap<String, Js>>,
    /// When the last action on each server's link ran.
    actions: Mutex<HashMap<String, f64>>,
}

/// The other servers and the way to them.
struct Remotes<'a> {
    servers: &'a RemoteServers,
    peers: &'a PeerLinks,
    kept: &'a Kept,
}

impl Machines {
    fn remotes(&self) -> Option<Remotes<'_>> {
        let (servers, peers) = (self.servers.as_ref()?, self.peers.as_ref()?);
        Some(Remotes { servers, peers, kept: &self.kept })
    }
}

/// One of the rules Node uses too.
fn rule(op: &str, mut args: Vec<(&str, Js)>) -> ToolResult {
    args.push(("op", Js::str(op)));
    remote_servers::run(&Js::obj(args)).map_err(ToolError::new)
}

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

fn list<T>(items: &[T], one: impl Fn(&T) -> Js) -> Js {
    Js::Arr(items.iter().map(one).collect())
}

fn strings(texts: &[&str]) -> Js {
    list(texts, |text| Js::str(*text))
}

fn state(state: &str) -> Js {
    Js::obj(vec![("state", Js::str(state))])
}

impl From<CallError> for ToolError {
    fn from(error: CallError) -> Self {
        ToolError::new(error.message)
    }
}

fn refused(answer: Answer) -> ToolError {
    match answer {
        Answer::Error(error) => ToolError::new(error.message),
        _ => ToolError::new("the sandboxes are not open yet"),
    }
}

fn no_answer() -> ToolError {
    ToolError::new("the server answered without the sandbox")
}

// ---------------------------------------------------------------- messages

fn size(bytes: i64) -> Js {
    Js::Num(bytes as f64)
}

fn time(at: &Option<Timestamp>) -> Js {
    at.as_ref().map_or(Js::Undef, |at| {
        Js::obj(vec![("seconds", size(at.seconds)), ("nanos", Js::Num(at.nanos.into()))])
    })
}

/// Another server's capacity as its sandbox engine's status (`capacityJson`).
fn status(capacity: &GetSandboxCapacityResponse) -> Js {
    let number = |value: i32| Js::Num(value.into());
    let some = |bytes: i64| if bytes == 0 { Js::Undef } else { size(bytes) };
    let free = match capacity.free_bytes_known {
        true => size(capacity.free_bytes),
        false => some(capacity.free_bytes),
    };
    let word = match capacity.state() {
        SandboxCapacityState::Full => "full",
        SandboxCapacityState::LowDisk => "low-disk",
        SandboxCapacityState::Off => "hosting-off",
        _ => "ok",
    };
    // An older server sends no load; one of no CPUs is no reading.
    let load = capacity.host_load.as_ref().filter(|load| load.cpus != 0).map(|load| {
        Js::obj(vec![
            ("cpus", number(load.cpus)),
            ("loadAvg1m", Js::Num(load.load_avg_1m)),
            ("totalMemBytes", size(load.total_memory_bytes)),
            ("availableMemBytes", some(load.available_memory_bytes)),
            ("busySandboxes", number(load.busy_sandboxes)),
            ("maxBusy", number(load.max_busy)),
            ("minAvailableMemBytes", size(load.min_available_memory_bytes)),
        ])
    });
    let slots = [
        ("max", capacity.max),
        ("active", capacity.active),
        ("preparing", capacity.preparing),
        ("parked", capacity.parked),
    ];
    let usage = list(&capacity.repo_usage, |usage| {
        Js::obj(vec![
            ("repo", Js::str(&usage.repo)),
            ("active", number(usage.active)),
            ("limit", number(usage.limit)),
        ])
    });
    let cached = list(&capacity.cached_repos, |cached| {
        let at = cached.last_fetch_at.as_ref();
        let at = at.map(|at| at.seconds * 1000 + i64::from(at.nanos) / 1_000_000);
        let at = at.map(coc_native_core::dreams::iso_from_millis);
        Js::obj(vec![("repo", Js::str(&cached.repo)), ("lastFetchAt", Js::opt_str(at.as_deref()))])
    });
    let sign_ins = list(&capacity.sign_ins, |auth| {
        let how = Some(auth.how.as_str()).filter(|how| !how.is_empty());
        Js::obj(vec![
            ("host", Js::str(&auth.host)),
            ("ok", Js::Bool(auth.ok)),
            ("how", Js::opt_str(how)),
        ])
    });
    let disk = vec![
        ("freeBytes", free),
        ("minFreeBytes", size(capacity.min_free_bytes)),
        ("cacheBytes", size(capacity.cache_bytes)),
    ];
    let per_repo = vec![("default", number(capacity.max_per_repo)), ("usage", usage)];
    Js::obj(vec![
        ("state", Js::str(word)),
        ("capacity", Js::obj(slots.map(|(key, value)| (key, number(value))).to_vec())),
        ("perRepo", Js::obj(per_repo)),
        ("disk", Js::obj(disk)),
        ("cachedRepos", cached),
        ("auth", sign_ins),
        ("host", load.unwrap_or(Js::Undef)),
    ])
}

fn chat(chat: &SandboxChat) -> Js {
    Js::obj(vec![
        ("chatId", Js::str(&chat.chat_id)),
        ("title", Js::str(&chat.title)),
        ("status", Js::str(&chat.status)),
        ("waitingOnYou", Js::Bool(chat.waiting_on_you)),
        ("pendingQuestions", Js::Num(chat.pending_questions.into())),
    ])
}

/// The row an agent reads of a sandbox.
fn row(sandbox: &Sandbox) -> ToolResult {
    let pull = |pull: &SandboxPullRequest| {
        Js::obj(vec![
            ("repo", Js::str(&pull.repo)),
            ("url", Js::str(&pull.url)),
            ("state", Js::Num(pull.state.into())),
        ])
    };
    let origin = sandbox.origin.as_ref().map_or(Js::Undef, |origin| {
        Js::obj(vec![("server", Js::str(&origin.server)), ("project", Js::str(&origin.project))])
    });
    let details = list(&sandbox.repo_details, |repo| {
        Js::obj(vec![("pullRequest", repo.pull_request.as_ref().map_or(Js::Undef, pull))])
    });
    let sandbox = Js::obj(vec![
        ("id", Js::str(&sandbox.id)),
        ("title", Js::str(&sandbox.title)),
        ("state", Js::Num(sandbox.state.into())),
        ("local", Js::Bool(sandbox.local)),
        ("serverLabel", Js::str(&sandbox.server_label)),
        ("serverId", Js::str(&sandbox.server_id)),
        ("projectName", Js::str(&sandbox.project_name)),
        ("projectId", Js::str(&sandbox.project_id)),
        ("origin", origin),
        ("branch", Js::str(&sandbox.branch)),
        ("repos", list(&sandbox.repos, |name| Js::str(name))),
        ("chats", list(&sandbox.chats, chat)),
        ("pullRequests", list(&sandbox.pull_requests, pull)),
        ("repoDetails", details),
        ("sizeBytes", size(sandbox.size_bytes)),
        ("activityAt", time(&sandbox.activity_at)),
        ("updatedAt", time(&sandbox.updated_at)),
        ("createdAt", time(&sandbox.created_at)),
        ("error", Js::str(&sandbox.error)),
    ]);
    rule("sandboxRow", vec![("sandbox", sandbox)])
}

fn close_check(check: &SandboxCloseCheck) -> Js {
    let repos = list(&check.repos, |repo| {
        Js::obj(vec![
            ("name", Js::str(&repo.name)),
            ("uncommitted", Js::Bool(repo.uncommitted)),
            ("unpushedCommits", Js::Num(repo.unpushed_commits.into())),
            ("unreadable", Js::Bool(repo.unreadable)),
        ])
    });
    Js::obj(vec![
        ("running", list(&check.running, chat)),
        ("waiting", list(&check.waiting, chat)),
        ("repos", repos),
    ])
}

// ---------------------------------------------------------------- one server's sandboxes

/// The sandboxes of this server or of another one.
enum Host {
    Here(Reads),
    There(PeerClient),
}

impl Host {
    async fn list(&self) -> Result<ListSandboxesResponse, ToolError> {
        match self {
            Host::Here(reads) => {
                list_sandboxes(reads.chats.clone(), reads.node.clone()).await.map_err(refused)
            }
            Host::There(server) => {
                Ok(server.call(LIST_SANDBOXES, &ListSandboxesRequest::default()).await?)
            }
        }
    }

    async fn get(&self, ask: GetSandboxRequest) -> Result<GetSandboxResponse, ToolError> {
        match self {
            Host::Here(reads) => reads.get(ask).await.map_err(refused),
            Host::There(server) => Ok(server.call(GET_SANDBOX, &ask).await?),
        }
    }

    async fn update(&self, ask: UpdateSandboxRequest) -> Result<UpdateSandboxResponse, ToolError> {
        match self {
            Host::Here(reads) => reads.clone().update(ask).await.map_err(refused),
            Host::There(server) => Ok(server.call(UPDATE_SANDBOX, &ask).await?),
        }
    }

    async fn delete(&self, ask: DeleteSandboxRequest) -> Result<DeleteSandboxResponse, ToolError> {
        match self {
            Host::Here(reads) => reads.clone().delete(ask).await.map_err(refused),
            Host::There(server) => Ok(server.call(DELETE_SANDBOX, &ask).await?),
        }
    }
}

// ---------------------------------------------------------------- the other servers' repos

impl Remotes<'_> {
    fn client(&self, server: &Js, wait: Duration) -> Result<PeerClient, CallError> {
        PeerClient::new(self.peers, server, wait)
    }

    /// Whether `server` still leads to the same place.
    fn unchanged(&self, server: &Js) -> bool {
        let now = self.servers.with_connection(&server.prop("id").js_string());
        now.is_some_and(|now| {
            ["effectiveUrl", "serverIdentity"].iter().all(|key| now.prop(key) == server.prop(key))
        })
    }

    async fn repos(client: &PeerClient) -> Result<Js, CallError> {
        Ok(client.json(LIST_REPOS, &json!({ "all": true })).await?.prop("repos"))
    }

    /// The repos and projects `server` has now.
    async fn entries(&self, server: &Js) -> ToolResult {
        if !server.prop("effectiveUrl").truthy() {
            return Err(ToolError::new("no reachable endpoint"));
        }
        let client = self.client(server, LIST_WAIT)?;
        let repos = Self::repos(&client).await?;
        let ids = items(&repos).iter().filter_map(|repo| text(repo, "id"));
        // A project that can't be read is listed without its members.
        let projects = join_all(ids.filter(|id| is_group_id(id)).map(|id| async {
            let project = client.json(GET_PROJECT, &json!({ "id": id })).await;
            Js::Arr(vec![Js::Str(id), project.unwrap_or(Js::Undef)])
        }));
        let projects = Js::Arr(projects.await);
        let asked = vec![("server", server.clone()), ("repos", repos), ("projects", projects)];
        rule("remoteEntries", asked)
    }

    /// A server's row and its entries, the last known ones while it is away.
    async fn listed(&self, server: &Js) -> Result<(Js, Js), ToolError> {
        let id = server.prop("id").js_string();
        let entries = self.entries(server).await.ok().filter(|_| self.unchanged(server));
        let online = entries.is_some();
        let entries = match entries {
            Some(entries) => {
                super::lock(&self.kept.listed).insert(id, entries.clone());
                entries
            }
            None => {
                let known = super::lock(&self.kept.listed).get(&id).cloned();
                let current = self.servers.with_connection(&id).unwrap_or(Js::Undef);
                rule(
                    "lastKnownEntries",
                    vec![
                        ("entries", known.unwrap_or(Js::Undef)),
                        ("server", server.clone()),
                        ("current", current),
                    ],
                )?
            }
        };
        let label = Some(server.prop("label")).filter(Js::truthy);
        let row = Js::obj(vec![
            ("serverId", server.prop("id")),
            ("server", label.unwrap_or_else(|| server.prop("id"))),
            ("serverKind", server.prop("kind")),
            ("online", Js::Bool(online)),
        ]);
        Ok((row, entries))
    }

    /// The Git status of a repo on `server`, as that server reads it.
    async fn git(&self, server: &Js, workspace: &str) -> Result<Js, CallError> {
        let client = self.client(server, LIST_WAIT)?;
        let moved = || CallError::from("Remote destination changed during discovery".to_owned());
        let of = |op: &str, repos: Js| {
            let asked = vec![("repos", repos), ("workspaceId", Js::str(workspace))];
            rule(op, asked).map_err(|error| CallError::from(error.message))
        };
        // Its list tells a folder without Git from a status it could not read.
        let known = of("remoteGitRepo", Self::repos(&client).await?)?;
        if !self.unchanged(server) {
            return Err(moved());
        }
        if known != Js::Undef {
            return Ok(known);
        }
        let status = client.json(LIST_REPOS, &json!({ "ids": [workspace], "git": true })).await?;
        if !self.unchanged(server) {
            return Err(moved());
        }
        of("remoteGitSummary", status.prop("repos"))
    }
}

// ---------------------------------------------------------------- the operations

impl BoundHost<'_> {
    /// `None`: Node answers it.
    pub(super) async fn machine_answer(&self, op: &str, args: &[Js]) -> Option<ToolResult> {
        let machines = self.host.tools.0.machines.get()?;
        let first = args.first().cloned().unwrap_or(Js::Undef);
        Some(match op {
            "sandboxes.addRepo" => {
                self.add_sandbox_repo(machines.sandboxes.as_ref()?, first.js_string()).await
            }
            "sandboxes.manage" => self.manage_sandbox(machines, &first).await?,
            "servers.list" => self.servers(machines.sandboxes.as_ref()?, machines.remotes()?).await,
            "servers.projectDefault" => self.project_server().await,
            "servers.update" => {
                let action = args.get(1).cloned().unwrap_or(Js::Undef);
                update_server(machines.servers.as_ref()?, &machines.kept, first, action).await
            }
            "directory.list" => self.directory(machines.remotes()?).await,
            "workspaces.git" => self.git_summaries(machines.remotes()?, &first).await,
            _ => return None,
        })
    }

    fn sandboxes(&self, sandboxes: &Sandboxes) -> Result<Reads, ToolError> {
        let tools = self.host.tools;
        Ok(Reads::new(tools.0.chats.clone(), tools.node()?.clone(), Some(sandboxes.clone())))
    }

    /// Checks out one more repo in the sandbox the chat runs in.
    async fn add_sandbox_repo(&self, sandboxes: &Sandboxes, repo: String) -> ToolResult {
        let workspace = self.context.prop("workspaceId").js_string();
        let Some(id) = workspace.strip_prefix("sandbox-").map(str::to_owned) else {
            return Err(ToolError::new("This chat does not run in a sandbox"));
        };
        self.sandboxes(sandboxes)?.add_repo(id, repo).await.map_err(refused)
    }

    async fn manage_sandbox(&self, machines: &Machines, args: &Js) -> Option<ToolResult> {
        let server = args.prop("server");
        let here = match &server {
            Js::Str(id) => ["", LOCAL].contains(&id.trim()),
            _ => true,
        };
        let sandboxes = if here { Some(machines.sandboxes.as_ref()?) } else { None };
        let remotes = if here { None } else { Some(machines.remotes()?) };
        Some(self.manage(sandboxes, remotes, args).await)
    }

    async fn manage(
        &self,
        sandboxes: Option<&Sandboxes>,
        remotes: Option<Remotes<'_>>,
        args: &Js,
    ) -> ToolResult {
        let servers = remotes.as_ref().map(|remotes| remotes.servers.list()).unwrap_or_default();
        let action = args.prop("action");
        let asked = rule(
            "sandboxRequest",
            vec![
                ("action", action.clone()),
                ("actions", strings(&["list", "close", "delete"])),
                ("server", args.prop("server")),
                ("sandbox", args.prop("sandbox")),
                ("servers", Js::Arr(servers.clone())),
            ],
        )?;
        let (server, id) = (asked.prop("server"), asked.prop("sandbox").js_string());
        let host = match (sandboxes, &remotes) {
            (Some(sandboxes), _) => Host::Here(self.sandboxes(sandboxes)?),
            (None, Some(remotes)) => {
                let found = servers.iter().find(|known| known.prop("id") == server);
                let found = found.ok_or_else(|| ToolError::new("the server is gone"))?;
                Host::There(remotes.client(found, SANDBOX_WAIT)?)
            }
            (None, None) => return Err(ToolError::new("This server has no sandboxes.")),
        };
        let mut result = vec![("server", server), ("action", action.clone())];
        let force = args.prop("force").truthy();
        let changed = match action.js_string().as_str() {
            "list" => {
                let mut rows = Vec::new();
                for sandbox in &host.list().await?.sandboxes {
                    rows.push(row(sandbox)?);
                }
                rows.retain(|row| row.prop("state") != Js::str("removed"));
                result.push(("sandboxes", Js::Arr(rows)));
                return Ok(Js::obj(result));
            }
            "close" => {
                let sandbox =
                    Sandbox { id, state: SandboxState::Parked.into(), ..Default::default() };
                let close = UpdateSandboxRequest {
                    sandbox: Some(sandbox),
                    update_mask: Some(FieldMask { paths: vec!["state".to_owned()] }),
                    stop_chats: force,
                };
                host.update(close).await?.sandbox
            }
            _ => {
                if !force {
                    let ask = GetSandboxRequest { id: id.clone(), close_check: true };
                    let check = host.get(ask).await?.close_check;
                    let check = check.as_ref().map_or(Js::Undef, close_check);
                    let refusal = rule("sandboxDeleteRefusal", vec![("closeCheck", check)])?;
                    if refusal != Js::Undef {
                        result.push(("sandbox", Js::Str(id)));
                        result.extend(["blockers", "refused"].map(|key| (key, refusal.prop(key))));
                        return Ok(Js::obj(result));
                    }
                }
                host.delete(DeleteSandboxRequest { id, force, purge: false }).await?.sandbox
            }
        };
        result.push(("sandbox", row(&changed.ok_or_else(no_answer)?)?));
        Ok(Js::obj(result))
    }

    /// Every machine a thread can run on, this one first. One that can't say
    /// how much room it has is listed with the reason.
    async fn servers(&self, sandboxes: &Sandboxes, remotes: Remotes<'_>) -> ToolResult {
        let with_room = |mut row: Js, status: ToolResult| {
            let summary =
                status.and_then(|status| rule("sandboxCapacity", vec![("status", status)]));
            match summary {
                Ok(summary) => row.set("sandboxes", summary),
                Err(error) => {
                    let why = format!("Sandbox status unavailable: {}", error.message);
                    row.set("error", Js::Str(why));
                }
            }
            row
        };
        let name = text(self.context, "serverName").unwrap_or_else(|| "This computer".to_owned());
        let here = async {
            let status = async {
                let (engine, _) = self.sandboxes(sandboxes)?.engine().map_err(refused)?;
                // Its own projects may use it while it hosts no other server's.
                let ask = Js::obj(vec![("enabled", Js::Bool(true))]);
                engine.call("status", ask).await.map_err(|error| ToolError::new(error.message))
            };
            let row = Js::obj(vec![
                ("id", Js::str(LOCAL)),
                ("name", Js::Str(name)),
                ("kind", Js::str(LOCAL)),
                ("connection", Js::str("online")),
            ]);
            Ok(with_room(row, status.await))
        };
        let servers = remotes.servers.list();
        let there = join_all(servers.iter().map(|server| async {
            let connection = rule("connection", vec![("status", server.prop("status"))])?;
            let label = Some(server.prop("label")).filter(Js::truthy);
            let row = Js::obj(vec![
                ("id", server.prop("id")),
                ("name", label.unwrap_or_else(|| server.prop("id"))),
                ("kind", server.prop("kind")),
                ("connection", connection.clone()),
            ]);
            if connection != Js::str("online") || !server.prop("effectiveUrl").truthy() {
                return Ok(row);
            }
            let room = async {
                let client = remotes.client(server, LIST_WAIT)?;
                let ask = GetSandboxCapacityRequest::default();
                Ok(status(&client.call(GET_CAPACITY, &ask).await?))
            };
            Ok(with_room(row, room.await))
        }));
        let (here, there): (ToolResult, Vec<ToolResult>) = tokio::join!(here, there);
        let rows = std::iter::once(here).chain(there).collect::<Result<_, _>>()?;
        Ok(Js::Arr(rows))
    }

    /// The server the chat's project runs its chats on.
    async fn project_server(&self) -> ToolResult {
        let project = self.context.prop("workspaceId").js_string();
        if !is_group_id(&project) {
            return Ok(Js::Undef);
        }
        let data_dir = self.data_dir()?;
        let project = off_thread(move || read(&data_dir, &project, false)).await?;
        Ok(project.map_or(Js::Undef, |project| project.prop("runOn").prop("serverId")))
    }

    /// Every repo and project of this server and the registered ones.
    async fn directory(&self, remotes: Remotes<'_>) -> ToolResult {
        let (workspaces, data_dir) = (self.workspaces().await?, Js::Str(self.data_dir()?));
        let local = vec![("workspaces", workspaces), ("dataDir", data_dir)];
        let local = off_thread(move || rule("localEntries", local)).await??;
        let mut entries = items(&local).to_vec();
        let mut rows = vec![Js::obj(vec![
            ("server", Js::str(LOCAL)),
            ("serverKind", Js::str(LOCAL)),
            ("online", Js::Bool(true)),
        ])];
        let servers = remotes.servers.list();
        for listed in join_all(servers.iter().map(|server| remotes.listed(server))).await {
            let (row, found) = listed?;
            rows.push(row);
            entries.extend_from_slice(items(&found));
        }
        Ok(Js::obj(vec![("entries", Js::Arr(entries)), ("servers", Js::Arr(rows))]))
    }

    /// The Git status of each target, in order. One that is not read in time
    /// is `unavailable`.
    async fn git_summaries(&self, remotes: Remotes<'_>, targets: &Js) -> ToolResult {
        let (workspaces, data_dir) = (self.workspaces().await?, self.data_dir()?);
        let own = off_thread(move || identity::get_or_create(&data_dir)).await?;
        let own = own.map_err(ToolError::new)?;
        let deadline = Instant::now() + GIT_WAIT;
        let mut summaries = Vec::new();
        for target in items(targets) {
            let summary = self.git_summary(&remotes, &workspaces, &own, target);
            summaries.push(tokio::time::timeout_at(deadline, summary));
        }
        let summaries: Vec<_> = stream::iter(summaries).buffered(GIT_AT_ONCE).collect().await;
        let summaries = summaries.into_iter();
        Ok(Js::Arr(summaries.map(|read| read.unwrap_or_else(|_| state("unavailable"))).collect()))
    }

    /// `target` is an entry of the directory (`id`) or what an open dashboard
    /// shows (`serverIdentity` and `workspaceId`).
    async fn git_summary(
        &self,
        remotes: &Remotes<'_>,
        workspaces: &Js,
        own: &str,
        target: &Js,
    ) -> Js {
        if !target.prop("online").truthy() {
            return state("offline");
        }
        let (id, wanted) = (text(target, "id"), text(target, "serverIdentity"));
        let clone = rule("parseCloneKey", vec![("value", target.prop("id"))]);
        let clone = clone.ok().filter(Js::truthy);
        let (server, workspace) = match (&clone, &id, &wanted) {
            (Some(clone), ..) => {
                let servers = remotes.servers.list();
                let server = servers.into_iter().find(|s| s.prop("id") == clone.prop("serverId"));
                (Some(server), text(clone, "workspaceId"))
            }
            (None, Some(id), _) => (None, Some(id.clone())),
            (None, None, None) => return state("unsupported"),
            (None, None, Some(wanted)) => {
                let server = (wanted != own).then(|| {
                    remotes.servers.list().into_iter().find(|server| {
                        text(server, "serverIdentity").as_ref() == Some(wanted)
                            && server.prop("effectiveUrl").truthy()
                    })
                });
                (server, text(target, "workspaceId"))
            }
        };
        let Some(workspace) = workspace.filter(|id| !is_group_id(id)) else {
            return state("unsupported");
        };
        match server {
            None => self.local_git(workspaces, workspace).await,
            Some(None) => state("unsupported"),
            Some(Some(server)) => {
                if wanted.is_some() && text(&server, "serverIdentity") != wanted {
                    return state("unavailable");
                }
                if !server.prop("effectiveUrl").truthy() {
                    return state("offline");
                }
                remotes.git(&server, &workspace).await.unwrap_or_else(|error| {
                    state(if error.status == Some(404) { "unsupported" } else { "unavailable" })
                })
            }
        }
    }

    async fn local_git(&self, workspaces: &Js, id: String) -> Js {
        let known = items(workspaces).iter().find(|known| known.prop("id") == Js::str(&id));
        let root = known.filter(|known| !known.prop("virtual").truthy());
        let Some(root) = root.and_then(|known| text(known, "rootPath")) else {
            return state("unavailable");
        };
        let folder = off_thread(move || {
            let host = coc_base::workspace::Host::current();
            let root = host.resolve_path_for_host_filesystem(&root, &[]);
            root.is_ok_and(|root| std::path::Path::new(&root).is_dir())
        });
        if !folder.await.unwrap_or(false) {
            return state("unavailable");
        }
        let git = repo_status::read_git(self.host.tools.0.chats.clone(), id.clone()).await;
        let Some(git) = git else { return state("unavailable") };
        let repo = Js::obj(vec![
            ("id", Js::str(&id)),
            ("isGitRepo", Js::Bool(git.is_git_repo)),
            (
                "git",
                Js::obj(vec![
                    ("isGitRepo", Js::Bool(git.is_git_repo)),
                    ("branch", Js::Str(git.branch)),
                    ("detached", Js::Bool(git.detached)),
                    ("dirty", Js::Bool(git.dirty)),
                    ("upstream", Js::Str(git.upstream)),
                    ("ahead", Js::Num(git.ahead.into())),
                    ("behind", Js::Num(git.behind.into())),
                ]),
            ),
        ]);
        let op = if git.is_git_repo { "remoteGitSummary" } else { "remoteGitRepo" };
        let asked = vec![("repos", Js::Arr(vec![repo])), ("workspaceId", Js::Str(id))];
        rule(op, asked).unwrap_or_else(|_| state("unavailable"))
    }
}

/// Runs an action on the link to a server, then asks the server how it is.
async fn update_server(servers: &RemoteServers, kept: &Kept, id: Js, action: Js) -> ToolResult {
    let server = servers.list().into_iter().find(|server| server.prop("id") == id);
    let server = server.unwrap_or(Js::Undef);
    let name = {
        let mut actions = super::lock(&kept.actions);
        let (key, now) = (id.js_string(), now_millis() as f64);
        let name = rule(
            "serverAction",
            vec![
                ("action", action.clone()),
                ("actions", strings(&["reconnect"])),
                ("serverId", id.clone()),
                ("server", server.clone()),
                ("last", actions.get(&key).map_or(Js::Undef, |last| Js::Num(*last))),
                ("now", Js::Num(now)),
                ("minIntervalMs", Js::Num(ACTION_EVERY_MS)),
            ],
        )?;
        actions.insert(key, now);
        name
    };
    let (runtime, health) = servers.reconnected(&id.js_string()).await.map_err(ToolError::new)?;
    rule(
        "serverActionResult",
        vec![
            ("server", server),
            ("name", name),
            ("action", action),
            ("runtime", runtime),
            ("health", health),
        ],
    )
}
