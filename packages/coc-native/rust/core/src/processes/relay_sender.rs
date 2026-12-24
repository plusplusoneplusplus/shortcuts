//! Who sent a chat message with `send_message`, and what the agent tools read
//! about a chat. Same rules as coc's `processes/relay-sender.ts` and
//! `chatFacts` in `llm-tools/send-to-conversation-tool.ts`: change both.

use serde_json::{json, Value};

use super::chat_rules::active_session;
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;
use crate::shared_runtime;

/// How much of a chat's title its messages show.
const TITLE_LENGTH: usize = 120;

/// The chat's title in one line, as coc's `relayChatTitle`.
fn title(chat: &Js) -> Js {
    let title = ["customTitle", "title", "promptPreview"].into_iter().find_map(|key| {
        let title = chat.prop(key);
        let Js::Str(title) = &title else { return None };
        Some(js_trim(title).to_owned()).filter(|title| !title.is_empty())
    });
    let Some(title) = title else { return Js::Undef };
    let line = js_trim(title.split('\n').next().unwrap_or_default());
    match utf16_len(line) > TITLE_LENGTH {
        true => Js::Str(format!("{}…", utf16_prefix(line, TITLE_LENGTH - 1))),
        false => Js::str(line),
    }
}

/// Whether it is the chat that leads its project.
pub fn is_orchestrator(chat: &Js) -> bool {
    chat.prop("metadata").prop("orchestrator") == Js::Bool(true)
}

/// Why a chat that was stopped can't go on, as coc's
/// `getStoppedChatResumeUnavailableMessage`.
pub fn resume_unavailable(chat: &Js) -> Option<String> {
    let resume = chat.prop("metadata").prop("stoppedChatResume").stringify().unwrap_or_default();
    let resume: Value = serde_json::from_str(&resume).unwrap_or_default();
    let asked = json!([{ "metadata": { "stoppedChatResume": resume } }]);
    let unavailable = shared_runtime::call("getStoppedChatResumeUnavailableMessage", &asked);
    unavailable.unwrap_or_default().as_str().map(str::to_owned)
}

/// What the tools read about a chat, as coc's `chatFacts`.
pub fn facts(chat: Option<Js>) -> Js {
    let Some(chat) = chat else { return Js::Undef };
    let metadata = chat.prop("metadata");
    let session = active_session(&Js::obj(vec![
        ("stored", chat.prop("activeProviderSession")),
        ("provider", metadata.prop("provider")),
        ("sessionId", chat.prop("sdkSessionId")),
    ]));
    Js::obj(vec![
        ("id", chat.prop("id")),
        ("status", chat.prop("status")),
        ("parentProcessId", chat.prop("parentProcessId")),
        ("workspaceId", metadata.prop("workspaceId")),
        ("provider", metadata.prop("provider")),
        ("reasoningEffort", metadata.prop("reasoningEffort")),
        ("orchestrator", Js::Bool(is_orchestrator(&chat))),
        ("title", title(&chat)),
        ("sessionId", session.prop("sessionId")),
        ("resumeUnavailable", Js::opt_str(resume_unavailable(&chat).as_deref())),
    ])
}

/// The chat as a message's sender, as coc's `resolveRelaySender`.
pub fn sender(chat: Option<Js>) -> Js {
    let Some(chat) = chat else { return Js::Undef };
    let mut sender = Js::obj(vec![("source", Js::str("chat")), ("chatId", chat.prop("id"))]);
    let workspace = chat.prop("metadata").prop("workspaceId");
    if matches!(&workspace, Js::Str(id) if !id.is_empty()) {
        sender.set("workspaceId", workspace);
    }
    let title = title(&chat);
    if title != Js::Undef {
        sender.set("title", title);
    }
    let role = if is_orchestrator(&chat) { "orchestrator" } else { "thread" };
    sender.set("role", Js::str(role));
    sender
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_is_one_short_line() {
        let named = |key: &str, title: &str| {
            Js::obj(vec![("customTitle", Js::str(" ")), (key, Js::str(title))])
        };
        assert_eq!(title(&named("title", " One \nTwo")), Js::str("One"));
        assert_eq!(title(&named("promptPreview", &"é".repeat(120))), Js::Str("é".repeat(120)));
        let long = title(&named("title", &"é".repeat(121))).js_string();
        assert_eq!(long, format!("{}…", "é".repeat(119)));
        assert_eq!(title(&named("other", "x")), Js::Undef);
    }
}
