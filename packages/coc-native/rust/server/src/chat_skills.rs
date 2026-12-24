//! The skills a chat's agent gets (`COC_STORE_OWNER_CHAT_SKILLS=server`):
//! which folders they are read from, and which names are off. [`for_chat`] is
//! for whatever prepares a turn here; Node, while it prepares turns, asks for
//! the same over the internal channel (`chat_skills/pick`, coc's
//! `server/executors/chat-skills.ts`).
//!
//! The rules are ExtensionService's, in `services::skills`.

use std::sync::{Arc, OnceLock};

use coc_base::store_owner::StoreId;
use serde::{Deserialize, Serialize};

use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::Upstream;
use crate::services::Answer;

pub use crate::services::skills::for_chat;

/// The chat whose skills are picked. Each may be empty: a chat in no repo, one
/// without a folder, one that has no id yet.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    /// Its repo, project or sandbox workspace.
    pub repo_id: String,
    /// Where its agent runs.
    pub folder: String,
    pub chat_id: String,
}

/// What a provider is told.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Picked {
    /// The folders to read skills from, first to win a name first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skill_directories: Vec<String>,
    /// The names that are off.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub disabled_skills: Vec<String>,
}

/// Answers Node's calls.
#[derive(Clone, Default)]
pub struct ChatSkills(Arc<OnceLock<Upstream>>);

impl ChatSkills {
    pub fn connect(&self, node: &Upstream) {
        let _ = self.0.set(node.clone());
    }

    pub fn register(&self, registry: &mut Registry) {
        let skills = self.clone();
        registry.register(StoreId::ChatSkills.as_str(), "pick", move |body| {
            let skills = skills.clone();
            async move {
                let place: Place = serde_json::from_value(body).map_err(|error| {
                    ChannelError::new(ErrorCode::InvalidArgument, error.to_string())
                })?;
                let node = skills.0.get().ok_or_else(|| {
                    ChannelError::new(ErrorCode::Unavailable, "the CoC server is still starting")
                })?;
                let picked = for_chat(node, place).await.map_err(|answer| {
                    let message = match answer {
                        Answer::Error(error) => error.message,
                        _ => "no answer".to_owned(),
                    };
                    ChannelError::new(ErrorCode::Internal, message)
                })?;
                serde_json::to_value(picked)
                    .map_err(|error| ChannelError::new(ErrorCode::Internal, error.to_string()))
            }
        });
    }
}
