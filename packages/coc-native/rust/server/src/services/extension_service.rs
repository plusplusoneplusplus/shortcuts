//! `coc.v1.ExtensionService` answered by this front: a repo's LLM tool
//! settings (list, get, and update while this front owns the settings files),
//! plugins and marketplaces (list, details, install, update and delete), the
//! list of canvas extensions, the built-in prompts (`built_in_prompts`), a
//! repo's language servers (`language_servers`), skills with the folders they
//! are read from (`skills`), a repo's MCP servers (`mcp_servers`) while
//! this front owns the chat database, the sign-ins to them (`mcp_auth`) while
//! it keeps those, and the agent providers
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
//! A sandbox of another server has the plugins it came with, not this
//! server's (`forwarded`).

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
use coc_native_core::plugins::spec::{plugin_source_url, GLOBAL_SKILLS_PLUGIN_ID};
use coc_native_core::plugins::state::browse;
use coc_native_core::plugins::PluginErrorKind;
use coc_native_core::preferences::{
    read_repo_preferences, update_repo_preferences, ToolPolicy, Val,
};
use coc_native_core::schedules::js_trim;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::git_service::{flag, invalid, items, string, text, time};
use super::mcp_servers::McpServers;
use super::plugin_store::Plugins;
use super::skills::{self, Skills};
use super::{agent_providers, built_in_prompts, failed, language_servers, mcp_auth, node_query_failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::agent_catalog::AgentCatalog;
use crate::one_shot::OneShots;
use crate::own_chat_histories::json_of;
use crate::rpc::{self, Upstream};
use crate::sandbox_plugins::SandboxPlugins;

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
    let (providers, installs) = (catalog.clone(), agent_providers::Installs::default());
    registry.register_unary("coc.v1.ExtensionService/InstallExtension", move |req: InstallExtensionRequest| {
        let (node, mcp, of) = (install_node.clone(), install_mcp.clone(), of.clone());
        let (providers, installs) = (providers.clone(), installs.clone());
        async move {
            if req.kind != ExtensionKind::Provider as i32 {
                return install_extension(node, mcp, of, req).await;
            }
            let catalog = providers.ok_or(Answer::Decline)?;
            let id = js_trim(&req.source);
            let extension = agent_providers::install(node, catalog, installs, id).await?;
            Ok(InstallExtensionResponse { extension: Some(extension), ..Default::default() })
        }
    });
    if let Some(catalog) = catalog.clone() {
        let (node, models) = (node.clone(), OneShots::default());
        registry.register_unary("coc.v1.ExtensionService/QueryModel", move |req| {
            agent_providers::query_model(node.clone(), catalog.clone(), models.clone(), req)
        });
    }
    if let (Some(sign_ins), Some(chats)) = (&stores.mcp_sign_ins, &stores.chats) {
        mcp_auth::register(registry, sign_ins, &mcp, chats, node);
    }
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

    /// The plugins and Global skills that a sandbox of another server came
    /// with; `None` for any other project.
    async fn forwarded(&self, project_id: &str) -> Result<Option<Json>, Answer> {
        const READ: &str = "reading the sandbox's plugins";
        let found = SandboxPlugins::new(&self.data_dir).prepared(project_id).await;
        let found = found.map_err(|error| failed(READ, error))?;
        found.map(|found| json_of(&found).ok_or_else(|| failed(READ, "no JSON"))).transpose()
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

impl Plugins {
    /// Run a store operation. It ends even if the client goes away.
    async fn run(&self, op: &'static str, args: Value) -> Result<Json, Answer> {
        let plugins = self.clone();
        let runtime = tokio::runtime::Handle::current();
        let done = tokio::task::spawn_blocking(move || {
            plugins.run_here(&runtime, op, &args)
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
    fn plugin(&self, id: &str) -> Result<Extension, Answer> {
        let state = self.state();
        Scope { state: &state, forwarded: None, project_id: "", chat_id: "" }.find(id)
    }

    fn marketplace(&self, name: &str) -> Result<Extension, Answer> {
        named(items(&self.state(), "marketplaces"), name)
            .map(marketplace_extension)
            .ok_or_else(|| not_found(format!("marketplace {name} not found")))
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
        let policy = tool_policy(&context.preferences_file(&req.repo_id));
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
    for (kind, name) in [
        (ExtensionKind::McpServer, "MCP servers"),
        (ExtensionKind::Prompt, "prompts"),
        (ExtensionKind::LlmTool, "LLM tools"),
        (ExtensionKind::CanvasExtension, "canvas extensions"),
    ] {
        if req.kinds.contains(&(kind as i32)) {
            return Err(invalid(&format!("list {name} on their own")));
        }
    }
    let of_store = req.kinds.is_empty() || !req.kinds.iter().all(|kind| skills::is_kind(*kind));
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
        let forwarded = context.forwarded(&req.project_id).await?;
        let scope = Scope {
            state: &state,
            forwarded: forwarded.as_ref(),
            project_id: &req.project_id,
            chat_id: &req.chat_id,
        };
        extensions.push(scope.global_skills());
        extensions.extend(scope.plugins());
        if req.available && forwarded.is_none() {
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
    let (kind, key) = req.id.split_once(':').filter(|(_, key)| !key.is_empty()).unwrap_or_default();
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
            tool_extension(tool, &tool_policy(&context.preferences_file(&req.repo_id)))
        }
        "provider" => {
            agent_providers::get(&node, &catalog.ok_or(Answer::Decline)?, key).await?
        }
        "prompt" => built_in_prompts::get(key).ok_or_else(|| not_found(format!("prompt '{key}' not found")))?,
        "marketplace" => {
            Context::ask(&node, "").await?.plugins()?.marketplace(key)?
        }
        "plugin" => {
            let context = Context::ask(&node, "").await?;
            let plugins = context.plugins()?;
            let forwarded = context.forwarded(&req.project_id).await?;
            get_plugin(&plugins, forwarded.as_ref(), key, &req.project_id, &req.chat_id).await?
        }
        _ => return Err(not_an_id(&req.id)),
    };
    Ok(GetExtensionResponse { extension: Some(extension), ..Default::default() })
}

async fn get_plugin(
    plugins: &Plugins,
    forwarded: Option<&Json>,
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
    Scope { state: &state, forwarded, project_id, chat_id }.find(id)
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
    if req.kind == ExtensionKind::LlmTool as i32 {
        return Err(invalid("built-in LLM tools are not installed"));
    }
    let plugins = Context::ask(&node, "").await?.plugins()?;
    let source = js_trim(&req.source);
    if source.is_empty() {
        return Err(invalid("source is required"));
    }
    let plugin = req.kind == ExtensionKind::Plugin as i32;
    if !plugin && req.kind != ExtensionKind::Marketplace as i32 {
        return Err(invalid("kind is required"));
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
        plugins.plugin(&id)?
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
    if is_llm_tool(&req.id) {
        return Err(invalid("built-in LLM tools cannot be deleted; turn them off instead"));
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

fn not_an_id(id: &str) -> Answer {
    invalid(&format!("not an extension id: {id}"))
}

fn is_llm_tool(id: &str) -> bool {
    id.strip_prefix("tool:").is_some_and(|name| !name.is_empty())
}

/// The kind and key of a plugin's or marketplace's id.
fn store_id(id: &str) -> Result<(ExtensionKind, &str), Answer> {
    match id.split_once(':') {
        Some(("plugin", key)) if !key.is_empty() => Ok((ExtensionKind::Plugin, key)),
        Some(("marketplace", key)) if !key.is_empty() => Ok((ExtensionKind::Marketplace, key)),
        _ => Err(not_an_id(id)),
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
    if is_llm_tool(id) || (!has_id && kind == ExtensionKind::LlmTool as i32) {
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
    let context = Context::ask(&node, "").await?;
    let plugins = context.plugins()?;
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
        let forwarded = context.forwarded(&req.project_id).await?;
        if let Some(forwarded) = &forwarded {
            let turns_on = changes.iter().any(|change| change["enabled"] == true);
            may_change(forwarded, key, &paths, turns_on)?;
        }
        for mut change in changes {
            change["allowUninstalled"] = forwarded.is_some().into();
            plugins.run("setEnabled", change).await?;
        }
        Scope {
            state: &plugins.state(),
            forwarded: forwarded.as_ref(),
            project_id: &req.project_id,
            chat_id: &req.chat_id,
        }
        .find(key)?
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
    if !extension.id.is_empty() {
        return Err(invalid("LLM tools change as lists: send an empty id with kind LLM_TOOL"));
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

/// Refuses what a sandbox of another server can't change of the plugins it came
/// with.
fn may_change(
    forwarded: &Json,
    id: &str,
    paths: &[String],
    turns_on: bool,
) -> Result<(), Answer> {
    let refuse = |message: &str| Err(ConnectError::new(Code::FailedPrecondition, message).into());
    if paths.iter().any(|path| path == "global_setting") {
        return refuse("A remote sandbox cannot change the origin global setting");
    }
    if id != GLOBAL_SKILLS_PLUGIN_ID {
        let known = items(forwarded, "plugins").iter().any(|plugin| text(plugin, "id") == id);
        return known.then_some(()).ok_or_else(|| not_found(format!("plugin {id} not found")));
    }
    if turns_on && !flag(forwarded, "globalEnabled") {
        return refuse("Global skills were disabled by the origin");
    }
    Ok(())
}

// ── LLM tools ───────────────────────────────────────────────────────────────

fn strings<'a>(names: impl Iterator<Item = &'a String>) -> Val {
    Val::Arr(names.map(|name| Val::Str(name.clone())).collect())
}

/// The tools that are off in the repo `repo_id`.
pub(crate) fn disabled_tools(data_dir: &str, repo_id: &str) -> Vec<String> {
    tool_policy(&repo_data_path(data_dir, repo_id, "preferences.json")).disabled
}

/// The effective lists of the repo with this `preferences.json`: the tools that
/// are off, and those that ask.
pub(crate) fn tool_policy(preferences_file: &str) -> LlmToolPolicy {
    let policy = ToolPolicy::current();
    let preferences = read_repo_preferences(preferences_file, &policy);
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
    /// What the project has in place of this server's plugins
    /// ([`Context::forwarded`]).
    forwarded: Option<&'a Json>,
    project_id: &'a str,
    chat_id: &'a str,
}

impl Scope<'_> {
    fn plugins(&self) -> Vec<Extension> {
        match self.forwarded {
            Some(found) => items(found, "plugins").iter().map(|p| self.forwarded_plugin(p)).collect(),
            None => items(self.state, "plugins").iter().map(|p| self.plugin(p)).collect(),
        }
    }

    fn find(&self, id: &str) -> Result<Extension, Answer> {
        if id == GLOBAL_SKILLS_PLUGIN_ID {
            return Ok(self.global_skills());
        }
        let plugin = items(self.forwarded.unwrap_or(self.state), "plugins")
            .iter()
            .find(|plugin| text(plugin, "id") == id)
            .ok_or_else(|| not_found(format!("plugin {id} not found")))?;
        Ok(match self.forwarded {
            Some(_) => self.forwarded_plugin(plugin),
            None => self.plugin(plugin),
        })
    }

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
        let global = match self.forwarded {
            None => on(enablement.get("global")),
            Some(found) if id == GLOBAL_SKILLS_PLUGIN_ID => Some(flag(found, "globalEnabled")),
            Some(_) => Some(true),
        };
        // What the other server turned off stays off.
        let off = self.forwarded.is_some() && global == Some(false);
        let project = at("projects", self.project_id);
        let chat = at("chats", self.chat_id);
        extension.enabled = !off && chat.or(project).or(global).unwrap_or(true);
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

    /// A plugin that the project came with.
    fn forwarded_plugin(&self, plugin: &Json) -> Extension {
        let id = text(plugin, "id");
        let mut parts = id.split('@');
        let mut part = || parts.next().unwrap_or_default().to_owned();
        let manifest = plugin.get("manifest").unwrap_or(&Json::Null);
        let extension = Extension {
            id: format!("plugin:{id}"),
            kind: ExtensionKind::Plugin as i32,
            name: part(),
            marketplace: part(),
            description: string(manifest, "description"),
            version: string(manifest, "version"),
            installed: true,
            supported: true,
            ..Default::default()
        };
        self.with_settings(with_components(extension, manifest), id)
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
