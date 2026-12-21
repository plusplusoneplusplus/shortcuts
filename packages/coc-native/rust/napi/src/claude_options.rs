//! N-API binding for a Claude Code session's fixed settings
//! (`coc_native_core::claude::options`).

use coc_native_core::claude::options::{
    normalize_tool_name, plan_session, stops_after_tool, SessionInput, SystemPrompt,
};
use napi_derive::napi;

/// The turn options a Claude session's settings come from.
#[napi(object)]
pub struct ClaudeSessionInput {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub mode: Option<String>,
    pub working_directory: Option<String>,
    pub additional_directories: Option<Vec<String>>,
    pub read_only_directories: Option<Vec<String>>,
    pub excluded_tools: Option<Vec<String>>,
    /// Names of the CoC tools offered this turn.
    pub tool_names: Option<Vec<String>>,
    pub system_message: Option<String>,
    /// `replace` replaces Claude Code's prompt; anything else appends.
    pub system_message_mode: Option<String>,
    pub dangerous_command_guard: Option<bool>,
    pub home_dir: String,
    pub temp_dir: String,
    /// `process.platform`.
    pub platform: String,
}

/// The write sandbox of a chat with read-only folders.
#[napi(object)]
pub struct ClaudeWriteSandbox {
    pub allow_write: Vec<String>,
    pub deny_write: Vec<String>,
}

/// A Claude Code session's fixed settings.
#[napi(object)]
pub struct ClaudeSessionPlan {
    pub model: Option<String>,
    pub effort: Option<String>,
    /// `bypassPermissions` in autopilot, else `acceptEdits`.
    pub permission_mode: String,
    pub allow_dangerously_skip_permissions: bool,
    /// Ask mode's auto-approved tools (without `Bash` when the guard screens it).
    pub ask_mode_allowed_tools: Vec<String>,
    /// Ask mode with the guard on: shell calls go through the permission callback.
    pub guards_ask_mode_shell: bool,
    pub additional_directories: Vec<String>,
    /// `Read(//<folder>/**)` per read-only folder (allowed tools).
    pub read_only_allow_rules: Vec<String>,
    /// `Edit(//<folder>/**)` per read-only folder (disallowed tools).
    pub read_only_deny_rules: Vec<String>,
    pub sandbox: Option<ClaudeWriteSandbox>,
    pub disallowed_tools: Vec<String>,
    /// CoC's system text and whether it `replace`s or `append`s to Claude Code's.
    pub system_prompt: Option<String>,
    pub system_prompt_mode: Option<String>,
}

/// Plans a Claude Code session's model, effort, permissions, folders,
/// write sandbox, blocked built-ins and system prompt.
#[napi]
pub fn claude_plan_session(input: ClaudeSessionInput) -> ClaudeSessionPlan {
    let plan = plan_session(&SessionInput {
        model: input.model,
        reasoning_effort: input.reasoning_effort,
        mode: input.mode,
        working_directory: input.working_directory,
        additional_directories: input.additional_directories.unwrap_or_default(),
        read_only_directories: input.read_only_directories.unwrap_or_default(),
        excluded_tools: input.excluded_tools.unwrap_or_default(),
        tool_names: input.tool_names.unwrap_or_default(),
        system_message: input.system_message,
        system_message_mode: input.system_message_mode,
        dangerous_command_guard: input.dangerous_command_guard.unwrap_or(false),
        home_dir: input.home_dir,
        temp_dir: input.temp_dir,
        platform: input.platform,
    });
    let (system_prompt, system_prompt_mode) = match plan.system_prompt {
        Some(SystemPrompt::Replace(text)) => (Some(text), Some("replace".to_owned())),
        Some(SystemPrompt::Append(text)) => (Some(text), Some("append".to_owned())),
        None => (None, None),
    };
    ClaudeSessionPlan {
        model: plan.model,
        effort: plan.effort,
        permission_mode: plan.permission_mode.to_owned(),
        allow_dangerously_skip_permissions: plan.allow_dangerously_skip_permissions,
        ask_mode_allowed_tools: plan.ask_mode_allowed_tools,
        guards_ask_mode_shell: plan.guards_ask_mode_shell,
        additional_directories: plan.additional_directories,
        read_only_allow_rules: plan.read_only_allow_rules,
        read_only_deny_rules: plan.read_only_deny_rules,
        sandbox: plan.sandbox.map(|sandbox| ClaudeWriteSandbox {
            allow_write: sandbox.allow_write,
            deny_write: sandbox.deny_write,
        }),
        disallowed_tools: plan.disallowed_tools,
        system_prompt,
        system_prompt_mode,
    }
}

/// A Claude tool name as CoC reports it (bridged tools bare, `Agent`/`Task`
/// as `task`, `TaskOutput` as `read_agent`).
#[napi]
pub fn claude_normalize_tool_name(name: String) -> String {
    normalize_tool_name(&name).to_owned()
}

/// Whether the `PostToolUse` hook ends the turn: the main agent called
/// `suggest_follow_ups`.
#[napi]
pub fn claude_stops_after_tool(tool_name: Option<String>, agent_id: bool) -> bool {
    stops_after_tool(tool_name.as_deref(), agent_id)
}
