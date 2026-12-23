//! Replays `fixtures/llm_tool_registry/golden.json` (what coc's TypeScript
//! LLM tool registry answered) against `llm_tool_registry`.

use coc_native_core::llm_tool_registry::{
    compact_param_type, default_disabled, effective_registry, effective_registry_json,
    enabled_mask, filter_approval_required, filter_removed, is_approval_gateable, is_removed,
    is_scriptable, parameter_schemas_json, registry_json, settings_list_json,
    summarize_parameters_json, tool_names, RegistryFlags, CANVAS_EXTENSION_TOOLS, CANVAS_TOOLS,
    CHAT_PAD_TOOLS, DEFAULT_APPROVAL_REQUIRED_TOOLS, KUSTO_TOOLS, NON_GATEABLE_TOOLS,
    QUERY_PULL_REQUEST_TOOLS, SYSTEM_ONE_TOOLS, TOOL_SCRIPTING_TOOLS,
};
use coc_native_core::transcripts::json::Json;

/// Parsed with JavaScript key order, so schemas re-serialize as recorded.
fn golden() -> Json {
    Json::parse(include_str!("fixtures/llm_tool_registry/golden.json")).unwrap()
}

fn arr(v: &Json) -> &[Json] {
    v.as_array().unwrap()
}

fn s(v: &Json) -> &str {
    v.as_str().unwrap()
}

fn b(v: &Json) -> bool {
    matches!(v, Json::Bool(true))
}

fn strings(v: &Json) -> Vec<String> {
    arr(v).iter().map(|x| s(x).to_string()).collect()
}

fn owned(list: &[&str]) -> Vec<String> {
    list.iter().map(|x| x.to_string()).collect()
}

fn flags(v: &Json) -> RegistryFlags {
    RegistryFlags {
        cron_enabled: b(v.get("cronEnabled").unwrap()),
        canvas_extensions_enabled: b(v.get("canvasExtensionsEnabled").unwrap()),
        kusto_enabled: b(v.get("kustoEnabled").unwrap()),
        browser_control_enabled: b(v.get("browserControlEnabled").unwrap()),
        llm_tool_system_one_enabled: b(v.get("llmToolSystemOneEnabled").unwrap()),
        chat_pad_enabled: b(v.get("chatPadEnabled").unwrap()),
    }
}

#[test]
fn tables_are_byte_identical() {
    let g = golden();
    assert_eq!(registry_json(), s(g.get("registryJson").unwrap()));
    let names: Vec<String> = tool_names().to_vec();
    let mut unique = names.clone();
    unique.sort();
    unique.dedup();
    assert_eq!(unique.len(), names.len(), "tool names are unique");
}

/// The old table listed each tool's parameters by hand; the settings page
/// shows the same summary of the live ones.
#[test]
fn live_schemas_summarize_as_the_old_mirror() {
    let summaries = |schemas: &str| {
        let Some(Json::Obj(schemas)) = Json::parse(schemas) else { panic!("schemas") };
        let mut summaries: Vec<(String, Option<String>)> = schemas
            .into_iter()
            .map(|(name, schema)| (name, summarize_parameters_json(&schema.stringify())))
            .collect();
        summaries.sort();
        summaries
    };
    let g = golden();
    let recorded = summaries(s(g.get("parameterSchemasJson").unwrap()));
    assert_eq!(summaries(&parameter_schemas_json()), recorded);
}

#[test]
fn groups_match() {
    let g = golden();
    let groups = g.get("groups").unwrap();
    let group = |k: &str| strings(groups.get(k).unwrap());
    assert_eq!(owned(CANVAS_TOOLS), group("canvas"));
    assert_eq!(owned(CANVAS_EXTENSION_TOOLS), group("canvasExtension"));
    assert_eq!(owned(KUSTO_TOOLS), group("kusto"));
    assert_eq!(owned(SYSTEM_ONE_TOOLS), group("systemOne"));
    assert_eq!(owned(TOOL_SCRIPTING_TOOLS), group("toolScripting"));
    assert_eq!(owned(QUERY_PULL_REQUEST_TOOLS), group("queryPullRequest"));
    assert_eq!(owned(CHAT_PAD_TOOLS), group("chatPad"));
    assert_eq!(owned(NON_GATEABLE_TOOLS), group("nonGateable"));
    assert_eq!(owned(DEFAULT_APPROVAL_REQUIRED_TOOLS), group("defaultApprovalRequired"));
    assert_eq!(default_disabled(), group("defaultDisabled"));
    assert_eq!(default_disabled(), group("effectiveDefaultDisabled"));
}

#[test]
fn effective_registry_and_settings_list_match() {
    let g = golden();
    let cases = arr(g.get("effective").unwrap());
    assert_eq!(cases.len(), 64);
    for case in cases {
        let f = flags(case.get("flags").unwrap());
        let names: Vec<String> =
            effective_registry(f).iter().map(|t| s(t.get("name").unwrap()).to_string()).collect();
        assert_eq!(names, strings(case.get("names").unwrap()), "{f:?}");
        if let Some(expected) = case.get("settingsJson") {
            assert_eq!(settings_list_json(f), s(expected), "{f:?}");
        }
    }
    let none = RegistryFlags::default();
    let names: Vec<String> =
        effective_registry(none).iter().map(|t| s(t.get("name").unwrap()).to_string()).collect();
    assert_eq!(names, strings(g.get("effectiveNoArgs").unwrap()));
    assert!(effective_registry_json(none).starts_with("[{\"name\":\"suggest_follow_ups\""));
}

#[test]
fn name_predicates_match() {
    for case in arr(golden().get("names").unwrap()) {
        let name = s(case.get("name").unwrap());
        assert_eq!(is_scriptable(name), b(case.get("scriptable").unwrap()), "{name}");
        assert_eq!(is_removed(name), b(case.get("removed").unwrap()), "{name}");
        assert_eq!(is_approval_gateable(name), b(case.get("gateable").unwrap()), "{name}");
    }
}

#[test]
fn name_lists_match() {
    for case in arr(golden().get("nameLists").unwrap()) {
        let names = strings(case.get("names").unwrap());
        assert_eq!(filter_removed(&names), strings(case.get("withoutRemoved").unwrap()));
        assert_eq!(
            filter_approval_required(&names),
            strings(case.get("approvalRequired").unwrap())
        );
    }
}

#[test]
fn disabled_filter_matches() {
    for case in arr(golden().get("filterDisabled").unwrap()) {
        let disabled = match case.get("disabled").unwrap() {
            Json::Null => None,
            list => Some(strings(list)),
        };
        let tools = strings(case.get("toolNames").unwrap());
        let mask = enabled_mask(&tools, disabled.as_deref());
        let kept: Vec<String> =
            tools.iter().zip(mask).filter(|(_, keep)| *keep).map(|(n, _)| n.clone()).collect();
        assert_eq!(kept, strings(case.get("kept").unwrap()), "{disabled:?} {tools:?}");
    }
}

#[test]
fn parameter_summaries_match() {
    let g = golden();
    for case in arr(g.get("summaries").unwrap()) {
        let schema = case.get("schema").unwrap().stringify();
        let expected = case.get("summaryJson").unwrap().as_str().map(str::to_string);
        assert_eq!(summarize_parameters_json(&schema), expected, "{schema}");
    }
    for case in arr(g.get("compactTypes").unwrap()) {
        let prop = case.get("prop").unwrap();
        assert_eq!(compact_param_type(prop), s(case.get("type").unwrap()), "{}", prop.stringify());
    }
}
