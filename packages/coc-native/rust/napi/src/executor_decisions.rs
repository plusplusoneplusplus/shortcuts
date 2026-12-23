//! N-API binding for the chat executors' decisions (`core::executors::{
//! conversation_handoff, tool_preferences, skill_sources}`).
//! `src/executor-decisions.ts` wraps it. Values cross as JSON text.

use coc_native_core::executors::{conversation_handoff, skill_sources, tool_preferences};
use napi::{Error, Result, Status};
use napi_derive::napi;
use serde_json::{json, Value};

fn parse(text: &str) -> Result<Value> {
    serde_json::from_str(text).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))
}

/// The handoff's constants and the web search guidance suffix, as JSON.
#[napi]
pub fn executor_decision_constants() -> String {
    use conversation_handoff as h;
    json!({
        "MAX_HANDOFF_TOKENS": h::MAX_HANDOFF_TOKENS,
        "HANDOFF_CONTEXT_WINDOW_FRACTION": h::HANDOFF_CONTEXT_WINDOW_FRACTION,
        "UNKNOWN_WINDOW_HANDOFF_TOKENS": h::UNKNOWN_WINDOW_HANDOFF_TOKENS,
        "EXTENDED_HANDOFF_CONTEXT_WINDOW_FRACTION": h::EXTENDED_HANDOFF_CONTEXT_WINDOW_FRACTION,
        "EXTENDED_UNKNOWN_WINDOW_HANDOFF_TOKENS": h::EXTENDED_UNKNOWN_WINDOW_HANDOFF_TOKENS,
        "IMAGE_MARKER": h::IMAGE_MARKER,
        "TRUNCATION_MARKER": h::TRUNCATION_MARKER,
        "WEB_SEARCH_GUIDANCE_SUFFIX": tool_preferences::web_search_guidance_suffix(),
    })
    .to_string()
}

/// `buildConversationHandoff` on `{ turns?, cutoffTurnIndex?, targetProvider,
/// contextWindow?, extendedBudget? }` (turns slimmed by the wrapper).
#[napi]
pub fn executor_build_conversation_handoff(input_json: String) -> Result<Option<String>> {
    let input = parse(&input_json)?;
    Ok(conversation_handoff::build(&conversation_handoff::HandoffInput::from_json(&input)))
}

/// `resolveHandoffTokenBudget`.
#[napi]
pub fn executor_handoff_token_budget(context_window: Option<f64>, extended: bool) -> f64 {
    conversation_handoff::token_budget(context_window, extended)
}

/// `estimateHandoffTokens`.
#[napi]
pub fn executor_estimate_handoff_tokens(text: String) -> f64 {
    conversation_handoff::estimate_tokens(&text)
}

/// `conversationHandoffOmittedHistory`.
#[napi]
pub fn executor_handoff_omitted_history(handoff: Option<String>) -> bool {
    conversation_handoff::omitted_history(handoff.as_deref())
}

/// One addon of `applyLlmToolPreferences`.
#[napi(object)]
pub struct ExecutorToolAddon {
    pub tool_names: Vec<String>,
    pub suffix: String,
}

/// Which tools each addon keeps, and the tool guidance.
#[napi(object)]
pub struct ExecutorToolPreferences {
    pub masks: Vec<Vec<bool>>,
    pub tool_guidance: String,
}

/// `applyLlmToolPreferences` on tool names.
#[napi]
pub fn executor_apply_llm_tool_preferences(
    addons: Vec<ExecutorToolAddon>,
    disabled: Option<Vec<String>>,
) -> ExecutorToolPreferences {
    let refs: Vec<tool_preferences::Addon<'_>> = addons
        .iter()
        .map(|a| tool_preferences::Addon { tool_names: &a.tool_names, suffix: &a.suffix })
        .collect();
    let (masks, tool_guidance) = tool_preferences::apply(&refs, disabled.as_deref());
    ExecutorToolPreferences { masks, tool_guidance }
}

/// The ask_user conflict error text, if any.
#[napi]
pub fn executor_ask_user_conflict(
    tool_names: Option<Vec<String>>,
    native_callback: bool,
) -> Option<String> {
    tool_preferences::ask_user_conflict(tool_names.as_deref(), native_callback).map(str::to_owned)
}

/// The `globalDisabledSkills` of a parsed `preferences.json` (JSON text), as
/// JSON; the strict check's failure throws its message.
#[napi]
pub fn executor_global_disabled_skills(prefs_json: String, strict: bool) -> Result<String> {
    let prefs = parse(&prefs_json)?;
    skill_sources::global_disabled_skills(&prefs, strict)
        .map(|list| Value::Array(list).to_string())
        .map_err(|message| Error::new(Status::GenericFailure, message))
}

/// `[...new Set([...(existing ?? []), ...extra])]` on JSON arrays.
#[napi]
pub fn executor_merge_skill_names(
    existing_json: Option<String>,
    extra_json: String,
) -> Result<String> {
    let existing = existing_json.as_deref().map(parse).transpose()?;
    let extra = parse(&extra_json)?;
    let merged = skill_sources::merge_names(
        existing.as_ref().and_then(Value::as_array).map(Vec::as_slice),
        extra.as_array().map(Vec::as_slice).unwrap_or_default(),
    );
    Ok(Value::Array(merged).to_string())
}

/// The unified project > plugin > Global layers.
#[napi(object)]
pub struct ExecutorUnifiedSkillLayers {
    pub plugin_dirs: Vec<String>,
    pub global_dirs: Vec<String>,
    pub unified_dirs: Vec<String>,
}

#[napi]
pub fn executor_unified_skill_layers(
    project_dirs: Vec<String>,
    plugin_dirs: Vec<String>,
    global_dirs: Vec<String>,
    global_enabled: bool,
) -> ExecutorUnifiedSkillLayers {
    let layers =
        skill_sources::unified_layers(&project_dirs, &plugin_dirs, &global_dirs, global_enabled);
    ExecutorUnifiedSkillLayers {
        plugin_dirs: layers.plugin_dirs,
        global_dirs: layers.global_dirs,
        unified_dirs: layers.unified_dirs,
    }
}
