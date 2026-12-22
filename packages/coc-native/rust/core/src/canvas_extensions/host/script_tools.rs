//! Which tools a canvas script may call: registered, scriptable, read-only,
//! and never `run_tool_script` itself.

use crate::llm_tool_registry::{is_read_only, is_registered, is_scriptable};
use crate::transcripts::json::Json;

const RUN_TOOL_SCRIPT: &str = "run_tool_script";
/// Tools one extension may declare.
pub const MAX_EXTENSION_SCRIPT_TOOLS: usize = 16;

pub fn is_extension_script_tool(name: &str) -> bool {
    name != RUN_TOOL_SCRIPT && is_scriptable(name) && is_read_only(name)
}

/// An extension's declared script tools. Absent is valid and means no tool
/// access.
pub fn validate(tools: Option<&Json>) -> Result<Vec<String>, String> {
    let tools = match tools {
        None | Some(Json::Null) => return Ok(Vec::new()),
        Some(tools) => tools,
    };
    let names: Option<Vec<&str>> =
        tools.as_array().and_then(|tools| tools.iter().map(Json::as_str).collect());
    let names = names.ok_or("tools must be an array of tool names")?;
    if names.len() > MAX_EXTENSION_SCRIPT_TOOLS {
        return Err(format!("tools may list at most {MAX_EXTENSION_SCRIPT_TOOLS} names"));
    }
    let mut seen: Vec<String> = Vec::with_capacity(names.len());
    for name in names {
        if seen.iter().any(|other| other == name) {
            return Err(format!("tools lists \"{name}\" more than once"));
        }
        seen.push(name.to_owned());
        if name == RUN_TOOL_SCRIPT {
            return Err(
                "tools cannot include run_tool_script — canvas scripts do not nest".to_owned()
            );
        }
        if !is_registered(name) {
            return Err(format!("tools: unknown tool \"{name}\""));
        }
        if !is_scriptable(name) {
            return Err(format!("tools: \"{name}\" cannot be called from a script"));
        }
        if !is_read_only(name) {
            return Err(format!(
                "tools: \"{name}\" is not read-only — canvas scripts may only call read-only tools"
            ));
        }
    }
    Ok(seen)
}
