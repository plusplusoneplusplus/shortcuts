//! `ListCommands` of `chat_service`: what a composer offers after a slash,
//! CoC's own commands and then the skills that are on. Node's are in
//! coc-api's `commands.ts`; the skills are ExtensionService's.

use std::sync::Arc;

use coc_api::v1::{Command, CommandKind, ListCommandsRequest, ListCommandsResponse};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_files::locale_compare;
use coc_native_core::store::process_ops::get_process_head_json;

use super::chat_reads::{blocking, ChatReads};
use super::extension_service::not_found;
use super::{failed, skills, Answer};
use crate::chat_messages::values::text;
use crate::chat_messages::Read;
use crate::chats::Entry;

fn own_commands() -> [Command; 2] {
    let own = |name: &str, description: &str, args_hint: &str, kind: CommandKind| Command {
        name: name.to_owned(),
        description: description.to_owned(),
        args_hint: args_hint.to_owned(),
        kind: kind as i32,
        builtin: true,
    };
    [
        own(
            "compact",
            "Compact the conversation to free context",
            "[instructions]",
            CommandKind::Compact,
        ),
        own("model", "Switch AI model", "", CommandKind::Model),
    ]
}

impl ChatReads {
    /// What `pick` takes from a stored chat's head.
    async fn read_head<T: Send + 'static>(
        &self,
        id: String,
        pick: impl FnOnce(&Js) -> Read<T> + Send + 'static,
    ) -> Read<T> {
        let store = self.store()?;
        blocking(move || {
            let head = get_process_head_json(&store.database, &id, true)
                .map_err(|error| failed("reading the chat", error))?;
            let head = head.as_deref().and_then(Js::parse);
            // One still in the queue has no commands of its own in Node either.
            let head = head.ok_or_else(|| not_found(format!("chat {id} not found")))?;
            pick(&head)
        })
        .await
    }

    /// The repo the chat is in; empty in a project and in no workspace.
    async fn repo_of(&self, id: String) -> Read<String> {
        self.read_head(id, |head| Ok(Entry::whole(head)?.repo_id().to_owned())).await
    }

    /// The repo or project the chat is in; empty in no workspace.
    pub(super) async fn workspace_of(&self, id: String) -> Read<String> {
        self.read_head(id, |head| Ok(text(&head.prop("metadata"), "workspaceId").to_owned())).await
    }

    pub async fn commands(
        self: Arc<Self>,
        req: ListCommandsRequest,
    ) -> Result<ListCommandsResponse, Answer> {
        let repo = match &*req.chat_id {
            "" => req.repo_id,
            _ => self.repo_of(req.chat_id).await?,
        };
        let mut skills = skills::installed(&self.node, &repo).await?;
        let mut commands = Vec::from(own_commands());
        // A skill can't take the name of a command.
        skills.retain(|skill| skill.enabled && commands.iter().all(|own| own.name != skill.name));
        skills.sort_by(|a, b| locale_compare(&a.name, &b.name));
        commands.extend(skills.into_iter().map(|skill| Command {
            name: skill.name,
            description: skill.description,
            kind: CommandKind::Skill as i32,
            ..Default::default()
        }));
        Ok(ListCommandsResponse { commands })
    }
}
