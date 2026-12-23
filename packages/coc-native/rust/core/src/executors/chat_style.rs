//! The re-injection decision of coc's `server/executors/chat-style-prompt.ts`
//! (`shouldInjectChatStyle`): whether a chat's `<chat-style>` block must be
//! sent again with this message.
//!
//! The block, the stored copy of it and each turn's opening text cross as
//! UTF-16 code units, because admin style prompts and user text may hold
//! lone surrogates. The rest arrives slimmed by the wrapper
//! (`src/executor-prompts.ts`): the stored context's fields when they have
//! the type the TypeScript checked (else `null`), and turns as `turnIndex`,
//! `role`, `displayOnly` and their compaction items.

use serde_json::Value as Json;

use super::{as_str, compaction, get};

/// The default style, which never injects anything.
pub const DEFAULT_CHAT_STYLE: &str = "default";

/// The stored `metadata.chatStyleContext`, as the wrapper slimmed it.
pub struct StoredStyleContext<'a> {
    /// `null` when the context is missing or not an object.
    pub fields: Option<&'a Json>,
    /// `context.block` when it is a string.
    pub block: Option<&'a [u16]>,
}

/// `shouldInjectChatStyle(selected, block, process, canResumeSession)`.
/// `openings[i]` is turn `i`'s content cut to the block's length.
pub fn should_inject(
    selected: &str,
    block: Option<&[u16]>,
    can_resume_session: bool,
    context: &StoredStyleContext,
    turns: &[Json],
    openings: &[Vec<u16>],
    compaction_state: Option<&Json>,
) -> bool {
    let Some(block) = block.filter(|b| !b.is_empty()) else { return false };
    if selected == DEFAULT_CHAT_STYLE {
        return false;
    }
    if !can_resume_session {
        return true;
    }
    let Some(fields) = context.fields.filter(|f| f.is_object()) else { return true };
    let number = |key: &str| get(Some(fields), key).and_then(Json::as_f64);
    let (Some(turn_index), Some(through_turn_index), Some(injected_at)) =
        (number("turnIndex"), number("throughTurnIndex"), as_str(get(Some(fields), "injectedAt")))
    else {
        return true;
    };
    if as_str(get(Some(fields), "style")) != Some(selected) || context.block != Some(block) {
        return true;
    }
    let find = |wanted: f64| {
        turns
            .iter()
            .position(|turn| get(Some(turn), "turnIndex").and_then(Json::as_f64) == Some(wanted))
    };
    let Some(index) = find(turn_index) else { return true };
    if as_str(get(Some(&turns[index]), "role")) != Some("user")
        || openings.get(index).map(Vec::as_slice) != Some(block)
    {
        return true;
    }
    let through = find(through_turn_index).map_or(-1.0, |i| i as f64);
    if through < index as f64 {
        return true;
    }
    let turns = Json::Array(turns.to_vec());
    compaction::has_compaction_since(
        Some(&turns),
        through,
        Some(&Json::String(injected_at.to_owned())),
        compaction_state,
    )
}
