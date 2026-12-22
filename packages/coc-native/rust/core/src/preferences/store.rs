//! The preference files (`repository.ts`). Callers pass the file path:
//! `path.join(dataDir, 'preferences.json')` and
//! `getRepoDataPath(dataDir, workspaceId, 'preferences.json')` stay in
//! TypeScript so the paths are built exactly as before.

use std::fs;

use super::schema::{
    normalize_global_preferences_for_read, validate_global_preferences,
    validate_per_repo_preferences,
};
use super::value::Val;
use super::ToolPolicy;
use crate::forge_skills::node_fs::{exists, node_error, read_text};
use crate::forge_skills::node_path::dirname;

/// The file parsed; `None` when it is missing, unreadable, not JSON, or not
/// an object or array (the old code's `missing` and `invalid` reads).
fn read_object(file_path: &str) -> Option<Val> {
    if !exists(file_path) {
        return None;
    }
    let text = read_text(file_path).ok()?;
    Val::parse(&text).filter(|v| matches!(v, Val::Obj(_) | Val::Arr(_)))
}

/// `readPreferences`: `{ global? }`, `{}` when missing or invalid.
pub fn read_preferences(file_path: &str) -> Val {
    let mut result = Val::empty_obj();
    if let Some(global) = read_object(file_path).as_ref().and_then(|v| v.get("global")) {
        if matches!(global, Val::Obj(_) | Val::Arr(_)) {
            let validated = validate_global_preferences(global);
            if validated.key_count() > 0 {
                result.set("global", validated);
            }
        }
    }
    result
}

/// `readGlobalPreferences`.
pub fn read_global_preferences(file_path: &str) -> Val {
    let file = read_preferences(file_path);
    normalize_global_preferences_for_read(file.get("global").unwrap_or(&Val::empty_obj()))
}

/// `mkdir -p` the parent, write `<file>.tmp`, rename it over the file.
fn write_atomic(file_path: &str, text: &str) -> Result<(), String> {
    let dir = dirname(file_path);
    fs::create_dir_all(&dir).map_err(|e| node_error(&e, "mkdir", Some(&dir), None))?;
    let tmp = format!("{file_path}.tmp");
    fs::write(&tmp, text.as_bytes()).map_err(|e| node_error(&e, "open", Some(&tmp), None))?;
    fs::rename(&tmp, file_path).map_err(|e| node_error(&e, "rename", Some(&tmp), Some(file_path)))
}

/// `writePreferences`: the data as given, pretty-printed.
pub fn write_preferences(file_path: &str, data: &Val) -> Result<(), String> {
    write_atomic(file_path, &data.pretty().unwrap_or_default())
}

/// `readRepoPreferences`: validated, `{}` when missing or invalid.
pub fn read_repo_preferences(file_path: &str, policy: &ToolPolicy) -> Val {
    match read_object(file_path) {
        Some(parsed) => validate_per_repo_preferences(&parsed, policy),
        None => Val::empty_obj(),
    }
}

/// `writeRepoPreferences`: validates, writes, and returns what was written.
pub fn write_repo_preferences(
    file_path: &str,
    data: &Val,
    policy: &ToolPolicy,
) -> Result<Val, String> {
    let preferences = validate_per_repo_preferences(data, policy);
    write_atomic(file_path, &preferences.pretty().unwrap_or_default())?;
    Ok(preferences)
}

/// `resolveDefaultModel`: the per-mode default, else the repo-wide one.
pub fn resolve_default_model(prefs: &Val, mode: Option<&str>) -> Option<String> {
    if let Some(mode) = mode.filter(|m| !m.is_empty()) {
        if let Some(model) = prefs.get("defaultModels").and_then(|m| m.get(mode)) {
            if model.truthy() {
                return model.as_str().map(str::to_owned);
            }
        }
    }
    prefs.get("defaultModel").filter(|m| m.truthy()).and_then(Val::as_str).map(str::to_owned)
}
