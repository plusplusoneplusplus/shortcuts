//! The fixed settings of a Claude Code session, planned from a turn's options.
//!
//! Sans IO: the caller passes the home and temp folders and the platform.
//! Model and effort names are mapped to the CLI's forms, the chat mode to a
//! permission mode, and the folder lists to the CLI's extra directories and
//! its write sandbox.

use coc_base::workspace::node_path_resolve;

/// Effort levels Claude Code takes from CoC (`max` is not surfaced yet).
pub const CLAUDE_EFFORT_LEVELS: [&str; 4] = ["low", "medium", "high", "xhigh"];

/// Tools ask mode approves without a prompt.
pub const ASK_MODE_AUTO_APPROVED_TOOLS: [&str; 3] = ["Bash", "WebFetch", "WebSearch"];

/// Claude Code's own multiple-choice question tool: CoC's `ask_user` replaces
/// it and CoC cannot answer it, so it is blocked whenever `ask_user` is offered.
pub const NATIVE_ASK_USER_BUILT_IN_TOOL: &str = "AskUserQuestion";

/// The MCP server name CoC's own tools are bridged under.
pub const COC_LLM_TOOLS_MCP_SERVER_NAME: &str = "coc_llm_tools";

/// Shell tools the dangerous-command guard screens.
pub fn is_screened_shell_tool(name: &str) -> bool {
    name == "Bash"
}

/// The turn options the plan reads.
#[derive(Debug, Default, Clone)]
pub struct SessionInput {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    /// The chat mode (`autopilot`, `ask`, ...).
    pub mode: Option<String>,
    pub working_directory: Option<String>,
    pub additional_directories: Vec<String>,
    pub read_only_directories: Vec<String>,
    pub excluded_tools: Vec<String>,
    /// Names of the CoC tools offered this turn.
    pub tool_names: Vec<String>,
    pub system_message: Option<String>,
    /// `replace` replaces Claude Code's prompt; anything else appends to it.
    pub system_message_mode: Option<String>,
    pub dangerous_command_guard: bool,
    pub home_dir: String,
    pub temp_dir: String,
    /// `process.platform`.
    pub platform: String,
}

/// Claude Code's system prompt: CoC's text replaces it or is appended to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SystemPrompt {
    Replace(String),
    Append(String),
}

/// The write sandbox a chat with read-only folders runs in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteSandbox {
    pub allow_write: Vec<String>,
    pub deny_write: Vec<String>,
}

/// The session settings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionPlan {
    pub model: Option<String>,
    pub effort: Option<String>,
    /// `bypassPermissions` in autopilot, else `acceptEdits`.
    pub permission_mode: &'static str,
    pub allow_dangerously_skip_permissions: bool,
    /// Ask mode's auto-approved tools; without `Bash` when the guard screens it.
    pub ask_mode_allowed_tools: Vec<String>,
    /// Ask mode with the guard on: shell calls go through the permission callback.
    pub guards_ask_mode_shell: bool,
    pub additional_directories: Vec<String>,
    /// `Read(//<folder>/**)` per read-only folder: read without a prompt.
    pub read_only_allow_rules: Vec<String>,
    /// `Edit(//<folder>/**)` per read-only folder: blocks the edit tools and
    /// joins the sandbox's write denies for shell commands.
    pub read_only_deny_rules: Vec<String>,
    pub sandbox: Option<WriteSandbox>,
    pub disallowed_tools: Vec<String>,
    pub system_prompt: Option<SystemPrompt>,
}

/// Plans the session settings.
pub fn plan_session(input: &SessionInput) -> SessionPlan {
    let autopilot = input.mode.as_deref() == Some("autopilot");
    let guards_ask_mode_shell = !autopilot && input.dangerous_command_guard;
    let ask_mode_allowed_tools = if autopilot {
        Vec::new()
    } else {
        ASK_MODE_AUTO_APPROVED_TOOLS
            .iter()
            .filter(|tool| !(guards_ask_mode_shell && is_screened_shell_tool(tool)))
            .map(|tool| (*tool).to_owned())
            .collect()
    };
    SessionPlan {
        model: normalize_model(input.model.as_deref()),
        effort: normalize_effort(input.reasoning_effort.as_deref()),
        permission_mode: if autopilot { "bypassPermissions" } else { "acceptEdits" },
        allow_dangerously_skip_permissions: autopilot,
        ask_mode_allowed_tools,
        guards_ask_mode_shell,
        additional_directories: additional_directories(input),
        read_only_allow_rules: read_only_rules(input, "Read"),
        read_only_deny_rules: read_only_rules(input, "Edit"),
        sandbox: (!input.read_only_directories.is_empty()).then(|| WriteSandbox {
            allow_write: writable_directories(input),
            deny_write: input.read_only_directories.clone(),
        }),
        disallowed_tools: disallowed_tools(&input.tool_names, &input.excluded_tools),
        system_prompt: system_prompt(
            input.system_message.as_deref(),
            input.system_message_mode.as_deref(),
        ),
    }
}

/// Maps CoC's model id to Claude Code's: dotted marketing ids
/// (`claude-sonnet-4.6`) take the CLI's dashed form, family aliases
/// (`opus`, `sonnet[1m]`) and other `claude*` ids pass through, and anything
/// else (a provider-default marker, another provider's model) is dropped.
pub fn normalize_model(model: Option<&str>) -> Option<String> {
    let trimmed = model?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_lowercase();
    if lower == "claude-provider-default" || lower == "provider-default" {
        return None;
    }
    if let Some(dashed) = dashed_marketing_id(&lower) {
        return Some(dashed);
    }
    if is_family_alias(&lower) || lower.starts_with("claude") {
        return Some(trimmed.to_owned());
    }
    None
}

/// `claude-(sonnet|opus|haiku)-<digits>.<digits>` -> `claude-<family>-<major>-<minor>`.
fn dashed_marketing_id(lower: &str) -> Option<String> {
    let rest = lower.strip_prefix("claude-")?;
    let (family, version) = rest.split_once('-')?;
    if !matches!(family, "sonnet" | "opus" | "haiku") {
        return None;
    }
    let (major, minor) = version.split_once('.')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    (digits(major) && digits(minor)).then(|| format!("claude-{family}-{major}-{minor}"))
}

/// `(opus|sonnet|haiku|fable)` with an optional `[...]` context suffix.
fn is_family_alias(lower: &str) -> bool {
    let (name, suffix) = match lower.find('[') {
        Some(at) => (&lower[..at], &lower[at..]),
        None => (lower, ""),
    };
    if !matches!(name, "opus" | "sonnet" | "haiku" | "fable") {
        return false;
    }
    suffix.is_empty()
        || (suffix.len() > 2 && suffix.ends_with(']') && !suffix[1..suffix.len() - 1].contains(']'))
}

/// A known effort level, lower-cased; anything else lets Claude decide.
pub fn normalize_effort(effort: Option<&str>) -> Option<String> {
    let lower = effort?.trim().to_lowercase();
    CLAUDE_EFFORT_LEVELS.contains(&lower.as_str()).then_some(lower)
}

/// Built-ins the session must not offer: the native question tool when CoC's
/// `ask_user` is offered, then every excluded tool, without repeats.
pub fn disallowed_tools(tool_names: &[String], excluded_tools: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if tool_names.iter().any(|name| name == "ask_user") {
        out.push(NATIVE_ASK_USER_BUILT_IN_TOOL.to_owned());
    }
    for name in excluded_tools {
        if !out.contains(name) {
            out.push(name.clone());
        }
    }
    out
}

fn system_prompt(content: Option<&str>, mode: Option<&str>) -> Option<SystemPrompt> {
    let content = content?;
    if content.trim().is_empty() {
        return None;
    }
    Some(if mode == Some("replace") {
        SystemPrompt::Replace(content.to_owned())
    } else {
        SystemPrompt::Append(content.to_owned())
    })
}

fn coc_home(input: &SessionInput) -> String {
    let sep = if input.platform == "win32" { '\\' } else { '/' };
    let home = input.home_dir.trim_end_matches(['/', '\\']);
    format!("{home}{sep}.coc")
}

/// Resolves and de-duplicates folders; `fold_case` compares them lower-cased.
fn resolve_unique<'a>(
    win32: bool,
    fold_case: bool,
    candidates: impl IntoIterator<Item = &'a str>,
) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for dir in candidates {
        if dir.is_empty() {
            continue;
        }
        let resolved = node_path_resolve(win32, dir);
        let key = if fold_case { resolved.to_lowercase() } else { resolved.clone() };
        if seen.insert(key) {
            out.push(resolved);
        }
    }
    out
}

/// Folders Claude may use beyond its working directory: the caller's extra
/// folders, then `~/.coc` and the temp folder. Read-only folders are not
/// among them: every added directory is writable in Claude's sandbox, and a
/// sandbox `denyWrite` does not take it back, so they go in as rules.
fn additional_directories(input: &SessionInput) -> Vec<String> {
    let win32 = input.platform == "win32";
    let coc = coc_home(input);
    resolve_unique(
        win32,
        win32,
        input
            .additional_directories
            .iter()
            .map(String::as_str)
            .chain([coc.as_str(), input.temp_dir.as_str()]),
    )
}

/// `<tool>(//<folder>/**)` per read-only folder, in Claude Code's rule path
/// form: `//` from the filesystem root, POSIX separators, a Windows drive as
/// a lower-case first segment (`C:\a` is `//c/a`).
fn read_only_rules(input: &SessionInput, tool: &str) -> Vec<String> {
    let win32 = input.platform == "win32";
    input
        .read_only_directories
        .iter()
        .filter(|dir| !dir.is_empty())
        .map(|dir| format!("{tool}(/{}/**)", rule_path(&node_path_resolve(win32, dir), win32)))
        .collect()
}

fn rule_path(resolved: &str, win32: bool) -> String {
    let mut path = if win32 { resolved.replace('\\', "/") } else { resolved.to_owned() };
    if win32 {
        let bytes = path.as_bytes();
        if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
            path = format!("/{}{}", (bytes[0] as char).to_ascii_lowercase(), &path[2..]);
        }
    }
    path.trim_end_matches('/').to_owned()
}

/// Folders the write sandbox allows: the extra folders, the working
/// directory, `~/.coc` and the temp folder (case-folded on Windows and macOS).
fn writable_directories(input: &SessionInput) -> Vec<String> {
    let win32 = input.platform == "win32";
    let fold_case = win32 || input.platform == "darwin";
    let coc = coc_home(input);
    resolve_unique(
        win32,
        fold_case,
        input
            .additional_directories
            .iter()
            .map(String::as_str)
            .chain(input.working_directory.as_deref())
            .chain([coc.as_str(), input.temp_dir.as_str()]),
    )
}

/// CoC's bridged tools without their `mcp__coc_llm_tools__` prefix, and
/// Claude's sub-agent tools under CoC's names (`task`, `read_agent`).
pub fn normalize_tool_name(name: &str) -> &str {
    let bare = name
        .strip_prefix("mcp__")
        .and_then(|rest| rest.strip_prefix(COC_LLM_TOOLS_MCP_SERVER_NAME))
        .and_then(|rest| rest.strip_prefix("__"))
        .unwrap_or(name);
    match bare {
        "Agent" | "Task" => "task",
        "TaskOutput" => "read_agent",
        other => other,
    }
}

/// The `PostToolUse` hook's answer: the main agent's `suggest_follow_ups`
/// ends the turn (it is the last step), anything else lets it go on.
pub fn stops_after_tool(tool_name: Option<&str>, agent_id: bool) -> bool {
    !agent_id && tool_name.is_some_and(|name| normalize_tool_name(name) == "suggest_follow_ups")
}

#[cfg(test)]
#[path = "options/tests.rs"]
mod tests;
