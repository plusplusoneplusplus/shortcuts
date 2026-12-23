//! ExtensionService's built-in prompts (`prompt:<id>`), which are read-only.
//! Node maps them the same way in coc's `server/rpc/prompt-extensions.ts`.

use coc_api::v1::{Extension, ExtensionKind, ListExtensionsResponse, Prompt};
use coc_native_core::executors::prompt_catalog::{built_in_prompts, BuiltInPrompt};

use super::git_service::invalid;
use super::Answer;

fn extension(prompt: BuiltInPrompt) -> Extension {
    Extension {
        id: format!("prompt:{}", prompt.id),
        kind: ExtensionKind::Prompt as i32,
        name: prompt.title.to_owned(),
        description: prompt.description.to_owned(),
        installed: true,
        supported: true,
        enabled: true,
        prompt: Some(Prompt {
            group: prompt.group.to_owned(),
            source: prompt.source.to_owned(),
            text: prompt.text.into_owned(),
        }),
        ..Default::default()
    }
}

pub fn list() -> ListExtensionsResponse {
    let extensions = built_in_prompts().into_iter().map(extension).collect();
    ListExtensionsResponse { extensions, ..Default::default() }
}

pub fn get(id: &str) -> Option<Extension> {
    built_in_prompts().into_iter().find(|prompt| prompt.id == id).map(extension)
}

/// Refuses to update or delete the extension `id` when it is a prompt.
pub fn refuse_change(id: &str) -> Result<(), Answer> {
    match id.strip_prefix("prompt:") {
        Some(key) if !key.is_empty() => Err(invalid("built-in prompts are read-only")),
        _ => Ok(()),
    }
}
