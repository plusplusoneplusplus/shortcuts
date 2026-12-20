use coc_native_core::forge_tasks::{self, DiscoveryScope, SelectedContext};
use napi_derive::napi;

/// `[baseName, docType | null]`.
#[napi]
pub fn forge_tasks_parse_file_name(file_name: String) -> Vec<Option<String>> {
    let (base, doc_type) = forge_tasks::parse_file_name(&file_name);
    vec![Some(base), doc_type]
}

#[napi]
pub fn forge_tasks_sanitize_file_name(name: String) -> String {
    forge_tasks::sanitize_file_name(&name)
}

#[napi]
pub fn forge_tasks_build_create_prompt(description: String, target_path: String) -> String {
    forge_tasks::build_create_task_prompt(&description, &target_path)
}

#[napi]
pub fn forge_tasks_build_create_prompt_with_name(
    name: Option<String>,
    description: String,
    target_path: String,
    auto_tasks_root: Option<String>,
    auto_existing_folders: Option<Vec<String>>,
) -> String {
    let existing = auto_existing_folders.unwrap_or_default();
    let auto = auto_tasks_root.as_deref().map(|root| (root, existing.as_slice()));
    forge_tasks::build_create_task_prompt_with_name(
        name.as_deref(),
        &description,
        &target_path,
        auto,
    )
}

#[napi]
pub fn forge_tasks_build_from_feature_prompt(
    description: Option<String>,
    plan_content: Option<String>,
    spec_content: Option<String>,
    related_files: Option<Vec<String>>,
    focus: String,
    name: Option<String>,
    target_path: String,
) -> String {
    let context = SelectedContext {
        description: description.as_deref(),
        plan_content: plan_content.as_deref(),
        spec_content: spec_content.as_deref(),
        related_files: related_files.as_deref(),
    };
    forge_tasks::build_create_from_feature_prompt(&context, &focus, name.as_deref(), &target_path)
}

#[napi]
pub fn forge_tasks_apply_deep_prefix(prompt: String) -> String {
    forge_tasks::apply_deep_mode_prefix(&prompt)
}

#[napi]
pub fn forge_tasks_build_auto_folder_block(
    tasks_root: String,
    existing_folders: Vec<String>,
) -> String {
    forge_tasks::build_auto_folder_location_block(&tasks_root, &existing_folders)
}

#[napi]
pub fn forge_tasks_build_system_prompt(
    target_path: String,
    auto_tasks_root: Option<String>,
    existing_folders: Option<Vec<String>>,
) -> String {
    let existing = existing_folders.unwrap_or_default();
    let auto = auto_tasks_root.as_deref().map(|root| (root, existing.as_slice()));
    forge_tasks::build_plan_generation_system_prompt(&target_path, auto)
}

#[napi]
pub fn forge_tasks_clean_ai_response(response: String) -> String {
    forge_tasks::clean_ai_response(&response)
}

#[napi]
pub fn forge_tasks_created_file_candidates(response: String, target_folder: String) -> Vec<String> {
    forge_tasks::created_file_candidates(&response, &target_folder)
}

/// JSON array text of the usable discovery items.
#[napi]
pub fn forge_tasks_parse_discovery_response(response: String) -> String {
    forge_tasks::parse_discovery_response(&response)
}

/// `flags` is `[includeSourceFiles, includeDocs, includeConfigFiles, includeGitHistory]`.
#[napi]
pub fn forge_tasks_build_discovery_prompt(
    feature_description: String,
    keywords: Vec<String>,
    flags: Vec<bool>,
    max_commits: String,
    workspace_root: String,
) -> String {
    let flag = |i: usize| flags.get(i).copied().unwrap_or(false);
    let scope = DiscoveryScope {
        include_source_files: flag(0),
        include_docs: flag(1),
        include_config_files: flag(2),
        include_git_history: flag(3),
        max_commits,
    };
    forge_tasks::build_discovery_prompt(&feature_description, &keywords, &scope, &workspace_root)
}
