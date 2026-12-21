use coc_native_core::forge_tasks::{self, FeatureFolderFiles, ScannedTaskFolder, SelectedContext};
use napi::bindgen_prelude::AsyncTask;
use napi::{Error, Status};
use napi_derive::napi;

use crate::task::Blocking;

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

/// The active task tree under `tasks_folder` (`getFullTaskHierarchy`).
#[napi(ts_return_type = "Promise<ScannedTaskFolder>")]
pub fn forge_tasks_scan_hierarchy(tasks_folder: String) -> AsyncTask<Blocking<ScannedTaskFolder>> {
    AsyncTask::new(Blocking::new(move || Ok(forge_tasks::scan_task_hierarchy(&tasks_folder))))
}

/// The `archive` folder node for `archive_dir` (coc's `buildArchiveFolderNode`).
#[napi(ts_return_type = "Promise<ScannedTaskFolder>")]
pub fn forge_tasks_scan_archive_folder(
    archive_dir: String,
) -> AsyncTask<Blocking<ScannedTaskFolder>> {
    AsyncTask::new(Blocking::new(move || Ok(forge_tasks::scan_archive_folder(&archive_dir))))
}

/// The feature folder files for a from-feature prompt. Rejects when a plan or
/// spec exists but does not read: the Node error code, a newline, the message.
#[napi(ts_return_type = "Promise<FeatureFolderFiles>")]
pub fn forge_tasks_read_feature_folder(folder: String) -> AsyncTask<Blocking<FeatureFolderFiles>> {
    AsyncTask::new(Blocking::new(move || {
        forge_tasks::read_feature_folder(&folder).map_err(|error| {
            Error::new(Status::GenericFailure, format!("{}\n{}", error.code, error.message))
        })
    }))
}
