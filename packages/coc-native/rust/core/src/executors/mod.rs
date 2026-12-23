//! The chat executors' prompt text, ported from coc `server/executors`:
//! the tagged prompt blocks, the per-turn chat-mode directive and its
//! re-injection decision, the executor system message, the continuation mode
//! of a follow-up, the reply text of a turn and the prompt a queued task
//! carries. Also the skill folder resolution and staging (`skill_config`),
//! the chat-style re-injection decision (`chat_style`) and the chat title
//! text (`title`). The executors' policies (`src/executor-policies.ts`): the
//! tool-call ledger fold (`tool_ledger`), the chat image policy
//! (`chat_image`), the reasoning half of the turn policy (`turn_policy`) and
//! the LLM tool approval gate's fixed rules (`tool_approval`). The
//! executors' decisions (`src/executor-decisions.ts`): the provider handoff
//! (`conversation_handoff`), the per-turn tool preferences
//! (`tool_preferences`), the skill source rules (`skill_sources`), the chat
//! turn's guidance and thread list decision (`turn_context`) and the process
//! lifecycle's settlement, token and plan file rules (`process_lifecycle`).
//! The project orchestrator's tool lists and guidance
//! (`orchestrator_profile`), which turns never get the plan save destination
//! (`plan_save`), a finished turn's performance event (`turn_perf`) and the
//! prompts the admin page lists (`prompt_catalog`).
//!
//! Inputs arrive as the JSON the TypeScript wrapper
//! (`packages/coc-native/src/executor-prompts.ts`) writes: a key the
//! TypeScript left `undefined` is absent, which is how `??`, `!== undefined`
//! and optional chaining are told apart from `null`.

pub mod chat_image;
pub mod chat_mode;
pub mod chat_style;
pub mod compaction;
pub mod continuation;
pub mod conversation_handoff;
pub mod orchestrator_profile;
pub mod plan_save;
pub mod process_lifecycle;
pub mod prompt_catalog;
pub mod prompt_tags;
pub mod prompt_text;
pub mod reply_text;
pub mod skill_config;
pub mod skill_sources;
pub mod system_message;
pub mod title;
pub mod tool_approval;
pub mod tool_ledger;
pub mod tool_preferences;
pub mod turn_context;
pub mod turn_perf;
pub mod turn_policy;

use serde_json::Value as Json;

/// JavaScript truthiness of an optional value (absent is `undefined`).
pub fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Json::String(s)) => !s.is_empty(),
        Some(Json::Array(_) | Json::Object(_)) => true,
    }
}

/// `value?.[key]`: the member of an object, absent for anything else.
pub fn get<'a>(value: Option<&'a Json>, key: &str) -> Option<&'a Json> {
    match value? {
        Json::Object(map) => map.get(key),
        _ => None,
    }
}

/// The value when it is a string.
pub fn as_str(value: Option<&Json>) -> Option<&str> {
    value.and_then(Json::as_str)
}

/// `value != null`: present and not `null`.
pub fn is_present(value: Option<&Json>) -> bool {
    !matches!(value, None | Some(Json::Null))
}

/// `${value}`: a template literal's string conversion.
pub fn js_string(value: Option<&Json>) -> String {
    match value {
        None => "undefined".into(),
        Some(Json::Null) => "null".into(),
        Some(Json::Bool(b)) => b.to_string(),
        Some(Json::Number(n)) => crate::sandbox_manager::js_number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Json::String(s)) => s.clone(),
        Some(Json::Array(items)) => items
            .iter()
            .map(|item| match item {
                Json::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Json::Object(_)) => "[object Object]".into(),
    }
}

/// JavaScript white space and line terminators (`\s`, what `trim` removes).
pub fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{0B}'
            | '\u{0C}'
            | '\r'
            | ' '
            | '\u{A0}'
            | '\u{1680}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    ) || ('\u{2000}'..='\u{200A}').contains(&c)
}

/// `String.prototype.trim`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

/// `text.replace(/\s+$/, '')`.
pub fn js_trim_end(text: &str) -> &str {
    text.trim_end_matches(is_js_whitespace)
}

/// The chat modes a persisted or wire value normalizes to (`normalizeChatMode`).
pub fn normalize_chat_mode(value: Option<&Json>) -> Option<&'static str> {
    match as_str(value)? {
        "ask" | "plan" | "sentinel" => Some("ask"),
        "autopilot" => Some("autopilot"),
        "ralph" => Some("ralph"),
        _ => None,
    }
}

/// `normalizeChatModeOrDefault(value)` with the default fallback `ask`.
pub fn normalize_chat_mode_or_ask(value: Option<&Json>) -> &'static str {
    normalize_chat_mode(value).unwrap_or("ask")
}

/// `resolveInstructionMode`: the instruction folder for a chat mode.
pub fn resolve_instruction_mode(value: Option<&Json>) -> &'static str {
    match normalize_chat_mode_or_ask(value) {
        "ask" => "ask",
        _ => "autopilot",
    }
}

/// Every text constant the TypeScript exported, keyed by its old name.
pub fn constants() -> Json {
    serde_json::json!({
        "CHAT_MODE_DIRECTIVE_TAG": chat_mode::CHAT_MODE_DIRECTIVE_TAG,
        "READ_ONLY_TAG": chat_mode::READ_ONLY_TAG,
        "BUILT_IN_PROMPTS": prompt_catalog::built_in_prompts(),
        "READ_ONLY_SYSTEM_MESSAGE": chat_mode::READ_ONLY_SYSTEM_MESSAGE,
        "PLAN_SAVE_GUIDANCE_INTRO": chat_mode::PLAN_SAVE_GUIDANCE_INTRO,
        "MODE_SWITCHED_TO_AUTOPILOT_NOTE": chat_mode::MODE_SWITCHED_TO_AUTOPILOT_NOTE,
        "DEFAULT_AGENT_INSTRUCTIONS": system_message::DEFAULT_AGENT_INSTRUCTIONS,
        "GLOBAL_SYSTEM_PROMPT_TAG": system_message::GLOBAL_SYSTEM_PROMPT_TAG,
        "SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE": system_message::source_location_message(),
        "ORCHESTRATOR_EXCLUDED_BUILT_IN_TOOLS": orchestrator_profile::EXCLUDED_BUILT_IN_TOOLS,
        "ORCHESTRATOR_EXCLUDED_LLM_TOOLS": orchestrator_profile::EXCLUDED_LLM_TOOLS,
        "ORCHESTRATOR_GUIDANCE": orchestrator_profile::guidance(),
    })
}

/// Runs one synchronous operation by its TypeScript name on JSON arguments
/// (an array), answering JSON; `undefined` answers JSON `null`'s absence as
/// `None`.
pub fn call(op: &str, args: &Json) -> Result<Option<Json>, String> {
    let empty = Vec::new();
    let args = args.as_array().unwrap_or(&empty);
    let arg = |i: usize| args.get(i).filter(|v| !v.is_null());
    let text = |value: Option<String>| value.map(Json::String);
    let out = match op {
        "tagBlock" => text(Some(prompt_tags::tag_block(&js_string(arg(0)), &js_string(arg(1))))),
        "tagGuidanceSuffix" => {
            text(Some(prompt_tags::tag_guidance_suffix(&js_string(arg(0)), &js_string(arg(1)))))
        }
        "getTaskCompleteSummary" => text(Some(reply_text::task_complete_summary(arg(0)))),
        "resolveReplyText" => text(Some(reply_text::resolve_reply_text(arg(0), arg(1)))),
        "resolveContinuationMode" => Some(continuation::resolve(arg(0))),
        "hasProviderCompaction" => Some(Json::Bool(compaction::has_provider_compaction(arg(0)))),
        "hasCompactionSince" => Some(Json::Bool(compaction::has_compaction_since(
            arg(0),
            arg(1).and_then(Json::as_f64).unwrap_or(f64::NAN),
            args.get(2),
            arg(3),
        ))),
        "buildChatModeDirective" => text(chat_mode::build_directive(arg(0))),
        "prependChatModeDirective" => {
            text(Some(chat_mode::prepend_directive(&js_string(arg(0)), as_str(arg(1)))))
        }
        "shouldInjectChatModeDirective" => Some(Json::Bool(chat_mode::should_inject(arg(0)))),
        "parseChatModeMarker" => {
            Some(chat_mode::parse_marker(as_str(arg(0)).unwrap_or("")).to_json())
        }
        "buildChatModeDisplayBlock" => text(chat_mode::display_block(arg(0))),
        "buildFollowUpChatModeDisplayBlock" => text(chat_mode::follow_up_display_block(arg(0))),
        "resolveFirstTurnDirectiveMode" => {
            text(chat_mode::first_turn_directive_mode(arg(0)).map(str::to_owned))
        }
        "buildGlobalSystemPromptBlock" => {
            text(system_message::global_system_prompt_block(as_str(arg(0))))
        }
        "buildCodexAskUserDiscoveryBlock" => text(
            system_message::codex_ask_user_discovery_block(as_str(arg(0)), truthy(arg(1)))
                .map(str::to_owned),
        ),
        "buildCodexDecisionToolsDiscoveryBlock" => text(
            system_message::codex_decision_tools_discovery_block(as_str(arg(0)), truthy(arg(1)))
                .map(str::to_owned),
        ),
        "buildSourceLocationMarkdownLinkSystemMessage" => {
            text(system_message::source_location_for_provider(as_str(arg(0))))
        }
        "extractPrompt" => text(Some(prompt_text::extract_prompt(arg(0)))),
        "findContextFileSuffix" => text(prompt_text::find_context_file_suffix(as_str(arg(0)))),
        "buildRalphGrillSuffix" => text(Some(prompt_text::ralph_grill_directive(arg(0)))),
        "resolveSelectedSkillReferences" => {
            Some(prompt_text::resolve_selected_skill_references(arg(0), arg(1), arg(2)))
        }
        "prependSelectedSkillsDirective" => text(Some(
            prompt_text::prepend_selected_skills_directive(&js_string(arg(0)), arg(1), arg(2)),
        )),
        "expandSkillFolderCandidates" => {
            Some(Json::from(skill_config::expand_skill_folder_candidates(&js_string(arg(0)))))
        }
        "expandHomePath" => {
            text(Some(skill_config::expand_home_path(&js_string(arg(0)), &js_string(arg(1)))))
        }
        "oneDriveCloudStorageDir" => {
            text(Some(skill_config::onedrive_cloud_storage_dir(&js_string(arg(0)))))
        }
        "oneDriveSkillCandidates" => {
            let roots: Vec<String> = arg(1)
                .and_then(Json::as_array)
                .map(|items| items.iter().filter_map(Json::as_str).map(str::to_owned).collect())
                .unwrap_or_default();
            Some(Json::from(skill_config::onedrive_skill_candidates(&js_string(arg(0)), &roots)))
        }
        "resolveEffectiveSkills" => {
            let candidates: Vec<skill_config::SkillCandidate> = arg(0)
                .and_then(Json::as_array)
                .map(|items| items.iter().map(skill_config::SkillCandidate::from_json).collect())
                .unwrap_or_default();
            Some(skill_config::effective_skills_json(&candidates))
        }
        "suppressesAutoFolder" => {
            Some(Json::Bool(plan_save::suppresses_auto_folder(arg(0), arg(1))))
        }
        "isRalphGrillingContext" => Some(Json::Bool(plan_save::is_ralph_grilling(arg(0), arg(1)))),
        "suppressesPlanSaveGuidance" => {
            Some(Json::Bool(plan_save::suppresses_plan_save_guidance(arg(0), arg(1))))
        }
        "computeAssistantResponseOrdinal" => {
            Some(Json::from(turn_perf::assistant_response_ordinal(arg(0))))
        }
        "deriveTurnPerformanceEvent" => Some(turn_perf::derive_event(
            &js_string(arg(0)),
            args.get(1).unwrap_or(&Json::Null),
            args.get(2).unwrap_or(&Json::Null),
            arg(3).and_then(Json::as_f64).unwrap_or(f64::NAN),
        )),
        _ => return Err(format!("unknown executor prompt operation: {op}")),
    };
    Ok(out)
}
