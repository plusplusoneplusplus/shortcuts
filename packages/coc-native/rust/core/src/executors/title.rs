//! The pure half of coc's `server/executors/title-generator.ts`: a script
//! task's title, the prompt that asks a model for a chat title and the
//! cleanup of its answer. Text is UTF-16 code units, so a cut lands where
//! JavaScript's `substring` cut, lone surrogates included.

use crate::shared_chat::visible_prompt_text;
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
    let user = visible_prompt_text(first_user);
    let user = &user[..user.len().min(TITLE_PROMPT_EXCERPT_LEN)];
    let assistant = js_trim(first_assistant);
    let assistant = &assistant[..assistant.len().min(TITLE_PROMPT_EXCERPT_LEN)];
    let mut out = if assistant.is_empty() {
        units(
            "Summarise the following request as a short title (max 8 words, no quotes or final period).\n\
             Keep file names, versions and commands exactly as they are.\n\
             Focus on what the user is asking about, not on the instruction itself.\n\nUser: \"",
        )
    } else {
        units(
            "Summarise the following conversation as a short title (max 8 words, no quotes or final period).\n\
             Keep file names, versions and commands exactly as they are.\n\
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

/// A model's title answer, without surrounding quotes or a final full stop.
pub fn clean_title(text: &[u16]) -> Vec<u16> {
    fn trim_full_stop(text: &[u16]) -> &[u16] {
        let text = js_trim(text);
        if text.last() == Some(&u16::from(b'.')) {
            let end = if text.ends_with(&[46, 46, 46]) {
                text.iter().rposition(|&unit| unit != u16::from(b'.')).map_or(0, |i| i + 1)
            } else {
                text.len() - 1
            };
            js_trim(&text[..end])
        } else if text.last() == Some(&0x3002) {
            js_trim(&text[..text.len() - 1])
        } else {
            text
        }
    }

    let text = trim_full_stop(text);
    let text = match (text.first(), text.last()) {
        (Some(&first), Some(&last))
            if text.len() >= 2
                && matches!(
                    (first, last),
                    (0x22, 0x22) | (0x27, 0x27) | (0x201c, 0x201d) | (0x2018, 0x2019)
                ) =>
        {
            trim_full_stop(&text[1..text.len() - 1])
        }
        _ => text,
    };
    text.to_vec()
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
