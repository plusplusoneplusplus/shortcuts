//! N-API binding for the preference files and rules (`core::preferences`).
//!
//! Values cross as JSON text: the wrapper sends `JSON.stringify` of what the
//! caller passed and `JSON.parse`s what comes back, so `undefined` slots and
//! V8's key order behave as they did in TypeScript. File paths are built by
//! the wrapper.

use coc_base::store_owner::StoreId;
use coc_native_core::preferences::{self, ToolPolicy, Val};
use napi::{Error, Result};
use napi_derive::napi;

/// The LLM tool registry lists and notes-root limit validation filters with.
#[napi(object)]
pub struct PreferencesToolPolicy {
    pub removed_llm_tools: Vec<String>,
    pub non_gateable_llm_tools: Vec<String>,
    pub default_approval_required_llm_tools: Vec<String>,
    pub max_additional_notes_roots: u32,
}

/// A merge result: the merged preferences and the validated patch, as JSON.
#[napi(object)]
pub struct PreferencesPatchJson {
    pub preferences_json: String,
    pub patch_json: String,
}

fn policy(p: &PreferencesToolPolicy) -> ToolPolicy {
    ToolPolicy {
        removed_llm_tools: p.removed_llm_tools.clone(),
        non_gateable_llm_tools: p.non_gateable_llm_tools.clone(),
        default_approval_required_llm_tools: p.default_approval_required_llm_tools.clone(),
        max_additional_notes_roots: p.max_additional_notes_roots as usize,
    }
}

/// JSON text from the wrapper; `undefined` arrives as `null`.
fn parse(text: &str) -> Result<Val> {
    Val::parse(text).ok_or_else(|| Error::from_reason("preferences: invalid JSON from the wrapper"))
}

fn text(v: &Val) -> String {
    v.stringify().unwrap_or_else(|| "null".to_owned())
}

#[napi]
pub fn validate_per_repo_preferences_json(
    raw_json: String,
    policy_in: PreferencesToolPolicy,
) -> Result<String> {
    Ok(text(&preferences::validate_per_repo_preferences(&parse(&raw_json)?, &policy(&policy_in))))
}

#[napi]
pub fn validate_global_preferences_json(raw_json: String) -> Result<String> {
    Ok(text(&preferences::validate_global_preferences(&parse(&raw_json)?)))
}

#[napi]
pub fn normalize_global_preferences_for_read_json(global_json: String) -> Result<String> {
    Ok(text(&preferences::normalize_global_preferences_for_read(&parse(&global_json)?)))
}

fn patch_json(result: preferences::PatchResult) -> PreferencesPatchJson {
    PreferencesPatchJson {
        preferences_json: text(&result.preferences),
        patch_json: text(&result.patch),
    }
}

#[napi]
pub fn apply_repo_preferences_patch_json(
    existing_json: String,
    raw_patch_json: String,
    policy_in: PreferencesToolPolicy,
) -> Result<PreferencesPatchJson> {
    let existing = parse(&existing_json)?;
    let patch = parse(&raw_patch_json)?;
    Ok(patch_json(preferences::apply_repo_preferences_patch(
        Some(&existing),
        &patch,
        &policy(&policy_in),
    )))
}

#[napi]
pub fn apply_global_preferences_patch_json(
    existing_json: String,
    raw_patch_json: String,
) -> Result<PreferencesPatchJson> {
    let existing = parse(&existing_json)?;
    let patch = parse(&raw_patch_json)?;
    Ok(patch_json(preferences::apply_global_preferences_patch(Some(&existing), &patch)))
}

/// `{ global? }` from the global preferences file, `{}` when missing or bad.
#[napi]
pub fn read_preferences_file(file_path: String) -> String {
    text(&preferences::read_preferences(&file_path))
}

/// The file's global preferences, normalized for read.
#[napi]
pub fn read_global_preferences_file(file_path: String) -> String {
    text(&preferences::read_global_preferences(&file_path))
}

/// Writes the data as given, pretty-printed, through a temp file.
#[napi]
pub fn write_preferences_file(file_path: String, data_json: String) -> Result<()> {
    crate::store_owner::node_may_open(StoreId::Settings)?;
    preferences::write_preferences(&file_path, &parse(&data_json)?).map_err(Error::from_reason)
}

/// A repo's validated preferences, `{}` when missing or bad.
#[napi]
pub fn read_repo_preferences_file(file_path: String, policy_in: PreferencesToolPolicy) -> String {
    text(&preferences::read_repo_preferences(&file_path, &policy(&policy_in)))
}

/// Validates and writes a repo's preferences; returns what was written.
#[napi]
pub fn write_repo_preferences_file(
    file_path: String,
    data_json: String,
    policy_in: PreferencesToolPolicy,
) -> Result<String> {
    crate::store_owner::node_may_open(StoreId::Settings)?;
    preferences::write_repo_preferences(&file_path, &parse(&data_json)?, &policy(&policy_in))
        .map(|v| text(&v))
        .map_err(Error::from_reason)
}

/// The per-mode default model, else the repo-wide one, from the repo's file.
#[napi]
pub fn resolve_repo_default_model(
    file_path: String,
    mode: Option<String>,
    policy_in: PreferencesToolPolicy,
) -> Option<String> {
    let prefs = preferences::read_repo_preferences(&file_path, &policy(&policy_in));
    preferences::resolve_default_model(&prefs, mode.as_deref())
}

/// Replace a settings file if it still holds `expected` (`null`: it does not
/// exist); answers whether it did.
#[napi]
pub fn swap_settings_file(
    file_path: String,
    expected: Option<String>,
    content: String,
) -> Result<bool> {
    crate::store_owner::node_may_open(StoreId::Settings)?;
    coc_native_core::settings_files::swap(&file_path, expected.as_deref(), &content)
        .map_err(Error::from_reason)
}
