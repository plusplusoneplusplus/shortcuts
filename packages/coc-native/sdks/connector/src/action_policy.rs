//! Teams action validation. Runs before credentials are read or any write is
//! dispatched; the TypeScript wrapper only adds the backend to the error.

use napi_derive::napi;
use serde_json::Value;

#[napi(object)]
pub struct NativeActionFailure {
    pub message: String,
    pub code: String,
}

fn failure(message: &str, code: &str) -> Option<NativeActionFailure> {
    Some(NativeActionFailure {
        message: message.into(),
        code: code.into(),
    })
}

fn valid_id(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|id| {
        !id.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .is_empty()
    })
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn destination_invalid(destination: &Value, connection_ok: bool, connection_id: &str) -> bool {
    let kind = str_field(destination, "kind").unwrap_or("");
    let has_chat_id = destination.get("chatId").is_some();
    if !connection_ok || !matches!(kind, "self" | "chat" | "channel") {
        return true;
    }
    match kind {
        "self" => has_chat_id,
        "chat" => {
            !valid_id(destination.get("chatId"))
                || str_field(destination, "chatId") == Some("48:notes")
                || destination
                    .get("connectionId")
                    .is_some_and(|id| !id.is_null() && id.as_str() != Some(connection_id))
        }
        _ => !valid_id(destination.get("teamId")) || !valid_id(destination.get("channelId")),
    }
}

/// `action_json` is a `TeamsAction`. Returns the first rule it breaks.
#[napi]
pub fn teams_validate_action(
    action_json: String,
    connection_id: String,
) -> Option<NativeActionFailure> {
    let Ok(action) = serde_json::from_str::<Value>(&action_json) else {
        return failure("Invalid Teams destination", "invalid-target");
    };
    let kind = str_field(&action, "kind").unwrap_or("");
    let destination = match kind {
        "send" => action.get("destination"),
        "reply" => action.get("parent").and_then(|p| p.get("destination")),
        _ => action.get("message").and_then(|m| m.get("destination")),
    }
    .cloned()
    .unwrap_or(Value::Null);
    let connection_ok = !connection_id.trim().is_empty();
    if destination_invalid(&destination, connection_ok, &connection_id) {
        return failure("Invalid Teams destination", "invalid-target");
    }
    if kind != "send" {
        let reference = if kind == "reply" {
            action.get("parent")
        } else {
            action.get("message")
        };
        let reference = reference.cloned().unwrap_or(Value::Null);
        let root = reference.get("rootMessageId").filter(|v| !v.is_null());
        if !valid_id(reference.get("messageId"))
            || root.is_some_and(|_| !valid_id(root))
            || str_field(&reference, "connectionId") != Some(connection_id.as_str())
        {
            return failure(
                "Invalid Teams message reference or connection",
                "invalid-target",
            );
        }
    }
    if kind != "react" {
        let body = action.get("body").cloned().unwrap_or(Value::Null);
        let content_ok = str_field(&body, "content").is_some_and(|c| !c.trim().is_empty());
        let type_ok = matches!(str_field(&body, "contentType"), Some("text" | "html"));
        let mentions_bad = body
            .get("mentions")
            .and_then(Value::as_array)
            .is_some_and(|list| {
                list.iter()
                    .any(|m| !valid_id(m.get("id")) || !valid_id(m.get("displayName")))
            });
        if !content_ok || !type_ok || mentions_bad {
            return failure("Invalid Teams message body", "unsupported");
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(action: Value) -> Option<(String, String)> {
        teams_validate_action(action.to_string(), "c".into()).map(|f| (f.message, f.code))
    }

    fn body() -> Value {
        serde_json::json!({ "content": "hi", "contentType": "text" })
    }

    #[test]
    fn accepts_valid_actions() {
        assert!(check(
            serde_json::json!({ "kind": "send", "destination": { "kind": "self" }, "body": body() })
        )
        .is_none());
        assert!(check(serde_json::json!({ "kind": "send", "body": body(),
            "destination": { "kind": "chat", "chatId": "19:x@thread.v2", "connectionId": "c" } }))
        .is_none());
        assert!(
            check(serde_json::json!({ "kind": "react", "reaction": "like",
            "message": { "messageId": "1", "connectionId": "c",
                "destination": { "kind": "channel", "teamId": "t", "channelId": "ch" } } }))
            .is_none()
        );
    }

    #[test]
    fn rejects_bad_destinations() {
        let send = |d: Value| {
            check(serde_json::json!({ "kind": "send", "destination": d, "body": body() }))
        };
        let bad = Some((
            "Invalid Teams destination".to_string(),
            "invalid-target".to_string(),
        ));
        assert_eq!(
            send(serde_json::json!({ "kind": "chat", "chatId": "48:notes" })),
            bad
        );
        assert_eq!(
            send(serde_json::json!({ "kind": "chat", "chatId": "  " })),
            bad
        );
        assert_eq!(
            send(serde_json::json!({ "kind": "chat", "chatId": "19:x", "connectionId": "other" })),
            bad
        );
        assert_eq!(
            send(serde_json::json!({ "kind": "self", "chatId": "x" })),
            bad
        );
        assert_eq!(
            send(serde_json::json!({ "kind": "channel", "teamId": "t" })),
            bad
        );
        assert_eq!(send(serde_json::json!({ "kind": "weird" })), bad);
    }

    #[test]
    fn rejects_bad_references_and_bodies() {
        let reply = |parent: Value, b: Value| {
            check(serde_json::json!({ "kind": "reply", "parent": parent, "body": b }))
        };
        let dest = serde_json::json!({ "kind": "channel", "teamId": "t", "channelId": "ch" });
        let parent = |conn: &str, root: Value| {
            serde_json::json!({ "destination": dest, "messageId": "1",
            "connectionId": conn, "rootMessageId": root })
        };
        let (message, _) = reply(parent("x", Value::Null), body()).unwrap();
        assert_eq!(message, "Invalid Teams message reference or connection");
        assert!(reply(parent("c", Value::Null), body()).is_none());
        assert!(reply(parent("c", "".into()), body()).is_some());
        let (message, code) = reply(
            parent("c", Value::Null),
            serde_json::json!({ "content": " ", "contentType": "text" }),
        )
        .unwrap();
        assert_eq!(
            (message.as_str(), code.as_str()),
            ("Invalid Teams message body", "unsupported")
        );
        let mention = serde_json::json!({ "content": "x", "contentType": "html", "mentions": [{ "id": "", "displayName": "d" }] });
        assert!(reply(parent("c", Value::Null), mention).is_some());
    }
}
