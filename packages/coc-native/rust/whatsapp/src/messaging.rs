use crate::{
    ConnectorObserver, ConnectorOptions, ConnectorStatus, InboundImage, InboundWAMessage,
    WhatsAppConnector, WhatsAppError, WhatsAppOutboundMedia,
};
use messaging_connector::{
    async_trait, ConnectorStatus as Status, Delivery, ErrorCode, ImageDownloadOptions, ImageSource,
    InboundMessage, MessagingConnector, MessagingError, MessagingObserver, MessagingTarget,
    OutboundMedia, PairingChallenge, SendOptions,
};
use std::sync::Arc;

fn normalized(status: ConnectorStatus) -> Status {
    match status {
        ConnectorStatus::Disconnected => Status::Disconnected,
        ConnectorStatus::Connecting => Status::Connecting,
        ConnectorStatus::QrPending => Status::Pairing,
        ConnectorStatus::Connected => Status::Connected,
        ConnectorStatus::CreatingGroup => Status::Busy,
    }
}

fn failure(error: WhatsAppError, write: bool) -> MessagingError {
    let code = match error {
        WhatsAppError::Disconnected => ErrorCode::Disconnected,
        WhatsAppError::Storage => ErrorCode::Storage,
        WhatsAppError::Start => ErrorCode::Connection,
        WhatsAppError::Invalid | WhatsAppError::InvalidMedia => ErrorCode::Invalid,
        WhatsAppError::SizeLimit => ErrorCode::SizeLimit,
        WhatsAppError::UnsupportedImage => ErrorCode::Unsupported,
        WhatsAppError::Timeout => ErrorCode::Timeout,
        WhatsAppError::Cancelled => ErrorCode::Cancelled,
        WhatsAppError::Send => ErrorCode::Send,
        WhatsAppError::Groups => ErrorCode::Read,
        WhatsAppError::Download => ErrorCode::Download,
    };
    MessagingError {
        code,
        delivery: if write && error.delivery_unknown() {
            Delivery::Unknown
        } else {
            Delivery::NotAttempted
        },
        ..MessagingError::new(code)
    }
}

#[async_trait]
impl ImageSource for InboundImage {
    async fn download(&self, options: ImageDownloadOptions) -> Result<Vec<u8>, MessagingError> {
        self.download(options.max_bytes, options.timeout, options.cancellation)
            .await
            .map_err(|e| failure(e, false))
    }
}

struct Observer(Arc<dyn MessagingObserver>);
#[async_trait]
impl ConnectorObserver for Observer {
    fn on_error(&self, error: WhatsAppError) {
        self.0.on_error(failure(error, false));
    }
    async fn on_message(&self, message: InboundWAMessage) {
        self.0
            .on_message(InboundMessage {
                conversation_id: message.chat_jid.clone(),
                message_id: message.message_id,
                reply_to_id: message.quoted_message_id,
                text: message.text,
                sender_name: message.sender_name,
                sender_id: message.participant_jid.clone(),
                images: message
                    .images
                    .into_iter()
                    .map(|image| messaging_connector::InboundImage {
                        mime_type: image.mime_type.clone(),
                        source: Arc::new(image),
                    })
                    .collect(),
                raw: Some(messaging_connector::ProviderMetadata::WhatsApp(
                    messaging_connector::WhatsAppMetadata {
                        chat_jid: message.chat_jid,
                        participant_jid: message.participant_jid,
                        from_me: message.from_me,
                        sender_jid: message.sender_jid,
                    },
                )),
            })
            .await;
    }
    fn on_status_change(&self, status: ConnectorStatus) {
        self.0.on_status_change(normalized(status));
    }
    fn on_qr(&self, code: &str) {
        self.0.on_pairing(PairingChallenge { kind: "qr".into(), code: code.into() });
    }
}

impl WhatsAppConnector {
    pub fn with_messaging_observer(
        options: ConnectorOptions,
        observer: Arc<dyn MessagingObserver>,
    ) -> Self {
        Self::new(options, Arc::new(Observer(observer)))
    }
}

#[async_trait]
impl MessagingConnector for WhatsAppConnector {
    fn provider(&self) -> &'static str {
        Self::PROVIDER
    }
    async fn start(&self) -> Result<(), MessagingError> {
        self.start().await.map_err(|e| failure(e, false))
    }
    async fn stop(&self) -> Result<(), MessagingError> {
        self.stop().await;
        Ok(())
    }
    async fn send(
        &self,
        target: &str,
        text: &str,
        options: SendOptions,
    ) -> Result<String, MessagingError> {
        if options.mentions.as_ref().is_some_and(|m| !m.is_empty()) {
            return Err(MessagingError::new(ErrorCode::Unsupported));
        }
        self.send(target, text, options).await.map_err(|e| failure(e, true))
    }
    async fn send_media(
        &self,
        target: &str,
        media: OutboundMedia,
        options: SendOptions,
    ) -> Result<String, MessagingError> {
        if options.mentions.as_ref().is_some_and(|m| !m.is_empty()) {
            return Err(MessagingError::new(ErrorCode::Unsupported));
        }
        self.send_media(
            target,
            WhatsAppOutboundMedia {
                bytes: media.bytes,
                filename: media.filename,
                mime_type: media.mime_type,
                caption: media.caption,
            },
            options,
        )
        .await
        .map_err(|e| failure(e, true))
    }
    async fn list_targets(&self) -> Result<Vec<MessagingTarget>, MessagingError> {
        self.list_targets().await.map_err(|e| failure(e, false))
    }
    async fn resolve_target(
        &self,
        spec: whatsapp_rust::serde_json::Value,
    ) -> Result<String, MessagingError> {
        let name = spec.as_str().ok_or_else(|| MessagingError::new(ErrorCode::Invalid))?;
        self.resolve_target(name).await.map_err(|e| failure(e, true))
    }
    async fn react(
        &self,
        target: &str,
        message_id: &str,
        reaction: &str,
    ) -> Result<(), MessagingError> {
        self.react(target, message_id, reaction).await.map_err(|e| failure(e, true))
    }
    fn status(&self) -> Status {
        normalized(self.get_native_status())
    }
    fn last_error(&self) -> Option<String> {
        self.get_last_error()
    }
    fn mirror_account_key(&self) -> Option<String> {
        self.get_mirror_account_key()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct Capture(std::sync::Mutex<Option<InboundMessage>>);
    #[async_trait]
    impl MessagingObserver for Capture {
        async fn on_message(&self, value: InboundMessage) {
            *self.0.lock().unwrap() = Some(value);
        }
    }

    #[test]
    fn observer_failures_preserve_neutral_evidence() {
        #[derive(Default)]
        struct Failures(std::sync::Mutex<Vec<MessagingError>>);
        #[async_trait]
        impl MessagingObserver for Failures {
            async fn on_message(&self, _: InboundMessage) {}
            fn on_error(&self, error: MessagingError) {
                self.0.lock().unwrap().push(error);
            }
        }
        let capture = Arc::new(Failures::default());
        let observer = Observer(capture.clone());
        observer.on_error(WhatsAppError::Disconnected);
        observer.on_error(WhatsAppError::Start);
        assert_eq!(
            *capture.0.lock().unwrap(),
            vec![
                MessagingError::new(ErrorCode::Disconnected),
                MessagingError::new(ErrorCode::Connection),
            ]
        );
    }

    #[tokio::test]
    async fn normalizes_inbound_identity_reply_and_provider_metadata() {
        let capture = Arc::new(Capture::default());
        Observer(capture.clone())
            .on_message(InboundWAMessage {
                chat_jid: "123@g.us".into(),
                participant_jid: Some("456@s.whatsapp.net".into()),
                from_me: true,
                sender_jid: "123@g.us".into(),
                message_id: "message".into(),
                quoted_message_id: Some("original".into()),
                text: "hello".into(),
                sender_name: Some("User".into()),
                images: vec![],
            })
            .await;
        let message = capture.0.lock().unwrap().take().unwrap();
        assert_eq!(message.conversation_id, "123@g.us");
        assert_eq!(message.sender_id.as_deref(), Some("456@s.whatsapp.net"));
        assert_eq!(message.reply_to_id.as_deref(), Some("original"));
        assert_eq!(
            whatsapp_rust::serde_json::to_value(message.raw.unwrap()).unwrap(),
            whatsapp_rust::serde_json::json!({
                "chatJid": "123@g.us", "participantJid": "456@s.whatsapp.net",
                "fromMe": true, "senderJid": "123@g.us"
            })
        );
    }

    #[tokio::test]
    async fn direct_messages_preserve_absent_participant_and_phone_authorship() {
        let capture = Arc::new(Capture::default());
        Observer(capture.clone())
            .on_message(InboundWAMessage {
                chat_jid: "123@s.whatsapp.net".into(),
                participant_jid: None,
                from_me: false,
                sender_jid: "123@s.whatsapp.net".into(),
                message_id: "direct".into(),
                quoted_message_id: None,
                text: "hello".into(),
                sender_name: None,
                images: vec![],
            })
            .await;
        let message = capture.0.lock().unwrap().take().unwrap();
        assert!(message.sender_id.is_none());
        assert!(message.reply_to_id.is_none());
        assert!(message.images.is_empty());
        assert_eq!(
            whatsapp_rust::serde_json::to_value(message.raw.unwrap()).unwrap(),
            whatsapp_rust::serde_json::json!({
                "chatJid": "123@s.whatsapp.net", "participantJid": null,
                "fromMe": false, "senderJid": "123@s.whatsapp.net"
            })
        );
    }

    #[tokio::test]
    async fn implements_the_object_safe_contract_without_creating_storage() {
        let dir = tempfile::tempdir().unwrap();
        let connector: Arc<dyn MessagingConnector> =
            Arc::new(WhatsAppConnector::with_messaging_observer(
                ConnectorOptions::new(dir.path().join("auth")),
                Arc::new(Capture::default()),
            ));
        assert_eq!(connector.provider(), "whatsapp");
        assert_eq!(connector.status(), Status::Disconnected);
        assert_eq!(
            connector.send("123@g.us", "hello", SendOptions::default()).await.unwrap_err().code,
            ErrorCode::Disconnected
        );
        assert_eq!(
            connector
                .resolve_target(whatsapp_rust::serde_json::json!({"invalid": true}))
                .await
                .unwrap_err()
                .code,
            ErrorCode::Invalid
        );
        connector.stop().await.unwrap();
        assert!(!dir.path().join("auth").exists());
    }
    #[test]
    fn normalizes_status_and_preserves_write_uncertainty() {
        assert_eq!(normalized(ConnectorStatus::QrPending), Status::Pairing);
        assert_eq!(normalized(ConnectorStatus::CreatingGroup), Status::Busy);
        assert_eq!(failure(WhatsAppError::Timeout, true).delivery, Delivery::Unknown);
        assert_eq!(failure(WhatsAppError::Timeout, false).delivery, Delivery::NotAttempted);
        assert_eq!(failure(WhatsAppError::InvalidMedia, true).delivery, Delivery::NotAttempted);
    }
}
