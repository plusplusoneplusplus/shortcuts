//! What a chat turn gets from where it runs: its repo, project or sandbox. The
//! MCP servers, the folders it may use, what it is told about its project, its
//! saved environment and the default model. For [`crate::turn_settings`].

use coc_native_core::preferences::{read_repo_preferences, resolve_default_model, ToolPolicy};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::repo_groups::{chat_context, extensions, Registry};
use coc_native_core::saved_environments;
use coc_native_core::sqlite::Database;
use coc_native_core::storage_snapshot::layout::repo_data_path;

use super::mcp_servers;
use super::project_service::{with_database, Known};
use super::sandbox_reads::sandbox_record;
use super::{failed, Answer};
use crate::chat_database::ChatDatabase;

const SANDBOX_PREFIX: &str = "sandbox-";

/// The chat's place, as Node prepared it.
#[derive(Clone, Debug, Default)]
pub struct Asked {
    pub repo_id: String,
    /// Where its agent runs.
    pub folder: String,
    pub home: String,
    /// The repos (`name`, `error`) of its project that could not be cloned.
    pub clone_failures: Js,
    /// Which of the repo's default models a turn without one gets.
    pub model_slot: &'static str,
}

#[derive(Debug, Default)]
pub struct Found {
    /// `Undef` leaves the choice to the provider.
    pub mcp_servers: Js,
    /// `{promptBlock, additionalDirectories, readOnlyDirectories}`, or `Undef`.
    pub project: Js,
    /// The variables of its saved environment.
    pub environment: Option<Js>,
    pub default_model: Option<String>,
    /// What the first message of a note chat gets instead.
    pub note_model: Option<String>,
}

pub async fn find(chats: &ChatDatabase, asked: Asked) -> Result<Found, Answer> {
    with_database(chats, move |database, data_dir| {
        read(database, &Known::read(database, data_dir)?, &asked)
    })
    .await
}

fn read(database: &Database, known: &Known, asked: &Asked) -> Result<Found, Answer> {
    let id = asked.repo_id.as_str();
    if id.is_empty() {
        return Ok(Found::default());
    }
    let data_dir = known.data_dir();
    let sandbox = match id.strip_prefix(SANDBOX_PREFIX) {
        Some(sandbox) => sandbox_record(database, sandbox)
            .map_err(|error| failed("reading the sandbox", error))?,
        None => Js::Undef,
    };
    // The project a sandbox was made for, when that is one of this server's.
    let owner = match sandbox.prop("local").truthy() {
        true => sandbox.prop("origin").prop("project"),
        false => Js::Undef,
    };
    let owner = if is_group_id(id) { Js::str(id) } else { owner };
    let owner = owner.truthy().then(|| owner.js_string());

    let mut mcp_servers = mcp_servers::of_chat(known, id, &asked.folder, &asked.home);
    if sandbox.truthy() {
        let project = match &owner {
            Some(project) => mcp_servers::of_project(known, project, &asked.home),
            None => Some(extensions::read_saved(&data_dir, id)).filter(Js::truthy),
        };
        if let Some(project) = project {
            mcp_servers = extensions::merge_servers(&mcp_servers, &project);
        }
    }

    let registry = Registry::from_js(&known.workspaces);
    let project = if sandbox.truthy() {
        Ok(chat_context::sandbox(&data_dir, &sandbox))
    } else if is_group_id(id) {
        let host = coc_base::logging::hostname();
        chat_context::project(&data_dir, &registry, id, &host, &asked.clone_failures)
    } else {
        chat_context::member_repo(&data_dir, &registry, id)
    };
    let project = project.map_err(|error| {
        failed("reading the chat's project", error.to_js().prop("message").js_string())
    })?;

    let environment = sandbox.prop("environmentId");
    let environment = match environment.truthy() {
        true => Some(environment),
        false => owner.and_then(|id| known.group(&id)).map(|file| file.prop("environmentId")),
    };
    let preferences = repo_data_path(&data_dir, id, "preferences.json");
    let preferences = read_repo_preferences(&preferences, &ToolPolicy::current());
    let last_note_model = preferences.get("lastModels").and_then(|models| models.get("note"));
    let note_model = resolve_default_model(&preferences, Some("note"))
        .or_else(|| last_note_model?.as_str().map(str::to_owned));
    Ok(Found {
        mcp_servers,
        project,
        environment: environment
            .filter(Js::truthy)
            .and_then(|id| environment_of(&data_dir, &id.js_string())),
        default_model: resolve_default_model(&preferences, Some(asked.model_slot)),
        note_model,
    })
}

/// The environment's variables. A turn runs without those of an environment that
/// was deleted or can't be read, as it does in Node.
fn environment_of(data_dir: &str, id: &str) -> Option<Js> {
    let env = saved_environments::process_env(data_dir, id).unwrap_or_else(|error| {
        eprintln!("[coc-server] could not read environment {id}: {}", error.message);
        None
    });
    if env.is_none() {
        eprintln!("[coc-server] the chat runs without the variables of environment {id}");
    }
    env.filter(|env| !env.js_entries().is_empty())
}
