use crate::InboundImage;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use whatsapp_rust::async_trait;

#[derive(Clone, Debug)]
pub struct ConnectorOptions {
    /// Dedicated auth directory. A new whatsapp.db store requires QR pairing.
    pub session_dir: PathBuf,
    pub device_name: String,
    pub receive_images: bool,
    pub print_qr: bool,
}

impl ConnectorOptions {
    pub fn new(session_dir: impl Into<PathBuf>) -> Self {
        Self {
            session_dir: session_dir.into(),
            device_name: "CoC".into(),
            receive_images: false,
            print_qr: true,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConnectorStatus {
    #[default]
    Disconnected,
    Connecting,
    QrPending,
    Connected,
    CreatingGroup,
}

impl ConnectorStatus {
    pub fn connector_status(self) -> &'static str {
        match self {
            Self::Disconnected => "disconnected",
            Self::Connecting => "connecting",
            Self::QrPending => "pairing",
            Self::Connected => "connected",
            Self::CreatingGroup => "busy",
        }
    }
}

#[derive(Clone)]
pub struct InboundWAMessage {
    pub chat_jid: String,
    pub participant_jid: Option<String>,
    pub from_me: bool,
    /// Alias of chat_jid for existing connector consumers.
    pub sender_jid: String,
    pub message_id: String,
    pub quoted_message_id: Option<String>,
    pub text: String,
    pub sender_name: Option<String>,
    pub images: Vec<InboundImage>,
}

/// Messages within one SDK batch run in order; separate batches may overlap.
/// Do not await stop/start inside this callback;
/// schedule lifecycle changes on the owning task. Observer panics are isolated.
#[async_trait]
pub trait ConnectorObserver: Send + Sync + 'static {
    async fn on_message(&self, message: InboundWAMessage);
    fn on_qr(&self, _qr: &str) {}
    fn on_status_change(&self, _status: ConnectorStatus) {}
}

#[derive(Clone, Debug, Default)]
pub struct SendOptions {
    pub reply_to_id: Option<String>,
}

#[derive(Clone)]
pub struct WhatsAppOutboundMedia {
    pub bytes: Vec<u8>,
    pub filename: String,
    pub mime_type: String,
    pub caption: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct WhatsAppGroup {
    pub jid: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct MessagingTarget {
    pub id: String,
    pub name: String,
}

/// Safe errors: no provider responses, auth material, media URLs or paths.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum WhatsAppError {
    #[error("WhatsApp is not connected")]
    Disconnected,
    #[error("Could not initialize WhatsApp authentication")]
    Storage,
    #[error("Could not initialize WhatsApp")]
    Start,
    #[error("Invalid WhatsApp target or message")]
    Invalid,
    #[error("Invalid WhatsApp attachment")]
    InvalidMedia,
    #[error("WhatsApp attachment exceeds the byte limit")]
    SizeLimit,
    #[error("Unsupported image; send PNG, JPEG, GIF or WebP")]
    UnsupportedImage,
    #[error("WhatsApp operation timed out; write delivery may be unknown")]
    Timeout,
    #[error("WhatsApp operation was cancelled; write delivery may be unknown")]
    Cancelled,
    #[error("WhatsApp write failed; delivery is unknown")]
    Send,
    #[error("Could not list WhatsApp groups")]
    Groups,
    #[error("Could not download WhatsApp image")]
    Download,
}

impl WhatsAppError {
    /// Failed writes are never automatically replayed by this crate.
    pub fn delivery_unknown(self) -> bool {
        matches!(self, Self::Timeout | Self::Cancelled | Self::Send)
    }
}
