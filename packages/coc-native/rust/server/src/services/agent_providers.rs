//! `ExtensionService`'s agent providers (kind PROVIDER, ids `provider:<id>`):
//! their state, models, plan usage and model settings, which are `models` in `config.yaml`.
//!
//! Node says which providers are turned on and whether their tools are there
//! ([`Provider`]), and lists Freehand's models and asks them. An install runs
//! here; Node hears how it goes, since it finds and offers the tools.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use coc_api::v1::{
    AgentProvider, Effort, EffortTier, Extension, ExtensionKind, ListExtensionsRequest,
    ListExtensionsResponse, Model, ProviderQuota, QueryModelRequest, QueryModelResponse,
    QuotaSnapshot, UpdateExtensionRequest,
};
use coc_native_core::agent_rules::models::{effort_tiers, merge_effort_tiers};
use coc_native_core::config_file;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::provider_rules;
use coc_native_core::ralph::json::Js;
use coc_native_core::repos::pr_review_state::date_parse;
use coc_native_core::settings_files;
use coc_native_core::shared_models::{get_supported_reasoning_efforts, ReasoningModelMetadata};
use serde::Deserialize;
use serde_json::{json, Value};

use super::git_service::invalid;
use super::pull_request_cache::now_ms;
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::agent_catalog::{self, AgentCatalog, Asked, Launch, Models};
use crate::live_config;
use crate::npm_registry::{self, Platform, Registry};
use crate::one_shot::{OneShots, Question};
use crate::rpc::{self, Upstream};

const PREFIX: &str = "provider:";
/// How old the usage a chat app shows may be.
const QUOTA_AGE_MS: f64 = 5.0 * 60.0 * 1000.0;
const ENABLED_MODELS: &str = "agent_provider.enabled_models";
const MODEL_EFFORTS: &str = "agent_provider.model_efforts";
const EFFORT_TIERS: &str = "agent_provider.effort_tiers";

/// Node's `agent-providers` answer (coc's `server/agent-providers/front-agent-providers.ts`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context {
    config_path: String,
    default_provider: String,
    providers: Vec<Provider>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Provider {
    id: String,
    label: String,
    enabled: bool,
    available: bool,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    locked: bool,
    #[serde(default)]
    install_status: String,
    #[serde(default)]
    install_error: String,
    #[serde(default)]
    tool_version: String,
    #[serde(default)]
    sdk_available: bool,
    #[serde(default)]
    sdk_error: String,
    #[serde(default)]
    launch: Launch,
}

impl Provider {
    /// Without its models. `enabled` is whether it is turned on.
    fn extension(&self) -> Extension {
        let provider = AgentProvider {
            available: self.available,
            unavailable_reason: self.reason.clone(),
            locked: self.locked,
            install_status: self.install_status.clone(),
            install_error: self.install_error.clone(),
            tool_version: self.tool_version.clone(),
            sdk_available: self.sdk_available,
            sdk_error: self.sdk_error.clone(),
            ..Default::default()
        };
        Extension {
            id: format!("{PREFIX}{}", self.id),
            kind: ExtensionKind::Provider as i32,
            name: self.label.clone(),
            installed: true,
            supported: true,
            enabled: self.enabled,
            agent_provider: Some(provider),
            ..Default::default()
        }
    }
}

/// The provider's name in an id.
pub fn name(id: &str) -> Option<&str> {
    id.strip_prefix(PREFIX).filter(|name| !name.is_empty())
}

pub fn refuse_delete() -> Answer {
    invalid("agent providers cannot be deleted; turn them off in settings instead")
}

/// The providers, for one request.
pub struct Providers {
    node: Upstream,
    catalog: AgentCatalog,
    context: Context,
}

impl Providers {
    /// `check_sdk`: also say whether each provider's tool answers, for those
    /// that are turned off too.
    async fn ask(node: &Upstream, catalog: &AgentCatalog, check_sdk: bool) -> Result<Self, Answer> {
        const ASKING: &str = "asking Node for the agent providers";
        // Looking for a tool can start it.
        let body = json!({ "checkSdk": check_sdk });
        let answer = rpc::slow_query(node, "agent-providers", &body).await;
        let answer = answer.map_err(|error| node_query_failed(ASKING, error))?;
        let context = serde_json::from_value(answer).map_err(|error| failed(ASKING, error))?;
        Ok(Self { node: node.clone(), catalog: catalog.clone(), context })
    }

    fn provider(&self, id: &str) -> Result<&Provider, Answer> {
        self.context.providers.iter().find(|provider| provider.id == id).ok_or_else(|| {
            ConnectError::new(Code::NotFound, format!("unknown provider {id}")).into()
        })
    }

    async fn models(&self, provider: &Provider) -> Result<Models, Answer> {
        if provider.id == "freehand" {
            const ASKING: &str = "asking Node for Freehand's models";
            let answer = rpc::slow_query(&self.node, "freehand-models", &json!({})).await;
            let answer = answer.map_err(|error| node_query_failed(ASKING, error))?;
            let models = answer.as_str().and_then(Js::parse);
            return match models {
                Some(Js::Arr(models)) => Ok(Models::new(models)),
                _ => Err(failed(ASKING, "not a list")),
            };
        }
        Ok(self.catalog.models(&provider.id, &provider.launch).await)
    }

    /// The saved model settings of `id`: `enabled`, `reasoningEfforts` and
    /// `effortTiers`.
    fn settings(&self, id: &str) -> Result<Js, Answer> {
        let path = &self.context.config_path;
        let config = settings_files::current_text(path)
            .and_then(|text| parse_config(text.as_deref(), path))
            .map_err(|error| failed("reading the config file", error))?;
        Ok(provider_rules::model_settings(&config.prop("models"), id))
    }

    async fn save(&self, id: &str, setting: &'static str, value: Js) -> Result<(), Answer> {
        const SAVING: &str = "saving the config file";
        let (path, id) = (self.context.config_path.clone(), id.to_owned());
        let saved = tokio::task::spawn_blocking(move || {
            settings_files::try_change(&path, |text| {
                let mut config = parse_config(text, &path)?;
                let update = Js::obj(vec![(setting, value)]);
                let models =
                    provider_rules::update_model_settings(&config.prop("models"), &id, &update);
                config.set("models", models);
                Ok::<_, String>(config_file::dump(&config))
            })
        });
        let saved = saved.await.map_err(|error| failed(SAVING, error))?;
        saved.and_then(|saved| saved).map_err(|error| failed(SAVING, error))
    }

    /// The provider with its whole catalog and its model settings.
    async fn get(&self, id: &str) -> Result<Extension, Answer> {
        let provider = self.provider(id)?;
        let models = self.models(provider).await?;
        let settings = self.settings(id)?;
        let enabled = strings(&settings.prop("enabled"));
        let mut extension = provider.extension();
        let efforts = settings.prop("reasoningEfforts").spread_entries();
        let (key, tiers) = (Js::str(id), settings.prop("effortTiers"));
        extension.agent_provider = extension.agent_provider.map(|provider| AgentProvider {
            models: models.iter().map(|listed| whole_model(listed, &enabled)).collect(),
            enabled_models: enabled.clone(),
            model_efforts: efforts.iter().map(|(id, e)| (id.clone(), e.js_string())).collect(),
            effort_tiers: tiers_of(&merge_effort_tiers(&key, &tiers)),
            effort_tier_defaults: tiers_of(&effort_tiers(&key)),
            ..provider
        });
        Ok(extension)
    }
}

/// The config, an empty one without a file.
fn parse_config(text: Option<&str>, path: &str) -> Result<Js, String> {
    Ok(live_config::parse(text, path)?.unwrap_or_else(|| Js::obj(Vec::new())))
}

// ── Methods ─────────────────────────────────────────────────────────────────

pub async fn list(
    node: &Upstream,
    catalog: &AgentCatalog,
    req: &ListExtensionsRequest,
) -> Result<ListExtensionsResponse, Answer> {
    if req.provider_models && req.refresh {
        // After a sign-in in a provider's own tool, which nothing here sees.
        catalog.forget_models(None);
    }
    let providers = Providers::ask(node, catalog, req.check_sdk).await?;
    let (models, quota) = tokio::join!(
        async {
            match req.provider_models {
                true => list_models(&providers).await,
                false => Ok(Vec::new()),
            }
        },
        async {
            match req.provider_quota {
                true => quota(&providers, req.refresh).await.map(Some),
                false => Ok(None),
            }
        },
    );
    let (mut models, quota) = (models?.into_iter(), quota?);
    let extensions = providers.context.providers.iter().map(|provider| {
        let mut extension = provider.extension();
        if let Some(agent) = &mut extension.agent_provider {
            agent.models = models.next().unwrap_or_default();
            let read = quota.iter().flat_map(|quota| &quota.providers);
            agent.quota = read.clone().find(|quota| quota.id == provider.id).map(quota_message);
        }
        extension
    });
    Ok(ListExtensionsResponse {
        extensions: extensions.collect(),
        default_provider: providers.context.default_provider.clone(),
        quota_updated_at: quota.as_ref().map(|q| q.last_updated.clone()).unwrap_or_default(),
        ..Default::default()
    })
}

/// What the model pickers offer of every provider, in the providers' order.
async fn list_models(providers: &Providers) -> Result<Vec<Vec<Model>>, Answer> {
    let all = &providers.context.providers;
    // Asked at once, so that the slowest tool alone decides how long this takes.
    for provider in all.iter().filter(|provider| provider.available && provider.id != "freehand") {
        let (catalog, provider) = (providers.catalog.clone(), provider.clone());
        tokio::spawn(async move { catalog.models(&provider.id, &provider.launch).await });
    }
    let mut lists = Vec::with_capacity(all.len());
    for provider in all {
        let models = match provider.available {
            true => providers.models(provider).await?,
            false => Models::default(),
        };
        lists.push(models.iter().map(model).collect());
    }
    Ok(lists)
}

/// The usage read last, or with `refresh` what the providers say now. Node,
/// which pauses the queue by it, hears of a read made here.
async fn quota(providers: &Providers, refresh: bool) -> Result<agent_catalog::Quota, Answer> {
    const READING: &str = "reading the plan usage";
    if let Some(quota) = providers.catalog.known_quota().filter(|_| !refresh) {
        return Ok(quota);
    }
    let asked = providers.context.providers.iter().map(|provider| Asked {
        id: provider.id.clone(),
        enabled: provider.enabled,
        launch: provider.launch.clone(),
    });
    let quota = providers.catalog.fresh_quota(asked.collect()).await;
    let quota = quota.map_err(|error| failed(READING, error))?;
    let text = serde_json::to_string(&quota).map_err(|error| failed(READING, error))?;
    rpc::send_event(&providers.node, "agent-quota-read", &json!({ "quota": text })).await;
    Ok(quota)
}

/// The usage read last, read again when that is over [`QUOTA_AGE_MS`] ago.
pub async fn recent_quota(
    node: &Upstream,
    catalog: &AgentCatalog,
) -> Result<agent_catalog::Quota, String> {
    let recent = |quota: &agent_catalog::Quota| {
        now_ms() - date_parse(&quota.last_updated) < QUOTA_AGE_MS
    };
    let known = catalog.known_quota().filter(recent);
    if let Some(quota) = known {
        return Ok(quota);
    }
    let read = async { quota(&Providers::ask(node, catalog, false).await?, true).await };
    read.await.map_err(|answer: Answer| format!("{answer:?}"))
}

pub async fn get(node: &Upstream, catalog: &AgentCatalog, id: &str) -> Result<Extension, Answer> {
    Providers::ask(node, catalog, false).await?.get(id).await
}

pub async fn update(
    node: Upstream,
    catalog: AgentCatalog,
    req: UpdateExtensionRequest,
) -> Result<Extension, Answer> {
    let paths = req.update_mask.unwrap_or_default().paths;
    if paths.is_empty() {
        return Err(invalid("update_mask is required"));
    }
    let known = [ENABLED_MODELS, MODEL_EFFORTS, EFFORT_TIERS];
    if let Some(path) = paths.iter().find(|path| !known.contains(&path.as_str())) {
        return Err(invalid(&format!("cannot update {path} of a provider")));
    }
    let extension = req.extension.unwrap_or_default();
    let id = name(&extension.id).unwrap_or_default().to_owned();
    let fields = extension.agent_provider.unwrap_or_default();
    // On its own task: a client that goes away must not leave half of the
    // named settings changed.
    let updated = tokio::spawn(async move {
        let providers = Providers::ask(&node, &catalog, false).await?;
        let provider = providers.provider(&id)?;
        let has = |path: &str| paths.iter().any(|named| named == path);
        if has(ENABLED_MODELS) {
            let models = Js::Arr(fields.enabled_models.into_iter().map(Js::Str).collect());
            providers.save(&id, "enabled", models).await?;
        }
        if has(MODEL_EFFORTS) {
            let efforts = sorted(fields.model_efforts).into_iter();
            let efforts = Js::Obj(efforts.map(|(model, e)| (model, Js::Str(e))).collect());
            let efforts = provider_rules::clean_efforts(&efforts);
            providers.save(&id, "reasoningEfforts", efforts).await?;
        }
        if has(EFFORT_TIERS) {
            let tier = |(key, tier): (String, EffortTier)| {
                let effort = if tier.effort.is_empty() { Js::Null } else { Js::Str(tier.effort) };
                (key, Js::obj(vec![("model", Js::Str(tier.model)), ("reasoningEffort", effort)]))
            };
            let tiers = Js::Obj(sorted(fields.effort_tiers).into_iter().map(tier).collect());
            let tiers = provider_rules::check_tiers(&tiers).map_err(|error| invalid(&error))?;
            let offered = providers.offered(provider).await?;
            let offered: Vec<_> = offered.iter().filter_map(typed).collect();
            provider_rules::check_tiers_offered(&id, &tiers, &offered)
                .map_err(|error| invalid(&error))?;
            providers.save(&id, "effortTiers", tiers).await?;
        }
        providers.get(&id).await
    });
    updated.await.map_err(|error| failed("saving the model settings", error))?
}

impl Providers {
    /// The models a tier may name. Read now where that is quick; nothing when
    /// the tool can't say, which refuses nothing.
    async fn offered(&self, provider: &Provider) -> Result<Models, Answer> {
        match provider.id.as_str() {
            "codex" | "claude" => {
                let read = self.catalog.fresh_models(&provider.id, &provider.launch).await;
                Ok(read.unwrap_or_default())
            }
            _ => self.models(provider).await,
        }
    }
}

/// `id`, unless it is empty or no provider's.
fn known(id: &str) -> Result<&str, Answer> {
    if id.is_empty() {
        return Err(invalid("provider is required"));
    }
    provider_rules::check_provider(id).map_err(|error| invalid(&error))?;
    Ok(id)
}

/// How long Node may take to end a Freehand answer that took too long.
const FREEHAND_ENDS: Duration = Duration::from_secs(15);

/// One prompt to a provider's model, outside any chat.
pub(crate) async fn query_model(
    node: Upstream,
    catalog: AgentCatalog,
    models: OneShots,
    req: QueryModelRequest,
) -> Result<QueryModelResponse, Answer> {
    let id = known(&req.provider)?.to_owned();
    let providers = Providers::ask(&node, &catalog, false).await?;
    let provider = providers.provider(&id)?;
    if !provider.enabled {
        let message = format!("{} provider is not enabled", provider.label);
        return Err(ConnectError::new(Code::FailedPrecondition, message).into());
    }
    let prompt = js_trim(&req.prompt);
    if prompt.is_empty() {
        return Err(invalid("prompt is required"));
    }
    let model = js_trim(&req.model);
    let limit = provider_rules::model_query_timeout(Some(f64::from(req.timeout_ms)));
    if id == "freehand" {
        return ask_freehand(&node, prompt, model, Duration::from_millis(limit as u64)).await;
    }
    let question = Question {
        prompt: prompt.to_owned(),
        model: Some(model.to_owned()).filter(|model| !model.is_empty()),
        mode: Some("interactive"),
        limit: Duration::from_millis(limit as u64),
        ..Question::default()
    };
    let launch = provider.launch.clone();
    let started = Instant::now();
    // On its own task: the tool is ended in order when the client goes away.
    let asked = tokio::spawn(async move { models.ask(&id, &launch, &question).await });
    let answer = asked.await.map_err(|error| failed("asking the model", error))?;
    let answer = answer.map_err(|error| {
        ConnectError::new(Code::Unknown, provider_rules::model_query_error(Some(&error)))
    })?;
    Ok(QueryModelResponse {
        response: answer.text,
        model: model.to_owned(),
        session_id: answer.session_id,
        duration_ms: started.elapsed().as_millis() as i64,
    })
}

/// Node runs Freehand, so it asks the model; it ends that itself after `limit`.
async fn ask_freehand(
    node: &Upstream,
    prompt: &str,
    model: &str,
    limit: Duration,
) -> Result<QueryModelResponse, Answer> {
    #[derive(Default, Deserialize)]
    #[serde(default, rename_all = "camelCase")]
    struct Told {
        response: String,
        session_id: String,
        duration_ms: i64,
        error: Option<String>,
    }
    const ASKING: &str = "asking Freehand's model";
    let body = json!({ "prompt": prompt, "model": model, "timeoutMs": limit.as_millis() as u64 });
    let told = rpc::query_within(node, "freehand-ask", &body, limit + FREEHAND_ENDS).await;
    let told = told.map_err(|error| node_query_failed(ASKING, error))?;
    let told: Told = serde_json::from_value(told).map_err(|error| failed(ASKING, error))?;
    if let Some(error) = told.error {
        return Err(ConnectError::new(Code::Unknown, error).into());
    }
    Ok(QueryModelResponse {
        response: told.response,
        model: model.to_owned(),
        session_id: told.session_id,
        duration_ms: told.duration_ms,
    })
}

// ── Installs ────────────────────────────────────────────────────────────────

/// The providers whose install runs here now.
#[derive(Clone, Default)]
pub struct Installs(Arc<Mutex<HashSet<String>>>);

impl Installs {
    fn begin(&self, id: &str) -> bool {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).insert(id.to_owned())
    }

    fn end(&self, id: &str) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).remove(id);
    }
}

/// Node's `provider-install` answer: what installs a provider's tool, and where.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallPlan {
    /// The package and version, as `npm install` takes them.
    spec: String,
    folder: String,
    status: String,
}

/// Tell Node, which reads the tool again once it is there.
async fn report(node: &Upstream, id: &str, state: Value) -> bool {
    let body = json!({ "provider": id, "state": state.to_string() });
    rpc::send_event(node, "provider-install", &body).await
}

/// What `npm install <spec>` in `folder` did, done without npm: the packages
/// come from the registry (`npm_config_registry`, else the public one), each
/// checked against its published hash, into `folder/node_modules`.
async fn fetch_install(plan: &InstallPlan) -> Result<(), String> {
    let named = std::env::var("npm_config_registry").ok();
    let registry = Registry::new(npm_registry::registry(named.as_deref()))?;
    let node_modules = Path::new(&plan.folder).join("node_modules");
    let platform = Platform::this();
    let installed = npm_registry::install(&registry, &node_modules, &plan.spec, &platform);
    let timed = tokio::time::timeout(npm_registry::INSTALL_TIMEOUT, installed).await;
    let done = timed.map_err(|_| "the install took longer than 10 minutes".to_owned())?;
    done.map_err(|error| format!("Could not install {}: {error}", plan.spec))
}

/// Start installing a provider's tool. Answers at once; the list says how it goes.
pub async fn install(
    node: Upstream,
    catalog: AgentCatalog,
    installs: Installs,
    id: &str,
) -> Result<Extension, Answer> {
    const ASKING: &str = "asking Node how the provider is installed";
    let answer = rpc::query(&node, "provider-install", &json!({ "provider": id })).await;
    let answer = answer.map_err(|error| node_query_failed(ASKING, error))?;
    if answer["available"] == false {
        let message = "provider installs are not available on this server";
        return Err(ConnectError::new(Code::Unimplemented, message).into());
    }
    if id.is_empty() {
        return Err(invalid("provider is required"));
    }
    if let Some(known) = answer["known"].as_array() {
        let known: Vec<&str> = known.iter().filter_map(|id| id.as_str()).collect();
        let known = known.join(", ");
        return Err(invalid(&format!("Unknown provider: {id}. Known providers: {known}")));
    }
    let plan: InstallPlan =
        serde_json::from_value(answer).map_err(|error| failed(ASKING, error))?;
    let problem = match std::fs::metadata(Path::new(&plan.folder)) {
        Ok(folder) if folder.is_dir() => None,
        Ok(_) => Some("is not a directory"),
        Err(_) => Some("does not exist"),
    };
    if let Some(problem) = problem {
        let message = format!("cocInstallDir {problem}: {}", plan.folder);
        return Err(ConnectError::new(Code::Internal, message).into());
    }
    let mut status = "installed";
    if plan.status != "installed" {
        // Node may run one too, for a request it answered.
        if plan.status == "installing" || !installs.begin(id) {
            let message = "Install already in progress";
            return Err(ConnectError::new(Code::AlreadyExists, message).into());
        }
        status = "installing";
    }
    let told = report(&node, id, json!({ "status": status })).await;
    if status == "installing" {
        if !told {
            installs.end(id);
            return Err(failed("installing the provider", "the Node server was not told"));
        }
        let (node, catalog, id) = (node.clone(), catalog.clone(), id.to_owned());
        tokio::spawn(async move {
            let state = match fetch_install(&plan).await {
                Ok(()) => json!({ "status": "installed" }),
                Err(error) => json!({ "status": "install-failed", "error": error }),
            };
            catalog.forget_models(Some(&id));
            report(&node, &id, state).await;
            installs.end(&id);
        });
    }
    catalog.forget_models(Some(id));
    let providers = Providers::ask(&node, &catalog, false).await?;
    let mut extension = providers.provider(id)?.extension();
    if let Some(provider) = &mut extension.agent_provider {
        provider.install_status = status.to_owned();
    }
    Ok(extension)
}

// ── Messages ────────────────────────────────────────────────────────────────

/// By key: a message keeps no order.
fn sorted<T>(entries: HashMap<String, T>) -> Vec<(String, T)> {
    let mut entries: Vec<_> = entries.into_iter().collect();
    entries.sort_by(|(a, _), (b, _)| a.cmp(b));
    entries
}

fn strings(list: &Js) -> Vec<String> {
    match list {
        Js::Arr(items) => items.iter().map(Js::js_string).collect(),
        _ => Vec::new(),
    }
}

fn typed<T: serde::de::DeserializeOwned>(model: &Js) -> Option<T> {
    serde_json::from_str(&model.stringify()?).ok()
}

/// What the pickers show of a model: its id, name and efforts.
fn model(listed: &Js) -> Model {
    let id = listed.prop("id").js_string();
    let name = match listed.prop("name") {
        Js::Str(name) if !name.is_empty() => name,
        _ => id.clone(),
    };
    let supported = get_supported_reasoning_efforts(typed::<ReasoningModelMetadata>(listed).as_ref());
    let effort = |id: &str| {
        let name = match id {
            "minimal" => "Minimal",
            "low" => "Low",
            "medium" => "Medium",
            "high" => "High",
            "xhigh" => "Extra high",
            "max" => "Max",
            other => other,
        };
        Effort { id: id.to_owned(), name: name.to_owned() }
    };
    let efforts = supported.unwrap_or_default().iter().map(|e| effort(e.as_str())).collect();
    Model { id, name, efforts, ..Default::default() }
}

/// A model with its limits, its price and whether the pickers offer it.
fn whole_model(listed: &Js, enabled: &[String]) -> Model {
    let model = model(listed);
    let whole = |value: Js| match value {
        Js::Num(number) if number.is_finite() => number.max(0.0).floor() as i64,
        _ => 0,
    };
    let (capabilities, billing) = (listed.prop("capabilities"), listed.prop("billing"));
    let limits = capabilities.prop("limits");
    let default_effort = match listed.prop("defaultReasoningEffort") {
        Js::Str(effort) if model.efforts.iter().any(|e| e.id == effort) => effort,
        _ => String::new(),
    };
    Model {
        default_effort,
        enabled: enabled.contains(&model.id),
        context_window_tokens: whole(limits.prop("max_context_window_tokens")),
        max_prompt_tokens: whole(limits.prop("max_prompt_tokens")),
        vision: capabilities.prop("supports").prop("vision") == Js::Bool(true),
        billing_multiplier: match billing.prop("multiplier") {
            Js::Num(multiplier) => multiplier,
            _ => 0.0,
        },
        long_context_max_tokens: whole(
            billing.prop("tokenPrices").prop("longContext").prop("contextMax"),
        ),
        ..model
    }
}

fn tiers_of(tiers: &Js) -> HashMap<String, EffortTier> {
    let text = |value: Js| match value {
        Js::Str(text) => text,
        _ => String::new(),
    };
    let tier = |(key, tier): (String, Js)| {
        let tier = EffortTier {
            model: text(tier.prop("model")),
            effort: text(tier.prop("reasoningEffort")),
            source: text(tier.prop("source")),
        };
        (key, tier)
    };
    tiers.spread_entries().into_iter().map(tier).collect()
}

fn quota_message(quota: &agent_catalog::ProviderQuota) -> ProviderQuota {
    let snapshot = |limit: &agent_catalog::Limit| QuotaSnapshot {
        r#type: limit.r#type.clone(),
        unlimited: limit.is_unlimited_entitlement.unwrap_or_default(),
        used_requests: limit.used_requests.unwrap_or_default(),
        entitlement_requests: limit.entitlement_requests.unwrap_or_default(),
        remaining_percentage: limit.remaining_percentage.unwrap_or_default(),
        usage_allowed_with_exhausted_quota: limit
            .usage_allowed_with_exhausted_quota
            .unwrap_or_default(),
        overage: limit.overage.unwrap_or_default(),
        reset_date: limit.reset_date.clone().unwrap_or_default(),
    };
    ProviderQuota {
        snapshots: quota.quota_types.iter().map(snapshot).collect(),
        error: quota.error.clone().unwrap_or_default(),
    }
}
