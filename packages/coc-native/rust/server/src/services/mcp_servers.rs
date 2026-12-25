//! ExtensionService's MCP servers: what a repo's chats can use, the config
//! files that define them, the repo's policy, and edits to all of these. The
//! messages follow coc's `server/rpc/mcp-extensions.ts`.
//!
//! Three kinds of file define servers (`coc_native_core::mcp_config`): the
//! global `~/.copilot/mcp-config.json`, the repo's `.vscode/mcp.json`, and for
//! a project the `.vscode/mcp.json` of each member repo, merged by
//! `coc_native_core::project_activity::mcp`. They are read on every call. An
//! edit keeps every key it does not name, and refuses a file that is not JSON,
//! since saving it would drop what it holds.
//!
//! The policy is in two places: the servers that are on in the repo's record in
//! the chat database, the tools in its preferences.
//!
//! Node is asked for each server's state (`mcp-server-state`), because the
//! sign-ins, the last connection attempts and the probes that list tools live
//! there. It reads the files again for that, so its chats use what a list
//! shows, and it hears of each edit (`mcp-config-changed`).

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Mutex, PoisonError};

use coc_api::v1::{
    DeleteExtensionRequest, DeleteExtensionResponse, Extension, ExtensionKind, GetExtensionRequest,
    GetExtensionResponse, InstallExtensionRequest, InstallExtensionResponse, ListExtensionsRequest,
    ListExtensionsResponse, McpMember, McpPolicy, McpServer, McpSource, McpTool, McpToolNames,
    UpdateExtensionRequest, UpdateExtensionResponse,
};
use coc_native_core::forge_skills::node_path;
use coc_native_core::mcp_config::{self, McpConfigLoad};
use coc_native_core::preferences::{
    read_repo_preferences, update_repo_preferences, ToolPolicy, Val,
};
use coc_native_core::project_activity;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::schedules::js_trim;
use coc_native_core::storage_snapshot::fs::atomic_write_text;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::process_ops::update_workspace_json;
use serde::Deserialize;
use serde_json::json;

use super::opened_pull_requests::reason;
use super::project_service::{text, with_database, Known};
use super::{failed, node_query_failed, Answer, Code, ConnectError, ServiceContext};
use crate::chat_database::ChatDatabase;
use crate::json::{json_struct, json_value};
use crate::rpc::{self, Upstream};

const TOOL_SCOPES: [&str; 3] = ["all", "readonly", "allowlist"];
const DEFINITION_PATHS: [&str; 6] =
    ["description", "enabled", "mcp.args", "mcp.env", "mcp.tool_scope", "mcp.source"];
const ENABLED_SERVERS: &str = "mcp_policy.enabled_servers";
const ENABLED_TOOLS: &str = "mcp_policy.enabled_tools";

#[derive(Clone)]
pub(super) struct McpServers {
    node: Upstream,
    chats: Option<ChatDatabase>,
    /// Whether this process writes the preferences.
    settings: bool,
}

fn refused(code: Code, message: impl Into<String>) -> Answer {
    ConnectError::new(code, message).into()
}

fn invalid(message: impl Into<String>) -> Answer {
    refused(Code::InvalidArgument, message)
}

fn no_server() -> Answer {
    refused(Code::NotFound, "MCP server not found")
}

fn need_repo(repo_id: &str) -> Result<(), Answer> {
    match repo_id {
        "" => Err(invalid("repo_id is required for MCP servers")),
        _ => Ok(()),
    }
}

fn check_tool_scope(scope: &str) -> Result<(), Answer> {
    match TOOL_SCOPES.contains(&scope) {
        true => Ok(()),
        false => Err(invalid(format!("tool_scope must be one of {}", TOOL_SCOPES.join(", ")))),
    }
}

/// Runs a change to its end, also when the client goes away.
async fn finish<T: Send + 'static>(
    change: impl Future<Output = Result<T, Answer>> + Send + 'static,
) -> Result<T, Answer> {
    let done = tokio::spawn(change).await;
    done.unwrap_or_else(|error| Err(failed("changing the MCP servers", error)))
}

// ── Config files ────────────────────────────────────────────────────────────

/// The two config files a definition can be written to.
#[derive(Clone, Copy, PartialEq)]
enum Scope {
    Global,
    Workspace,
}

impl Scope {
    fn parse(name: &str) -> Result<Self, Answer> {
        match name {
            "global" => Ok(Scope::Global),
            "workspace" => Ok(Scope::Workspace),
            _ => Err(invalid("source must be \"global\" or \"workspace\"")),
        }
    }

    fn name(self) -> &'static str {
        if self == Scope::Global {
            "global"
        } else {
            "workspace"
        }
    }

    /// The key that holds the servers.
    fn key(self) -> &'static str {
        if self == Scope::Global {
            "mcpServers"
        } else {
            "servers"
        }
    }

    fn source(self) -> mcp_config::McpSource {
        match self {
            Scope::Global => mcp_config::McpSource::Global,
            Scope::Workspace => mcp_config::McpSource::Workspace,
        }
    }
}

/// The config files a repo's own settings change.
struct Files {
    home: String,
    root: String,
}

impl Files {
    fn path(&self, scope: Scope) -> String {
        match scope {
            Scope::Global => node_path::join(&[&self.home, ".copilot", "mcp-config.json"]),
            Scope::Workspace => node_path::join(&[&self.root, ".vscode", "mcp.json"]),
        }
    }

    fn load(&self, scope: Scope) -> McpConfigLoad {
        mcp_config::load_file(&self.path(scope), scope.source())
    }

    /// The file's servers as written; none when it can't be read, which a list
    /// reports on its own.
    fn raw(&self, scope: Scope) -> Js {
        let text = std::fs::read_to_string(self.path(scope)).ok();
        let config = text.and_then(|text| Js::parse(&text)).unwrap_or(Js::Null);
        config.prop(scope.key())
    }

    /// Where a server is defined, and its entry; the repo's own file wins.
    fn find(&self, name: &str) -> Option<(Scope, Js)> {
        [Scope::Workspace, Scope::Global].into_iter().find_map(|scope| {
            let entry = self.raw(scope).prop(name);
            matches!(entry, Js::Obj(_)).then_some((scope, entry))
        })
    }

    /// Changes the servers of one file.
    fn edit(&self, scope: Scope, change: impl FnOnce(&mut Js)) -> Result<(), Answer> {
        let path = self.path(scope);
        let damaged = || {
            refused(
                Code::FailedPrecondition,
                format!("{path} is not a valid MCP config file; fix it first"),
            )
        };
        let mut config = match std::fs::read_to_string(&path) {
            Ok(text) => Js::parse(&text).ok_or_else(damaged)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Js::obj(vec![]),
            Err(error) => return Err(failed("reading the MCP config file", error)),
        };
        let mut servers = match (&config, config.prop(scope.key())) {
            (Js::Obj(_), servers @ Js::Obj(_)) => servers,
            (Js::Obj(_), Js::Undef | Js::Null) => Js::obj(vec![]),
            _ => return Err(damaged()),
        };
        change(&mut servers);
        config.set(scope.key(), servers);
        atomic_write_text(&path, &config.to_pretty_json().unwrap_or_default())
            .map_err(|error| failed("saving the MCP config file", error))
    }
}

/// Edits read a file and write it back, one at a time.
static EDITS: Mutex<()> = Mutex::new(());

// ── What a repo gets ────────────────────────────────────────────────────────

/// A member repo of a project, with the servers its file defines.
struct Member {
    info: Js,
    load: McpConfigLoad,
    servers: Js,
    /// The servers that are on in the member's own settings; null for all.
    enabled: Js,
}

impl Member {
    fn message(&self) -> McpMember {
        member_message(&self.info)
    }

    /// Names its own settings turn off, so the project does not get them.
    fn disabled(&self) -> Vec<String> {
        let names = self.servers.js_entries().into_iter().map(|(name, _)| name.clone());
        names.filter(|name| !is_on(&self.enabled, name)).collect()
    }
}

/// Every definition a repo sees, and which of them it uses.
struct Resolution {
    global: McpConfigLoad,
    workspace: McpConfigLoad,
    members: Vec<Member>,
    members_error: String,
    /// By name: `{ config, source, member?, sharedWith?, conflicts? }`.
    servers: Js,
}

/// A repo, and what its MCP settings are read from.
struct Repo {
    data_dir: String,
    files: Files,
    /// The servers that are on; null for all.
    enabled: Js,
    group: bool,
    id: String,
}

impl Repo {
    fn find(known: &Known, id: &str, home: String) -> Result<Self, Answer> {
        let own = known.get(id).ok_or_else(|| refused(Code::NotFound, "Workspace not found"))?;
        Ok(Self {
            data_dir: known.data_dir(),
            files: Files { home, root: text(own, "rootPath") },
            enabled: own.prop("enabledMcpServers"),
            group: is_group_id(id),
            id: id.to_owned(),
        })
    }

    /// The project's member repos; `None` when its file can't be read.
    fn members(&self, known: &Known) -> Option<Vec<Member>> {
        known.group(&self.id)?;
        let Js::Arr(members) = known.run("resolveMembers", &self.id, vec![]).ok()? else {
            return None;
        };
        Some(members.into_iter().map(|info| self.member(known, info)).collect())
    }

    fn member(&self, known: &Known, info: Js) -> Member {
        let root = text(&info, "rootPath");
        let load = if info.prop("stale").truthy() || root.is_empty() {
            McpConfigLoad {
                success: true,
                servers: Vec::new(),
                config_path: String::new(),
                file_exists: false,
                error: None,
                skipped: Vec::new(),
            }
        } else {
            Files { home: String::new(), root }.load(Scope::Workspace)
        };
        let own = known.get(&text(&info, "workspaceId"));
        let enabled = own.map_or(Js::Null, |own| own.prop("enabledMcpServers"));
        Member { servers: servers_of(&load), info, load, enabled }
    }

    fn resolve(&self, known: &Known) -> Resolution {
        let global = self.files.load(Scope::Global);
        let workspace = self.files.load(Scope::Workspace);
        let members = if self.group { self.members(known) } else { Some(Vec::new()) };
        let members_error = match &members {
            None => "Project membership is unavailable".to_owned(),
            Some(_) => String::new(),
        };
        let members = members.unwrap_or_default();
        let definitions = members.iter().filter(|member| !member.info.prop("stale").truthy());
        let definitions = definitions.map(|member| {
            let tools = tools_on(&self.data_dir, &text(&member.info, "workspaceId"));
            member.info.spread(vec![
                ("servers", member.servers.clone()),
                ("enabledMcpServers", member.enabled.clone()),
                ("enabledMcpTools", tools),
            ])
        });
        let merged = project_activity::run(&Js::obj(vec![
            ("op", Js::str("mergeMcpServers")),
            ("global", servers_of(&global)),
            ("workspace", servers_of(&workspace)),
            ("workspaceRoot", Js::str(&self.files.root)),
            ("members", Js::Arr(definitions.collect())),
        ]));
        let servers = merged.expect("mergeMcpServers is an operation");
        Resolution { global, workspace, members, members_error, servers }
    }

    /// The member repo that defines the server a project uses, if one does.
    fn owner(&self, known: &Known, name: &str) -> Option<Js> {
        if !self.group {
            return None;
        }
        let server = self.resolve(known).servers.prop(name);
        (server.prop("source") == Js::str("member")).then(|| server.prop("member"))
    }

    /// A project's page never edits a member repo's file, nor another
    /// definition of the same name in its place.
    fn check_owned(&self, known: &Known, name: &str) -> Result<(), Answer> {
        let Some(member) = self.owner(known, name).map(|member| member_message(&member)) else {
            return Ok(());
        };
        let member = if member.name.is_empty() { member.workspace_id } else { member.name };
        Err(refused(
            Code::FailedPrecondition,
            format!("MCP server \"{name}\" is defined by member repo \"{member}\"; edit it in that repo's settings"),
        ))
    }

    fn policy(&self) -> McpPolicy {
        let servers = strings(&self.enabled);
        let tools = match tools_on(&self.data_dir, &self.id) {
            Js::Obj(tools) => Some(tools),
            _ => None,
        };
        McpPolicy {
            servers_restricted: servers.is_some(),
            enabled_servers: servers.unwrap_or_default(),
            tools_restricted: tools.is_some(),
            enabled_tools: tools
                .unwrap_or_default()
                .into_iter()
                .map(|(name, names)| {
                    (name, McpToolNames { names: strings(&names).unwrap_or_default() })
                })
                .collect(),
        }
    }
}

/// The MCP servers the chats of repo `id` get: those its page lists, without
/// what is turned off. `folder` is where the chat runs, for a repo that is not
/// registered. `Undef` when nothing is set up at all, which leaves the choice to
/// the provider.
pub(super) fn of_chat(known: &Known, id: &str, folder: &str, home: &str) -> Js {
    let own = known.get(id);
    if own.is_none() && is_group_id(id) {
        // A project that can't be read gets no servers rather than all of them.
        return Js::obj(vec![]);
    }
    let root = own.map_or_else(String::new, |own| text(own, "rootPath"));
    let repo = Repo {
        data_dir: known.data_dir(),
        files: Files {
            home: home.to_owned(),
            root: if root.is_empty() { folder.into() } else { root },
        },
        enabled: own.map_or(Js::Null, |own| own.prop("enabledMcpServers")),
        group: is_group_id(id),
        id: id.to_owned(),
    };
    let run = project_activity::run(&Js::obj(vec![
        ("op", Js::str("runtimeMcpServers")),
        ("servers", repo.resolve(known).servers),
        ("enabledMcpServers", repo.enabled.clone()),
        ("enabledMcpTools", tools_on(&repo.data_dir, id)),
    ]));
    run.expect("runtimeMcpServers is an operation")
}

/// The MCP servers of repo `id`, each with where it is defined, and the names
/// of those that are on (`None`: all).
pub async fn listed(
    chats: &ChatDatabase,
    id: String,
    home: String,
) -> Result<(Vec<(String, String)>, Option<Vec<String>>), Answer> {
    with_database(chats, move |database, data_dir| {
        let known = Known::read(database, data_dir)?;
        let Some(own) = known.get(&id).filter(|own| !text(own, "rootPath").is_empty()) else {
            return Ok(Default::default());
        };
        let enabled = strings(&own.prop("enabledMcpServers"));
        let servers = Repo::find(&known, &id, home)?.resolve(&known).servers;
        let named = |(name, server): &(String, Js)| (name.clone(), text(server, "source"));
        Ok((servers.js_entries().into_iter().map(named).collect(), enabled))
    })
    .await
}

/// The MCP servers repo `id` can use, by name with `config` and
/// `executionRoot`, and the names of those that are on (`None`: all).
pub(crate) async fn resolved(
    chats: &ChatDatabase,
    id: String,
    home: String,
) -> Result<(Js, Option<Vec<String>>), String> {
    let found = with_database(chats, move |database, data_dir| {
        let known = Known::read(database, data_dir)?;
        let repo = Repo::find(&known, &id, home)?;
        Ok((repo.resolve(&known).servers, strings(&repo.enabled)))
    });
    found.await.map_err(reason)
}

/// [`of_project`] for a thread that goes to another server.
pub(crate) async fn added_by_project(
    chats: &ChatDatabase,
    id: String,
    home: String,
) -> Result<Option<Js>, String> {
    let added = with_database(chats, move |database, data_dir| {
        Ok(of_project(&Known::read(database, data_dir)?, &id, &home))
    });
    added.await.map_err(reason)
}

/// What a project adds to its threads' sandboxes on this server: its own
/// servers, and the names of those it turned off.
pub(super) fn of_project(known: &Known, id: &str, home: &str) -> Option<Js> {
    known.group(id)?;
    let repo = Repo::find(known, id, home.to_owned()).ok()?;
    let found = repo.resolve(known);
    let names = found.servers.js_entries().into_iter().map(|(name, _)| name);
    let off = names.filter(|name| !is_on(&repo.enabled, name)).map(Js::str).collect();
    Some(Js::obj(vec![("mcpServers", servers_of(&found.workspace)), ("mcpOff", Js::Arr(off))]))
}

fn servers_of(load: &McpConfigLoad) -> Js {
    let server = |(name, config): &(String, _)| {
        let config = coc_native_core::transcripts::json::Json::stringify(config);
        (name.clone(), Js::parse(&config).unwrap_or(Js::Null))
    };
    Js::Obj(load.servers.iter().map(server).collect())
}

/// The tools a repo's settings leave on, by server; undefined for all.
fn tools_on(data_dir: &str, repo_id: &str) -> Js {
    let file = repo_data_path(data_dir, repo_id, "preferences.json");
    let preferences = read_repo_preferences(&file, &ToolPolicy::current());
    let tools = preferences.get("enabledMcpTools").and_then(Val::stringify);
    tools.and_then(|tools| Js::parse(&tools)).unwrap_or(Js::Undef)
}

fn strings(value: &Js) -> Option<Vec<String>> {
    match value {
        Js::Arr(items) => Some(items.iter().map(Js::js_string).collect()),
        _ => None,
    }
}

/// Whether an allow-list (null: everything) has `name`.
fn is_on(list: &Js, name: &str) -> bool {
    strings(list).is_none_or(|names| names.iter().any(|own| own == name))
}

// ── Messages ────────────────────────────────────────────────────────────────

fn member_message(member: &Js) -> McpMember {
    McpMember { workspace_id: text(member, "workspaceId"), name: text(member, "name") }
}

fn extension(name: &str, mcp: Option<McpServer>) -> Extension {
    Extension {
        id: format!("mcp:{name}"),
        kind: ExtensionKind::McpServer as i32,
        name: name.to_owned(),
        installed: true,
        supported: true,
        mcp,
        ..Default::default()
    }
}

/// One server of a list or file: never its env, headers or args. `winner` is
/// the source whose definition of the same name is used instead.
fn row(name: &str, config: &Js, source: &str, winner: Option<String>) -> Extension {
    let kind = config.prop("type");
    let mcp = McpServer {
        transport: if kind.is_nullish() { "stdio".to_owned() } else { kind.js_string() },
        command: text(config, "command"),
        url: text(config, "url"),
        source: source.to_owned(),
        effective: winner.is_none(),
        overridden_by: winner.unwrap_or_default(),
        ..Default::default()
    };
    Extension { source: source.to_owned(), ..extension(name, Some(mcp)) }
}

fn source_message(scope: &str, load: &McpConfigLoad, servers: Vec<Extension>) -> McpSource {
    McpSource {
        scope: scope.to_owned(),
        config_path: load.config_path.clone(),
        file_exists: load.file_exists,
        success: load.success,
        error: load.error.clone().unwrap_or_default(),
        servers,
        ..Default::default()
    }
}

/// Node's `mcp-server-state` answer (coc's `server/routes/mcp-front-registration.ts`).
#[derive(Deserialize)]
struct Live {
    servers: HashMap<String, State>,
    /// Only when asked to connect.
    #[serde(default)]
    tools: HashMap<String, Probe>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    status: String,
    #[serde(default)]
    auth_status: String,
    #[serde(default)]
    auth_expires_at: f64,
}

/// What connecting to a server gave.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Probe {
    status: String,
    tools: Vec<ProbeTool>,
    #[serde(default)]
    error: String,
    #[serde(default)]
    error_kind: String,
    #[serde(default)]
    server_name: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeTool {
    name: String,
    #[serde(default)]
    description: String,
    /// As text, which keeps the order of its fields.
    input_schema: Option<String>,
}

impl Resolution {
    /// The servers the repo's chats can use.
    fn used(&self, files: &Files, live: &Live) -> Vec<Extension> {
        let (global, workspace) = (files.raw(Scope::Global), files.raw(Scope::Workspace));
        let description = |name: &str, member: &Js| {
            let own = |raw: &Js| match raw.prop(name).prop("description") {
                Js::Str(text) => Some(text),
                _ => None,
            };
            if member.is_nullish() {
                return own(&workspace).or_else(|| own(&global)).unwrap_or_default();
            }
            let files = Files { home: String::new(), root: text(member, "rootPath") };
            own(&files.raw(Scope::Workspace)).unwrap_or_default()
        };
        let used = |(name, server): &(String, Js)| {
            let member = server.prop("member");
            let mut row = row(name, &server.prop("config"), &text(server, "source"), None);
            row.description = description(name, &member);
            // A server added between the two reads has no state yet.
            let state = live.servers.get(name);
            let status = state.map_or("unknown", |state| &state.status);
            row.enabled = status != "off";
            let refs = |key: &str| match server.prop(key) {
                Js::Arr(members) => members.iter().map(member_message).collect(),
                _ => Vec::new(),
            };
            let mcp = row.mcp.get_or_insert_default();
            mcp.status = status.to_owned();
            if let Some(state) = state {
                mcp.auth_status = state.auth_status.clone();
                mcp.auth_expires_at = state.auth_expires_at.floor() as i64;
            }
            mcp.shared_with = refs("sharedWith");
            mcp.conflicts = refs("conflicts");
            if !member.is_nullish() {
                let member = member_message(&member);
                row.source =
                    if member.name.is_empty() { &member.workspace_id } else { &member.name }
                        .clone();
                mcp.member = Some(member);
            }
            if let Some(probe) = live.tools.get(name).cloned() {
                mcp.discovery_status = probe.status;
                mcp.discovery_error = probe.error;
                mcp.discovery_error_kind = probe.error_kind;
                mcp.server_name = probe.server_name;
                let tool = |tool: ProbeTool| McpTool {
                    name: tool.name,
                    description: tool.description,
                    input_schema: tool
                        .input_schema
                        .and_then(|schema| Js::parse(&schema))
                        .map(|schema| json_value(&schema)),
                };
                mcp.tools = probe.tools.into_iter().map(tool).collect();
            }
            row
        };
        self.servers.js_entries().into_iter().map(used).collect()
    }

    /// The config files, each with the servers it defines.
    fn sources(&self) -> Vec<McpSource> {
        let winner = |name: &str| self.servers.prop(name);
        let rows = |servers: &Js, source: &str, lost: &dyn Fn(&str) -> Option<String>| {
            let entries = servers.js_entries().into_iter();
            entries.map(|(name, config)| row(name, config, source, lost(name))).collect()
        };
        let global = rows(&servers_of(&self.global), "global", &|name| {
            Some(text(&winner(name), "source")).filter(|source| source != "global")
        });
        let workspace = rows(&servers_of(&self.workspace), "workspace", &|_| None);
        let mut sources = vec![
            source_message("global", &self.global, global),
            source_message("workspace", &self.workspace, workspace),
        ];
        sources.extend(self.members.iter().map(|member| {
            let own = member.message();
            let is_own = |other: &Js| text(other, "workspaceId") == own.workspace_id;
            let servers = rows(&member.servers, "member", &|name| {
                let winner = winner(name);
                let source = text(&winner, "source");
                let shared = match winner.prop("sharedWith") {
                    Js::Arr(shared) => shared.iter().any(is_own),
                    _ => false,
                };
                let wins = source == "member" && (is_own(&winner.prop("member")) || shared);
                let source = if source.is_empty() { "member".to_owned() } else { source };
                (!wins).then_some(source)
            });
            McpSource {
                stale: member.info.prop("stale").truthy(),
                stale_reason: text(&member.info, "staleReason"),
                disabled_by_member: member.disabled(),
                member: Some(own),
                ..source_message("member", &member.load, servers)
            }
        }));
        sources
    }
}

// ── Methods ─────────────────────────────────────────────────────────────────

impl McpServers {
    pub(super) fn new(context: &ServiceContext) -> Self {
        let stores = &context.stores;
        let settings = stores.settings.is_some();
        Self { node: context.node.clone(), chats: stores.chats.clone(), settings }
    }

    /// Runs `work` on a blocking thread with the repo. Node answers while it
    /// owns the chat database, which has the repos.
    async fn with_repo<T: Send + 'static>(
        &self,
        repo_id: &str,
        home: String,
        work: impl FnOnce(&Known, &Repo) -> Result<T, Answer> + Send + 'static,
    ) -> Result<T, Answer> {
        let chats = self.chats.as_ref().ok_or(Answer::Decline)?;
        let repo_id = repo_id.to_owned();
        with_database(chats, move |database, data_dir| {
            let known = Known::read(database, data_dir)?;
            work(&known, &Repo::find(&known, &repo_id, home)?)
        })
        .await
    }

    /// How the server `name` is defined for a repo, or without one in the global
    /// config, and the repo's folder.
    pub(super) async fn definition(
        &self,
        repo_id: &str,
        home: String,
        name: &str,
    ) -> Result<(Option<String>, Option<Js>), Answer> {
        let name = name.to_owned();
        if repo_id.is_empty() {
            let load = Files { home, root: String::new() }.load(Scope::Global);
            return Ok((None, servers_of(&load).get(&name).cloned()));
        }
        self.with_repo(repo_id, home, move |known, repo| {
            let server = repo.resolve(known).servers.prop(&name);
            Ok((Some(repo.files.root.clone()), server.get("config").cloned()))
        })
        .await
    }

    /// Changes config files, then tells Node, which caches them.
    async fn edit(
        &self,
        repo_id: &str,
        home: String,
        change: impl FnOnce(&Known, &Repo) -> Result<Vec<Scope>, Answer> + Send + 'static,
    ) -> Result<(), Answer> {
        let changed = self.with_repo(repo_id, home, |known, repo| {
            let _one = EDITS.lock().unwrap_or_else(PoisonError::into_inner);
            let changed = change(known, repo)?;
            Ok(changed.into_iter().map(|scope| repo.files.path(scope)).collect::<Vec<_>>())
        });
        for path in changed.await? {
            rpc::send_event(&self.node, "mcp-config-changed", &json!({ "path": path })).await;
        }
        Ok(())
    }

    pub(super) async fn list(
        self,
        home: String,
        req: ListExtensionsRequest,
    ) -> Result<ListExtensionsResponse, Answer> {
        need_repo(&req.repo_id)?;
        self.with_repo(&req.repo_id, home.clone(), |_, _| Ok(())).await?;
        let query = json!({ "repoId": req.repo_id, "discoverTools": req.discover_tools });
        let live = rpc::slow_query(&self.node, "mcp-server-state", &query).await;
        let live = live
            .map_err(|error| node_query_failed("asking Node for the MCP servers' state", error))?;
        let live: Live = serde_json::from_value(live)
            .map_err(|error| failed("reading the MCP servers' state", error))?;
        self.with_repo(&req.repo_id, home, move |known, repo| {
            let resolution = repo.resolve(known);
            Ok(ListExtensionsResponse {
                extensions: resolution.used(&repo.files, &live),
                mcp_policy: Some(repo.policy()),
                mcp_sources: resolution.sources(),
                mcp_members_error: resolution.members_error,
                ..Default::default()
            })
        })
        .await
    }

    pub(super) async fn get(
        self,
        home: String,
        req: GetExtensionRequest,
        name: String,
    ) -> Result<GetExtensionResponse, Answer> {
        need_repo(&req.repo_id)?;
        let found = self.with_repo(&req.repo_id, home, move |known, repo| {
            let member = repo.owner(known, &name);
            let (scope, entry) = match &member {
                Some(member) => {
                    let root = text(member, "rootPath");
                    Files { home: repo.files.home.clone(), root }.find(&name)
                }
                None => repo.files.find(&name),
            }
            .ok_or_else(no_server)?;
            let scoped = text(&entry, "toolScope");
            let tool_scope = if check_tool_scope(&scoped).is_ok() { &*scoped } else { "all" };
            let env = entry.prop("env");
            let mcp = McpServer {
                args: strings(&entry.prop("args")).unwrap_or_default(),
                env_keys: env.js_entries().into_iter().map(|(name, _)| name.clone()).collect(),
                tool_scope: tool_scope.to_owned(),
                source: if member.is_some() { "member" } else { scope.name() }.to_owned(),
                member: member.as_ref().map(member_message),
                transport: text(&entry, "type"),
                command: text(&entry, "command"),
                url: text(&entry, "url"),
                raw_json: Some(json_struct(&entry)),
                ..Default::default()
            };
            Ok(Extension {
                description: text(&entry, "description"),
                ..extension(&name, Some(mcp))
            })
        });
        Ok(GetExtensionResponse { extension: Some(found.await?), ..Default::default() })
    }

    pub(super) async fn install(
        self,
        home: String,
        req: InstallExtensionRequest,
    ) -> Result<InstallExtensionResponse, Answer> {
        need_repo(&req.repo_id)?;
        let given = req.extension.unwrap_or_default();
        let mcp = given.mcp.ok_or_else(|| invalid("extension with mcp is required"))?;
        if !mcp.tool_scope.is_empty() {
            check_tool_scope(&mcp.tool_scope)?;
        }
        let name = js_trim(&given.name).to_owned();
        let source = if mcp.source.is_empty() { "workspace" } else { &mcp.source }.to_owned();
        let added =
            extension(&name, Some(McpServer { source: source.clone(), ..Default::default() }));
        let change = move |_: &Known, repo: &Repo| {
            if name.is_empty() {
                return Err(invalid("name is required"));
            }
            let stdio = mcp.transport == "stdio";
            if !stdio && !["http", "sse"].contains(&&*mcp.transport) {
                return Err(invalid("transport must be \"stdio\", \"http\", or \"sse\""));
            }
            let scope = Scope::parse(&source)?;
            if stdio && js_trim(&mcp.command).is_empty() {
                return Err(invalid("command is required for stdio transport"));
            }
            if !stdio && js_trim(&mcp.url).is_empty() {
                return Err(invalid("url is required for http/sse transport"));
            }
            if let Some((scope, _)) = repo.files.find(&name) {
                let scope = scope.name();
                let message = format!("Server \"{name}\" already exists in {scope} config");
                return Err(refused(Code::AlreadyExists, message));
            }
            let mut entry = Js::obj(vec![]);
            if stdio {
                entry.set("command", Js::Str(mcp.command));
                if !mcp.args.is_empty() {
                    entry.set("args", list(mcp.args));
                }
            } else {
                entry.set("type", Js::Str(mcp.transport));
                entry.set("url", Js::Str(mcp.url));
            }
            if !mcp.env.is_empty() {
                entry.set("env", with_env(&Js::Undef, mcp.env));
            }
            if !given.description.is_empty() {
                entry.set("description", Js::Str(given.description));
            }
            if !["", "all"].contains(&&*mcp.tool_scope) {
                entry.set("toolScope", Js::Str(mcp.tool_scope));
            }
            repo.files.edit(scope, |servers| servers.set(&name, entry))?;
            Ok(vec![scope])
        };
        finish(async move { self.edit(&req.repo_id, home, change).await }).await?;
        Ok(InstallExtensionResponse { extension: Some(added), ..Default::default() })
    }

    /// Changes a server's definition, or without a name the repo's policy.
    pub(super) async fn update(
        self,
        home: String,
        req: UpdateExtensionRequest,
        name: Option<String>,
    ) -> Result<UpdateExtensionResponse, Answer> {
        need_repo(&req.repo_id)?;
        let paths = req.update_mask.unwrap_or_default().paths;
        if paths.is_empty() {
            return Err(invalid("update_mask is required"));
        }
        let given = req.extension.unwrap_or_default();
        let Some(name) = name else {
            return self.set_policy(home, req.repo_id, &paths, given.mcp_policy).await;
        };
        if let Some(path) = paths.iter().find(|path| !DEFINITION_PATHS.contains(&&***path)) {
            return Err(invalid(format!("cannot update {path} of an MCP server")));
        }
        let mcp = given.mcp.unwrap_or_default();
        let has = |path: &str| paths.iter().any(|named| named == path);
        if has("mcp.tool_scope") {
            check_tool_scope(&mcp.tool_scope)?;
        }
        let target = has("mcp.source").then(|| Scope::parse(&mcp.source)).transpose()?;
        let changed = extension(&name, None);
        let change = move |known: &Known, repo: &Repo| {
            repo.check_owned(known, &name)?;
            let (scope, mut entry) = repo.files.find(&name).ok_or_else(no_server)?;
            for path in &paths {
                match &**path {
                    "description" => entry.set("description", Js::str(&given.description)),
                    "enabled" if given.enabled => entry.remove("enabled"),
                    "enabled" => entry.set("enabled", Js::Bool(false)),
                    "mcp.args" => entry.set("args", list(mcp.args.clone())),
                    "mcp.env" => entry.set("env", with_env(&entry.prop("env"), mcp.env.clone())),
                    "mcp.tool_scope" => entry.set("toolScope", Js::str(&mcp.tool_scope)),
                    _ => {}
                }
            }
            let target = target.unwrap_or(scope);
            // Written to its new file before it leaves the old one, so a
            // failure never loses it.
            repo.files.edit(target, |servers| servers.set(&name, entry))?;
            if target == scope {
                return Ok(vec![scope]);
            }
            repo.files.edit(scope, |servers| servers.remove(&name))?;
            Ok(vec![target, scope])
        };
        finish(async move { self.edit(&req.repo_id, home, change).await }).await?;
        Ok(UpdateExtensionResponse { extension: Some(changed) })
    }

    async fn set_policy(
        self,
        home: String,
        repo_id: String,
        paths: &[String],
        policy: Option<McpPolicy>,
    ) -> Result<UpdateExtensionResponse, Answer> {
        if paths.iter().any(|path| path != ENABLED_SERVERS && path != ENABLED_TOOLS) {
            return Err(invalid(format!(
                "without an id only {ENABLED_SERVERS} and {ENABLED_TOOLS} can be set for MCP servers"
            )));
        }
        let policy = policy.unwrap_or_default();
        let has = |path: &str| paths.iter().any(|named| named == path);
        let servers = has(ENABLED_SERVERS).then(|| match policy.servers_restricted {
            true => list(policy.enabled_servers),
            false => Js::Null,
        });
        let tools =
            has(ENABLED_TOOLS).then(|| policy.tools_restricted.then_some(policy.enabled_tools));
        // The tools are in the settings files.
        if tools.is_some() && !self.settings {
            return Err(Answer::Decline);
        }
        let chats = self.chats.clone().ok_or(Answer::Decline)?;
        let saved = finish(async move {
            let (id, told) = (repo_id.clone(), tools.is_some());
            let saved = with_database(&chats, move |database, data_dir| {
                let known = Known::read(database, data_dir)?;
                let mut repo = Repo::find(&known, &id, home)?;
                if let Some(servers) = servers {
                    let updates = Js::obj(vec![("enabledMcpServers", servers.clone())]);
                    let updates = updates.stringify().unwrap_or_default();
                    let keys = ["enabledMcpServers".to_owned()];
                    update_workspace_json(database, &id, &updates, &keys)
                        .map_err(|error| failed("changing the repo", error))?;
                    repo.enabled = servers;
                }
                if let Some(tools) = tools {
                    let file = repo_data_path(&repo.data_dir, &id, "preferences.json");
                    let saved =
                        update_repo_preferences(&file, &ToolPolicy::current(), |own| match tools {
                            Some(tools) => own.set("enabledMcpTools", tool_lists(tools)),
                            None => own.remove("enabledMcpTools"),
                        });
                    saved.map_err(|error| failed("saving the repo's preferences", error))?;
                }
                Ok(repo.policy())
            })
            .await?;
            if told {
                let event = json!({ "workspaceId": repo_id });
                rpc::send_event(&self.node, "repo-preferences-changed", &event).await;
            }
            Ok(saved)
        })
        .await?;
        let kind = ExtensionKind::McpServer as i32;
        let extension = Extension { kind, mcp_policy: Some(saved), ..Default::default() };
        Ok(UpdateExtensionResponse { extension: Some(extension) })
    }

    pub(super) async fn delete(
        self,
        home: String,
        req: DeleteExtensionRequest,
        name: String,
    ) -> Result<DeleteExtensionResponse, Answer> {
        need_repo(&req.repo_id)?;
        let change = move |known: &Known, repo: &Repo| {
            repo.check_owned(known, &name)?;
            let (scope, _) = repo.files.find(&name).ok_or_else(no_server)?;
            repo.files.edit(scope, |servers| servers.remove(&name))?;
            Ok(vec![scope])
        };
        finish(async move { self.edit(&req.repo_id, home, change).await }).await?;
        Ok(DeleteExtensionResponse::default())
    }
}

fn list(items: Vec<String>) -> Js {
    Js::Arr(items.into_iter().map(Js::Str).collect())
}

/// A message's map keeps no order: what it adds is sorted by name.
fn sorted<T>(map: HashMap<String, T>) -> Vec<(String, T)> {
    let mut entries: Vec<_> = map.into_iter().collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    entries
}

fn with_env(own: &Js, added: HashMap<String, String>) -> Js {
    let mut env = own.spread(vec![]);
    for (name, value) in sorted(added) {
        env.set(&name, Js::Str(value));
    }
    env
}

fn tool_lists(tools: HashMap<String, McpToolNames>) -> Val {
    let names = |own: McpToolNames| Val::Arr(own.names.into_iter().map(Val::Str).collect());
    Val::Obj(sorted(tools).into_iter().map(|(server, own)| (server, names(own))).collect())
}
