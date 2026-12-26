//! The rules that turn a request for a new task into what the queue takes:
//! its checks and defaults ([`parse_task`]), then the provider, model and
//! effort of a new chat ([`prepare_chat`]) and its files ([`save_attachments`]).
//!
//! Same rules as coc's `validateAndParseTask` (`routes/queue-shared.ts`),
//! `prepareTaskForEnqueue` and `decodeChatPayloadAttachments`
//! (`routes/queue-enqueue.ts`), which Node still uses
//! for the tasks it makes itself: change both. What a rule needs of the server
//! (settings, a provider's models) comes in [`Settings`].

use std::path::Path;

use crate::agent_rules::models::{
    effort_tiers, is_effort_tier, merge_effort_tiers, resolve_chosen, resolve_for_provider,
};
use crate::attachments::{accept, process_message, remove_temp, Payload, SavedFile, Upload};
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::executors::turn_context::browser_mode_requested;
use crate::forge_git::branch_service::mkdtemp;
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;
use crate::repo_groups::values::is_group_id;
use crate::shared_models::{get_supported_reasoning_efforts, ReasoningModelMetadata};
use crate::shared_reference::is_style;

const TYPES: [&str; 5] = ["chat", "run-workflow", "run-script", "dream-run", "custom"];
pub const PROVIDERS: [&str; 4] = ["copilot", "codex", "claude", "freehand"];
pub const EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];
const DISPLAY_NAME: usize = 60;
const AUTO_IS_OFF: &str = "Auto provider routing requires features.autoAgentProviderRouting: true.";

pub(super) fn text(value: &Js) -> Option<&str> {
    match value {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

/// Text that isn't blank, trimmed.
fn filled(value: &Js) -> Option<&str> {
    text(value).map(js_trim).filter(|text| !text.is_empty())
}

pub fn provider(value: &Js) -> Option<&str> {
    text(value).filter(|name| PROVIDERS.contains(name))
}

pub fn chat_mode(value: &Js) -> Option<&'static str> {
    match text(value)? {
        "ask" | "plan" | "sentinel" => Some("ask"),
        "autopilot" => Some("autopilot"),
        "ralph" => Some("ralph"),
        _ => None,
    }
}

/// A chat's context with only the parts of `autoProviderRouting` that have
/// the type they should.
fn routing_context(value: &Js) -> Js {
    let Js::Obj(fields) = value else { return Js::Undef };
    let mut context = fields.clone();
    let Some(at) = context.iter().position(|(key, _)| key == "autoProviderRouting") else {
        return Js::Obj(context);
    };
    let (_, Js::Obj(routing)) = context.remove(at) else { return Js::Obj(context) };
    const KNOWN: [&str; 6] =
        ["requested", "selectedByAuto", "provider", "fallbackUsed", "warnings", "decisions"];
    let (known, mut kept): (Vec<_>, Vec<_>) =
        routing.into_iter().partition(|(key, _)| KNOWN.contains(&key.as_str()));
    let known = Js::Obj(known);
    for key in KNOWN {
        let value = known.prop(key);
        let fits = match (key, &value) {
            ("provider", value) => provider(value).is_some(),
            ("warnings", Js::Arr(items)) => items.iter().all(|item| text(item).is_some()),
            ("decisions", value) => matches!(value, Js::Arr(_)),
            (_, value) => matches!(value, Js::Bool(_)),
        };
        if fits {
            kept.push((key.to_owned(), value));
        }
    }
    context.push(("autoProviderRouting".into(), Js::Obj(kept)));
    Js::Obj(context)
}

pub fn auto_requested(context: &Js) -> bool {
    context.prop("autoProviderRouting").prop("requested") == Js::Bool(true)
}

fn cut(name: &str) -> String {
    match utf16_len(name) > DISPLAY_NAME {
        true => format!("{}...", utf16_prefix(name, DISPLAY_NAME - 3)),
        false => name.to_owned(),
    }
}

/// `clock`: the time of day a task without anything to name it is named by.
fn display_name(kind: &str, payload: &Js, clock: &str) -> String {
    let label = match kind {
        "chat" => "Chat",
        "dream-run" => "Dream Run",
        "run-script" => "Run Script",
        "run-workflow" => "Run Workflow",
        _ => "Task",
    };
    if let Some(prompt) = filled(&payload.prop("prompt")) {
        return cut(prompt);
    }
    if let Js::Arr(files) = payload.prop("context").prop("files") {
        if let Some(file) = files.first().and_then(text) {
            let last = |mark: char| file.rsplit(mark).next().filter(|name| !name.is_empty());
            return format!("{label}: {}", last('/').or(last('\\')).unwrap_or(file));
        }
    }
    if payload.prop("kind") == Js::str("dream-run") {
        let idle = payload.prop("trigger") == Js::str("idle");
        return format!("{label}: {}", if idle { "Idle" } else { "Manual" });
    }
    format!("{label} @ {clock}")
}

fn check_provider(payload: &Js) -> Result<(), String> {
    let given = payload.prop("provider");
    if matches!(given, Js::Undef) || provider(&given).is_some() {
        return Ok(());
    }
    let valid = PROVIDERS.join(", ");
    Err(format!("Invalid provider: '{}'. Valid providers: {valid}", given.js_string()))
}

fn check_chat(payload: &mut Js) -> Result<(), String> {
    if !payload.prop("kind").truthy() {
        payload.set("kind", Js::str("chat"));
    }
    // A follow-up names its mode: only a new chat has a default.
    if !payload.prop("mode").truthy() && !payload.prop("processId").truthy() {
        payload.set("mode", Js::str("autopilot"));
    }
    let given = payload.prop("mode");
    match chat_mode(&given) {
        Some(mode) => payload.set("mode", Js::str(mode)),
        None if matches!(given, Js::Undef) => {}
        None => {
            let mode = given.js_string();
            return Err(format!("Invalid chat mode: {mode}. Valid modes: ask, autopilot, ralph"));
        }
    }
    check_provider(payload)?;
    let style = payload.prop("chatStyle");
    if !text(&style).is_some_and(|style| is_style(&style.encode_utf16().collect::<Vec<_>>(), false))
    {
        if !style.is_nullish() {
            return Err(format!(
                "Invalid chatStyle: '{}'. Valid styles: default, human, direct, terse, structured",
                style.js_string()
            ));
        }
        payload.remove("chatStyle");
    }
    Ok(())
}

fn check_dream(payload: &mut Js) -> Result<(), String> {
    let workspace = payload.prop("workspaceId");
    let workspace = filled(&workspace).ok_or("Dream run payload.workspaceId is required")?;
    payload.set("workspaceId", Js::str(workspace));
    if !matches!(text(&payload.prop("trigger")), Some("manual" | "idle")) {
        return Err("Dream run payload.trigger must be manual or idle".into());
    }
    check_provider(payload)
}

/// Check a request for a task and fill in what it leaves open. `clock` is the
/// time of day (`14:05`) and `chain` a new id, for a task that opens a gate.
pub fn parse_task(spec: &Js, clock: &str, chain: &str) -> Result<Js, String> {
    let kind = spec.prop("type");
    if !kind.truthy() {
        return Err("Missing required field: type".into());
    }
    let kind = text(&kind).filter(|kind| TYPES.contains(kind)).ok_or_else(|| {
        format!("Invalid task type: {}. Valid types: {}", kind.js_string(), TYPES.join(", "))
    })?;
    let config = spec.prop("config");
    let mut payload = match spec.prop("payload") {
        value @ Js::Obj(_) => value,
        value if value.truthy() => return Err("payload must be an object".into()),
        _ => Js::obj(vec![]),
    };
    if !matches!(payload.prop("context"), Js::Undef) {
        payload.set("context", routing_context(&payload.prop("context")));
    }
    if matches!(kind, "chat" | "custom") {
        check_chat(&mut payload)?;
    }
    if matches!(kind, "run-script" | "dream-run") && !payload.prop("kind").truthy() {
        payload.set("kind", Js::str(kind));
    }
    if kind == "dream-run" {
        check_dream(&mut payload)?;
    }

    if !payload.prop("prompt").truthy() {
        let own = payload.prop("data").prop("prompt");
        if let Some(prompt) = filled(&spec.prop("prompt")).or(text(&own)) {
            payload.set("prompt", Js::str(prompt));
        }
    }
    for key in ["workingDirectory", "workspaceId"] {
        if let Some(value) = filled(&spec.prop(key)).filter(|_| !payload.prop(key).truthy()) {
            payload.set(key, Js::str(value));
        }
    }
    if let Js::Arr(images) = spec.prop("images") {
        if !images.is_empty() && !payload.prop("images").truthy() {
            let images = images.into_iter().filter(|image| text(image).is_some()).collect();
            payload.set("images", Js::Arr(images));
        }
    }
    let name = spec.prop("displayName");
    let name = filled(&name).map_or_else(|| display_name(kind, &payload, clock), str::to_owned);

    let effort_of = |value: Js| text(&value).filter(|e| EFFORTS.contains(e)).map(str::to_owned);
    let effort = effort_of(config.prop("reasoningEffort"))
        .or_else(|| effort_of(payload.prop("reasoningEffort")));
    let tier = config.prop("effortTier");
    if !matches!(tier, Js::Undef) && !is_effort_tier(&tier) {
        let tier = tier.js_string();
        return Err(format!(
            "Invalid effortTier: '{tier}'. Valid tiers: very-low, low, medium, high"
        ));
    }
    let gate = config.prop("prGate");
    let has_gate = !matches!(gate, Js::Undef);
    if has_gate && gate.prop("autoMerge") != Js::Bool(true) {
        return Err("Invalid prGate: expected { autoMerge: true }".into());
    }

    let mut settings = vec![
        ("model", task_model(kind, &payload, &config)?),
        ("timeoutMs", {
            let own = config.prop("timeoutMs");
            let dream = matches!((kind, payload.prop("timeoutMs")), ("dream-run", Js::Num(_)));
            if own.is_nullish() && dream {
                payload.prop("timeoutMs")
            } else {
                given(own)
            }
        }),
        (
            "retryOnFailure",
            match config.prop("retryOnFailure") {
                value if value.is_nullish() => Js::Bool(false),
                value => value,
            },
        ),
        ("retryAttempts", config.prop("retryAttempts")),
        ("retryDelayMs", config.prop("retryDelayMs")),
    ];
    if let Some(effort) = effort {
        settings.push(("reasoningEffort", Js::Str(effort)));
    }
    if tier.truthy() {
        settings.push(("effortTier", tier));
    }
    if has_gate {
        let gate = vec![("autoMerge", Js::Bool(true)), ("chainId", Js::str(chain))];
        settings.push(("prGate", Js::obj(gate)));
    }

    let priority = spec.prop("priority");
    let priority = text(&priority).filter(|p| matches!(*p, "high" | "normal" | "low"));
    let mut input = Js::obj(vec![
        ("type", Js::str(kind)),
        ("priority", Js::str(priority.unwrap_or("normal"))),
        ("payload", payload),
        ("config", Js::obj(settings)),
        ("displayName", Js::Str(name)),
    ]);
    for key in ["repoId", "folderPath"] {
        if let Some(value) = filled(&spec.prop(key)) {
            input.set(key, Js::str(value));
        }
    }
    Ok(input)
}

/// `value ?? undefined`.
fn given(value: Js) -> Js {
    if value.is_nullish() {
        Js::Undef
    } else {
        value
    }
}

/// The asked model, refused when the provider can't run it (a tier's own
/// model is dropped instead). Auto routing picks
/// the provider later, so there the model stays.
fn task_model(kind: &str, payload: &Js, config: &Js) -> Result<Js, String> {
    let named = payload.prop("provider");
    let named = provider(&named).filter(|_| matches!(kind, "chat" | "dream-run"));
    let asked = match config.prop("model") {
        model if model.is_nullish() => payload.prop("model"),
        model => model,
    };
    let deferred = payload.prop("kind") == Js::str("chat")
        && !payload.prop("processId").truthy()
        && named.is_none()
        && auto_requested(&payload.prop("context"));
    if deferred && text(&asked).is_some() {
        return Ok(filled(&asked).map_or(Js::Undef, Js::str));
    }
    let named = named.unwrap_or("copilot");
    // The dashboard sends a tier's model along with the tier: that is the
    // tier's default, and the tier fills in a fit one.
    let tiered =
        config.prop("effortTier").truthy() && config.prop("customModelEffort") != Js::Bool(true);
    let resolved = match tiered {
        true => resolve_for_provider(&Js::str(named), &asked)?,
        false => resolve_chosen(&Js::str(named), &asked)?,
    };
    Ok(resolved.prop("model"))
}

/// What the server knows that a new chat's provider and model depend on.
#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    /// Chats without a provider get one of the server's choice when they start.
    pub auto_routing: bool,
    /// The provider of a chat that names none.
    pub default_provider: String,
    /// `/browser` in a first message gives the chat a browser.
    pub browser: bool,
    /// The effort tiers set for the chat's provider; the rest are its defaults.
    pub tiers: Js,
    /// The provider's models, as it lists them; `None` when it can't list them.
    pub models: Option<Js>,
}

/// The provider whose tiers and models [`prepare_chat`] reads: the task's own
/// one, or none for the server's default.
pub fn tier_provider(input: &Js) -> Option<String> {
    provider(&input.prop("payload").prop("provider")).map(str::to_owned)
}

/// Settle a checked task's provider, model and effort, and the parts of a new
/// chat's context that only the server may set. Not for a dream, whose
/// provider is chosen from the quotas.
pub fn prepare_chat(input: &mut Js, settings: &Settings) -> Result<(), String> {
    let mut payload = input.prop("payload");
    let is_chat = payload.prop("kind") == Js::str("chat");
    let follows = payload.prop("processId").truthy();
    if is_chat && !follows && !payload.prop("resumedFrom").truthy() {
        browser_mode(&mut payload, settings.browser);
        orchestrator(&mut payload);
    }
    let has_provider = provider(&payload.prop("provider")).is_some();
    if is_chat && !has_provider && filled(&payload.prop("processId")).is_none() {
        let requested = auto_requested(&payload.prop("context"));
        if requested && !settings.auto_routing {
            return Err(AUTO_IS_OFF.into());
        }
        if requested || settings.auto_routing {
            let routing = Js::obj(vec![("requested", Js::Bool(true))]);
            let context = payload.prop("context").spread(vec![("autoProviderRouting", routing)]);
            payload.set("context", context);
        }
    }
    let mut config = input.prop("config");
    apply_tier(&payload, &mut config, settings)?;
    input.set("payload", payload);
    input.set("config", config);
    Ok(())
}

fn browser_mode(payload: &mut Js, allowed: bool) {
    let has_workspace = text(&payload.prop("workspaceId")).is_some();
    let prompt = given(payload.prop("prompt"));
    let asked = text(&prompt).is_some_and(browser_mode_requested);
    let active = allowed && has_workspace && asked;
    let mut context = payload.prop("context");
    if active || context.get("browserMode").is_some() {
        context = context.spread(vec![]);
        context.remove("browserMode");
        if active {
            context.set("browserMode", Js::Bool(true));
        }
        payload.set("context", context);
    }
}

/// A new chat that asks to be its project's orchestrator is a read-only Ask
/// chat. Outside a project the wish is dropped.
fn orchestrator(payload: &mut Js) {
    let mut context = payload.prop("context");
    let Some(wish) = context.get("orchestrator").cloned() else { return };
    context.remove("orchestrator");
    let workspace = payload.prop("workspaceId");
    if wish == Js::Bool(true) && text(&workspace).is_some_and(is_group_id) {
        payload.set("mode", Js::str("ask"));
        context.set("orchestrator", Js::Bool(true));
    }
    let empty = context.js_entries().is_empty();
    payload.set("context", if empty { Js::Undef } else { context });
}

/// A file as an app sends it: `{name, mimeType, size, dataUrl}`.
pub(super) fn upload(file: &Js) -> Upload {
    let own = |key: &str| text(&file.prop(key)).map(str::to_owned);
    Upload {
        name: own("name"),
        mime_type: own("mimeType"),
        size: match file.prop("size") {
            Js::Num(size) => Some(size),
            _ => None,
        },
        data_url: own("dataUrl"),
    }
}

/// Saved files as a turn takes them.
pub(super) fn named_files(files: Vec<SavedFile>) -> Js {
    let files = files.into_iter().map(|file| {
        Js::obj(vec![
            ("type", Js::str("file")),
            ("path", Js::Str(file.path)),
            ("displayName", Js::Str(file.display_name)),
        ])
    });
    Js::Arr(files.collect())
}

/// What the chat's history shows of the files.
pub(super) fn file_facts(accepted: Vec<Payload>) -> Js {
    let accepted = accepted.into_iter().map(|file| {
        Js::obj(vec![
            ("name", Js::Str(file.name)),
            ("mimeType", Js::Str(file.mime_type)),
            ("size", Js::Num(file.size)),
            ("category", Js::str(file.category)),
        ])
    });
    Js::Arr(accepted.collect())
}

/// Save the files a new chat came with (`{name, mimeType, size, dataUrl}`) in a
/// folder of their own under `tmp_dir`, and name them in the payload as the
/// turn takes them. A payload whose attachments are named already stays as it is.
pub fn save_attachments(payload: &mut Js, tmp_dir: &Path) -> Result<(), String> {
    let Js::Arr(sent) = payload.prop("attachments") else { return Ok(()) };
    let sent_as_data = |file: &Js| text(&file.prop("dataUrl")).is_some();
    if payload.prop("kind") != Js::str("chat") || sent.is_empty() || !sent.iter().all(sent_as_data)
    {
        return Ok(());
    }
    let uploads: Vec<Upload> = sent.iter().map(upload).collect();
    if accept(uploads.clone()).is_empty() {
        payload.remove("attachments");
        return Ok(());
    }
    let dir = mkdtemp(tmp_dir, "coc-attach-")?.to_string_lossy().into_owned();
    let saved = process_message(Some(uploads), &[], &dir, &tmp_dir.to_string_lossy())
        .map_err(|error| error.message)?;
    if saved.files.is_empty() {
        payload.remove("attachments");
        remove_temp(&dir);
        return Ok(());
    }
    payload.set("attachments", named_files(saved.files));
    if !saved.image_indexes.is_empty() {
        let images = saved.image_indexes.iter().map(|index| sent[*index].prop("dataUrl"));
        payload.set("images", Js::Arr(images.collect()));
    }
    payload.set("imageTempDir", Js::Str(dir));
    payload.set("fileAttachmentMeta", file_facts(saved.accepted.unwrap_or_default()));
    if !saved.context.is_empty() {
        let prompt = payload.prop("prompt");
        let prompt = text(&prompt).unwrap_or_default();
        payload.set("prompt", Js::Str(format!("{prompt}{}", saved.context)));
    }
    Ok(())
}

/// Whether `value` is set, as a model or an effort is.
fn is_set(value: &Js) -> bool {
    text(value).is_some_and(|value| !value.is_empty())
}

/// Replace the asked effort tier by its model and effort. The tier's name
/// stays, for the chat's later turns.
pub(super) fn apply_tier(payload: &Js, config: &mut Js, settings: &Settings) -> Result<(), String> {
    let tier = config.prop("effortTier");
    if matches!(tier, Js::Undef) {
        return Ok(());
    }
    let (has_model, asked_effort) = (is_set(&config.prop("model")), config.prop("reasoningEffort"));
    config.remove("effortTier");
    config.set("afterEffortTier", tier.clone());
    let named = provider(&payload.prop("provider")).map(str::to_owned);
    let is_chat = payload.prop("kind") == Js::str("chat");
    // Auto routing picks the provider when the chat starts, and the tier with it.
    if named.is_none() && is_chat && auto_requested(&payload.prop("context")) {
        return Ok(());
    }
    let named = Js::Str(named.unwrap_or_else(|| settings.default_provider.clone()));
    let key = tier.js_string();
    let entry = merge_effort_tiers(&named, &settings.tiers).prop(&key);
    if !entry.truthy() {
        return Ok(());
    }
    if !has_model {
        config.set("model", entry.prop("model"));
    }
    if !is_set(&asked_effort) {
        match entry.prop("reasoningEffort") {
            Js::Null => config.remove("reasoningEffort"),
            effort => config.set("reasoningEffort", effort),
        }
    }
    if !has_model && config.prop("model").truthy() {
        let configured = (config.prop("model"), given(config.prop("reasoningEffort")));
        let models = settings.models.as_ref();
        let chosen = available(&named, &key, configured, &asked_effort, models, true)?;
        config.set("model", chosen.0);
        config.set("reasoningEffort", chosen.1);
        mark_default(config, &named);
    }
    Ok(())
}

/// A tier's model that its provider can't run was nobody's choice: it is
/// skipped when the chat starts, as a default is.
fn mark_default(config: &mut Js, provider: &Js) {
    let model = config.prop("model");
    let unfit = resolve_for_provider(provider, &model).is_ok_and(|a| a.prop("coerced").truthy());
    if unfit {
        config.set("modelIsDefault", Js::Bool(true));
    }
}

type ModelEffort = (Js, Js);

/// The tier of a chat that Auto routing starts and that was sent without one.
const AUTO_TIER: &str = "medium";

/// Give `config`, of a new chat whose `provider` Auto routing has just chosen,
/// the model and effort of its tier (coc's `applyEffortTierForProvider`).
/// `tiers` and `models` are the provider's, as in [`Settings`]. A chat that
/// names a model keeps it. One that names no tier gets the middle one, unless
/// the provider has no model for it.
pub fn settle_auto_tier(
    config: &mut Js,
    provider: &str,
    tiers: &Js,
    models: Option<&Js>,
) -> Result<(), String> {
    if is_set(&config.prop("model")) {
        return Ok(());
    }
    let asked = config.prop("afterEffortTier");
    let implicit = matches!(asked, Js::Undef);
    let key = if implicit { AUTO_TIER } else { text(&asked).unwrap_or_default() };
    let named = Js::str(provider);
    let entry = merge_effort_tiers(&named, tiers).prop(key);
    if !entry.truthy() {
        return Ok(());
    }
    let configured = (entry.prop("model"), entry.prop("reasoningEffort"));
    let effort = config.prop("reasoningEffort");
    let chosen = match available(&named, key, configured, &effort, models, false) {
        Ok(chosen) => chosen,
        Err(_) if implicit => return Ok(()),
        Err(error) => return Err(error),
    };
    config.set("model", chosen.0);
    config.set("reasoningEffort", chosen.1);
    Ok(())
}

/// The tier's model if the provider has it, else the tier's default one. With
/// `may_lack`, a list that has neither may be incomplete (the provider is still
/// starting or signing in), so the tier stays as it is and the turn finds out.
fn available(
    provider: &Js,
    key: &str,
    configured: ModelEffort,
    asked_effort: &Js,
    models: Option<&Js>,
    may_lack: bool,
) -> Result<ModelEffort, String> {
    let with_effort = |(model, effort): ModelEffort| {
        (model, if asked_effort.truthy() { asked_effort.clone() } else { given(effort) })
    };
    let models = match models {
        Some(Js::Arr(models)) => models.as_slice(),
        _ => return Ok(with_effort(configured)),
    };
    let default = effort_tiers(provider).prop(key);
    let default =
        default.truthy().then(|| (default.prop("model"), default.prop("reasoningEffort")));
    let candidates: Vec<ModelEffort> =
        [Some(configured.clone()), default].into_iter().flatten().collect();
    let listed = |id: &Js| {
        let id = id.clone();
        models.iter().filter(move |model| model.prop("id") == id)
    };
    for candidate in &candidates {
        let (model, effort) = with_effort(candidate.clone());
        if resolve_for_provider(provider, &model)?.prop("coerced") == Js::Bool(true) {
            continue;
        }
        let enabled = |model: &&Js| model.prop("policy").prop("state") != Js::str("disabled");
        let Some(found) = listed(&model).find(enabled) else { continue };
        if effort.truthy() && !supports(found, &effort) {
            continue;
        }
        return Ok((model, effort));
    }
    if may_lack && candidates.iter().all(|(model, _)| listed(model).next().is_none()) {
        return Ok(with_effort(configured));
    }
    let (provider, model) = (provider.js_string(), configured.0.js_string());
    Err(format!(
        "No compatible Auto model is available for '{provider}' effort tier '{key}' (configured model '{model}'). \
         Choose an available model or update the '{key}' effort tier for '{provider}'."
    ))
}

fn supports(model: &Js, effort: &Js) -> bool {
    let facts = Js::obj(vec![
        ("capabilities", given(model.prop("capabilities"))),
        ("supportedReasoningEfforts", given(model.prop("supportedReasoningEfforts"))),
    ]);
    let facts = facts.stringify().unwrap_or_default();
    let facts = serde_json::from_str::<ReasoningModelMetadata>(&facts).ok();
    get_supported_reasoning_efforts(facts.as_ref())
        .is_some_and(|efforts| efforts.iter().any(|known| Js::str(known.as_str()) == *effort))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn js(text: &str) -> Js {
        Js::parse(text).unwrap()
    }

    fn parsed(spec: &str) -> Result<Js, String> {
        parse_task(&js(spec), "14:05", "chain-1")
    }

    fn settings() -> Settings {
        Settings {
            auto_routing: false,
            default_provider: "claude".into(),
            browser: true,
            tiers: Js::Undef,
            models: None,
        }
    }

    fn prepared(spec: &str, settings: &Settings) -> Result<Js, String> {
        let mut input = parsed(spec)?;
        prepare_chat(&mut input, settings)?;
        Ok(input)
    }

    #[test]
    fn fills_in_what_a_task_leaves_open() {
        let input = parsed(
            r#"{"type":"chat","prompt":" Hello ","workspaceId":"ws","config":{"model":"default","prGate":{"autoMerge":true}}}"#,
        );
        assert_eq!(
            input.unwrap().stringify().unwrap(),
            r#"{"type":"chat","priority":"normal","payload":{"kind":"chat","mode":"autopilot","prompt":"Hello","workspaceId":"ws"},"config":{"retryOnFailure":false,"prGate":{"autoMerge":true,"chainId":"chain-1"}},"displayName":"Hello"}"#
        );
    }

    #[test]
    fn a_chosen_model_the_agent_cannot_run_is_refused_before_anything_is_queued() {
        let spec = |provider: &str, model: &str| {
            format!(r#"{{"type":"chat","payload":{{"provider":"{provider}","model":"{model}"}}}}"#)
        };
        for (provider, name, model) in [
            ("claude", "Claude", "no-such-model-xyz"),
            ("codex", "Codex", "claude-sonnet-4.6"),
            ("copilot", "Copilot", "claude-provider-default"),
        ] {
            assert_eq!(
                parsed(&spec(provider, model)).unwrap_err(),
                format!("The model {model} can't be used with {name}. Pick one of {name}'s models, or leave the model out.")
            );
            let config = format!(
                r#"{{"type":"chat","payload":{{"provider":"{provider}"}},"config":{{"model":"{model}"}}}}"#
            );
            assert!(parsed(&config).is_err());
        }
        for (provider, model) in [
            ("claude", "claude-something-new"),
            ("codex", "gpt-9-new"),
            ("copilot", "no-such-model-xyz"),
            ("claude", "default"),
            ("codex", ""),
            ("copilot", "provider-default"),
        ] {
            assert!(parsed(&spec(provider, model)).is_ok(), "{provider} {model}");
        }
        // With auto routing the agent isn't known yet: the model stays.
        let auto = r#"{"type":"chat","payload":{"kind":"chat","model":"claude-sonnet-4.6","context":{"autoProviderRouting":{"requested":true}}}}"#;
        let kept = parsed(auto).unwrap();
        assert_eq!(kept.prop("payload").prop("model"), Js::str("claude-sonnet-4.6"));
        let tiered = r#"{"type":"chat","payload":{"provider":"claude","model":"gpt-6"},"config":{"effortTier":"high"}}"#;
        assert!(parsed(tiered).is_ok());
        // A tier's model that the agent can't run is nobody's choice.
        let tiers = js(r#"{"high":{"model":"gpt-mine","reasoningEffort":null}}"#);
        let settings = Settings { tiers, ..settings() };
        let tier =
            r#"{"type":"chat","payload":{"provider":"claude"},"config":{"effortTier":"high"}}"#;
        let config = prepared(tier, &settings).unwrap().prop("config");
        assert_eq!(config.prop("modelIsDefault"), Js::Bool(true));
    }

    #[test]
    fn saves_the_files_a_chat_came_with() {
        let tmp = tempfile::tempdir().unwrap();
        let mut payload = js(
            r#"{"kind":"chat","prompt":"See","attachments":[{"name":"a.png","mimeType":"image/png","size":3,"dataUrl":"data:image/png;base64,AAAA"},{"name":"n.txt","mimeType":"text/plain","size":2,"dataUrl":"data:text/plain;base64,aGk="}]}"#,
        );
        save_attachments(&mut payload, tmp.path()).unwrap();
        let Js::Arr(files) = payload.prop("attachments") else { panic!("no files") };
        assert_eq!(files.len(), 2);
        assert!(files.iter().all(|file| Path::new(&file.prop("path").js_string()).exists()));
        assert_eq!(payload.prop("images"), js(r#"["data:image/png;base64,AAAA"]"#));
        let prompt = payload.prop("prompt").js_string();
        assert!(prompt.starts_with("See") && prompt.contains("hi"), "{prompt}");
        // Files named already stay.
        let named = payload.clone();
        save_attachments(&mut payload, tmp.path()).unwrap();
        assert_eq!(payload, named);
        // Nothing usable: no attachments, and no folder left behind.
        let mut bad = js(r#"{"kind":"chat","attachments":[{"name":"a","size":1,"dataUrl":"x"}]}"#);
        save_attachments(&mut bad, tmp.path()).unwrap();
        assert_eq!(bad, js(r#"{"kind":"chat"}"#));
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[test]
    fn names_a_task() {
        let name = |spec: &str| parsed(spec).unwrap().prop("displayName").js_string();
        let long = "x".repeat(61);
        assert_eq!(
            name(&format!(r#"{{"type":"chat","prompt":"{long}"}}"#)),
            format!("{}...", &long[..57])
        );
        assert_eq!(
            name(r#"{"type":"run-workflow","payload":{"context":{"files":["a/b.md"]}}}"#),
            "Run Workflow: b.md"
        );
        assert_eq!(
            name(r#"{"type":"dream-run","payload":{"workspaceId":"w","trigger":"idle"}}"#),
            "Dream Run: Idle"
        );
        assert_eq!(name(r#"{"type":"custom"}"#), "Task @ 14:05");
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        for (spec, message) in [
            (r#"{}"#, "Missing required field: type"),
            (r#"{"type":"x"}"#, "Invalid task type: x. Valid types: chat, run-workflow, run-script, dream-run, custom"),
            (r#"{"type":"chat","payload":{"mode":"x"}}"#, "Invalid chat mode: x. Valid modes: ask, autopilot, ralph"),
            (r#"{"type":"chat","payload":{"provider":"x"}}"#, "Invalid provider: 'x'. Valid providers: copilot, codex, claude, freehand"),
            (r#"{"type":"chat","payload":{"chatStyle":1}}"#, "Invalid chatStyle: '1'. Valid styles: default, human, direct, terse, structured"),
            (r#"{"type":"chat","config":{"effortTier":"max"}}"#, "Invalid effortTier: 'max'. Valid tiers: very-low, low, medium, high"),
            (r#"{"type":"chat","config":{"prGate":{}}}"#, "Invalid prGate: expected { autoMerge: true }"),
            (r#"{"type":"dream-run"}"#, "Dream run payload.workspaceId is required"),
        ] {
            assert_eq!(parsed(spec).unwrap_err(), message);
        }
    }

    #[test]
    fn auto_routing_leaves_the_model_and_tier_for_the_start() {
        let spec = r#"{"type":"chat","payload":{"model":"gpt-6","context":{"autoProviderRouting":{"requested":true,"provider":"x"}}},"config":{"effortTier":"low"}}"#;
        assert_eq!(prepared(spec, &settings()).unwrap_err(), AUTO_IS_OFF);
        let on = Settings { auto_routing: true, ..settings() };
        let input = prepared(spec, &on).unwrap();
        assert_eq!(
            input.prop("config").stringify().unwrap(),
            r#"{"model":"gpt-6","retryOnFailure":false,"afterEffortTier":"low"}"#
        );
        assert_eq!(
            input.prop("payload").prop("context").stringify().unwrap(),
            r#"{"autoProviderRouting":{"requested":true}}"#
        );
    }

    #[test]
    fn only_a_project_has_an_orchestrator_and_only_the_server_gives_a_browser() {
        let context = |spec: &str| prepared(spec, &settings()).unwrap().prop("payload");
        let chat = context(
            r#"{"type":"chat","payload":{"workspaceId":"group-a","context":{"orchestrator":true}}}"#,
        );
        assert_eq!(
            (chat.prop("mode"), chat.prop("context").prop("orchestrator")),
            (Js::str("ask"), Js::Bool(true))
        );
        let chat = context(
            r#"{"type":"chat","payload":{"workspaceId":"ws","context":{"orchestrator":true}}}"#,
        );
        assert_eq!((chat.prop("mode"), chat.prop("context")), (Js::str("autopilot"), Js::Undef));
        let chat =
            context(r#"{"type":"chat","payload":{"workspaceId":"ws","prompt":"/browser go"}}"#);
        assert_eq!(chat.prop("context").prop("browserMode"), Js::Bool(true));
        let chat = context(
            r#"{"type":"chat","payload":{"workspaceId":"ws","prompt":"go","context":{"browserMode":true}}}"#,
        );
        assert_eq!(chat.prop("context").stringify().unwrap(), "{}");
    }

    #[test]
    fn a_tier_takes_a_model_the_provider_has() {
        let spec =
            r#"{"type":"chat","payload":{"provider":"claude"},"config":{"effortTier":"high"}}"#;
        let config = |models: Option<&str>| {
            let tiers = js(r#"{"high":{"model":"claude-mine","reasoningEffort":"high"}}"#);
            let settings = Settings { tiers, models: models.map(js), ..settings() };
            let config = prepared(spec, &settings)?.prop("config");
            Ok::<_, String>(format!(
                "{} {}",
                config.prop("model").js_string(),
                config.prop("reasoningEffort").js_string()
            ))
        };
        assert_eq!(config(None).unwrap(), "claude-mine high");
        assert_eq!(config(Some("[]")).unwrap(), "claude-mine high");
        let mine = r#"[{"id":"claude-mine","supportedReasoningEfforts":["high"]}]"#;
        assert_eq!(config(Some(mine)).unwrap(), "claude-mine high");
        let fable = r#"[{"id":"claude-mine","policy":{"state":"disabled"}},{"id":"fable","supportedReasoningEfforts":["medium"]}]"#;
        assert_eq!(config(Some(fable)).unwrap(), "fable medium");
        let off = r#"[{"id":"claude-mine","supportedReasoningEfforts":[]}]"#;
        assert!(config(Some(off)).unwrap_err().starts_with("No compatible Auto model is available for 'claude' effort tier 'high' (configured model 'claude-mine')."));
    }

    #[test]
    fn auto_routing_settles_the_tier_with_the_provider() {
        let tiers = js(r#"{"low":{"model":"claude-mine","reasoningEffort":"low"}}"#);
        let settled = |config: &str, models: Option<&str>| {
            let mut config = js(config);
            let models = models.map(js);
            settle_auto_tier(&mut config, "claude", &tiers, models.as_ref())?;
            Ok::<_, String>(config.stringify().unwrap())
        };
        let low = r#"{"afterEffortTier":"low"}"#;
        let mine = r#"{"afterEffortTier":"low","model":"claude-mine","reasoningEffort":"low"}"#;
        assert_eq!(settled(low, None).unwrap(), mine);
        let named = r#"{"afterEffortTier":"low","model":"opus"}"#;
        assert_eq!(settled(named, None).unwrap(), named);
        let effort = settled(r#"{"afterEffortTier":"low","reasoningEffort":"high"}"#, None);
        assert!(effort.unwrap().contains(r#""reasoningEffort":"high""#));
        // Without a tier it is the middle one, if there is a model for it.
        assert!(settled("{}", None).unwrap().contains("model"));
        let other = Some(r#"[{"id":"other"}]"#);
        assert_eq!(settled("{}", other).unwrap(), "{}");
        assert!(settled(low, other).unwrap_err().contains("effort tier 'low'"));
        assert_eq!(
            settled(r#"{"afterEffortTier":"max"}"#, None).unwrap(),
            r#"{"afterEffortTier":"max"}"#
        );
    }
}
