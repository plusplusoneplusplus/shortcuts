//! The user-toggleable LLM tools of coc's chat executor sessions (was coc's
//! `server/llm-tools/llm-tool-registry.ts`, `llm-tool-parameters.ts` and
//! `llm-tool-parameter-schemas.ts`).
//!
//! - `registry.json` holds the tool table in display order (name, settings
//!   label and description, default on/off, `scriptable: false` for tools
//!   `run_tool_script` may not call, `readOnly` for tools canvas scripts may
//!   call).
//!   UI side channels (`suggest_follow_ups`, `react`, `update_checklist`),
//!   stateful UI control (`browser`), questions (`ask_user`), job starts
//!   (`send_message`, `cancel_thread`), outward side effects
//!   (`create_pull_request`), `pad_set` and `extension_canvas` are not
//!   scriptable. The table keeps the old TypeScript key order, so its
//!   JSON is byte for byte what the settings page received.
//! - The settings page's compact parameter summary comes from what the model
//!   reads about each tool (`llm_tools::definitions`).
//! - Feature groups hide tools whose feature is off; the removed names are
//!   tools that no longer exist but may linger in saved preferences.

use std::collections::HashSet;
use std::sync::OnceLock;

use crate::llm_tools::definitions;
use crate::ralph::json::Js;
use crate::transcripts::json::Json;

/// Artifact and canvas-read tools.
pub const CANVAS_TOOLS: &[&str] = &[
    "write_artifact",
    "save_artifact_file",
    "read_artifact",
    "reply_artifact_comment",
    "read_canvas",
];
/// Installed-extension tools, gated by `canvasExtensions.enabled`.
pub const CANVAS_EXTENSION_TOOLS: &[&str] =
    &["extension_canvas", "list_canvas_capabilities", "manage_canvas", "invoke_canvas_action"];
/// Kusto tools, gated by `kusto.enabled`.
pub const KUSTO_TOOLS: &[&str] = &["kusto_query", "execute_kusto_query", "execute_kusto_command"];
/// System One, gated by `LLMToolSystemOne.enabled`.
pub const SYSTEM_ONE_TOOLS: &[&str] = &["system_one"];
/// Tool scripting.
pub const TOOL_SCRIPTING_TOOLS: &[&str] = &["run_tool_script", "mcp_call"];
/// The query-pull-request feature.
pub const QUERY_PULL_REQUEST_TOOLS: &[&str] = &["query_pull_request"];
/// Chat Pad, gated by `features.chatPad`.
pub const CHAT_PAD_TOOLS: &[&str] = &["pad_set"];
/// Tools that can never ask for approval: `ask_user` is the approval prompt
/// itself, `suggest_follow_ups` and `react` only render chips and
/// `update_checklist` only renders a card.
pub const NON_GATEABLE_TOOLS: &[&str] =
    &["ask_user", "suggest_follow_ups", "react", "update_checklist"];
/// Tools that ask before running unless the repo opts out. Approval is
/// opt-in for every tool today.
pub const DEFAULT_APPROVAL_REQUIRED_TOOLS: &[&str] = &[];
/// Tools that no longer exist.
pub const REMOVED_TOOLS: &[&str] = &["create_bug", "get_work_item", "create_update_work_item"];

/// The feature flags that hide tools; a flag left off hides its tools.
#[derive(Clone, Copy, Debug, Default)]
pub struct RegistryFlags {
    pub cron_enabled: bool,
    pub canvas_extensions_enabled: bool,
    pub kusto_enabled: bool,
    pub browser_control_enabled: bool,
    pub llm_tool_system_one_enabled: bool,
    pub chat_pad_enabled: bool,
}

/// One compact parameter row of the settings page.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolParam {
    pub name: String,
    /// A JSON-schema primitive, `{...}`, `[...]`, `enum` or `any`.
    pub type_label: String,
    pub required: bool,
}

struct Tables {
    registry: Vec<Json>,
    names: Vec<String>,
    schemas: Vec<(String, Json)>,
}

fn tables() -> &'static Tables {
    static TABLES: OnceLock<Tables> = OnceLock::new();
    TABLES.get_or_init(|| {
        let data = Json::parse(include_str!("registry.json")).expect("registry.json is valid");
        let registry = data.get("registry").and_then(Json::as_array).expect("registry").to_vec();
        let names: Vec<String> = registry
            .iter()
            .map(|t| t.get("name").and_then(Json::as_str).expect("tool name").to_string())
            .collect();
        let schema = |name: &String| {
            let definition = definitions::definition(name, &Js::Undef)?;
            let schema = Json::parse(&definition.prop("parameters").stringify()?)?;
            Some((name.clone(), schema))
        };
        let schemas = names.iter().filter_map(schema).collect();
        Tables { registry, names, schemas }
    })
}

/// The tool table in display order.
pub fn registry() -> &'static [Json] {
    &tables().registry
}

/// `JSON.stringify(LLM_TOOL_REGISTRY)`.
pub fn registry_json() -> String {
    Json::Arr(registry().to_vec()).stringify()
}

fn flag(tool: &Json, key: &str) -> Option<bool> {
    match tool.get(key) {
        Some(Json::Bool(value)) => Some(*value),
        _ => None,
    }
}

fn tool_name(tool: &Json) -> &str {
    tool.get("name").and_then(Json::as_str).unwrap_or_default()
}

/// The registry without the tools of features that are off.
pub fn effective_registry(flags: RegistryFlags) -> Vec<&'static Json> {
    let hidden = |name: &str| {
        (!flags.cron_enabled && name == "scheduleWakeup")
            || (!flags.canvas_extensions_enabled && CANVAS_EXTENSION_TOOLS.contains(&name))
            || (!flags.kusto_enabled && KUSTO_TOOLS.contains(&name))
            || (!flags.browser_control_enabled && name == "browser")
            || (!flags.llm_tool_system_one_enabled && SYSTEM_ONE_TOOLS.contains(&name))
            || (!flags.chat_pad_enabled && CHAT_PAD_TOOLS.contains(&name))
    };
    registry().iter().filter(|tool| !hidden(tool_name(tool))).collect()
}

/// `JSON.stringify` of [`effective_registry`].
pub fn effective_registry_json(flags: RegistryFlags) -> String {
    Json::Arr(effective_registry(flags).into_iter().cloned().collect()).stringify()
}

/// The settings page's tool list: the effective registry, each tool with its
/// parameter summary (when the mirror has one) and `approvalGateable`.
pub fn settings_list_json(flags: RegistryFlags) -> String {
    Json::Arr(settings_list(flags)).stringify()
}

pub fn settings_list(flags: RegistryFlags) -> Vec<Json> {
    effective_registry(flags)
        .into_iter()
        .map(|tool| {
            let Json::Obj(mut entries) = tool.clone() else { unreachable!() };
            let name = tool_name(tool).to_string();
            if let Some(params) = parameter_schema(&name).and_then(summarize_parameters) {
                set(&mut entries, "params", params_json(&params));
            }
            set(&mut entries, "approvalGateable", Json::Bool(is_approval_gateable(&name)));
            Json::Obj(entries)
        })
        .collect()
}

/// `{ ...object, [key]: value }`: an existing key keeps its place.
fn set(entries: &mut Vec<(String, Json)>, key: &str, value: Json) {
    match entries.iter_mut().find(|(k, _)| k == key) {
        Some(entry) => entry.1 = value,
        None => entries.push((key.to_string(), value)),
    }
}

/// Whether `run_tool_script` may call the tool. Unregistered tools may not.
pub fn is_scriptable(name: &str) -> bool {
    registry().iter().any(|tool| tool_name(tool) == name && flag(tool, "scriptable") != Some(false))
}

/// Whether the table lists the tool.
pub fn is_registered(name: &str) -> bool {
    registry().iter().any(|tool| tool_name(tool) == name)
}

/// Whether the tool only reads.
pub fn is_read_only(name: &str) -> bool {
    registry().iter().any(|tool| tool_name(tool) == name && flag(tool, "readOnly") == Some(true))
}

/// Whether the tool no longer exists.
pub fn is_removed(name: &str) -> bool {
    REMOVED_TOOLS.contains(&name)
}

/// `names` without removed tools.
pub fn filter_removed(names: &[String]) -> Vec<String> {
    names.iter().filter(|n| !is_removed(n)).cloned().collect()
}

/// Whether a repo may mark the tool "require approval".
pub fn is_approval_gateable(name: &str) -> bool {
    !NON_GATEABLE_TOOLS.contains(&name) && !is_removed(name)
}

/// An approval-required list without non-gateable and removed names or
/// repeats (first occurrence wins).
pub fn filter_approval_required(names: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    names.iter().filter(|n| is_approval_gateable(n) && seen.insert(n.as_str())).cloned().collect()
}

/// Tools that are off when a repo has no preference.
pub fn default_disabled() -> Vec<String> {
    registry()
        .iter()
        .filter(|tool| flag(tool, "enabledByDefault") != Some(true))
        .map(|tool| tool_name(tool).to_string())
        .collect()
}

/// For each tool name, whether it stays: not removed and not in `disabled`
/// (the default-disabled list when `None`; removed names in it are ignored).
pub fn enabled_mask(tool_names: &[String], disabled: Option<&[String]>) -> Vec<bool> {
    let disabled = match disabled {
        Some(list) => filter_removed(list),
        None => default_disabled(),
    };
    tool_names.iter().map(|name| !is_removed(name) && !disabled.iter().any(|d| d == name)).collect()
}

/// The mirrored input schema of a registered tool.
pub fn parameter_schema(name: &str) -> Option<&'static Json> {
    tables().schemas.iter().find(|(k, _)| k == name).map(|(_, v)| v)
}

/// `JSON.stringify(LLM_TOOL_PARAMETER_SCHEMAS)`.
pub fn parameter_schemas_json() -> String {
    Json::Obj(tables().schemas.clone()).stringify()
}

/// Every registered tool name, in display order.
pub fn tool_names() -> &'static [String] {
    &tables().names
}

/// A JSON-schema `type`: the string, or the first non-`"null"` string of a
/// union. `Some("")` stays, as the empty string did in JavaScript.
fn normalize_type(value: Option<&Json>) -> Option<&str> {
    match value {
        Some(Json::Str(s)) => Some(s),
        Some(Json::Arr(items)) => items.iter().filter_map(Json::as_str).find(|s| *s != "null"),
        _ => None,
    }
}

/// The compact type label of one property schema.
pub fn compact_param_type(prop: &Json) -> String {
    if !prop.is_object() {
        return "any".into();
    }
    match normalize_type(prop.get("type")) {
        Some("object") => return "{...}".into(),
        Some("array") => return "[...]".into(),
        Some(t) if !t.is_empty() => return t.into(),
        _ => {}
    }
    if prop.get("properties").is_some_and(Json::is_object) {
        "{...}".into()
    } else if prop.get("items").is_some() {
        "[...]".into()
    } else if prop.get("enum").and_then(Json::as_array).is_some() {
        "enum".into()
    } else {
        "any".into()
    }
}

/// The compact parameter list of an object schema, in `properties` order;
/// `None` when the value is not an object schema (no parameters known), an
/// empty list when it declares none.
pub fn summarize_parameters(schema: &Json) -> Option<Vec<ToolParam>> {
    if !schema.is_object() {
        return None;
    }
    let properties = schema.get("properties");
    let is_object_schema = normalize_type(schema.get("type")) == Some("object")
        || properties.is_some_and(Json::is_object);
    if !is_object_schema {
        return None;
    }
    let Some(Json::Obj(properties)) = properties else {
        return Some(Vec::new());
    };
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Json::as_array)
        .map(|items| items.iter().filter_map(Json::as_str).collect())
        .unwrap_or_default();
    Some(
        properties
            .iter()
            .map(|(name, prop)| ToolParam {
                name: name.clone(),
                type_label: compact_param_type(prop),
                required: required.contains(&name.as_str()),
            })
            .collect(),
    )
}

/// `JSON.stringify` of a parameter list.
pub fn params_json(params: &[ToolParam]) -> Json {
    Json::Arr(
        params
            .iter()
            .map(|p| {
                Json::Obj(vec![
                    ("name".into(), Json::Str(p.name.clone())),
                    ("type".into(), Json::Str(p.type_label.clone())),
                    ("required".into(), Json::Bool(p.required)),
                ])
            })
            .collect(),
    )
}

/// [`summarize_parameters`] over JSON text, answering JSON text (`None` for
/// no summary or unparseable text).
pub fn summarize_parameters_json(schema_json: &str) -> Option<String> {
    let schema = Json::parse(schema_json)?;
    summarize_parameters(&schema).map(|params| params_json(&params).stringify())
}
