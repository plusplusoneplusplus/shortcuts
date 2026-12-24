//! IC3 target and identity rules. Pure checks: the TypeScript callers decide
//! nothing about which chat or account a write may reach.

#[cfg(feature = "napi")]
use napi_derive::napi;

pub const SELF_CHAT: &str = "48:notes";

pub(crate) fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// `19:<id>@<suffix>` where `<id>` is non-empty and free of whitespace and `/ \ ? #`.
fn thread_id(chat_id: &str, suffixes: &[&str]) -> bool {
    let Some(rest) = chat_id.strip_prefix("19:") else {
        return false;
    };
    suffixes.iter().any(|suffix| {
        rest.strip_suffix(suffix).is_some_and(|id| {
            !id.is_empty() && !id.chars().any(|c| is_js_space(c) || "/\\?#".contains(c))
        })
    })
}

pub(crate) fn is_guid(value: &str) -> bool {
    let groups: Vec<&str> = value.split('-').collect();
    groups.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&groups)
            .all(|(len, group)| group.len() == *len && group.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// A chat the signed-in account may reply to: self chat, a group or a 1:1 thread.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_source_chat_valid(chat_id: String) -> bool {
    chat_id == SELF_CHAT || thread_id(&chat_id, &["@thread.v2", "@unq.gbl.spaces"])
}

/// A thread root is a 1 to 20 digit message id, and never applies to the self chat.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_thread_root_valid(chat_id: String, thread_root_id: String) -> bool {
    chat_id != SELF_CHAT
        && (1..=20).contains(&thread_root_id.len())
        && thread_root_id.bytes().all(|b| b.is_ascii_digit())
}

/// An existing 1:1 destination: a `@thread.v2` chat, our connection and a GUID recipient.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_direct_target_valid(
    chat_id: String,
    connection_id: Option<String>,
    expected_connection_id: Option<String>,
    recipient_id: Option<String>,
) -> bool {
    thread_id(&chat_id, &["@thread.v2"])
        && connection_id
            .is_some_and(|id| !id.is_empty() && Some(&id) == expected_connection_id.as_ref())
        && recipient_id.is_some_and(|id| is_guid(&id))
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeVerifiedChat {
    pub chat_id: String,
    pub chat_type: String,
    pub member_ids: Vec<String>,
    pub connection_id: String,
}

/// True only when provider evidence shows exactly two distinct members, the
/// account and the recipient, in the same chat and connection.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_one_on_one_verified(
    verified: NativeVerifiedChat,
    chat_id: String,
    connection_id: String,
    account_object_id: String,
    recipient_id: String,
) -> bool {
    let members: Vec<String> = verified
        .member_ids
        .iter()
        .map(|id| id.to_lowercase())
        .collect();
    let account = account_object_id.to_lowercase();
    let recipient = recipient_id.to_lowercase();
    verified.chat_id == chat_id
        && verified.connection_id == connection_id
        && verified.chat_type == "oneOnOne"
        && members.len() == 2
        && members[0] != members[1]
        && members.contains(&account)
        && recipient != account
        && members.contains(&recipient)
}

/// The IC3 emoji key for a source-message reaction.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_source_reaction(name: String) -> Option<String> {
    match name.as_str() {
        "eyes" => Some("1f440_eyes"),
        "checkmark" => Some("2714_heavycheckmark"),
        "crossmark" => Some("274c_crossmark"),
        _ => None,
    }
    .map(str::to_owned)
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeFailureMapping {
    pub code: String,
    pub outcome: String,
    pub retryable: bool,
}

/// Maps a native Teams error to the operation failure the bot reports.
/// An HTTP status decides the code before the native error code does.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_failure_mapping(
    code: String,
    status: Option<u32>,
    delivery: String,
) -> NativeFailureMapping {
    let mapped = match status {
        Some(401 | 403) => "authentication",
        Some(429) => "rate-limited",
        Some(_) => "rejected",
        None => match code.as_str() {
            "Authentication" | "Permission" => "authentication",
            "RateLimited" => "rate-limited",
            "InvalidTarget" => "invalid-target",
            "Configuration" => "configuration",
            "Unsupported" => "unsupported",
            "Protocol" => "protocol",
            "Timeout" => "timeout",
            "Network" => "network",
            _ => "unavailable",
        },
    };
    let outcome = match delivery.as_str() {
        "NotAttempted" => "not-attempted",
        "Rejected" => "rejected",
        _ => "unknown",
    };
    NativeFailureMapping {
        code: mapped.into(),
        outcome: outcome.into(),
        retryable: matches!(status, Some(401 | 429)),
    }
}

/// Requests that change Teams state; an interrupted one may have been delivered.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_request_writes(kind: String) -> bool {
    matches!(
        kind.as_str(),
        "sendMessage"
            | "setReaction"
            | "editMessage"
            | "deleteMessage"
            | "removeReaction"
            | "sendTyping"
            | "markRead"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "22222222-2222-4222-8222-222222222222";
    const B: &str = "33333333-3333-4333-8333-333333333333";

    fn verified(members: &[&str]) -> NativeVerifiedChat {
        NativeVerifiedChat {
            chat_id: "19:x@thread.v2".into(),
            chat_type: "oneOnOne".into(),
            member_ids: members.iter().map(|m| m.to_string()).collect(),
            connection_id: "c".into(),
        }
    }

    #[test]
    fn source_chats() {
        for ok in ["48:notes", "19:abc@thread.v2", "19:a@b@unq.gbl.spaces"] {
            assert!(ic3_source_chat_valid(ok.into()), "{ok}");
        }
        for bad in [
            "",
            "19:@thread.v2",
            "19:a b@thread.v2",
            "19:a/b@thread.v2",
            "19:a#@thread.v2",
            "19:a@thread.v1",
            "20:a@thread.v2",
            "48:notes ",
        ] {
            assert!(!ic3_source_chat_valid(bad.into()), "{bad}");
        }
    }

    #[test]
    fn thread_roots_never_apply_to_self_chat() {
        assert!(ic3_thread_root_valid(
            "19:a@thread.v2".into(),
            "1700000000000".into()
        ));
        assert!(!ic3_thread_root_valid(SELF_CHAT.into(), "1".into()));
        assert!(!ic3_thread_root_valid("19:a@thread.v2".into(), "".into()));
        assert!(!ic3_thread_root_valid(
            "19:a@thread.v2".into(),
            "1".repeat(21)
        ));
        assert!(!ic3_thread_root_valid(
            "19:a@thread.v2".into(),
            "12a".into()
        ));
    }

    #[test]
    fn direct_targets_need_connection_and_guid_recipient() {
        let ok = |chat: &str, conn: Option<&str>, rec: Option<&str>| {
            ic3_direct_target_valid(
                chat.into(),
                conn.map(Into::into),
                Some("c".into()),
                rec.map(Into::into),
            )
        };
        assert!(ok("19:x@thread.v2", Some("c"), Some(A)));
        assert!(!ok("19:x@unq.gbl.spaces", Some("c"), Some(A)));
        assert!(!ok("19:x@thread.v2", Some("d"), Some(A)));
        assert!(!ok("19:x@thread.v2", None, Some(A)));
        assert!(!ok("19:x@thread.v2", Some("c"), Some("nope")));
        assert!(!ok("19:x@thread.v2", Some("c"), None));
    }

    #[test]
    fn one_on_one_needs_exactly_the_account_and_recipient() {
        let check = |v, rec: &str| {
            ic3_one_on_one_verified(v, "19:x@thread.v2".into(), "c".into(), A.into(), rec.into())
        };
        assert!(check(verified(&[A, &B.to_uppercase()]), B));
        assert!(!check(verified(&[A, A]), A));
        assert!(!check(verified(&[A, B, "x"]), B));
        assert!(!check(
            verified(&[A, "44444444-4444-4444-8444-444444444444"]),
            B
        ));
        let mut group = verified(&[A, B]);
        group.chat_type = "group".into();
        assert!(!check(group, B));
        let mut other = verified(&[A, B]);
        other.connection_id = "d".into();
        assert!(!check(other, B));
    }

    #[test]
    fn failures_map_status_first() {
        let m = ic3_failure_mapping("Network".into(), Some(401), "Unknown".into());
        assert_eq!(
            (m.code.as_str(), m.outcome.as_str(), m.retryable),
            ("authentication", "unknown", true)
        );
        let m = ic3_failure_mapping("Network".into(), Some(500), "Rejected".into());
        assert_eq!((m.code.as_str(), m.retryable), ("rejected", false));
        let m = ic3_failure_mapping("RateLimited".into(), None, "NotAttempted".into());
        assert_eq!(
            (m.code.as_str(), m.outcome.as_str(), m.retryable),
            ("rate-limited", "not-attempted", false)
        );
        assert_eq!(
            ic3_failure_mapping("Mystery".into(), None, "x".into()).code,
            "unavailable"
        );
    }

    #[test]
    fn write_requests() {
        assert!(ic3_request_writes("markRead".into()));
        assert!(!ic3_request_writes("listChats".into()));
    }

    #[test]
    fn reactions() {
        assert_eq!(
            ic3_source_reaction("eyes".into()).as_deref(),
            Some("1f440_eyes")
        );
        assert!(ic3_source_reaction("like".into()).is_none());
        assert!(ic3_source_reaction("toString".into()).is_none());
    }
}
