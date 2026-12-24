//! `@coc` commands the user writes in their own Teams chats: which messages
//! are one, and the reply's layout.

use super::js::{string, units};
use super::teams::{
    escape, format_answer_chunks, format_outbound, AnswerError, AnswerLabels, ANSWER_MAX_BYTES,
};
use super::teams_rich_text::rich_text;
use super::without_blockquotes;
use crate::connector::js::is_js_whitespace;
use crate::preferences::Val;
use crate::repos::pr_review_state::date_parse;
use crate::schedules::js_trim;

const SELF_CHAT: &str = "48:notes";
const MAX_BODY_BYTES: usize = 16 * 1_024;
/// Code points of the request quoted above a reply.
const MAX_QUOTE: usize = 200;

/// The chat a message was read from, and the signed-in account.
pub struct Reader<'a> {
    pub tenant_id: &'a str,
    pub user_id: &'a str,
    pub chat_id: &'a str,
    pub chat_kind: &'a str,
}

/// Why a message can't be a command of the user, or `None` when its text may
/// be read as one. Only their own, whole and never edited message counts.
pub fn refusal(reader: &Reader<'_>, message: &Val) -> Option<&'static str> {
    let text = |key: &str| message.get(key).and_then(Val::as_str);
    let blank = |value: &str| js_trim(value).is_empty();
    let set = |key: &str| message.get(key).is_some_and(Val::truthy);
    if reader.chat_id.is_empty()
        || text("chatId") != Some(reader.chat_id)
        || text("messageId").is_none_or(blank)
        || blank(reader.tenant_id)
        || blank(reader.user_id)
    {
        return Some("invalid-evidence");
    }
    let supported = match reader.chat_id {
        SELF_CHAT => reader.chat_kind == "self",
        _ => matches!(reader.chat_kind, "oneOnOne" | "group" | "meeting"),
    };
    if !supported {
        return Some("unsupported-chat");
    }
    let own = text("authorId")
        .is_some_and(|id| !id.is_empty() && id.to_lowercase() == reader.user_id.to_lowercase());
    if text("authorKind") != Some("user") || !own {
        return Some("foreign-sender");
    }
    let [created, modified] =
        ["createdAt", "modifiedAt"].map(|key| date_parse(text(key).unwrap_or_default()));
    if created.is_nan() || modified.is_nan() {
        return Some("invalid-evidence");
    }
    if set("deleted") || created != modified {
        return Some("edited-or-deleted");
    }
    let too_long = |key: &str| text(key).is_some_and(|body| body.len() > MAX_BODY_BYTES);
    if set("textTruncated") || set("htmlTruncated") || too_long("text") || too_long("untrustedHtml")
    {
        return Some("incomplete-body");
    }
    None
}

/// What a message asks CoC, read from its HTML when it has any; `None` unless
/// it starts with a literal `@coc`, quotations aside.
pub fn command_prompt(text: &str, html: Option<&str>) -> Option<String> {
    let read = html.map(rich_text);
    let text = without_blockquotes(read.as_deref().unwrap_or(text));
    let rest =
        text.get(..4).filter(|name| name.eq_ignore_ascii_case("@coc")).map(|_| &text[4..])?;
    let prompt = js_trim(rest);
    (rest.starts_with(is_js_whitespace) && !prompt.is_empty()).then(|| prompt.to_owned())
}

/// The message a reply answers.
pub struct ReplyTo<'a> {
    /// Shown as a quote; otherwise the reply goes in the message's thread.
    pub quote: bool,
    pub message_id: &'a str,
    pub root_message_id: Option<&'a str>,
    pub text: &'a str,
}

/// Whether `id` is a chat message's numeric id.
pub fn is_chat_message_id(id: &str) -> bool {
    (1..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

/// An answer as bounded Teams HTML replies, each attributed and, for a quote
/// reply, headed by the request.
pub fn reply_parts(
    reply_to: &ReplyTo<'_>,
    request_id: &str,
    answer: &str,
) -> Result<Vec<String>, AnswerError> {
    if !is_chat_message_id(reply_to.message_id)
        || !reply_to.root_message_id.is_none_or(is_chat_message_id)
        || js_trim(reply_to.text).is_empty()
    {
        return Err(AnswerError::Type(
            "Teams mention replies require the original message ID and text",
        ));
    }
    let quote = if reply_to.quote {
        let text = reply_to.text;
        let end = text.char_indices().nth(MAX_QUOTE).map(|(end, _)| end);
        let preview = escape(&text[..end.unwrap_or(text.len())]);
        let more = if end.is_some() { "..." } else { "" };
        format!(
            "<blockquote itemscope=\"\" itemtype=\"http://schema.skype.com/Reply\" itemid=\"{}\"><p>{preview}{more}</p></blockquote>",
            reply_to.message_id,
        )
    } else {
        String::new()
    };
    let label = units(request_id);
    let label = string(&label[label.len().saturating_sub(12)..]);
    let labels = AnswerLabels {
        request: &label,
        context: None,
        reserved_context: None,
        legacy_attribution: false,
        max_bytes: ANSWER_MAX_BYTES as f64 - quote.len() as f64,
    };
    let parts = format_answer_chunks(answer, &labels)?;
    Ok(parts.iter().map(|part| quote.clone() + &format_outbound(part, true)).collect())
}
