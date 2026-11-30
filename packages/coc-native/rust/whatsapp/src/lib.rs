//! Standalone WhatsApp connector. Authentication uses a private SQLite store;
//! Baileys JSON auth directories are not imported. No Node or CoC runtime required.

mod connector;
mod media;
mod messaging;
mod types;

pub use connector::WhatsAppConnector;
pub use media::{validate_whatsapp_media, InboundImage, WHATSAPP_MEDIA_MAX_BYTES};
pub use types::*;
pub use whatsapp_rust::async_trait;
