//! N-API binding for the chat executors' decisions (`core::executors::{
//! conversation_handoff, tool_preferences, skill_sources, turn_context,
//! process_lifecycle}`).
//! `src/executor-decisions.ts` wraps it. Values cross as JSON text.

use coc_native_core::executors::{
    conversation_handoff, process_lifecycle, skill_sources, tool_preferences, turn_context,
};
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

/// The project thread guidance constants by their old names, as JSON.
#[napi]
pub fn executor_turn_guidance() -> String {
    Value::Object(
        turn_context::GUIDANCE
            .iter()
            .map(|(name, text)| ((*name).to_owned(), Value::String((*text).to_owned())))
            .collect(),
    )
    .to_string()
}

/// One installed canvas extension.
#[napi(object)]
pub struct ExecutorCanvasExtension {
    pub extension_key: String,
    pub description: Option<String>,
}

/// What a turn's tool guidance and prompt prefix are made of.
#[napi(object)]
pub struct ExecutorTurnTextInput {
    pub base_guidance: String,
    pub canvas_extensions: Option<Vec<ExecutorCanvasExtension>>,
    pub orchestrator: bool,
    pub project_chat: bool,
    pub project_thread: bool,
    pub tool_names: Vec<String>,
    pub orchestrator_guidance: String,
    pub thread_resolve_tool_name: String,
    pub thread_resolve_guidance: String,
    pub project_threads_digest: String,
    pub browser_prompt: String,
}

/// A turn's tool guidance and prompt prefix.
#[napi(object)]
pub struct ExecutorTurnText {
    pub tool_guidance: String,
    pub browser_prompt: String,
}

/// The turn's tool guidance and prompt prefix.
#[napi]
pub fn executor_turn_text(input: ExecutorTurnTextInput) -> ExecutorTurnText {
    let extensions: Option<Vec<turn_context::CanvasExtension<'_>>> =
        input.canvas_extensions.as_ref().map(|list| {
            list.iter()
                .map(|e| turn_context::CanvasExtension {
                    extension_key: &e.extension_key,
                    description: e.description.as_deref(),
                })
                .collect()
        });
    let (tool_guidance, browser_prompt) = turn_context::turn_text(&turn_context::TurnText {
        base_guidance: &input.base_guidance,
        canvas_extensions: extensions.as_deref(),
        orchestrator: input.orchestrator,
        project_chat: input.project_chat,
        project_thread: input.project_thread,
        tool_names: &input.tool_names,
        orchestrator_guidance: &input.orchestrator_guidance,
        thread_resolve_tool_name: &input.thread_resolve_tool_name,
        thread_resolve_guidance: &input.thread_resolve_guidance,
        project_threads_digest: &input.project_threads_digest,
        browser_prompt: &input.browser_prompt,
    });
    ExecutorTurnText { tool_guidance, browser_prompt }
}

/// Whether a prompt holds the `/browser` command.
#[napi]
pub fn executor_browser_mode_requested(query: String) -> bool {
    turn_context::browser_mode_requested(&query)
}

/// The browser mode note.
#[napi]
pub fn executor_browser_mode_prompt(guidance: Option<String>) -> String {
    turn_context::browser_mode_prompt(guidance.as_deref())
}

/// Whether an orchestrator's thread list goes out in full, on `{ state?,
/// sessionCarriesHistory, turns, compaction? }` (turns slimmed).
#[napi]
pub fn executor_project_threads_digest_full(input_json: String) -> Result<bool> {
    let input = parse(&input_json)?;
    let turns = input.get("turns").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    Ok(turn_context::project_threads_digest_full(
        input.get("state"),
        input.get("sessionCarriesHistory") == Some(&Value::Bool(true)),
        turns,
        input.get("compaction"),
    ))
}

/// The first `.plan.md` the `tool-complete` tool calls (JSON array) created.
#[napi]
pub fn executor_scan_for_plan_file(tool_calls_json: String) -> Result<Option<String>> {
    let calls = parse(&tool_calls_json)?;
    Ok(process_lifecycle::scan_for_plan_file(
        calls.as_array().map(Vec::as_slice).unwrap_or_default(),
    ))
}

/// Whether a string is shaped like an absolute plan file path.
#[napi]
pub fn executor_is_plan_file_path(value: String) -> bool {
    process_lifecycle::as_plan_file_path(Some(&Value::String(value))).is_some()
}

/// The status a finished (`success`) or failed (`failure`) turn settles in;
/// `null` when the process is already terminal.
#[napi]
pub fn executor_settled_status(
    outcome: String,
    current_status: Option<String>,
    cancel_requested: bool,
) -> Option<String> {
    let outcome = if outcome == "success" {
        process_lifecycle::Outcome::Success
    } else {
        process_lifecycle::Outcome::Failure
    };
    process_lifecycle::settled_status(outcome, current_status.as_deref(), cancel_requested)
        .map(str::to_owned)
}

/// Whether a status is terminal.
#[napi]
pub fn executor_is_terminal_status(status: String) -> bool {
    process_lifecycle::is_terminal_status(&status)
}

/// The token fields a finished turn writes, as JSON.
#[napi]
pub fn executor_lifecycle_token_updates(
    current_json: String,
    usage_json: Option<String>,
) -> Result<String> {
    let current = parse(&current_json)?;
    let usage = usage_json.as_deref().map(parse).transpose()?;
    Ok(Value::Object(process_lifecycle::token_updates(Some(&current), usage.as_ref())).to_string())
}

/// The dream run ids a result names.
#[napi(object)]
pub struct ExecutorDreamProcessIds {
    pub analyzer_process_id: Option<String>,
    pub critic_process_id: Option<String>,
}

/// The dream run ids a result's `processes` names (JSON), when the metadata
/// has a `dream` object (JSON) to put them on.
#[napi]
pub fn executor_dream_process_ids(
    dream_json: Option<String>,
    processes_json: Option<String>,
) -> Result<Option<ExecutorDreamProcessIds>> {
    let dream = dream_json.as_deref().map(parse).transpose()?;
    let processes = processes_json.as_deref().map(parse).transpose()?;
    Ok(process_lifecycle::dream_process_ids(dream.as_ref(), processes.as_ref()).map(
        |(analyzer_process_id, critic_process_id)| ExecutorDreamProcessIds {
            analyzer_process_id,
            critic_process_id,
        },
    ))
}

/// The error of a follow-up that ended `failed` or `cancelled`.
#[napi]
pub fn executor_follow_up_failure(
    status: Option<String>,
    error_json: Option<String>,
) -> Result<Option<String>> {
    let error = error_json.as_deref().map(parse).transpose()?;
    Ok(process_lifecycle::follow_up_failure(status.as_deref(), error.as_ref()))
}
