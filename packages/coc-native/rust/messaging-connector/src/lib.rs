//! Provider-neutral messaging contracts. N-API DTO generation is opt-in.
pub use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
pub use tokio_util::sync::CancellationToken;

#[cfg_attr(
    feature = "napi",
    napi_derive::napi(string_enum = "kebab-case", js_name = "MessagingConnectorStatus")
)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConnectorStatus {
    #[default]
    Disconnected,
    Connecting,
    Authenticating,
    Pairing,
    Connected,
    Busy,
    Error,
}

impl ConnectorStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Disconnected => "disconnected",
            Self::Connecting => "connecting",
            Self::Authenticating => "authenticating",
            Self::Pairing => "pairing",
            Self::Connected => "connected",
            Self::Busy => "busy",
            Self::Error => "error",
        }
    }
}

#[cfg_attr(feature = "napi", napi_derive::napi(object, js_name = "MessagingMention"))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mention {
    pub id: String,
    pub display_name: String,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object, js_name = "MessagingSendOptions"))]
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendOptions {
    pub reply_to_id: Option<String>,
    pub mentions: Option<Vec<Mention>>,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object, js_name = "MessagingTarget"))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessagingTarget {
    pub id: String,
    pub name: String,
}

/// Attachment bytes are decoded plaintext. Providers validate before dispatch.
pub struct OutboundMedia {
    pub bytes: Vec<u8>,
    pub filename: String,
    pub mime_type: String,
    pub caption: Option<String>,
}

pub struct ImageDownloadOptions {
    pub max_bytes: usize,
    pub timeout: Duration,
    pub cancellation: CancellationToken,
}

#[async_trait]
pub trait ImageSource: Send + Sync {
    async fn download(&self, options: ImageDownloadOptions) -> Result<Vec<u8>, MessagingError>;
}

#[derive(Clone)]
pub struct InboundImage {
    pub mime_type: String,
    pub source: Arc<dyn ImageSource>,
}

/// Allowlisted WhatsApp routing evidence, never an SDK message or media key.
#[cfg_attr(feature = "napi", napi_derive::napi(object, js_name = "MessagingWhatsAppMetadata"))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhatsAppMetadata {
    pub chat_jid: String,
    pub participant_jid: Option<String>,
    pub from_me: bool,
    pub sender_jid: String,
}

/// Each provider must explicitly project its supported metadata into a typed DTO.
/// Untagged serialization preserves the provider's existing raw field names.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ProviderMetadata {
    WhatsApp(WhatsAppMetadata),
}

#[derive(Clone)]
pub struct InboundMessage {
    pub conversation_id: String,
    pub message_id: String,
    pub reply_to_id: Option<String>,
    pub text: String,
    pub sender_name: Option<String>,
    pub sender_id: Option<String>,
    pub images: Vec<InboundImage>,
    /// Typed provider evidence only; arbitrary SDK payloads cannot cross the bridge.
    pub raw: Option<ProviderMetadata>,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object, js_name = "MessagingPairingChallenge"))]
#[derive(Clone, Debug)]
pub struct PairingChallenge {
    pub kind: String,
    pub code: String,
}

#[async_trait]
pub trait MessagingObserver: Send + Sync + 'static {
    async fn on_message(&self, message: InboundMessage);
    fn on_status_change(&self, _status: ConnectorStatus) {}
    fn on_pairing(&self, _challenge: PairingChallenge) {}
    fn on_error(&self, _error: MessagingError) {}
}

#[cfg_attr(feature = "napi", napi_derive::napi(string_enum, js_name = "MessagingErrorCode"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ErrorCode {
    Disconnected,
    Configuration,
    Authentication,
    Permission,
    NotFound,
    RateLimited,
    Rejected,
    Protocol,
    Network,
    Invalid,
    SizeLimit,
    Unsupported,
    Storage,
    Connection,
    Timeout,
    Cancelled,
    Closed,
    Send,
    Read,
    Download,
}
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum, js_name = "MessagingDelivery"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Delivery {
    NotAttempted,
    Rejected,
    Unknown,
}

/// Safe failure evidence; never contains provider responses, URLs, or credentials.
#[cfg_attr(feature = "napi", napi_derive::napi(object, js_name = "MessagingFailure"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessagingError {
    pub code: ErrorCode,
    pub delivery: Delivery,
    pub retryable: bool,
    pub retry_after_ms: Option<u32>,
}
impl MessagingError {
    pub fn new(code: ErrorCode) -> Self {
        Self { code, delivery: Delivery::NotAttempted, retryable: false, retry_after_ms: None }
    }
    /// Unknown writes can never gain replay permission from retry metadata.
    pub fn safe(self) -> Self {
        if self.delivery == Delivery::Unknown {
            Self { retryable: false, retry_after_ms: None, ..self }
        } else {
            self
        }
    }
    pub fn unknown(code: ErrorCode) -> Self {
        Self { code, delivery: Delivery::Unknown, retryable: false, retry_after_ms: None }
    }
}
impl std::fmt::Display for MessagingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Messaging operation failed: {:?} ({:?})", self.code, self.delivery)
    }
}
impl std::error::Error for MessagingError {}

/// One connector instance owns one provider session and its lifecycle.
/// Drop a request future to cancel it; uncertain writes must never be replayed.
#[async_trait]
pub trait MessagingConnector: Send + Sync {
    fn provider(&self) -> &'static str;
    async fn start(&self) -> Result<(), MessagingError>;
    async fn stop(&self) -> Result<(), MessagingError>;
    async fn send(
        &self,
        target: &str,
        text: &str,
        options: SendOptions,
    ) -> Result<String, MessagingError>;
    async fn list_targets(&self) -> Result<Vec<MessagingTarget>, MessagingError>;
    async fn resolve_target(&self, _spec: serde_json::Value) -> Result<String, MessagingError> {
        Err(MessagingError::new(ErrorCode::Unsupported))
    }
    async fn send_media(
        &self,
        _target: &str,
        _media: OutboundMedia,
        _options: SendOptions,
    ) -> Result<String, MessagingError> {
        Err(MessagingError::new(ErrorCode::Unsupported))
    }
    async fn react(
        &self,
        _target: &str,
        _message_id: &str,
        _reaction: &str,
    ) -> Result<(), MessagingError> {
        Err(MessagingError::new(ErrorCode::Unsupported))
    }
    fn status(&self) -> ConnectorStatus;
    fn is_connected(&self) -> bool {
        self.status() == ConnectorStatus::Connected
    }
    fn last_error(&self) -> Option<String>;
    /// Opaque paired-account identity for account-bound receipts. Providers
    /// without verified identity fail closed; never substitute a device/session ID.
    fn mirror_account_key(&self) -> Option<String> {
        None
    }
}

#[cfg(test)]
mod tests;
