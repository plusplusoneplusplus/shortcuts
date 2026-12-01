use super::*;
use std::{
    future::Future,
    task::{Context, Poll, Waker},
};

struct TextConnector(ConnectorStatus);

#[async_trait]
impl MessagingConnector for TextConnector {
    fn provider(&self) -> &'static str {
        "text-fixture"
    }
    async fn start(&self) -> Result<(), MessagingError> {
        Ok(())
    }
    async fn stop(&self) -> Result<(), MessagingError> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: SendOptions) -> Result<String, MessagingError> {
        Ok("accepted".into())
    }
    async fn list_targets(&self) -> Result<Vec<MessagingTarget>, MessagingError> {
        Ok(vec![MessagingTarget { id: "target".into(), name: "Target".into() }])
    }
    fn status(&self) -> ConnectorStatus {
        self.0
    }
    fn last_error(&self) -> Option<String> {
        None
    }
}

// Contract defaults do no I/O. Fail if a change unexpectedly starts pending work.
fn ready<T>(future: impl Future<Output = T>) -> T {
    let mut context = Context::from_waker(Waker::noop());
    match std::pin::pin!(future).as_mut().poll(&mut context) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("contract default must settle without provider I/O"),
    }
}

#[test]
fn object_safe_contract_preserves_provider_and_supported_operations() {
    let connector: Arc<dyn MessagingConnector> =
        Arc::new(TextConnector(ConnectorStatus::Connected));
    assert_eq!(connector.provider(), "text-fixture");
    assert!(connector.is_connected());
    assert_eq!(connector.last_error(), None);
    assert_eq!(connector.mirror_account_key(), None);
    ready(connector.start()).unwrap();
    assert_eq!(
        ready(connector.send("target", "hello", SendOptions::default())).unwrap(),
        "accepted"
    );
    assert_eq!(ready(connector.list_targets()).unwrap()[0].id, "target");
    ready(connector.stop()).unwrap();
}

#[test]
fn unsupported_extensions_fail_explicitly_before_attempting_delivery() {
    let connector: &dyn MessagingConnector = &TextConnector(ConnectorStatus::Connected);
    let expected = MessagingError::new(ErrorCode::Unsupported);
    assert_eq!(ready(connector.resolve_target(serde_json::json!("target"))), Err(expected));
    assert_eq!(ready(connector.react("target", "message", "like")), Err(expected));
    let media = OutboundMedia {
        bytes: b"private bytes".to_vec(),
        filename: "private-name".into(),
        mime_type: "application/octet-stream".into(),
        caption: Some("private caption".into()),
    };
    assert_eq!(ready(connector.send_media("target", media, SendOptions::default())), Err(expected));
    assert_eq!(expected.to_string(), "Messaging operation failed: Unsupported (NotAttempted)");
    assert_eq!(MessagingError::unknown(ErrorCode::Timeout).delivery, Delivery::Unknown);
}

#[test]
fn status_strings_match_serialization_and_only_connected_is_connected() {
    for (status, name) in [
        (ConnectorStatus::Disconnected, "disconnected"),
        (ConnectorStatus::Connecting, "connecting"),
        (ConnectorStatus::Authenticating, "authenticating"),
        (ConnectorStatus::Pairing, "pairing"),
        (ConnectorStatus::Connected, "connected"),
        (ConnectorStatus::Busy, "busy"),
        (ConnectorStatus::Error, "error"),
    ] {
        assert_eq!(status.as_str(), name);
        let json = serde_json::to_value(status).unwrap();
        assert_eq!(json, name);
        assert_eq!(serde_json::from_value::<ConnectorStatus>(json).unwrap(), status);
        assert_eq!(TextConnector(status).is_connected(), status == ConnectorStatus::Connected);
    }
    assert_eq!(ConnectorStatus::default(), ConnectorStatus::Disconnected);
}

#[test]
fn send_options_preserve_neutral_mention_ids_and_reply_ids() {
    let value = serde_json::json!({
        "replyToId": "root", "mentions": [{ "id": "user", "displayName": "User" }]
    });
    let options: SendOptions = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(options.reply_to_id.as_deref(), Some("root"));
    assert_eq!(options.mentions.as_ref().unwrap()[0].id, "user");
    assert_eq!(serde_json::to_value(options).unwrap(), value);
    let defaults = SendOptions::default();
    assert!(defaults.reply_to_id.is_none());
    assert!(defaults.mentions.is_none());
}

#[test]
fn failure_evidence_survives_serialization_without_provider_details() {
    let failure = MessagingError {
        code: ErrorCode::RateLimited,
        delivery: Delivery::Rejected,
        retryable: true,
        retry_after_ms: Some(1500),
    };
    let json = serde_json::to_value(failure.safe()).unwrap();
    assert_eq!(
        json,
        serde_json::json!({
            "code": "RateLimited", "delivery": "Rejected", "retryable": true, "retryAfterMs": 1500
        })
    );
    assert_eq!(serde_json::from_value::<MessagingError>(json).unwrap(), failure);
    assert_eq!(failure.to_string(), "Messaging operation failed: RateLimited (Rejected)");
    assert!(serde_json::from_value::<MessagingError>(serde_json::json!({
        "code": "Network", "delivery": "Unknown", "retryable": false,
        "retryAfterMs": null, "providerBody": "credential"
    }))
    .is_err());
}

#[test]
fn unknown_delivery_cannot_authorize_replay() {
    let failure = MessagingError {
        retryable: true,
        retry_after_ms: Some(1000),
        ..MessagingError::unknown(ErrorCode::Timeout)
    }
    .safe();
    assert_eq!(failure, MessagingError::unknown(ErrorCode::Timeout));
    let cancelled = MessagingError::new(ErrorCode::Cancelled);
    assert!(!cancelled.retryable);
    assert_eq!(cancelled.retry_after_ms, None);
    assert_eq!(cancelled.delivery, Delivery::NotAttempted);
}

#[test]
fn provider_metadata_projects_only_routing_evidence() {
    let metadata: WhatsAppMetadata = serde_json::from_value(serde_json::json!({
        "chatJid": "group@g.us", "participantJid": "member@s.whatsapp.net",
        "fromMe": true, "senderJid": "group@g.us",
        "mediaKey": "secret", "url": "https://private.example", "sdk": {"token": "secret"}
    }))
    .unwrap();
    let projected = serde_json::to_value(ProviderMetadata::WhatsApp(metadata)).unwrap();
    assert_eq!(
        projected,
        serde_json::json!({
            "chatJid": "group@g.us", "participantJid": "member@s.whatsapp.net",
            "fromMe": true, "senderJid": "group@g.us"
        })
    );
}

#[test]
fn provider_metadata_requires_explicit_own_message_evidence() {
    for value in [
        serde_json::json!({"chatJid": "group@g.us", "senderJid": "group@g.us"}),
        serde_json::json!({"chatJid": "group@g.us", "senderJid": "group@g.us", "fromMe": "true"}),
    ] {
        assert!(serde_json::from_value::<WhatsAppMetadata>(value).is_err());
    }
    let metadata = WhatsAppMetadata {
        chat_jid: "chat@s.whatsapp.net".into(),
        participant_jid: None,
        from_me: false,
        sender_jid: "chat@s.whatsapp.net".into(),
    };
    let value = serde_json::to_value(ProviderMetadata::WhatsApp(metadata)).unwrap();
    assert_eq!(value["participantJid"], serde_json::Value::Null);
    assert_eq!(value["fromMe"], false);
}
