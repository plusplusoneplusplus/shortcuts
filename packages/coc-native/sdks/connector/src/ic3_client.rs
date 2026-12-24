//! IC3 client decisions: what a send, reaction or credential may do, how an
//! attempt's failure is reported and when an acknowledgment is retried. The
//! TypeScript clients only run the async calls these rules guard.

use crate::ic3_policy::{
    ic3_direct_target_valid, ic3_failure_mapping, ic3_source_chat_valid, ic3_source_reaction,
    ic3_thread_root_valid, is_guid, is_js_space, SELF_CHAT,
};
#[cfg(feature = "napi")]
use napi_derive::napi;
#[cfg(feature = "napi")]
use serde_json::Value;

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeIc3Refusal {
    pub message: String,
    pub code: String,
    pub outcome: String,
}

fn refusal(message: &str, code: &str) -> Option<NativeIc3Refusal> {
    Some(NativeIc3Refusal {
        message: message.into(),
        code: code.into(),
        outcome: "not-attempted".into(),
    })
}

fn blank(value: Option<&str>) -> bool {
    value.is_none_or(|v| v.trim_matches(is_js_space).is_empty())
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeIc3SendCheck {
    /// `None` when the target is a bare chat id.
    pub destination_kind: Option<String>,
    pub conversation_id: String,
    pub recipient_id: Option<String>,
    pub destination_connection_id: Option<String>,
    pub expected_connection_id: Option<String>,
    pub has_reply: bool,
    pub has_mentions: bool,
    pub has_source_access: bool,
    pub has_expected_account: bool,
    pub has_verify_chat: bool,
    pub text: Option<String>,
}

/// The first rule a send breaks before any credential is read.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_send_check(check: NativeIc3SendCheck) -> Option<NativeIc3Refusal> {
    let destination = check.destination_kind.is_some();
    if check.has_reply
        || check.has_mentions
        || (!destination && check.conversation_id != SELF_CHAT && !check.has_source_access)
    {
        return refusal(
            "unavailable: only self-chat 48:notes without replies or mentions is supported",
            "unsupported",
        );
    }
    if destination {
        if check.destination_kind.as_deref() != Some("chat")
            || !ic3_direct_target_valid(
                check.conversation_id.clone(),
                check.destination_connection_id,
                check.expected_connection_id,
                check.recipient_id,
            )
        {
            return refusal(
                "invalid existing 1:1 destination or connection",
                "invalid-target",
            );
        }
        if !check.has_expected_account || !check.has_verify_chat {
            return refusal(
                "unavailable: account identity and chat verification are required",
                "authentication",
            );
        }
    }
    if blank(check.text.as_deref()) {
        return refusal("unavailable: nonempty text is required", "unsupported");
    }
    None
}

/// A reply into a source chat needs a pinned account, a live access check and a valid target.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_source_reply_check(
    chat_id: String,
    thread_root_id: Option<String>,
    pinned: bool,
    has_verify_access: bool,
) -> Option<NativeIc3Refusal> {
    if !pinned || !has_verify_access {
        return refusal(
            "source replies require a pinned account and a live source access check",
            "authentication",
        );
    }
    if chat_id != SELF_CHAT && !ic3_source_chat_valid(chat_id.clone()) {
        return refusal("invalid source chat", "invalid-target");
    }
    if thread_root_id.is_some_and(|root| !ic3_thread_root_valid(chat_id, root)) {
        return refusal("invalid source thread root", "invalid-target");
    }
    None
}

/// A source-message reaction needs a known emoji, a pinned account and a real target.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_source_reaction_check(
    reaction: String,
    pinned: bool,
    chat_id: String,
    message_id: String,
) -> Option<NativeIc3Refusal> {
    if ic3_source_reaction(reaction).is_none() {
        return refusal("IC3 source reaction is unsupported", "unsupported");
    }
    if !pinned {
        return refusal(
            "IC3 source reaction requires a pinned source account",
            "authentication",
        );
    }
    if (chat_id != SELF_CHAT && !ic3_source_chat_valid(chat_id))
        || message_id.trim_matches(is_js_space).is_empty()
    {
        return refusal(
            "IC3 source reaction has an invalid source target",
            "invalid-target",
        );
    }
    None
}

#[cfg_attr(feature = "napi", napi)]
pub fn ic3_channel_reaction_check(
    channel_id: Option<String>,
    message_id: Option<String>,
) -> Option<NativeIc3Refusal> {
    if blank(channel_id.as_deref()) || blank(message_id.as_deref()) {
        return refusal("unavailable: missing message target", "invalid-target");
    }
    None
}

/// Milliseconds to wait before another acknowledgment attempt; `None` means give up.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_reaction_retry_wait(
    attempt: u32,
    retryable: bool,
    outcome: String,
    retry_after_ms: Option<f64>,
) -> Option<f64> {
    if attempt >= 2 || !retryable || outcome == "unknown" {
        return None;
    }
    let wait = (1000.0 * 2f64.powi(attempt as i32)).max(retry_after_ms.unwrap_or(0.0));
    (wait.is_finite() && wait <= 60_000.0).then_some(wait)
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeIc3RunFailureInput {
    pub aborted: bool,
    pub timed_out: bool,
    pub write_started: bool,
    /// `native`, `load`, `operation` or `other`.
    pub kind: String,
    pub native_code: Option<String>,
    pub status: Option<u32>,
    pub delivery: Option<String>,
    pub retry_after_ms: Option<f64>,
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeIc3RunFailure {
    /// The caller rethrows its own operation error unchanged.
    pub passthrough: bool,
    pub message: String,
    pub code: String,
    pub outcome: String,
    pub retry_after_ms: Option<f64>,
    pub retryable: bool,
}

fn failure(message: &str, code: &str, outcome: &str) -> NativeIc3RunFailure {
    NativeIc3RunFailure {
        passthrough: false,
        message: message.into(),
        code: code.into(),
        outcome: outcome.into(),
        retry_after_ms: None,
        retryable: false,
    }
}

/// How a failed attempt is reported. Anything after a write started may have been delivered.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_run_failure(input: NativeIc3RunFailureInput) -> NativeIc3RunFailure {
    let outcome = if input.write_started {
        "unknown"
    } else {
        "not-attempted"
    };
    if input.aborted {
        let mut out = if input.timed_out {
            failure("timed out", "timeout", outcome)
        } else {
            failure("cancelled", "unavailable", outcome)
        };
        out.retryable = input.timed_out && !input.write_started;
        return out;
    }
    match input.kind.as_str() {
        "native" => {
            let mapped = ic3_failure_mapping(
                input.native_code.unwrap_or_default(),
                input.status,
                input.delivery.unwrap_or_default(),
            );
            NativeIc3RunFailure {
                passthrough: false,
                message: "IC3 native operation failed".into(),
                code: mapped.code,
                outcome: mapped.outcome,
                retry_after_ms: input.retry_after_ms,
                retryable: mapped.retryable,
            }
        }
        "load" => failure(
            "IC3 native operations unavailable; rebuild with npm run build:native -w packages/coc-native",
            "unavailable",
            "not-attempted",
        ),
        "operation" => NativeIc3RunFailure {
            passthrough: true,
            ..failure("", "", "")
        },
        _ => failure("failed; delivery may be unknown", "network", outcome),
    }
}

/// A token's claims against the pinned account and the sender the write needs.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_credential_check(
    object_id: Option<String>,
    tenant_id: Option<String>,
    display_name: Option<String>,
    require_sender: bool,
    expected_tenant_id: Option<String>,
    expected_object_id: Option<String>,
) -> Option<NativeIc3Refusal> {
    if require_sender && (blank(object_id.as_deref()) || blank(display_name.as_deref())) {
        return refusal(
            "unavailable: invalid IC3 credential or missing sender claims",
            "authentication",
        );
    }
    if let (Some(tenant), Some(object)) = (expected_tenant_id, expected_object_id) {
        if !ic3_accounts_match(tenant_id, object_id, tenant, object) {
            return refusal(
                "unavailable: IC3 account identity mismatch",
                "authentication",
            );
        }
    }
    None
}

fn same(left: Option<&str>, right: &str) -> bool {
    left.is_some_and(|l| !l.is_empty() && l.to_lowercase() == right.to_lowercase())
}

/// Both tenant and object claims equal the pinned account.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_accounts_match(
    tenant_id: Option<String>,
    object_id: Option<String>,
    expected_tenant_id: String,
    expected_object_id: String,
) -> bool {
    same(tenant_id.as_deref(), &expected_tenant_id)
        && same(object_id.as_deref(), &expected_object_id)
}

/// A pinned account is two GUIDs.
#[cfg_attr(feature = "napi", napi)]
pub fn ic3_account_pin_valid(tenant_id: String, object_id: String) -> bool {
    is_guid(&tenant_id) && is_guid(&object_id)
}

#[cfg_attr(feature = "napi", napi)]
pub fn ic3_region_valid(region: String) -> bool {
    matches!(region.as_str(), "amer" | "emea" | "apac")
}

/// `action_json` is a `TeamsAction`; returns `supported`, `unsupported` or `unavailable`.
#[cfg(feature = "napi")]
#[napi]
pub fn ic3_support(action_json: String, connection_id: String, disposed: bool) -> String {
    if disposed {
        return "unavailable".into();
    }
    if crate::action_policy::teams_validate_action(action_json.clone(), connection_id.clone())
        .is_some()
    {
        return "unsupported".into();
    }
    let action: Value = serde_json::from_str(&action_json).unwrap_or(Value::Null);
    let text = |value: Option<&Value>, key: &str| -> Option<String> {
        value?.get(key)?.as_str().map(str::to_owned)
    };
    let supported = match text(Some(&action), "kind").as_deref() {
        Some("send") => {
            let destination = action.get("destination");
            let no_mentions = action
                .get("body")
                .is_some_and(|body| body.get("mentions").is_none());
            match text(destination, "kind").as_deref() {
                Some("self") => no_mentions,
                Some("chat") => {
                    no_mentions
                        && text(destination, "connectionId").as_deref() == Some(&connection_id)
                        && !blank(text(destination, "recipientId").as_deref())
                }
                _ => false,
            }
        }
        Some("react") => {
            let message = action.get("message");
            text(Some(&action), "reaction").as_deref() == Some("like")
                && text(message.and_then(|m| m.get("destination")), "kind").as_deref()
                    == Some("channel")
                && matches!(text(message, "backend").as_deref(), Some("ic3" | "mcp"))
        }
        _ => false,
    };
    if supported {
        "supported"
    } else {
        "unsupported"
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "22222222-2222-4222-8222-222222222222";

    fn check() -> NativeIc3SendCheck {
        NativeIc3SendCheck {
            destination_kind: None,
            conversation_id: SELF_CHAT.into(),
            recipient_id: None,
            destination_connection_id: None,
            expected_connection_id: None,
            has_reply: false,
            has_mentions: false,
            has_source_access: false,
            has_expected_account: false,
            has_verify_chat: false,
            text: Some("hi".into()),
        }
    }

    #[test]
    fn send_check_orders_rules_like_the_client() {
        assert!(ic3_send_check(check()).is_none());
        let mut other = check();
        other.conversation_id = "19:x@thread.v2".into();
        assert_eq!(ic3_send_check(other).unwrap().code, "unsupported");
        let mut source = check();
        source.conversation_id = "19:x@thread.v2".into();
        source.has_source_access = true;
        assert!(ic3_send_check(source).is_none());
        let mut blank_text = check();
        blank_text.text = Some(" \u{feff}".into());
        assert_eq!(
            ic3_send_check(blank_text).unwrap().message,
            "unavailable: nonempty text is required"
        );
        let mut direct = check();
        direct.destination_kind = Some("chat".into());
        direct.conversation_id = "19:x@thread.v2".into();
        direct.destination_connection_id = Some("c".into());
        direct.expected_connection_id = Some("c".into());
        direct.recipient_id = Some(ID.into());
        assert_eq!(ic3_send_check(direct).unwrap().code, "authentication");
    }

    #[test]
    fn retry_waits_back_off_and_stop() {
        assert_eq!(
            ic3_reaction_retry_wait(0, true, "rejected".into(), None),
            Some(1000.0)
        );
        assert_eq!(
            ic3_reaction_retry_wait(1, true, "rejected".into(), Some(5000.0)),
            Some(5000.0)
        );
        assert_eq!(
            ic3_reaction_retry_wait(2, true, "rejected".into(), None),
            None
        );
        assert_eq!(
            ic3_reaction_retry_wait(0, true, "unknown".into(), None),
            None
        );
        assert_eq!(
            ic3_reaction_retry_wait(0, false, "rejected".into(), None),
            None
        );
        assert_eq!(
            ic3_reaction_retry_wait(0, true, "rejected".into(), Some(61_000.0)),
            None
        );
    }

    #[test]
    fn failed_attempts_report_delivery_honestly() {
        let input = |aborted, timed_out, write_started, kind: &str| NativeIc3RunFailureInput {
            aborted,
            timed_out,
            write_started,
            kind: kind.into(),
            native_code: Some("Network".into()),
            status: None,
            delivery: Some("NotAttempted".into()),
            retry_after_ms: None,
        };
        let timed = ic3_run_failure(input(true, true, false, "other"));
        assert_eq!((timed.code.as_str(), timed.retryable), ("timeout", true));
        let written = ic3_run_failure(input(true, true, true, "other"));
        assert_eq!(
            (written.outcome.as_str(), written.retryable),
            ("unknown", false)
        );
        assert_eq!(
            ic3_run_failure(input(false, false, true, "other")).code,
            "network"
        );
        assert!(ic3_run_failure(input(false, false, false, "operation")).passthrough);
        assert_eq!(
            ic3_run_failure(input(false, false, false, "native")).outcome,
            "not-attempted"
        );
    }

    #[test]
    fn credentials_must_match_the_pin() {
        let args = |tenant: &str| {
            ic3_credential_check(
                Some(ID.into()),
                Some(tenant.into()),
                Some("N".into()),
                true,
                Some(ID.to_uppercase()),
                Some(ID.into()),
            )
        };
        assert!(args(ID).is_none());
        assert!(args("33333333-3333-4333-8333-333333333333").is_some());
        assert!(ic3_credential_check(None, None, None, true, None, None).is_some());
        assert!(ic3_account_pin_valid(ID.into(), ID.into()));
        assert!(!ic3_account_pin_valid("x".into(), ID.into()));
        assert!(ic3_region_valid("emea".into()) && !ic3_region_valid("eu".into()));
    }

    #[test]
    fn support_matrix_matches_the_operations() {
        let send_self = r#"{"kind":"send","destination":{"kind":"self"},"body":{"content":"x","contentType":"text"}}"#;
        assert_eq!(
            ic3_support(send_self.into(), "c".into(), false),
            "supported"
        );
        assert_eq!(
            ic3_support(send_self.into(), "c".into(), true),
            "unavailable"
        );
        let mentions = r#"{"kind":"send","destination":{"kind":"self"},"body":{"content":"x","contentType":"text","mentions":[{"id":"a","displayName":"b"}]}}"#;
        assert_eq!(
            ic3_support(mentions.into(), "c".into(), false),
            "unsupported"
        );
        let like = r#"{"kind":"react","reaction":"like","message":{"destination":{"kind":"channel","teamId":"t","channelId":"c"},"messageId":"m","backend":"graph","connectionId":"c"}}"#;
        assert_eq!(ic3_support(like.into(), "c".into(), false), "unsupported");
        let mcp = like.replace("graph", "mcp");
        assert_eq!(ic3_support(mcp, "c".into(), false), "supported");
    }
}
