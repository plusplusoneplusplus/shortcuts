//! `coc.v1.ExtensionService` answered by this front: a repo's LLM tool
//! settings (list, get, and update while this front owns the settings files),
//! and the list and details of installed plugins and marketplaces.
//!
//! The rules are `coc_native_core`'s, which the Node server runs through the
//! addon; the messages are mapped like coc's `server/rpc/extension-service.ts`
//! and `llm-tool-extensions.ts`. Node says on every call which data directory
//! and which live settings apply ([`Context`]).
//!
//! Left to Node: the other kinds, every download (update checks, and a catalog
//! plugin's preview), changes to plugins, whose store Node writes, and
//! sandbox checkouts, which bring their own plugins.

use coc_api::v1::{
    Extension, ExtensionKind, ExtensionSetting, GetExtensionRequest, GetExtensionResponse,
    ListExtensionsRequest, ListExtensionsResponse, LlmTool, LlmToolParam, LlmToolPolicy,
    UpdateExtensionRequest, UpdateExtensionResponse,
};
use coc_native_core::forge_skills::node_path;
use coc_native_core::llm_tool_registry::{self, RegistryFlags};
use coc_native_core::plugins::spec::{plugin_source_url, GLOBAL_SKILLS_PLUGIN_ID};
use coc_native_core::plugins::state::{browse, read_state};
use coc_native_core::preferences::{
    read_repo_preferences, update_repo_preferences, ToolPolicy, Val,
};
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

use super::git_service::{flag, invalid, items, string, text, time};
use super::{failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::rpc::{self, RpcError, Upstream};

pub const SERVICE: &str = "ExtensionService";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let (stores, node) = (&context.stores, &context.node);
    let list_node = node.clone();
    registry.register_unary("coc.v1.ExtensionService/ListExtensions", move |req| {
        list_extensions(list_node.clone(), req)
    });
    let get_node = node.clone();
    registry.register_unary("coc.v1.ExtensionService/GetExtension", move |req| {
        get_extension(get_node.clone(), req)
    });
    if stores.settings {
        let node = node.clone();
        registry.register_unary("coc.v1.ExtensionService/UpdateExtension", move |req| {
            update_extension(node.clone(), req)
        });
    }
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
                None => Err(Answer::Decline),
            },
            Err(RpcError::Transport(_)) => {
                Err(ConnectError::new(Code::Unavailable, "the CoC server is not reachable").into())
            }
            Err(_) => Err(Answer::Decline),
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

    /// The plugin store's state, unless plugins are turned off.
    fn plugins(&self) -> Result<Json, Answer> {
        if !self.on("pluginsEnabled") {
            let message = "plugins are turned off (plugins.enabled)";
            return Err(ConnectError::new(Code::FailedPrecondition, message).into());
        }
        Ok(read_state(&node_path::join(&[&self.data_dir, "plugins"])))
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

fn not_found(message: String) -> Answer {
    ConnectError::new(Code::NotFound, message).into()
}

// ── Methods ─────────────────────────────────────────────────────────────────

async fn list_extensions(
    node: Upstream,
    req: ListExtensionsRequest,
) -> Result<ListExtensionsResponse, Answer> {
    let kind = |kind: ExtensionKind| req.kinds.contains(&(kind as i32));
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
    let store_kinds = [ExtensionKind::Plugin as i32, ExtensionKind::Marketplace as i32];
    if req.kinds.iter().any(|kind| !store_kinds.contains(kind))
        || req.check_updates
        || is_sandbox(&req.project_id)
        || (req.skill_conflicts && !req.repo_id.is_empty())
    {
        return Err(Answer::Decline);
    }
    let context = Context::ask(&node, &req.repo_id).await?;
    let state = context.plugins()?;
    let markets = items(&state, "marketplaces");
    let mut extensions = Vec::new();
    if req.kinds.is_empty() || kind(ExtensionKind::Plugin) {
        let scope = Scope { state: &state, project_id: &req.project_id, chat_id: &req.chat_id };
        extensions.push(scope.global_skills());
        extensions.extend(items(&state, "plugins").iter().map(|plugin| scope.plugin(plugin)));
        if req.available {
            let catalog =
                browse(&state, None).map_err(|error| failed("reading the plugin catalog", format!("{error:?}")))?;
            let offered = catalog.as_array().unwrap_or_default().iter();
            extensions.extend(
                offered.filter(|entry| !flag(entry, "installed")).map(|entry| {
                    catalog_extension(entry, named(markets, text(entry, "marketplace")))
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

async fn get_extension(
    node: Upstream,
    req: GetExtensionRequest,
) -> Result<GetExtensionResponse, Answer> {
    let Some((kind, key)) = req.id.split_once(':').filter(|(_, key)| !key.is_empty()) else {
        return Err(Answer::Decline);
    };
    let extension = match kind {
        "tool" => {
            let context = Context::ask(&node, &req.repo_id).await?;
            context.require_repo(&req.repo_id)?;
            let tools = context.tools();
            let tool = named(&tools, key)
                .ok_or_else(|| not_found(format!("LLM tool '{key}' not found")))?;
            tool_extension(tool, &tool_policy(&context, &req.repo_id))
        }
        "marketplace" => {
            let state = Context::ask(&node, "").await?.plugins()?;
            let market = named(items(&state, "marketplaces"), key)
                .ok_or_else(|| not_found(format!("marketplace {key} not found")))?;
            marketplace_extension(market)
        }
        "plugin" if !is_sandbox(&req.project_id) => {
            let state = Context::ask(&node, "").await?.plugins()?;
            get_plugin(&state, key, &req.project_id, &req.chat_id)?
        }
        _ => return Err(Answer::Decline),
    };
    Ok(GetExtensionResponse { extension: Some(extension), ..Default::default() })
}

fn get_plugin(
    state: &Json,
    id: &str,
    project_id: &str,
    chat_id: &str,
) -> Result<Extension, Answer> {
    if project_id.is_empty() && chat_id.is_empty() {
        let catalog = browse(state, None).map_err(|error| failed("reading the plugin catalog", format!("{error:?}")))?;
        let mut offered = catalog.as_array().unwrap_or_default().iter();
        if let Some(entry) = offered.find(|e| text(e, "id") == id && !flag(e, "installed")) {
            // What installing it adds is read from its repo.
            if flag(entry, "supported") {
                return Err(Answer::Decline);
            }
            let markets = items(state, "marketplaces");
            return Ok(catalog_extension(entry, named(markets, text(entry, "marketplace"))));
        }
    }
    let scope = Scope { state, project_id, chat_id };
    if id == GLOBAL_SKILLS_PLUGIN_ID {
        return Ok(scope.global_skills());
    }
    let plugin = items(state, "plugins").iter().find(|plugin| text(plugin, "id") == id);
    plugin
        .map(|plugin| scope.plugin(plugin))
        .ok_or_else(|| not_found(format!("plugin {id} not found")))
}

/// The LLM tool lists; every other extension's change is Node's.
async fn update_extension(
    node: Upstream,
    req: UpdateExtensionRequest,
) -> Result<UpdateExtensionResponse, Answer> {
    const DISABLED: &str = "llm_tool_policy.disabled";
    const APPROVAL: &str = "llm_tool_policy.approval_required";

    let paths = req.update_mask.unwrap_or_default().paths;
    let extension = req.extension.unwrap_or_default();
    if !extension.id.is_empty()
        || extension.kind != ExtensionKind::LlmTool as i32
        || paths == ["auto_detect"]
    {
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

fn setting(value: Option<bool>) -> i32 {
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
fn catalog_extension(entry: &Json, market: Option<&Json>) -> Extension {
    Extension {
        id: format!("plugin:{}", text(entry, "id")),
        kind: ExtensionKind::Plugin as i32,
        name: string(entry, "name"),
        marketplace: string(entry, "marketplace"),
        description: string(entry, "description"),
        version: string(entry, "version"),
        category: string(entry, "category"),
        display_name: string(entry, "displayName"),
        author: string(entry, "author"),
        homepage: match entry.get("homepage").and_then(Json::as_str) {
            Some(homepage) => homepage.to_owned(),
            None => {
                let source = entry.get("source").unwrap_or(&Json::Null);
                plugin_source_url(source, market).unwrap_or_default()
            }
        },
        source: string(entry, "marketplace"),
        supported: flag(entry, "supported"),
        ..Default::default()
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
