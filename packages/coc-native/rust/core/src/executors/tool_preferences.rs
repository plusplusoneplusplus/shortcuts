//! The per-turn tool decisions of coc's `server/executors/prompt-builder.ts`:
//! which addon tools survive the repo's disabled list and the tool guidance
//! their addons contribute, the ask_user conflict check and the
//! `tavily_web_search` guidance. coc keeps building the tools themselves.

use crate::llm_tool_registry::enabled_mask;

use super::prompt_tags::tag_guidance_suffix;

/// The thrown text when a turn has both the custom `ask_user` tool and the
/// SDK's native `onUserInputRequest`.
pub const ASK_USER_CONFLICT_MESSAGE: &str = "Configuration conflict: both a custom ask_user tool and native onUserInputRequest are enabled. Only one ask-user authority should be active per session.";

/// One addon: its tools' names and its guidance suffix.
pub struct Addon<'a> {
    pub tool_names: &'a [String],
    pub suffix: &'a str,
}

/// `applyLlmToolPreferences`: per addon, which of its tools stay, and the
/// concatenated suffixes of the addons that kept at least one tool.
pub fn apply(addons: &[Addon<'_>], disabled: Option<&[String]>) -> (Vec<Vec<bool>>, String) {
    let mut guidance = String::new();
    let masks = addons
        .iter()
        .map(|addon| {
            let mask = enabled_mask(addon.tool_names, disabled);
            if mask.iter().any(|kept| *kept) {
                guidance.push_str(addon.suffix);
            }
            mask
        })
        .collect();
    (masks, guidance)
}

/// `assertNoAskUserConflict`: the error text, when there is a conflict.
pub fn ask_user_conflict(
    tool_names: Option<&[String]>,
    native_callback: bool,
) -> Option<&'static str> {
    let custom = tool_names.is_some_and(|names| names.iter().any(|n| n == "ask_user"));
    (native_callback && custom).then_some(ASK_USER_CONFLICT_MESSAGE)
}

/// The guidance suffix of the `tavily_web_search` addon.
pub fn web_search_guidance_suffix() -> String {
    tag_guidance_suffix(
        "web_search_tool",
        "You have access to the `tavily_web_search` tool. Use it proactively when the user asks about recent events, version-specific behavior, newly released libraries/APIs, ongoing incidents, or anything likely past your knowledge cutoff.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn keeps_suffixes_of_addons_with_a_surviving_tool() {
        let a = names(&["search_conversations", "get_conversation"]);
        let b = names(&["tavily_web_search"]);
        let empty: Vec<String> = Vec::new();
        let addons = [
            Addon { tool_names: &a, suffix: " X" },
            Addon { tool_names: &b, suffix: " B" },
            Addon { tool_names: &empty, suffix: " E" },
        ];
        let disabled = names(&["get_conversation", "tavily_web_search"]);
        let (masks, guidance) = apply(&addons, Some(&disabled));
        assert_eq!(masks, vec![vec![true, false], vec![false], vec![]]);
        assert_eq!(guidance, " X");
    }

    #[test]
    fn conflict_needs_both_paths() {
        let tools = names(&["bash", "ask_user"]);
        assert_eq!(ask_user_conflict(Some(&tools), true), Some(ASK_USER_CONFLICT_MESSAGE));
        assert_eq!(ask_user_conflict(Some(&tools), false), None);
        assert_eq!(ask_user_conflict(None, true), None);
    }
}
