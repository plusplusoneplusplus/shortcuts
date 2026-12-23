//! First messages whose text CoC writes itself: chats that write a task file,
//! and the iterations of a Ralph run. Was `task-generation-executor.ts` and the
//! prompt half of `ralph-executor.ts` in coc's `server/executors`.

use coc_base::paths::to_forward_slashes;
use coc_native_core::executors::{as_str, get, truthy};
use coc_native_core::forge_skills::node_fs::{ensure_directory, read_dir};
use coc_native_core::forge_skills::node_path::{join, resolve};
use coc_native_core::forge_tasks::{
    apply_deep_mode_prefix, build_create_from_feature_prompt, build_create_task_prompt,
    build_create_task_prompt_with_name, build_plan_generation_system_prompt, read_feature_folder,
    SelectedContext,
};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::ralph::prompts::{build_ralph_iteration_prompt, IterationPromptInput};
use coc_native_core::ralph::session_store::session_paths;
use coc_native_core::sqlite::Database;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::process::update_turn_content;
use coc_native_core::store::process_ops::update_process_json;
use serde_json::{json, Value};

use super::{text, text_of};

/// The target folder that leaves the choice to the model.
const AUTO_FOLDER: &str = "__auto__";

// ── Task files ──────────────────────────────────────────────────────────────

/// What a chat that writes a task file is told.
pub(super) struct TaskMessage {
    pub prompt: String,
    pub system: String,
}

impl TaskMessage {
    /// Makes the folder the file goes in, too.
    pub(super) fn write(data_dir: &str, repo: &str, payload: &Value) -> Result<Self, String> {
        let task = get(get(Some(payload), "context"), "taskGeneration");
        let asked = as_str(get(Some(payload), "prompt")).unwrap_or_default();
        let name = as_str(get(task, "name"));
        let folder = text_of(get(task, "targetFolder"));
        let auto = folder.as_deref() == Some(AUTO_FOLDER);

        let root = repo_data_path(data_dir, repo, "tasks");
        let target = match folder.filter(|_| !auto) {
            Some(folder) => resolve(&root, &[&root, &folder]),
            None => root.clone(),
        };
        ensure_directory(&target)?;
        let folders = if auto { task_folders(&root) } else { Vec::new() };
        let slashed_root = to_forward_slashes(&root);
        let choice = auto.then_some((slashed_root.as_str(), folders.as_slice()));
        let path = to_forward_slashes(&target);

        let prompt = if as_str(get(task, "mode")) == Some("from-feature") {
            let feature = read_feature_folder(&target).map_err(|error| error.message)?;
            if let Some(error) = &feature.related_error {
                eprintln!("[coc-server] {target}: related.yaml left out: {error}");
            }
            let context = SelectedContext {
                description: feature.description.as_deref(),
                plan_content: feature.plan_content.as_deref(),
                spec_content: feature.spec_content.as_deref(),
                related_files: feature.related_files.as_deref(),
            };
            build_create_from_feature_prompt(&context, asked, name, &path)
        } else if let Some(name) = name.filter(|name| !js_trim(name).is_empty()) {
            build_create_task_prompt_with_name(Some(name), asked, &path, choice)
        } else if auto {
            build_create_task_prompt_with_name(None, asked, &path, choice)
        } else {
            build_create_task_prompt(asked, &path)
        };
        let deep = as_str(get(task, "depth")) == Some("deep");
        Ok(Self {
            prompt: if deep { apply_deep_mode_prefix(&prompt) } else { prompt },
            system: build_plan_generation_system_prompt(&path, choice),
        })
    }

    /// Shows the written message in the chat in place of the user's.
    pub(super) fn show(&self, database: &Database, chat_id: &str) {
        let units: Vec<u16> = self.prompt.encode_utf16().collect();
        let preview = match units.len() {
            0..=80 => self.prompt.clone(),
            _ => format!("{}...", String::from_utf16_lossy(&units[..77])),
        };
        let change = json!({ "fullPrompt": self.prompt, "promptPreview": preview }).to_string();
        let keys = ["fullPrompt".to_owned(), "promptPreview".to_owned()];
        let shown = update_process_json(database, chat_id, &change, &keys)
            .and_then(|_| update_turn_content(database, chat_id, 0, &self.prompt));
        if let Err(error) = shown {
            // The model gets it either way.
            eprintln!("[coc-server] showing the task message of chat {chat_id} failed: {error}");
        }
    }
}

/// The folders the model can pick from, two levels deep.
fn task_folders(root: &str) -> Vec<String> {
    let folders_in = |folder: &str| {
        let entries = read_dir(folder).unwrap_or_default().into_iter();
        let folders = entries.filter(|entry| entry.is_dir && !entry.name.starts_with('.'));
        folders.map(|entry| entry.name).collect::<Vec<_>>()
    };
    let mut folders = folders_in(root);
    folders.retain(|name| name != "archive");
    let nested = folders.iter().flat_map(|folder| {
        let inner = folders_in(&join(&[root, folder])).into_iter();
        inner.map(move |name| format!("{folder}/{name}"))
    });
    let nested: Vec<String> = nested.collect();
    folders.extend(nested);
    folders
}

// ── Ralph ───────────────────────────────────────────────────────────────────

/// Whether this is the read-only check at the end of a Ralph run.
pub(super) fn is_final_check(ralph: Option<&Value>) -> bool {
    truthy(get(ralph, "finalCheck"))
}

/// The message of a Ralph iteration. The final check and the task that opens
/// the pull request come with their own: `None`.
pub(super) fn ralph_iteration(
    data_dir: &str,
    repo: Option<&str>,
    ralph: Option<&Value>,
) -> Result<Option<String>, String> {
    if is_final_check(ralph) || truthy(get(ralph, "submit")) {
        return Ok(None);
    }
    let session = text_of(get(ralph, "sessionId"));
    let paths = repo.zip(session).map(|(repo, session)| session_paths(data_dir, repo, &session));
    let input = json!({
        "originalGoal": get(ralph, "originalGoal"),
        "currentIteration": get(ralph, "currentIteration"),
        "maxIterations": get(ralph, "maxIterations"),
        "humanInput": get(ralph, "humanInput"),
    });
    let input: IterationPromptInput = serde_json::from_value(input).map_err(text)?;
    Ok(Some(build_ralph_iteration_prompt(&IterationPromptInput {
        progress_path: paths.as_ref().map(|paths| paths.progress_path.clone()),
        context_path: paths.map(|paths| paths.context_path),
        ..input
    })))
}
