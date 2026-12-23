//! The session config of one Copilot request, sans IO: a chat turn's plain
//! fields (coc's `SendMessageOptions`) and its [`SessionPlan`] as the
//! `SessionConfig` that `copilot.sessionParams` puts on the wire.
//!
//! The same choices coc's agent `RequestRunner` makes in Node
//! (`request-runner.ts`).

use coc_base::workspace::node_path_resolve_from;

use super::request::{plan_session, resolve_roots, RequestFacts, SessionPlan};
use crate::ralph::json::Js;

/// A list of strings, or `None` when the field is absent.
fn strings(value: &Js) -> Option<Vec<String>> {
    match value {
        Js::Arr(items) => Some(
            items
                .iter()
                .filter_map(|item| match item {
                    Js::Str(text) => Some(text.clone()),
                    _ => None,
                })
                .collect(),
        ),
        _ => None,
    }
}

fn text(value: &Js) -> String {
    match value {
        Js::Str(text) => text.clone(),
        _ => String::new(),
    }
}

/// How `request` sets up its session. Relative extra roots resolve against
/// its working directory, else against `cwd`, Node's own.
pub fn plan(request: &Js, win32: bool) -> SessionPlan {
    let cwd = text(&request.prop("cwd"));
    let working_directory = text(&request.prop("workingDirectory"));
    let from = if working_directory.is_empty() {
        cwd
    } else {
        node_path_resolve_from(win32, &cwd, &working_directory)
    };
    let roots =
        |key: &str| resolve_roots(win32, Some(&from), strings(&request.prop(key)).as_deref());
    plan_session(&RequestFacts {
        has_model: request.prop("model").truthy(),
        has_reasoning_effort: request.prop("reasoningEffort").truthy(),
        streaming: request.prop("streaming").truthy(),
        has_chunk_callback: request.prop("wantsChunks").truthy(),
        additional_directories: roots("additionalDirectories"),
        read_only_directories: roots("readOnlyDirectories"),
        has_plugin_directories: request.prop("pluginDirectories").truthy(),
        // Node already read the MCP config into `mcpServers`.
        load_default_mcp: false,
        has_explicit_mcp: false,
        coc_home: text(&request.prop("cocHome")),
        temp_dir: text(&request.prop("tempDir")),
    })
}

/// The `SessionConfig` of `request`.
pub fn session_config(request: &Js, plan: &SessionPlan) -> Js {
    let mut config = Vec::new();
    let mut take = |key: &'static str, on: bool| {
        if on {
            config.push((key, request.prop(key)));
        }
    };
    let given = |key: &str| request.prop(key).truthy();
    let before = !plan.set_model_after_create;
    take("workingDirectory", given("workingDirectory"));
    take("model", given("model") && before);
    take("systemMessage", given("systemMessage"));
    take("reasoningEffort", given("reasoningEffort") && before);
    take("contextTier", given("contextTier") && before);
    for key in ["availableTools", "excludedTools", "skillDirectories", "pluginDirectories"] {
        take(key, given(key));
    }
    let disabled = strings(&request.prop("disabledSkills")).is_some_and(|s| !s.is_empty());
    take("disabledSkills", disabled);
    take("infiniteSessions", request.get("infiniteSessions").is_some());
    take("mcpServers", given("mcpServers"));
    if plan.streaming {
        config.push(("streaming", Js::Bool(true)));
    }
    if let Some(directories) = &plan.instruction_directories {
        let directories = directories.iter().map(Js::str).collect();
        config.push(("instructionDirectories", Js::Arr(directories)));
    }
    Js::obj(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(request: &str) -> (SessionPlan, String) {
        let request = Js::parse(request).unwrap();
        let plan = plan(&request, false);
        let config = session_config(&request, &plan).stringify().unwrap();
        (plan, config)
    }

    #[test]
    fn only_what_the_turn_asked_for_goes_in() {
        let (_, bare) = config(r#"{"prompt":"hi","cwd":"/c","disabledSkills":[],"model":""}"#);
        assert_eq!(bare, "{}");
        let (_, full) = config(
            r#"{"cwd":"/c","workingDirectory":"/w","model":"m","contextTier":"long","wantsChunks":true,
                "excludedTools":["builtin:ask_user"],"disabledSkills":["s"],"pluginDirectories":[],
                "infiniteSessions":{"enabled":true},"mcpServers":{}}"#,
        );
        assert_eq!(
            full,
            r#"{"workingDirectory":"/w","model":"m","contextTier":"long","excludedTools":["builtin:ask_user"],"pluginDirectories":[],"disabledSkills":["s"],"infiniteSessions":{"enabled":true},"mcpServers":{},"streaming":true}"#
        );
    }

    #[test]
    fn a_model_with_an_effort_is_set_after_the_session_exists() {
        let (plan, config) =
            config(r#"{"model":"m","reasoningEffort":"high","contextTier":"long","cwd":"/c"}"#);
        assert!(plan.set_model_after_create);
        assert_eq!(config, "{}");
    }

    #[test]
    fn extra_roots_resolve_against_the_working_directory_or_nodes() {
        let (plan, config) = config(
            r#"{"cwd":"/c","workingDirectory":"/w/x","additionalDirectories":["../a"],
                "readOnlyDirectories":["ro"],"cocHome":"/h/.coc","tempDir":"/tmp"}"#,
        );
        assert_eq!(plan.allow_paths, ["/w/a", "/w/x/ro"]);
        let sandbox = plan.sandbox.unwrap();
        assert_eq!(sandbox.readwrite_paths, ["/w/a", "/h/.coc", "/tmp"]);
        assert_eq!(sandbox.readonly_paths, ["/w/x/ro"]);
        assert!(config.contains(r#""instructionDirectories":["/w/a","/w/x/ro"]"#));
        let request = Js::parse(r#"{"cwd":"/c","additionalDirectories":["a"]}"#).unwrap();
        assert_eq!(super::plan(&request, false).allow_paths, ["/c/a"]);
    }
}
