//! The fixed rules of the opt-in approval gate for CoC's own LLM tools (was
//! coc `server/executors/llm-tool-approval-gate.ts`): which tools of a turn
//! are gated, the card label and the texts the model gets back when a call
//! is not allowed. coc keeps the handler wrapping, the prompt, the session
//! approval store and the argument formatting (`JSON.stringify` semantics).

use std::collections::HashSet;

use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::llm_tool_registry::{is_approval_gateable, registry};

/// Max size (UTF-16 units) of the pretty-printed args sent to the SPA.
pub const ARGS_CAP: usize = 16 * 1024;
pub const DENIED_MESSAGE: &str = "User denied this tool call.";
pub const UNATTENDED_DENIED_MESSAGE: &str =
    "Approval-required tools cannot run in a background script.";
pub const KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE: &str =
    "Kusto management commands require explicit approval in a foreground chat.";
/// A fixed server policy, not a model argument or a preference that can opt out.
pub const KUSTO_COMMAND_TOOL: &str = "execute_kusto_command";
const KUSTO_COMMAND_LABEL: &str = "Kusto Command (this call only)";

/// The gateable names of `approval_required`, plus Kusto commands when the
/// turn has that tool. Order follows first appearance.
pub fn gated_tools(approval_required: &[String], tool_names: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut gated: Vec<String> = approval_required
        .iter()
        .filter(|name| is_approval_gateable(name) && seen.insert(name.as_str()))
        .cloned()
        .collect();
    if tool_names.iter().any(|name| name == KUSTO_COMMAND_TOOL)
        && !seen.contains(KUSTO_COMMAND_TOOL)
    {
        gated.push(KUSTO_COMMAND_TOOL.to_owned());
    }
    gated
}

/// The pretty-printed arguments as the card shows them, and whether they were
/// cut.
pub fn card_args(args: &str) -> (String, bool) {
    (utf16_prefix(args, ARGS_CAP), utf16_len(args) > ARGS_CAP)
}

/// The approval card's label: the registry's settings label, else the name.
pub fn label(tool_name: &str) -> String {
    if tool_name == KUSTO_COMMAND_TOOL {
        return KUSTO_COMMAND_LABEL.to_owned();
    }
    registry()
        .iter()
        .find(|tool| tool.get("name").and_then(|n| n.as_str()) == Some(tool_name))
        .and_then(|tool| tool.get("label"))
        .and_then(|label| label.as_str())
        .unwrap_or(tool_name)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_arguments_are_cut_for_the_card() {
        let fits = "a".repeat(ARGS_CAP);
        assert_eq!(card_args(&fits), (fits.clone(), false));
        assert_eq!(card_args(&(fits.clone() + "b")), (fits, true));
    }
}
