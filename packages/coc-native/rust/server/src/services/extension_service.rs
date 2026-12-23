//! `coc.v1.ExtensionService` answered by this front: a repo's LLM tool
//! settings (list, get, and update while this front owns the settings files),
//! plugins and marketplaces (list, details, install, update and delete), the
//! list of canvas extensions, the built-in prompts (`built_in_prompts`), a
//! repo's language servers (`language_servers`), skills with the folders they
//! are read from (`skills`), a repo's MCP servers (`mcp_servers`) while
//! this front owns the chat database, and the agent providers
//! (`agent_providers`) while it owns the agent catalog.
//!
//! The rules are `coc_native_core`'s, which the Node server runs through the
//! addon; the messages are mapped like coc's `server/rpc/extension-service.ts`
//! and `llm-tool-extensions.ts`. Node says on every call which data directory
//! and which live settings apply ([`Context`]).
//!
//! The plugin store has no owner: this process, Node and the `coc plugin`
//! command change it under one file lock (`plugins::store`). GitHub is read
//! with the account the accounts resolver picks for the repo. An account that
//! can't be used fails the request; with no account it is read anonymously.
//!
//! Canvas extensions are found by scanning the folders that Node names, which
//! knows the repos of a group. Opening one runs in Node.
//!
//! Left to Node: the other kinds, and sandbox checkouts, which bring their own
//! plugins.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use coc_api::v1::{
    DeleteExtensionRequest, DeleteExtensionResponse, Extension, ExtensionKind, ExtensionSetting,
    GetExtensionRequest, GetExtensionResponse, InstallExtensionRequest, InstallExtensionResponse,
    ListExtensionsRequest, ListExtensionsResponse, LlmTool, LlmToolParam, LlmToolPolicy,
    UpdateExtensionRequest, UpdateExtensionResponse,
};
use coc_native_core::canvas_extensions::discovery::{discover_directory, DiscoveredExtension};
use coc_native_core::canvas_extensions::{paths::Flavor, Failure};
use coc_native_core::forge_skills::node_path;
use coc_native_core::llm_tool_registry::{self, RegistryFlags};
use coc_native_core::plugins::github::{http_get, HttpAnswer, PluginHost, RepoToken};
use coc_native_core::plugins::spec::{plugin_source_url, GLOBAL_SKILLS_PLUGIN_ID};
use coc_native_core::plugins::state::{browse, read_state};
use coc_native_core::plugins::store::{self, PluginStore};
use coc_native_core::plugins::{PluginError, PluginErrorKind};
use coc_native_core::preferences::{
    read_repo_preferences, update_repo_preferences, ToolPolicy, Val,
};
use coc_native_core::providers::accounts::AccountContext;
use coc_native_core::providers::util::iso_from_millis;
use coc_native_core::schedules::js_trim;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::git_run::now_ms;
use super::git_service::{flag, invalid, items, string, text, time};
use super::mcp_servers::McpServers;
use super::skills::{self, Skills};
use super::{agent_providers, built_in_prompts, failed, language_servers, node_query_failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::agent_catalog::AgentCatalog;
use crate::credentials::{AccountScope, CredentialError, Credentials};
use crate::rpc::{self, Upstream};

pub const SERVICE: &str = "ExtensionService";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let (stores, node) = (&context.stores, &context.node);
    let mcp = McpServers::new(context);
    let catalog = &stores.agent_catalog;
    let (list_node, list_mcp, of) = (node.clone(), mcp.clone(), catalog.clone());
    registry.register_unary("coc.v1.ExtensionService/ListExtensions", move |req| {
        list_extensions(list_node.clone(), list_mcp.clone(), of.clone(), req)
    });
    let (get_node, get_mcp, of) = (node.clone(), mcp.clone(), catalog.clone());
    registry.register_unary("coc.v1.ExtensionService/GetExtension", move |req| {
        get_extension(get_node.clone(), get_mcp.clone(), of.clone(), req)
    });
    let skills = Skills::new(node, stores);
    let (update_node, update_mcp, of) = (node.clone(), mcp.clone(), skills.clone());
    let settings = stores.settings.is_some();
    let providers = catalog.clone().filter(|_| settings);
    registry.register_unary("coc.v1.ExtensionService/UpdateExtension", move |req| {
        let (node, mcp) = (update_node.clone(), update_mcp.clone());
        update_extension(node, mcp, settings, providers.clone(), of.clone(), req)
    });
    let (install_node, install_mcp, of) = (node.clone(), mcp.clone(), skills.clone());
    registry.register_unary("coc.v1.ExtensionService/InstallExtension", move |req| {
        install_extension(install_node.clone(), install_mcp.clone(), of.clone(), req)
    });
    let delete_node = node.clone();
    registry.register_unary("coc.v1.ExtensionService/DeleteExtension", move |req| {
        delete_extension(delete_node.clone(), mcp.clone(), skills.clone(), req)
    });
    language_servers::register(registry, stores.language_servers.as_ref(), node);
}

// ── What Node knows ─────────────────────────────────────────────────────────

/// Node's `extension-context` answer (coc's `server/rpc/extension-context.ts`).
struct Context {
    answer: Value,
    data_dir: String,
}

impl Context {
    async fn ask(node: &Upstream, repo_id: &str) -> Result<Self, Answer> {
        match rpc::query(node, "extension-context", &json!({ "repoId": repo_id })).await {
            Ok(answer) => match answer["dataDir"].as_str().map(str::to_owned) {
                Some(data_dir) => Ok(Self { answer, data_dir }),
                None => Err(failed("reading Node's live settings", "no data directory")),
            },
            Err(error) => Err(node_query_failed("asking Node for the live settings", error)),
        }
    }

    fn on(&self, name: &str) -> bool {
        self.answer[name] == true
    }

    fn tools(&self) -> Vec<Json> {
        let on = |name: &str| self.answer["toolFlags"][name] == true;
        llm_tool_registry::settings_list(RegistryFlags {
            cron_enabled: on("cronEnabled"),
            canvas_extensions_enabled: on("canvasExtensionsEnabled"),
            kusto_enabled: on("kustoEnabled"),
            browser_control_enabled: on("browserControlEnabled"),
            llm_tool_system_one_enabled: on("llmToolSystemOneEnabled"),
            chat_pad_enabled: on("chatPadEnabled"),
        })
    }

    /// The plugin store, unless plugins are turned off.
    fn plugins(&self) -> Result<Plugins, Answer> {
        if !self.on("pluginsEnabled") {
            let message = "plugins are turned off (plugins.enabled)";
            return Err(ConnectError::new(Code::FailedPrecondition, message).into());
        }
        let text = |key: &str| self.answer[key].as_str().map(str::to_owned);
        let scope = serde_json::from_value(self.answer.clone());
        let (Ok(scope), Some(cwd), Some(home)) = (scope, text("cwd"), text("home")) else {
            return Err(failed("reading Node's live settings", "no token store or folders"));
        };
        let root = node_path::join(&[&self.data_dir, "plugins"]);
        Ok(Plugins { root, scope, cwd, home })
    }

    /// The home directory, which has the global MCP config file.
    fn home(&self) -> Result<String, Answer> {
        let home = self.answer["home"].as_str().map(str::to_owned);
        home.ok_or_else(|| failed("reading Node's live settings", "no home directory"))
    }

    fn require_repo(&self, repo_id: &str) -> Result<(), Answer> {
        if repo_id.is_empty() {
            return Err(invalid("repo id is required"));
        }
        if !self.on("repoFound") {
            return Err(not_found(format!("workspace {repo_id} not found")));
        }
        Ok(())
    }

    fn preferences_file(&self, repo_id: &str) -> String {
        repo_data_path(&self.data_dir, repo_id, "preferences.json")
    }
}

pub(super) fn not_found(message: String) -> Answer {
    ConnectError::new(Code::NotFound, message).into()
}

/// The store of a folder, which keeps the previews it read.
fn store_at(root: &str) -> Arc<PluginStore> {
    static STORES: LazyLock<Mutex<HashMap<String, Arc<PluginStore>>>> = LazyLock::new(Mutex::default);
    let mut stores = STORES.lock().unwrap_or_else(PoisonError::into_inner);
    let store = stores.entry(root.to_owned()).or_insert_with(|| Arc::new(PluginStore::new(root)));
    Arc::clone(store)
}

/// The plugin store, and what its operations need to run.
#[derive(Clone)]
struct Plugins {
    root: String,
    scope: AccountScope,
    /// Node's working and home directories, for the path of a local plugin.
    cwd: String,
    home: String,
}

impl Plugins {
    fn state(&self) -> Json {
        read_state(&self.root)
    }

    /// Run a store operation. It ends even if the client goes away.
    async fn run(&self, op: &'static str, args: Value) -> Result<Json, Answer> {
        let plugins = self.clone();
        let runtime = tokio::runtime::Handle::current();
        let done = tokio::task::spawn_blocking(move || {
            let args = Json::parse(&args.to_string()).expect("JSON text parses");
            let host = GitHub { runtime, scope: &plugins.scope };
            let context = store::Context {
                host: &host,
                cwd: &plugins.cwd,
                home: &plugins.home,
                now: &iso_from_millis(now_ms()),
            };
            store_at(&plugins.root).run(op, &args, &context)
        });
        done.await.map_err(|error| failed("the plugin operation", error))?.map_err(|error| {
            let code = match error.kind {
                PluginErrorKind::Input => Code::InvalidArgument,
                PluginErrorKind::NotFound => Code::NotFound,
                PluginErrorKind::Access { .. } | PluginErrorKind::Host(_) => {
                    Code::FailedPrecondition
                }
                PluginErrorKind::Other => return failed("the plugin operation", error.message),
            };
            ConnectError::new(code, error.message).into()
        })
    }

    /// An installed plugin, read again after a change.
    fn plugin(&self, id: &str, project_id: &str, chat_id: &str) -> Result<Extension, Answer> {
        installed_plugin(&self.state(), id, project_id, chat_id)
    }

    fn marketplace(&self, name: &str) -> Result<Extension, Answer> {
        named(items(&self.state(), "marketplaces"), name)
            .map(marketplace_extension)
            .ok_or_else(|| not_found(format!("marketplace {name} not found")))
    }
}

/// Reads GitHub with the connected account of each repo. A chosen account that
/// is not signed in is [`PluginErrorKind::Host`].
struct GitHub<'a> {
    runtime: tokio::runtime::Handle,
    scope: &'a AccountScope,
}

impl PluginHost for GitHub<'_> {
    fn token(&self, remote_url: &str) -> Result<RepoToken, PluginError> {
        let context = AccountContext { remote_url: remote_url.to_owned(), ..Default::default() };
        let credentials = Credentials::default();
        match self.runtime.block_on(credentials.find(self.scope, &context)) {
            Ok(None) => Ok(RepoToken::default()),
            Ok(Some(found)) => Ok(RepoToken {
                token: Some(found.token.expose().to_owned()),
                login: Some(found.account.login),
            }),
            Err(error @ CredentialError::NotSignedIn { .. }) => {
                Err(PluginError { kind: PluginErrorKind::Host(0), message: error.to_string() })
            }
            Err(error) => Err(PluginError::other(error.to_string())),
        }
    }

    fn get(&self, url: &str, headers: &[(&str, String)]) -> Result<HttpAnswer, PluginError> {
        self.runtime.block_on(http_get(url, headers))
    }
}

// ── Methods ─────────────────────────────────────────────────────────────────

async fn list_extensions(
    node: Upstream,
    mcp: McpServers,
    catalog: Option<AgentCatalog>,
    req: ListExtensionsRequest,
) -> Result<ListExtensionsResponse, Answer> {
    if req.kinds.contains(&(ExtensionKind::Provider as i32)) {
        let catalog = catalog.ok_or(Answer::Decline)?;
        if req.kinds.len() > 1 {
            return Err(invalid("list providers on their own"));
        }
        return agent_providers::list(&node, &catalog, &req).await;
    }
    if req.kinds == [ExtensionKind::LlmTool as i32] {
        let context = Context::ask(&node, &req.repo_id).await?;
        context.require_repo(&req.repo_id)?;
        let policy = tool_policy(&context, &req.repo_id);
        return Ok(ListExtensionsResponse {
            extensions: context.tools().iter().map(|tool| tool_extension(tool, &policy)).collect(),
            conversation_retrieval_available: context.on("conversationRetrievalAvailable"),
            llm_tool_policy: Some(policy),
            ..Default::default()
        });
    }
    if req.kinds == [ExtensionKind::McpServer as i32] {
        return mcp.list(Context::ask(&node, "").await?.home()?, req).await;
    }
    if req.kinds == [ExtensionKind::Prompt as i32] {
        return Ok(built_in_prompts::list());
    }
    if req.kinds == [ExtensionKind::CanvasExtension as i32] {
        return list_canvas_extensions(&node, &req.repo_id).await;
    }
    let store_kinds = [ExtensionKind::Plugin as i32, ExtensionKind::Marketplace as i32];
    let ported = |kind: &i32| store_kinds.contains(kind) || skills::is_kind(*kind);
    let of_store = req.kinds.is_empty() || req.kinds.iter().any(|kind| store_kinds.contains(kind));
    if !req.kinds.iter().all(ported) || (of_store && is_sandbox(&req.project_id)) {
        return Err(Answer::Decline);
    }
    let mut answer = match of_store {
        true => list_store(&node, &req).await?,
        false => ListExtensionsResponse::default(),
    };
    if req.kinds.iter().any(|kind| skills::is_kind(*kind)) || req.skill_conflicts {
        skills::list(&node, &req, &mut answer).await?;
    }
    Ok(answer)
}

/// Plugins and marketplaces.
async fn list_store(
    node: &Upstream,
    req: &ListExtensionsRequest,
) -> Result<ListExtensionsResponse, Answer> {
    let kind = |kind: ExtensionKind| req.kinds.contains(&(kind as i32));
    let context = Context::ask(node, &req.repo_id).await?;
    let plugins = context.plugins()?;
    if req.check_updates {
        plugins.run("checkUpdates", json!({})).await?;
    }
    let state = plugins.state();
    let markets = items(&state, "marketplaces");
    let mut extensions = Vec::new();
    if req.kinds.is_empty() || kind(ExtensionKind::Plugin) {
        let scope = Scope { state: &state, project_id: &req.project_id, chat_id: &req.chat_id };
        extensions.push(scope.global_skills());
        extensions.extend(items(&state, "plugins").iter().map(|plugin| scope.plugin(plugin)));
        if req.available {
            let catalog = browse(&state, None)
.map_err(|error| failed("reading the plugin catalog", error.message))?;
            let offered = catalog.as_array().unwrap_or_default().iter();
            extensions.extend(
                offered.filter(|entry| !flag(entry, "installed")).map(|entry| {
                    catalog_extension(entry, named(markets, text(entry, "marketplace")), None)
                }),
            );
        }
    }
    if req.kinds.is_empty() || kind(ExtensionKind::Marketplace) {
        extensions.extend(markets.iter().map(marketplace_extension));
    }
    Ok(ListExtensionsResponse {
        extensions,
        auto_update: state.get("settings").is_some_and(|settings| flag(settings, "autoUpdate")),
        auto_detect: context.on("autoDetect"),
        ..Default::default()
    })
}

/// A folder that can hold canvas extensions: a row of Node's
/// `canvas-extension-folders` answer (coc's
/// `server/canvas-extensions/front-registration.ts`), which has none while
/// they are turned off.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CanvasFolder {
    directory: String,
    owner_workspace_id: String,
}

async fn list_canvas_extensions(
    node: &Upstream,
    repo_id: &str,
) -> Result<ListExtensionsResponse, Answer> {
    const SCAN: &str = "reading the canvas extensions";
    if repo_id.is_empty() {
        return Err(invalid("repo_id is required"));
    }
    let query = json!({ "repoId": repo_id });
    let folders: Vec<CanvasFolder> = rpc::query_as(node, "canvas-extension-folders", &query)
        .await
        .map_err(|error| node_query_failed("asking Node for the extension folders", error))?;
    let scan = tokio::task::spawn_blocking(move || {
        let mut found = Vec::new();
        for folder in &folders {
            let owner = &folder.owner_workspace_id;
            found.extend(discover_directory(Flavor::host(), &folder.directory, owner, None)?);
        }
        Ok(found)
    });
    let found = scan.await.map_err(|error| failed(SCAN, error))?;
    let found = found.map_err(|error: Failure| failed(SCAN, error.message))?;
    let extension = |found: DiscoveredExtension| Extension {
        id: format!("canvas-extension:{}", found.extension_key),
        kind: ExtensionKind::CanvasExtension as i32,
        name: found.name,
        description: found.description.unwrap_or_default(),
        installed: true,
        supported: true,
        enabled: true,
        ..Default::default()
    };
    Ok(ListExtensionsResponse {
        extensions: found.into_iter().map(extension).collect(),
        ..Default::default()
    })
}

async fn get_extension(
    node: Upstream,
    mcp: McpServers,
    catalog: Option<AgentCatalog>,
    req: GetExtensionRequest,
) -> Result<GetExtensionResponse, Answer> {
    let Some((kind, key)) = req.id.split_once(':').filter(|(_, key)| !key.is_empty()) else {
        return Err(Answer::Decline);
    };
    let extension = match kind {
        "skill" => return skills::get(&node, &req.repo_id, key, &req.file_path).await,
        "skill-folder" => skills::get_folder(&node, &req.repo_id, key).await?,
        "mcp" => {
            let (home, name) = (Context::ask(&node, "").await?.home()?, key.to_owned());
            return mcp.get(home, req, name).await;
        }
        "tool" => {
            let context = Context::ask(&node, &req.repo_id).await?;
            context.require_repo(&req.repo_id)?;
            let tools = context.tools();
            let tool = named(&tools, key)
                .ok_or_else(|| not_found(format!("LLM tool '{key}' not found")))?;
            tool_extension(tool, &tool_policy(&context, &req.repo_id))
        }
        "provider" => {
            agent_providers::get(&node, &catalog.ok_or(Answer::Decline)?, key).await?
        }
        "prompt" => built_in_prompts::get(key).ok_or_else(|| not_found(format!("prompt '{key}' not found")))?,
        "marketplace" => {
            Context::ask(&node, "").await?.plugins()?.marketplace(key)?
        }
        "plugin" if !is_sandbox(&req.project_id) => {
            let plugins = Context::ask(&node, "").await?.plugins()?;
            get_plugin(&plugins, key, &req.project_id, &req.chat_id).await?
        }
        _ => return Err(Answer::Decline),
    };
    Ok(GetExtensionResponse { extension: Some(extension), ..Default::default() })
}

async fn get_plugin(
    plugins: &Plugins,
    id: &str,
    project_id: &str,
    chat_id: &str,
) -> Result<Extension, Answer> {
    let state = plugins.state();
    if project_id.is_empty() && chat_id.is_empty() {
        let catalog = browse(&state, None)
.map_err(|error| failed("reading the plugin catalog", error.message))?;
        let mut offered = catalog.as_array().unwrap_or_default().iter();
        if let Some(entry) = offered.find(|e| text(e, "id") == id && !flag(e, "installed")) {
            // What installing it adds.
            let manifest = match flag(entry, "supported") {
                true => Some(plugins.run("preview", json!({ "id": id })).await?),
                false => None,
            };
            let market = named(items(&state, "marketplaces"), text(entry, "marketplace"));
            return Ok(catalog_extension(entry, market, manifest.as_ref()));
        }
    }
    installed_plugin(&state, id, project_id, chat_id)
}

fn installed_plugin(
    state: &Json,
    id: &str,
    project_id: &str,
    chat_id: &str,
) -> Result<Extension, Answer> {
    let scope = Scope { state, project_id, chat_id };
    if id == GLOBAL_SKILLS_PLUGIN_ID {
        return Ok(scope.global_skills());
    }
    let plugin = items(state, "plugins").iter().find(|plugin| text(plugin, "id") == id);
    plugin
        .map(|plugin| scope.plugin(plugin))
        .ok_or_else(|| not_found(format!("plugin {id} not found")))
}

async fn install_extension(
    node: Upstream,
    mcp: McpServers,
    skills: Skills,
    req: InstallExtensionRequest,
) -> Result<InstallExtensionResponse, Answer> {
    if skills::is_kind(req.kind) {
        return skills.install(req).await;
    }
    if req.kind == ExtensionKind::McpServer as i32 {
        return mcp.install(Context::ask(&node, "").await?.home()?, req).await;
    }
    if req.kind == ExtensionKind::Prompt as i32 {
        return Err(invalid("built-in prompts are not installed"));
    }
    let plugin = req.kind == ExtensionKind::Plugin as i32;
    if !plugin && req.kind != ExtensionKind::Marketplace as i32 {
        return Err(Answer::Decline);
    }
    let plugins = Context::ask(&node, "").await?.plugins()?;
    let source = js_trim(&req.source);
    if source.is_empty() {
        return Err(invalid("source is required"));
    }
    let state = plugins.state();
    let extension = if plugin {
        let known = items(&state, "plugins").iter().any(|plugin| text(plugin, "id") == source);
        let id = if known {
            plugins.run("update", json!({ "id": source })).await?;
            source.to_owned()
        } else {
            string(&plugins.run("install", json!({ "spec": source })).await?, "id")
        };
        plugins.plugin(&id, "", "")?
    } else {
        let market = match named(items(&state, "marketplaces"), source) {
            Some(_) => plugins.run("refreshMarketplace", json!({ "name": source })).await?,
            None => plugins.run("addMarketplace", json!({ "spec": source })).await?,
        };
        marketplace_extension(&market)
    };
    Ok(InstallExtensionResponse { extension: Some(extension), ..Default::default() })
}

async fn delete_extension(
    node: Upstream,
    mcp: McpServers,
    skills: Skills,
    req: DeleteExtensionRequest,
) -> Result<DeleteExtensionResponse, Answer> {
    if skills::is_id(&req.id) {
        skills.delete(req).await?;
        return Ok(DeleteExtensionResponse::default());
    }
    if let Some(name) = mcp_name(&req.id) {
        return mcp.delete(Context::ask(&node, "").await?.home()?, req, name).await;
    }
    built_in_prompts::refuse_change(&req.id)?;
    if agent_providers::name(&req.id).is_some() {
        return Err(agent_providers::refuse_delete());
    }
    let refuse = |message: String| Err(ConnectError::new(Code::FailedPrecondition, message).into());
    let (kind, key) = store_id(&req.id)?;
    let plugins = Context::ask(&node, "").await?.plugins()?;
    if kind == ExtensionKind::Plugin {
        if key == GLOBAL_SKILLS_PLUGIN_ID {
            return refuse("Global cannot be removed".to_owned());
        }
        plugins.run("remove", json!({ "id": key, "deleteData": req.delete_data })).await?;
        return Ok(DeleteExtensionResponse::default());
    }
    let state = plugins.state();
    let installed: Vec<&str> = items(&state, "plugins")
        .iter()
        .filter(|plugin| text(plugin, "marketplace") == key)
        .map(|plugin| text(plugin, "name"))
        .collect();
    if !installed.is_empty() && !req.force {
        return refuse(format!(
            "plugins from {key} are still installed ({}); pass force to remove them too",
            installed.join(", ")
        ));
    }
    plugins.run("removeMarketplace", json!({ "name": key, "force": req.force })).await?;
    Ok(DeleteExtensionResponse::default())
}

/// The name in an MCP server's id.
fn mcp_name(id: &str) -> Option<String> {
    id.strip_prefix("mcp:").filter(|name| !name.is_empty()).map(str::to_owned)
}

/// The kind and key of a plugin's or marketplace's id; the rest are Node's.
fn store_id(id: &str) -> Result<(ExtensionKind, &str), Answer> {
    match id.split_once(':') {
        Some(("plugin", key)) if !key.is_empty() => Ok((ExtensionKind::Plugin, key)),
        Some(("marketplace", key)) if !key.is_empty() => Ok((ExtensionKind::Marketplace, key)),
        _ => Err(Answer::Decline),
    }
}

/// `true`/`false`, or null for a setting that follows the wider scope.
fn from_setting(value: i32) -> Value {
    if value == ExtensionSetting::Unspecified as i32 {
        return Value::Null;
    }
    (value == ExtensionSetting::On as i32).into()
}

async fn update_extension(
    node: Upstream,
    mcp: McpServers,
    settings: bool,
    providers: Option<AgentCatalog>,
    skills: Skills,
    req: UpdateExtensionRequest,
) -> Result<UpdateExtensionResponse, Answer> {
    if skills::is_update(&req) {
        return skills.update(req).await;
    }
    let named = req.extension.as_ref();
    let kind = named.map_or(0, |extension| extension.kind);
    let has_id = named.is_some_and(|extension| !extension.id.is_empty());
    let mcp_server = named.and_then(|extension| mcp_name(&extension.id));
    if mcp_server.is_some() || (!has_id && kind == ExtensionKind::McpServer as i32) {
        return mcp.update(Context::ask(&node, "").await?.home()?, req, mcp_server).await;
    }
    let id = named.map_or("", |extension| &extension.id);
    built_in_prompts::refuse_change(id)?;
    if agent_providers::name(id).is_some() {
        let catalog = providers.ok_or(Answer::Decline)?;
        let extension = agent_providers::update(node, catalog, req).await?;
        return Ok(UpdateExtensionResponse { extension: Some(extension) });
    }
    let own_kinds = [ExtensionKind::Unspecified, ExtensionKind::Plugin, ExtensionKind::Marketplace];
    if !has_id && !own_kinds.iter().any(|own| *own as i32 == kind) {
        // The LLM tool lists are in the settings files.
        return if settings { update_llm_tools(node, req).await } else { Err(Answer::Decline) };
    }
    // On its own task: a client that goes away must not leave half of the
    // named settings changed.
    let updated = tokio::spawn(async move { update_plugins(node, req).await });
    updated.await.map_err(|error| failed("the plugin operation", error))?
}

/// A plugin's or marketplace's settings, or without an id the store's own.
async fn update_plugins(
    node: Upstream,
    req: UpdateExtensionRequest,
) -> Result<UpdateExtensionResponse, Answer> {
    let paths = req.update_mask.unwrap_or_default().paths;
    let extension = req.extension.unwrap_or_default();
    if extension.id.is_empty() {
        let plugins = Context::ask(&node, "").await?.plugins()?;
        if paths.is_empty() {
            return Err(invalid("update_mask is required"));
        }
        let auto_update = from_setting(extension.auto_update);
        if paths != ["auto_update"] || auto_update.is_null() {
            return Err(invalid("without an id only auto_update (ON or OFF) can be set"));
        }
        plugins.run("setAutoUpdate", json!({ "autoUpdate": auto_update })).await?;
        return Ok(UpdateExtensionResponse::default());
    }
    let (kind, key) = store_id(&extension.id)?;
    if is_sandbox(&req.project_id) {
        return Err(Answer::Decline);
    }
    let plugins = Context::ask(&node, "").await?.plugins()?;
    if paths.is_empty() {
        return Err(invalid("update_mask is required"));
    }
    let mut changes = Vec::new();
    for path in &paths {
        let (scope, value, at) = match path.as_str() {
            "auto_update" if kind == ExtensionKind::Marketplace => continue,
            "auto_update" => return Err(invalid("auto_update is for marketplaces")),
            "global_setting" => ("global", extension.global_setting, None),
            "project_setting" => ("project", extension.project_setting, Some(&req.project_id)),
            "chat_setting" => ("chat", extension.chat_setting, Some(&req.chat_id)),
            _ => return Err(invalid(&format!("cannot update {path}"))),
        };
        if kind != ExtensionKind::Plugin {
            return Err(invalid(&format!("{path} is for plugins")));
        }
        if at.is_some_and(|at| at.is_empty()) {
            return Err(invalid(&format!("{scope}_id is required for {path}")));
        }
        let enabled = from_setting(value);
        changes.push(json!({ "id": key, "scope": scope, "enabled": enabled, "key": at }));
    }
    let extension = if kind == ExtensionKind::Marketplace {
        let auto_update = from_setting(extension.auto_update);
        let args = json!({ "name": key, "autoUpdate": auto_update });
        plugins.run("setMarketplaceAutoUpdate", args).await?;
        plugins.marketplace(key)?
    } else {
        for change in changes {
            plugins.run("setEnabled", change).await?;
        }
        plugins.plugin(key, &req.project_id, &req.chat_id)?
    };
    Ok(UpdateExtensionResponse { extension: Some(extension) })
}

async fn update_llm_tools(
    node: Upstream,
    req: UpdateExtensionRequest,
) -> Result<UpdateExtensionResponse, Answer> {
    const DISABLED: &str = "llm_tool_policy.disabled";
    const APPROVAL: &str = "llm_tool_policy.approval_required";

    let paths = req.update_mask.unwrap_or_default().paths;
    let extension = req.extension.unwrap_or_default();
    if extension.kind != ExtensionKind::LlmTool as i32 {
        return Err(Answer::Decline);
    }
    if paths.is_empty() {
        return Err(invalid(&format!("update_mask must name {DISABLED} and/or {APPROVAL}")));
    }
    if let Some(path) = paths.iter().find(|path| *path != DISABLED && *path != APPROVAL) {
        return Err(invalid(&format!("cannot update {path} of LLM tools")));
    }
    let context = Context::ask(&node, &req.repo_id).await?;
    context.require_repo(&req.repo_id)?;
    let lists = extension.llm_tool_policy.unwrap_or_default();
    let has = |path: &str| paths.iter().any(|named| named == path);
    let disabled = has(DISABLED).then_some(lists.disabled);
    let approval = has(APPROVAL).then_some(lists.approval_required);
    let file = context.preferences_file(&req.repo_id);
    // On its own task: a client that goes away must not leave a saved change
    // unreported.
    let saved = tokio::spawn(async move {
        let saved = update_repo_preferences(&file, &ToolPolicy::current(), |preferences| {
            if let Some(names) = &disabled {
                preferences.set("disabledLlmTools", strings(names.iter()));
            }
            if let Some(names) = &approval {
                let defaults = &ToolPolicy::current().default_approval_required_llm_tools;
                let marked = names.iter().filter(|name| !defaults.contains(name));
                let opted_out = defaults.iter().filter(|name| !names.contains(name));
                preferences.set("approvalRequiredLlmTools", strings(marked));
                preferences.set("approvalOptOutLlmTools", strings(opted_out));
            }
        });
        if saved.is_ok() {
            let event = json!({ "workspaceId": req.repo_id });
            rpc::send_event(&node, "repo-preferences-changed", &event).await;
        }
        saved
    });
    match saved.await {
        Ok(Ok(())) => Ok(UpdateExtensionResponse::default()),
        _ => Err(ConnectError::new(Code::Internal, "internal error").into()),
    }
}

/// Node sees a sandbox checkout's own plugins, not this server's.
fn is_sandbox(project_id: &str) -> bool {
    project_id.starts_with("sandbox-")
}

// ── LLM tools ───────────────────────────────────────────────────────────────

fn strings<'a>(names: impl Iterator<Item = &'a String>) -> Val {
    Val::Arr(names.map(|name| Val::Str(name.clone())).collect())
}

/// The repo's effective lists: the tools that are off, and those that ask.
fn tool_policy(context: &Context, repo_id: &str) -> LlmToolPolicy {
    let policy = ToolPolicy::current();
    let preferences = read_repo_preferences(&context.preferences_file(repo_id), &policy);
    let names = |key: &str| match preferences.get(key) {
        Some(Val::Arr(names)) => {
            Some(names.iter().filter_map(Val::as_str).map(str::to_owned).collect::<Vec<_>>())
        }
        _ => None,
    };
    let opted_out = names("approvalOptOutLlmTools").unwrap_or_default();
    let mut approval_required = Vec::new();
    let defaults = policy.default_approval_required_llm_tools.into_iter();
    let marked = names("approvalRequiredLlmTools").unwrap_or_default().into_iter();
    for name in marked.chain(defaults.filter(|name| !opted_out.contains(name))) {
        if !approval_required.contains(&name) {
            approval_required.push(name);
        }
    }
    LlmToolPolicy {
        disabled: names("disabledLlmTools").unwrap_or_else(llm_tool_registry::default_disabled),
        approval_required,
    }
}

fn tool_extension(tool: &Json, policy: &LlmToolPolicy) -> Extension {
    let name = string(tool, "name");
    let param = |param: &Json| LlmToolParam {
        name: string(param, "name"),
        r#type: string(param, "type"),
        required: flag(param, "required"),
    };
    Extension {
        id: format!("tool:{name}"),
        kind: ExtensionKind::LlmTool as i32,
        description: string(tool, "description"),
        installed: true,
        supported: true,
        enabled: !policy.disabled.contains(&name),
        llm_tool: Some(LlmTool {
            label: string(tool, "label"),
            enabled_by_default: flag(tool, "enabledByDefault"),
            params: items(tool, "params").iter().map(param).collect(),
            params_known: tool.get("params").is_some(),
            approval_gateable: flag(tool, "approvalGateable"),
            approval_required: policy.approval_required.contains(&name),
        }),
        name,
        ..Default::default()
    }
}

// ── Plugins and marketplaces ────────────────────────────────────────────────

fn named<'a>(list: &'a [Json], name: &str) -> Option<&'a Json> {
    list.iter().find(|item| item.get("name").and_then(Json::as_str) == Some(name))
}

fn names(value: &Json, key: &str) -> Vec<String> {
    items(value, key).iter().filter_map(Json::as_str).map(str::to_owned).collect()
}

/// The first of `values` that has `key`, or nothing.
fn first(key: &str, values: &[Option<&Json>]) -> String {
    let found = values.iter().flatten().find_map(|value| value.get(key).and_then(Json::as_str));
    found.unwrap_or_default().to_owned()
}

fn short(sha: &str, length: usize) -> &str {
    sha.get(..length).unwrap_or(sha)
}

pub(super) fn setting(value: Option<bool>) -> i32 {
    match value {
        None => ExtensionSetting::Unspecified as i32,
        Some(true) => ExtensionSetting::On as i32,
        Some(false) => ExtensionSetting::Off as i32,
    }
}

/// `owner/repo` with `suffix` after it.
fn github(source: &Json, separator: char, suffix: &str) -> String {
    let repo = format!("{}/{}", text(source, "owner"), text(source, "repo"));
    if suffix.is_empty() {
        repo
    } else {
        format!("{repo}{separator}{suffix}")
    }
}

/// What a plugin folder's manifest says it brings.
fn with_components(mut extension: Extension, manifest: &Json) -> Extension {
    let components = manifest.get("components").unwrap_or(&Json::Null);
    extension.providers = names(manifest, "providers");
    extension.skills = names(components, "skills");
    extension.commands = names(components, "commands");
    extension.agents = names(components, "agents");
    extension.mcp_servers = names(components, "mcpServers");
    extension.hooks = flag(components, "hooks");
    extension.lsp_servers = flag(components, "lspServers");
    extension.programs = flag(components, "bin");
    extension
}

/// The plugin store as one project and chat see it.
struct Scope<'a> {
    state: &'a Json,
    project_id: &'a str,
    chat_id: &'a str,
}

impl Scope<'_> {
    /// A plugin's `enabled` and its settings: chat beats project beats global;
    /// on by default.
    fn with_settings(&self, mut extension: Extension, id: &str) -> Extension {
        let on = |settings: Option<&Json>| match settings?.get(id) {
            Some(Json::Bool(on)) => Some(*on),
            _ => None,
        };
        let enablement = self.state.get("enablement").unwrap_or(&Json::Null);
        let at = |scope: &str, key: &str| {
            on(enablement.get(scope).filter(|_| !key.is_empty()).and_then(|all| all.get(key)))
        };
        let global = on(enablement.get("global"));
        let project = at("projects", self.project_id);
        let chat = at("chats", self.chat_id);
        extension.enabled = chat.or(project).or(global).unwrap_or(true);
        extension.global_setting = setting(global);
        extension.project_setting = setting(project);
        extension.chat_setting = setting(chat);
        extension
    }

    fn global_skills(&self) -> Extension {
        let extension = Extension {
            id: format!("plugin:{GLOBAL_SKILLS_PLUGIN_ID}"),
            kind: ExtensionKind::Plugin as i32,
            name: "Global".to_owned(),
            marketplace: "CoC".to_owned(),
            description: "Global and bundled skills".to_owned(),
            installed: true,
            supported: true,
            providers: ["claude", "copilot", "codex"].map(str::to_owned).to_vec(),
            ..Default::default()
        };
        self.with_settings(extension, GLOBAL_SKILLS_PLUGIN_ID)
    }

    /// An installed plugin.
    fn plugin(&self, plugin: &Json) -> Extension {
        let (id, name) = (text(plugin, "id"), text(plugin, "name"));
        let market = named(items(self.state, "marketplaces"), text(plugin, "marketplace"));
        let entry = market.and_then(|market| named(items(market, "catalog"), name));
        let manifest = plugin.get("manifest").unwrap_or(&Json::Null);
        let described = [Some(manifest), entry];
        let source = plugin.get("source").unwrap_or(&Json::Null);
        let update = plugin.get("update");
        let homepage = first("homepage", &described);
        let version = first("version", &[Some(plugin), Some(manifest)]);
        let has_version = [plugin, manifest].iter().any(|v| v.get("version").is_some());
        let extension = Extension {
            id: format!("plugin:{id}"),
            kind: ExtensionKind::Plugin as i32,
            name: name.to_owned(),
            marketplace: string(plugin, "marketplace"),
            description: first("description", &described),
            category: first("category", &[entry]),
            display_name: first("displayName", &described),
            author: first("author", &described),
            homepage: if described.iter().flatten().any(|v| v.get("homepage").is_some()) {
                homepage
            } else {
                plugin_source_url(source, market).unwrap_or_default()
            },
            version: if has_version { version } else { short(text(source, "sha"), 7).to_owned() },
            source: match text(source, "kind") {
                "github" => github(source, '/', text(source, "path")),
                "local" => string(source, "path"),
                _ => string(plugin, "marketplace"),
            },
            installed: true,
            supported: true,
            updated_at: time(text(plugin, "updatedAt")),
            update_version: update.map_or_else(String::new, |update| {
                let named = update.get("version").and_then(Json::as_str);
                let sha = update.get("sha").and_then(Json::as_str).map(|sha| short(sha, 7));
                named.or(sha).unwrap_or("new").to_owned()
            }),
            update_needs_confirm: update.is_some_and(|update| flag(update, "needsConfirm")),
            ..Default::default()
        };
        self.with_settings(with_components(extension, manifest), id)
    }
}

/// A catalog plugin that is not installed.
/// A catalog plugin that is not installed, with what its `manifest` adds.
fn catalog_extension(entry: &Json, market: Option<&Json>, manifest: Option<&Json>) -> Extension {
    let described = [Some(entry), manifest];
    let extension = Extension {
        id: format!("plugin:{}", text(entry, "id")),
        kind: ExtensionKind::Plugin as i32,
        name: string(entry, "name"),
        marketplace: string(entry, "marketplace"),
        description: first("description", &described),
        version: first("version", &[manifest, Some(entry)]),
        category: string(entry, "category"),
        display_name: first("displayName", &described),
        author: first("author", &described),
        homepage: if described.iter().flatten().any(|v| v.get("homepage").is_some()) {
            first("homepage", &described)
        } else {
            let source = entry.get("source").unwrap_or(&Json::Null);
            plugin_source_url(source, market).unwrap_or_default()
        },
        source: string(entry, "marketplace"),
        supported: flag(entry, "supported"),
        ..Default::default()
    };
    match manifest {
        Some(manifest) => with_components(extension, manifest),
        None => extension,
    }
}

fn marketplace_extension(market: &Json) -> Extension {
    let name = text(market, "name");
    let source = market.get("source").unwrap_or(&Json::Null);
    Extension {
        id: format!("marketplace:{name}"),
        kind: ExtensionKind::Marketplace as i32,
        name: name.to_owned(),
        description: string(market, "description"),
        source: match text(source, "kind") {
            "github" => github(source, '#', text(source, "ref")),
            _ => string(source, "path"),
        },
        installed: true,
        supported: true,
        updated_at: time(text(market, "fetchedAt")),
        version: short(text(market, "sha"), 12).to_owned(),
        auto_update: setting(match market.get("autoUpdate") {
            Some(Json::Bool(on)) => Some(*on),
            _ => None,
        }),
        plugin_count: items(market, "catalog").len() as i32,
        fetched_with: string(market, "fetchedWith"),
        ..Default::default()
    }
}
