//! The pure half of coc's `server/executors/title-generator.ts`: a script
//! task's title, the prompt that asks a model for a chat title and the
//! cleanup of its answer. Text is UTF-16 code units, so a cut lands where
//! JavaScript's `substring` cut, lone surrogates included.

use crate::shared_chat::{visible_prompt_text, visible_prompt_text_with_context};
use crate::skills::parse::js_trim;

/// Longest script title (`SCRIPT_TITLE_MAX_LEN`), in UTF-16 units.
pub const SCRIPT_TITLE_MAX_LEN: usize = 60;

/// How much of each first message the title prompt quotes, in UTF-16 units.
pub const TITLE_PROMPT_EXCERPT_LEN: usize = 400;

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// `deriveScriptTitle`: the first non-empty line not starting with `#`,
/// trimmed and cut to 60 units; `Script` when there is none.
pub fn derive_script_title(script: &[u16]) -> Vec<u16> {
    for line in script.split(|&u| u == u16::from(b'\n')) {
        let trimmed = js_trim(line);
        if !trimmed.is_empty() && trimmed[0] != u16::from(b'#') {
            return trimmed[..trimmed.len().min(SCRIPT_TITLE_MAX_LEN)].to_vec();
        }
    }
    units("Script")
}

/// The title prompt for a chat's first user message (as stored, injected
/// blocks included) and first reply (empty when the chat stopped first).
pub fn title_prompt(first_user: &[u16], first_assistant: &[u16]) -> Vec<u16> {
    title_prompt_for_visible(&visible_prompt_text(first_user), first_assistant)
}

/// A title prompt using the file context recorded with the user turn.
pub fn title_prompt_with_context(
    first_user: &[u16],
    first_assistant: &[u16],
    context: &[u16],
) -> Vec<u16> {
    title_prompt_for_visible(
        &visible_prompt_text_with_context(first_user, context),
        first_assistant,
    )
}

fn title_prompt_for_visible(user: &[u16], first_assistant: &[u16]) -> Vec<u16> {
    let user = &user[..user.len().min(TITLE_PROMPT_EXCERPT_LEN)];
    let assistant = js_trim(first_assistant);
    let assistant = &assistant[..assistant.len().min(TITLE_PROMPT_EXCERPT_LEN)];
    let mut out = if assistant.is_empty() {
        units(
            "Summarise the following request as a short title (max 8 words, no punctuation).\n\
             Focus on what the user is asking about, not on the instruction itself.\n\nUser: \"",
        )
    } else {
        units(
            "Summarise the following conversation as a short title (max 8 words, no punctuation).\n\
             Focus on what was actually done or discussed, not on the instruction itself.\n\nUser: \"",
        )
    };
    out.extend_from_slice(user);
    out.push(u16::from(b'"'));
    if !assistant.is_empty() {
        out.extend(units("\nAssistant: \""));
        out.extend_from_slice(assistant);
        out.push(u16::from(b'"'));
    }
    out
}

/// A model's title answer, trimmed, with every `"` and `.` removed.
pub fn clean_title(text: &[u16]) -> Vec<u16> {
    js_trim(text)
        .iter()
        .copied()
        .filter(|&u| u != u16::from(b'"') && u != u16::from(b'.'))
        .collect()
}

/// A chat's title policy: the provider that names it, with its cheapest
/// model (and effort).
#[derive(Debug, PartialEq, Eq)]
pub struct TitlePolicy {
    pub provider: &'static str,
    pub model: &'static str,
    pub reasoning_effort: Option<&'static str>,
}

/// The title policy for a chat of `provider`. A chat's own provider names
/// it; Freehand has no known cheap model, so Copilot names its chats. `None`
/// for a provider with no title model.
pub fn title_generation_policy(provider: &str) -> Option<TitlePolicy> {
    let (provider, model, reasoning_effort) = match provider {
        "copilot" | "freehand" => ("copilot", "gpt-6-luna", None),
        "codex" => ("codex", "gpt-6-luna", Some("low")),
        "claude" => ("claude", "haiku", None),
        _ => return None,
    };
    Some(TitlePolicy { provider, model, reasoning_effort })
}

/// The error for a title a provider produced with another model than the
/// one asked for (a silent provider fallback), if it did.
pub fn title_model_mismatch(effective_model: Option<&str>, expected: &str) -> Option<String> {
    let effective = effective_model.filter(|m| !m.is_empty() && *m != expected)?;
    Some(format!("AI title generation used unexpected model '{effective}' (expected '{expected}')"))
}
