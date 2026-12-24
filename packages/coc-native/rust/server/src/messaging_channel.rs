//! What the shared parts of messaging need of a network's bridge. A bridge
//! writes to one chat, the one its settings name.

use async_trait::async_trait;

/// Why a message was not sent, or may not have been.
#[derive(Clone, Debug, PartialEq)]
pub enum SendFailure {
    /// Nothing left this server: it may be sent again later.
    NotConnected,
    /// It may have arrived, so it is never sent again.
    Failed(String),
}

#[async_trait]
pub trait MessagingChannel: Send + Sync {
    /// Whether the bridge is switched on, connected or not.
    fn enabled(&self) -> bool;

    /// Whether messages can be sent to the chat now.
    fn connected(&self) -> bool;

    /// The id of the chat the bridge writes to.
    fn chat_key(&self) -> Option<String>;

    /// Sends to that chat, as a reply to a message of it if one is named, and
    /// answers the id of what was sent.
    async fn send(&self, text: &str, reply_to: Option<&str>) -> Result<String, SendFailure>;

    /// Shows on a message of that chat that it was received.
    async fn react(&self, message_id: &str) -> Result<(), SendFailure>;
}
