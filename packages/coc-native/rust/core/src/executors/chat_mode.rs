//! The chat-mode directive (was coc `server/executors/chat-mode-directive.ts`).
//!
//! The chat mode rides the outgoing user turn, not the system prompt, so a
//! mid-chat mode switch never invalidates the cached prompt prefix. First
//! turns always carry the directive; a follow-up carries it only when the
//! model provably lacks the right one ([`should_inject`]).

use super::compaction::has_compaction_since;
use super::prompt_tags::tag_block;
use super::{
    as_str, get, js_trim, js_trim_end, normalize_chat_mode, normalize_chat_mode_or_ask, truthy,
};
use crate::forge_tasks::build_auto_folder_location_block;
use serde_json::{Map, Value as Json};

/// Tag wrapping the per-turn mode directive on the user message.
pub const CHAT_MODE_DIRECTIVE_TAG: &str = "coc-chat-mode";

/// Tag wrapping the read-only rules inside the directive.
pub const READ_ONLY_TAG: &str = "coc-read-only-mode";

/// The read-only rules of an ask-mode turn (coc's `READ_ONLY_SYSTEM_MESSAGE`).
pub const READ_ONLY_SYSTEM_MESSAGE: &str = "\n<coc-read-only-mode>\nYou are in read-only mode. You may edit the plan file, attached note file, explicitly requested .goal.md files, and files outside the repository, including temporary files. PR approval is allowed. Otherwise, only read files, search code, and answer questions. For repository changes, ask the user to switch to autopilot or plan mode.\n</coc-read-only-mode>";

/// Sentence introducing the plan save guidance nested inside the read-only
/// section; also the marker [`parse_marker`] splits on.
pub const PLAN_SAVE_GUIDANCE_INTRO: &str = "If the user asks you to save a plan:";

/// Note on the first non-ask turn of a chat that ran in ask mode before.
pub const MODE_SWITCHED_TO_AUTOPILOT_NOTE: &str = "This chat has been switched to autopilot mode. The read-only restriction stated earlier in this conversation no longer applies; you may edit files and run commands directly.";

/// The read-only section, with the plan destination nested inside it when a
/// plan save context (`{ tasksRoot, existingFolders }`) applies.
fn read_only_section(plan: Option<&Json>) -> String {
    let base = js_trim(READ_ONLY_SYSTEM_MESSAGE);
    let Some(plan) = plan.filter(|p| truthy(Some(p))) else {
        return base.to_owned();
    };
    let close = format!("</{READ_ONLY_TAG}>");
    let Some(close_index) = base.rfind(&close) else {
        return base.to_owned();
    };
    let head = js_trim_end(&base[..close_index]);
    let root = as_str(get(Some(plan), "tasksRoot")).unwrap_or("").replace('\\', "/");
    let mut folders: Vec<String> = get(Some(plan), "existingFolders")
        .and_then(Json::as_array)
        .map(|items| items.iter().map(|f| super::js_string(Some(f))).collect())
        .unwrap_or_default();
    // Plain code-unit order, the same on every platform.
    folders.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let location = build_auto_folder_location_block(&root, &folders);
    format!("{head}\n\n{PLAN_SAVE_GUIDANCE_INTRO}\n{location}\n{close}")
}

/// The mode prose half of the directive, untagged.
fn mode_prose(mode: Option<&Json>, previous: Option<&Json>, plan: Option<&Json>) -> Option<String> {
    let mode = normalize_chat_mode_or_ask(mode);
    let previous = normalize_chat_mode(previous);
    if mode == "ask" {
        return Some(read_only_section(plan));
    }
    if previous == Some("ask") {
        return Some(MODE_SWITCHED_TO_AUTOPILOT_NOTE.to_owned());
    }
    None
}

/// `input.modeInstructions?.trim() || undefined`.
fn trimmed_instructions(value: Option<&Json>) -> Option<String> {
    as_str(value).map(js_trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

/// `buildChatModeDirective({ mode, previousMode, modeInstructions, planSaveContext })`.
pub fn build_directive(input: Option<&Json>) -> Option<String> {
    let prose =
        mode_prose(get(input, "mode"), get(input, "previousMode"), get(input, "planSaveContext"));
    let parts: Vec<String> = [prose, trimmed_instructions(get(input, "modeInstructions"))]
        .into_iter()
        .flatten()
        .filter(|p| !p.is_empty())
        .collect();
    if parts.is_empty() {
        return None;
    }
    Some(tag_block(CHAT_MODE_DIRECTIVE_TAG, &parts.join("\n\n")))
}

/// `prependChatModeDirective(prompt, directive)`.
pub fn prepend_directive(prompt: &str, directive: Option<&str>) -> String {
    match directive {
        Some(d) if !d.is_empty() => format!("{d}\n\n{prompt}"),
        _ => prompt.to_owned(),
    }
}

/// Undo the plan guidance splice of [`read_only_section`].
fn strip_plan_save_guidance(section: &str) -> String {
    let marker = format!("\n\n{PLAN_SAVE_GUIDANCE_INTRO}\n");
    let Some(start) = section.find(&marker) else {
        return section.to_owned();
    };
    let close = format!("</{READ_ONLY_TAG}>");
    match section.rfind(&close) {
        Some(close_index) if close_index >= start => format!("{}\n{close}", &section[..start]),
        _ => section.to_owned(),
    }
}

/// The pieces of a stored directive (`ParsedChatModeMarker`).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ParsedMarker {
    pub prose: Option<String>,
    pub prose_base: Option<String>,
    pub instructions: Option<String>,
}

impl ParsedMarker {
    pub fn to_json(&self) -> Json {
        let mut out = Map::new();
        if let Some(p) = &self.prose {
            out.insert("prose".into(), p.clone().into());
        }
        if let Some(p) = &self.prose_base {
            out.insert("proseBase".into(), p.clone().into());
        }
        if let Some(p) = &self.instructions {
            out.insert("instructions".into(), p.clone().into());
        }
        Json::Object(out)
    }
}

fn non_empty(text: &str) -> Option<String> {
    (!text.is_empty()).then(|| text.to_owned())
}

/// `parseChatModeMarker(marker)`.
pub fn parse_marker(marker: &str) -> ParsedMarker {
    let open = format!("<{CHAT_MODE_DIRECTIVE_TAG}>\n");
    let close = format!("\n</{CHAT_MODE_DIRECTIVE_TAG}>");
    let mut body = marker;
    if let Some(rest) = body.strip_prefix(open.as_str()) {
        body = rest;
    }
    if let Some(rest) = body.strip_suffix(close.as_str()) {
        body = rest;
    }

    let ro_open = format!("<{READ_ONLY_TAG}>");
    let ro_close = format!("</{READ_ONLY_TAG}>");
    if body.starts_with(&ro_open) {
        let Some(end) = body.find(&ro_close) else {
            return ParsedMarker { instructions: non_empty(body), ..Default::default() };
        };
        let section = &body[..end + ro_close.len()];
        let rest = body[end + ro_close.len()..].trim_start_matches('\n');
        return ParsedMarker {
            prose: Some(section.to_owned()),
            prose_base: Some(strip_plan_save_guidance(section)),
            instructions: non_empty(rest),
        };
    }

    let note = MODE_SWITCHED_TO_AUTOPILOT_NOTE;
    if body == note {
        return ParsedMarker {
            prose: Some(note.into()),
            prose_base: Some(note.into()),
            instructions: None,
        };
    }
    if let Some(rest) = body.strip_prefix(&format!("{note}\n\n")) {
        return ParsedMarker {
            prose: Some(note.into()),
            prose_base: Some(note.into()),
            instructions: non_empty(rest),
        };
    }
    ParsedMarker { instructions: non_empty(body), ..Default::default() }
}

/// `shouldInjectChatModeDirective(check)`.
pub fn should_inject(check: Option<&Json>) -> bool {
    let plan_drift = truthy(get(check, "checkPlanContextDrift"));
    let instruction_drift = truthy(get(check, "checkInstructionDrift"));
    let expected_prose = mode_prose(
        get(check, "mode"),
        get(check, "previousMode"),
        if plan_drift { get(check, "planSaveContext") } else { None },
    );
    let expected_instructions =
        if instruction_drift { trimmed_instructions(get(check, "modeInstructions")) } else { None };
    if expected_prose.is_none() && expected_instructions.is_none() {
        return false;
    }
    if !truthy(get(check, "canResumeSession")) {
        return true;
    }

    let turns = get(check, "turns");
    let list = turns.and_then(Json::as_array).map(Vec::as_slice).unwrap_or(&[]);
    let Some(last_index) = list.iter().rposition(|turn| truthy(get(Some(turn), "chatModeContext")))
    else {
        return true;
    };
    let last_turn = Some(&list[last_index]);
    let last = parse_marker(as_str(get(last_turn, "chatModeContext")).unwrap_or(""));
    let last_prose = if plan_drift { last.prose } else { last.prose_base };
    if last_prose != expected_prose {
        return true;
    }
    if instruction_drift && last.instructions != expected_instructions {
        return true;
    }
    has_compaction_since(
        turns,
        last_index as f64,
        get(last_turn, "timestamp"),
        get(check, "compaction"),
    )
}

/// `buildChatModeDisplayBlock({ mode, previousMode })`.
pub fn display_block(input: Option<&Json>) -> Option<String> {
    let mut only = Map::new();
    for key in ["mode", "previousMode"] {
        if let Some(v) = get(input, key) {
            only.insert(key.into(), v.clone());
        }
    }
    build_directive(Some(&Json::Object(only)))
}

/// `buildFollowUpChatModeDisplayBlock({ mode, previousMode, process })`.
pub fn follow_up_display_block(input: Option<&Json>) -> Option<String> {
    let process = get(input, "process");
    let metadata = get(process, "metadata");
    if get(metadata, "orchestrator") == Some(&Json::Bool(true)) {
        return None;
    }
    let mut check = Map::new();
    for key in ["mode", "previousMode"] {
        if let Some(v) = get(input, key) {
            check.insert(key.into(), v.clone());
        }
    }
    if let Some(turns) = get(process, "conversationTurns") {
        check.insert("turns".into(), turns.clone());
    }
    if let Some(compaction) = get(metadata, "compaction") {
        check.insert("compaction".into(), compaction.clone());
    }
    check.insert("canResumeSession".into(), truthy(get(process, "sdkSessionId")).into());
    if !should_inject(Some(&Json::Object(check))) {
        return None;
    }
    display_block(input)
}

/// `array.includes(value)` / `string.includes(value)` for `payload.tools`.
fn includes(value: Option<&Json>, needle: &str) -> bool {
    match value {
        Some(Json::Array(items)) => items.iter().any(|item| item.as_str() == Some(needle)),
        Some(Json::String(s)) => s.contains(needle),
        _ => false,
    }
}

/// The context flag of a chat payload (`hasXContext`).
pub fn has_context(payload: Option<&Json>, key: &str) -> bool {
    as_str(get(payload, "kind")) == Some("chat") && truthy(get(get(payload, "context"), key))
}

/// `resolveFirstTurnDirectiveMode(task)`: the mode a new chat's first turn
/// discloses, or `None` when its executor sends no directive.
pub fn first_turn_directive_mode(task: Option<&Json>) -> Option<&'static str> {
    let payload = get(task, "payload").filter(|p| truthy(Some(p)))?;
    let payload = Some(payload);
    if as_str(get(task, "type")) != Some("chat") || as_str(get(payload, "kind")) != Some("chat") {
        return None;
    }
    if get(get(payload, "context"), "orchestrator") == Some(&Json::Bool(true))
        && normalize_chat_mode(get(payload, "mode")) == Some("ask")
    {
        return None;
    }
    if has_context(payload, "taskGeneration") {
        return None;
    }
    if has_context(payload, "resolveComments")
        || has_context(payload, "resolveDiffCommentsMulti")
        || includes(get(payload, "tools"), "resolve-comments")
    {
        return if has_context(payload, "resolveDiffCommentsMulti") { None } else { Some("ask") };
    }
    if has_context(payload, "commitChat") {
        return Some("ask");
    }
    if has_context(payload, "noteChat") {
        return None;
    }
    match normalize_chat_mode_or_ask(get(payload, "mode")) {
        "ralph" => None,
        mode => Some(mode),
    }
}
