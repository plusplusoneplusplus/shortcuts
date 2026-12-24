//! The chat that each Teams channel is bound to: the Rust side of coc's
//! `server/messaging/teams-channel-binding.ts`. What the channel says goes to
//! that chat, so it has to be one that can only read.

use std::path::Path;
use std::sync::Arc;

use coc_native_core::executors::normalize_chat_mode;
use coc_native_core::forge_skills::node_path::is_absolute;
use coc_native_core::messaging::teams_state::{
    bind_channel, channel_binding, ChannelBinding, ChannelBindingError, ChannelIdentity,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use serde_json::json;
use tokio::sync::{Mutex, MutexGuard};

use crate::chat_messages::values::text;
use crate::whatsapp_answers::Chats;

const FILE: &str = "teams-channel-bindings.json";

/// Why a channel has no chat to use.
#[derive(Debug, PartialEq)]
pub enum BindingFailure {
    /// What is saved can't be relied on, or its chat can't be used.
    Unavailable,
    /// Something could not be read or saved.
    Failed(String),
}

impl BindingFailure {
    pub fn message(self) -> String {
        match self {
            Self::Unavailable => {
                "Teams channel binding is unavailable. Configure an available workspace and chat."
                    .into()
            }
            Self::Failed(error) => error,
        }
    }
}

impl From<ChannelBindingError> for BindingFailure {
    fn from(error: ChannelBindingError) -> Self {
        match error {
            ChannelBindingError::Unavailable => Self::Unavailable,
            ChannelBindingError::File(error) => Self::Failed(error),
        }
    }
}

impl From<String> for BindingFailure {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

pub struct ChannelBindings {
    file: String,
    chats: Arc<dyn Chats>,
    turn: Mutex<()>,
}

impl ChannelBindings {
    pub fn new(data_dir: &str, chats: Arc<dyn Chats>) -> Self {
        let file = Path::new(data_dir).join(FILE).to_string_lossy().into_owned();
        Self { file, chats, turn: Mutex::default() }
    }

    /// Held while a message goes to its chat, and while a binding changes.
    pub async fn exclusive(&self) -> MutexGuard<'_, ()> {
        self.turn.lock().await
    }

    /// What is saved for the channel, even if its chat can't be used.
    pub fn lookup(
        &self,
        identity: &ChannelIdentity,
    ) -> Result<Option<ChannelBinding>, BindingFailure> {
        Ok(channel_binding(&self.file, identity)?)
    }

    /// The channel's binding, with its chat.
    pub async fn resolve(
        &self,
        identity: &ChannelIdentity,
    ) -> Result<Option<(ChannelBinding, Js)>, BindingFailure> {
        let Some(binding) = self.lookup(identity)? else { return Ok(None) };
        let chat = self.usable(&binding).await?;
        Ok(Some((binding, chat)))
    }

    /// Binds the channel to a chat, in place of any it had, if `is_current`
    /// still says so once the chat is checked.
    pub async fn bind(
        &self,
        binding: &ChannelBinding,
        is_current: impl Fn() -> bool,
    ) -> Result<(), BindingFailure> {
        self.usable(binding).await?;
        if !is_current() {
            return Err(BindingFailure::Unavailable);
        }
        Ok(bind_channel(&self.file, binding)?)
    }

    /// The chat of a binding: it asks before it changes anything, has not
    /// failed, and is in a repo whose folder is there.
    async fn usable(&self, binding: &ChannelBinding) -> Result<Js, BindingFailure> {
        let ChannelBinding { workspace_id, process_id, .. } = binding;
        let workspaces = self.chats.workspaces().await?;
        let workspace = workspaces.iter().find(|of| text(of, "id") == workspace_id);
        let root = workspace
            .filter(|of| !of.prop("virtual").truthy() || is_group_id(workspace_id))
            .map(|of| text(of, "rootPath"))
            .filter(|root| is_absolute(root))
            .ok_or(BindingFailure::Unavailable)?;
        let is_folder = tokio::fs::metadata(root).await.is_ok_and(|root| root.is_dir());
        if !is_folder {
            return Err(BindingFailure::Unavailable);
        }
        let is_usable = |chat: &Js| {
            let metadata = chat.prop("metadata");
            text(chat, "id") == process_id
                && text(chat, "type") == "chat"
                && text(&metadata, "workspaceId") == workspace_id
                && normalize_chat_mode(Some(&json!(text(&metadata, "mode")))) == Some("ask")
                && !matches!(text(chat, "status"), "failed" | "cancelled")
        };
        let chat = self.chats.chat(process_id).await?;
        chat.filter(is_usable).ok_or(BindingFailure::Unavailable)
    }
}
