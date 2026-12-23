//! The decisions of coc's agent providers (`packages/coc/src/agents`) that
//! need no process, timer or session: model rules, the runtime tool
//! inventory, and what a Claude turn reads from or reports about the CLI.
//!
//! [`run`] answers one operation. Arguments and answers cross as JSON
//! ([`Js`]), in the key order the TypeScript produced.

mod acp;
pub mod claude;
mod claude_cli;
mod codex;
pub mod copilot;
pub mod guard;
mod inventory;
pub mod models;
mod tools;
mod wsl;

use crate::devtunnel::js::utf16_len;
use crate::ralph::json::Js;
use crate::schedules::js_trim;

/// Runs `op`. `Err` is a caller mistake: an unknown operation or provider.
pub fn run(op: &str, args: &Js) -> Result<Js, String> {
    Ok(match op {
        "model.contextWindow" => models::context_window(&args.prop("model")),
        "model.claudeContextWindow" => models::claude_context_window(&args.prop("model")),
        "model.effortTiers" => models::effort_tiers(&args.prop("provider")),
        "model.mergeEffortTiers" => {
            models::merge_effort_tiers(&args.prop("provider"), &args.prop("stored"))
        }
        "model.isEffortTier" => Js::Bool(models::is_effort_tier(&args.prop("value"))),
        "model.findClaudeModel" => {
            models::find_claude_model(&args.prop("models"), &args.prop("id"))
        }
        "model.resolveForProvider" => {
            models::resolve_for_provider(&args.prop("provider"), &args.prop("model"))?
        }
        "model.longContextLimit" => models::long_context_limit(&args.prop("billing")),
        "inventory.create" => inventory::create(
            &args.prop("provider"),
            &args.prop("capturedAt"),
            &list(&args.prop("tools")),
            &args.prop("categories"),
        ),
        "inventory.unavailable" => {
            inventory::unavailable(&args.prop("provider"), &args.prop("capturedAt"))
        }
        "inventory.claude" => inventory::claude(args),
        "inventory.copilot" => inventory::copilot(args),
        "claude.fallbackModels" => claude::fallback_models(),
        "claude.cliModels" => claude::cli_models(&args.prop("line")),
        "claude.mcpServers" => claude::mcp_servers(&args.prop("servers")),
        "claude.mcpServerNames" => claude::mcp_server_names(args),
        "claude.resultFailure" => {
            claude::result_failure(&args.prop("result"), &args.prop("context"))
        }
        "claude.exception" => claude::exception(args),
        "claude.cliArgs" => claude_cli::args(args)?,
        "claude.cliEnv" => claude_cli::env(&args.prop("env"), &args.prop("sdkVersion")),
        "claude.systemPrompt" => claude_cli::system_prompt(&args.prop("prompt")),
        "claude.binaryPackages" => claude_cli::binary_packages(args),
        "claude.limitMs" => claude_cli::limit_ms(args),
        "claude.canCompact" => Js::Bool(claude_cli::can_compact(&args.prop("commands"))),
        "claude.userText" => claude_cli::user_text(args),
        "claude.compactResult" => claude_cli::compact_result(args),
        "codex.turnUsage" => codex::turn_usage(args),
        "codex.compactResult" => codex::compact_result(args),
        "copilot.sessionParams" => copilot::session_params(args),
        "copilot.models" => copilot::models(args),
        "copilot.todos" => copilot::todos(&args.prop("rows")),
        "copilot.runningShells" => copilot::running_shells(&args.prop("tasks")),
        "copilot.compactResult" => copilot::compact_result(&args.prop("answer")),
        "acp.usage" => acp::usage(args),
        "acp.freehandUsage" => acp::freehand_usage(&args.prop("journal")),
        "acp.freehandCompaction" => acp::freehand_compaction(args),
        "guard.verdict" => guard::verdict(args),
        "tool.result" => tools::result(args),
        "wsl.agentFolder" => wsl::agent_folder(args),
        "wsl.toLinux" => wsl::to_linux(args),
        "wsl.note" => wsl::note(args),
        "wsl.mcpServers" => wsl::mcp_servers(args),
        "wsl.launchEnv" => wsl::launch_env(args)?,
        "wsl.command" => wsl::command(args)?,
        "wsl.readProbe" => wsl::read_probe(args)?,
        "wsl.cliPackage" => wsl::cli_package(args),
        _ => return Err(format!("unknown agent rule: {op}")),
    })
}

/// The items of a list, empty for anything else.
fn list(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

fn text(value: &Js) -> Option<&str> {
    match value {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

/// `typeof v === 'string' ? v.trim() : ''`.
fn trimmed(value: &Js) -> &str {
    text(value).map(js_trim).unwrap_or_default()
}

/// `text.slice(0, max)`, dropping half a surrogate pair at the cut.
fn head(text: &str, max: usize) -> &str {
    if text.len() <= max || utf16_len(text) <= max {
        return text;
    }
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &text[..at];
        }
    }
    text
}
