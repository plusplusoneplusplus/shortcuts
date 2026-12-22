//! N-API binding for the LLM tool registry (`core::llm_tool_registry`): the
//! toggleable tool table, its feature groups, the off/approval list rules and
//! the settings page's parameter summaries. Tables cross as JSON text so key
//! order survives. `src/llm-tool-registry.ts` wraps it.

use coc_native_core::llm_tool_registry::{self as registry, RegistryFlags};
use napi_derive::napi;

/// Feature flags that hide tools; absent or false hides the feature's tools.
#[napi(object)]
pub struct LlmToolRegistryFlags {
    pub cron_enabled: Option<bool>,
    pub canvas_extensions_enabled: Option<bool>,
    pub kusto_enabled: Option<bool>,
    pub browser_control_enabled: Option<bool>,
    pub llm_tool_system_one_enabled: Option<bool>,
    pub chat_pad_enabled: Option<bool>,
}

/// The tool-name groups of the registry.
#[napi(object)]
pub struct LlmToolGroups {
    pub canvas: Vec<String>,
    pub canvas_extension: Vec<String>,
    pub kusto: Vec<String>,
    pub system_one: Vec<String>,
    pub tool_scripting: Vec<String>,
    pub query_pull_request: Vec<String>,
    pub chat_pad: Vec<String>,
    pub non_gateable: Vec<String>,
    pub default_approval_required: Vec<String>,
    pub default_disabled: Vec<String>,
    pub removed: Vec<String>,
}

fn flags(f: Option<LlmToolRegistryFlags>) -> RegistryFlags {
    let f = f.unwrap_or(LlmToolRegistryFlags {
        cron_enabled: None,
        canvas_extensions_enabled: None,
        kusto_enabled: None,
        browser_control_enabled: None,
        llm_tool_system_one_enabled: None,
        chat_pad_enabled: None,
    });
    RegistryFlags {
        cron_enabled: f.cron_enabled.unwrap_or(false),
        canvas_extensions_enabled: f.canvas_extensions_enabled.unwrap_or(false),
        kusto_enabled: f.kusto_enabled.unwrap_or(false),
        browser_control_enabled: f.browser_control_enabled.unwrap_or(false),
        llm_tool_system_one_enabled: f.llm_tool_system_one_enabled.unwrap_or(false),
        chat_pad_enabled: f.chat_pad_enabled.unwrap_or(false),
    }
}

fn owned(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

/// `JSON.stringify` of the full tool table, in display order.
#[napi]
pub fn llm_tool_registry_json() -> String {
    registry::registry_json()
}

/// The tool-name groups.
#[napi]
pub fn llm_tool_groups() -> LlmToolGroups {
    LlmToolGroups {
        canvas: owned(registry::CANVAS_TOOLS),
        canvas_extension: owned(registry::CANVAS_EXTENSION_TOOLS),
        kusto: owned(registry::KUSTO_TOOLS),
        system_one: owned(registry::SYSTEM_ONE_TOOLS),
        tool_scripting: owned(registry::TOOL_SCRIPTING_TOOLS),
        query_pull_request: owned(registry::QUERY_PULL_REQUEST_TOOLS),
        chat_pad: owned(registry::CHAT_PAD_TOOLS),
        non_gateable: owned(registry::NON_GATEABLE_TOOLS),
        default_approval_required: owned(registry::DEFAULT_APPROVAL_REQUIRED_TOOLS),
        default_disabled: registry::default_disabled(),
        removed: owned(registry::REMOVED_TOOLS),
    }
}

/// `JSON.stringify` of the registry without the tools of features that are off.
#[napi]
pub fn effective_llm_tool_registry_json(flags_in: Option<LlmToolRegistryFlags>) -> String {
    registry::effective_registry_json(flags(flags_in))
}

/// `JSON.stringify` of the settings page's tool list: the effective registry
/// with parameter summaries and `approvalGateable`.
#[napi]
pub fn llm_tool_settings_list_json(flags_in: Option<LlmToolRegistryFlags>) -> String {
    registry::settings_list_json(flags(flags_in))
}

/// Whether `run_tool_script` may call the tool.
#[napi]
pub fn is_scriptable_llm_tool(tool_name: String) -> bool {
    registry::is_scriptable(&tool_name)
}

/// Whether the tool no longer exists.
#[napi]
pub fn is_removed_llm_tool_name(tool_name: String) -> bool {
    registry::is_removed(&tool_name)
}

/// Whether a repo may mark the tool "require approval".
#[napi]
pub fn is_llm_tool_approval_gateable(tool_name: String) -> bool {
    registry::is_approval_gateable(&tool_name)
}

/// `toolNames` without removed tools.
#[napi]
pub fn filter_removed_llm_tool_names(tool_names: Vec<String>) -> Vec<String> {
    registry::filter_removed(&tool_names)
}

/// An approval-required list without non-gateable, removed or repeated names.
#[napi]
pub fn filter_approval_required_llm_tool_names(tool_names: Vec<String>) -> Vec<String> {
    registry::filter_approval_required(&tool_names)
}

/// For each tool name, whether it stays enabled under `disabled` (the default
/// list when absent).
#[napi]
pub fn llm_tool_enabled_mask(tool_names: Vec<String>, disabled: Option<Vec<String>>) -> Vec<bool> {
    registry::enabled_mask(&tool_names, disabled.as_deref())
}

/// `JSON.stringify` of the parameter-schema mirror.
#[napi]
pub fn llm_tool_parameter_schemas_json() -> String {
    registry::parameter_schemas_json()
}

/// The compact parameter list of a JSON schema given as JSON text, as JSON
/// text; undefined when it is not an object schema.
#[napi]
pub fn summarize_llm_tool_parameters_json(schema_json: String) -> Option<String> {
    registry::summarize_parameters_json(&schema_json)
}

/// The compact type label of one property schema given as JSON text.
#[napi]
pub fn compact_llm_tool_param_type_json(prop_json: String) -> String {
    registry::compact_param_type(
        &coc_native_core::transcripts::json::Json::parse(&prop_json)
            .unwrap_or(coc_native_core::transcripts::json::Json::Null),
    )
}
