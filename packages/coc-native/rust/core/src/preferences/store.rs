//! The preference files (`repository.ts`). Callers pass the file path:
//! `path.join(dataDir, 'preferences.json')` and
//! `getRepoDataPath(dataDir, workspaceId, 'preferences.json')` stay in
//! TypeScript so the paths are built exactly as before.

use super::schema::{
    normalize_global_preferences_for_read, validate_global_preferences,
    validate_per_repo_preferences,
};
use super::value::Val;
use super::ToolPolicy;
use crate::forge_skills::node_fs::{exists, read_text};
use crate::settings_files::{self, write_atomic};

/// The file parsed; `None` when it is missing, unreadable, not JSON, or not
/// an object or array (the old code's `missing` and `invalid` reads).
fn read_object(file_path: &str) -> Option<Val> {
    if !exists(file_path) {
        return None;
    }
    parse_object(&read_text(file_path).ok()?)
}

fn parse_object(text: &str) -> Option<Val> {
    Val::parse(text).filter(|v| matches!(v, Val::Obj(_) | Val::Arr(_)))
}

/// `readPreferences`: `{ global? }`, `{}` when missing or invalid.
pub fn read_preferences(file_path: &str) -> Val {
    validated_file(read_object(file_path).as_ref())
}

fn validated_file(parsed: Option<&Val>) -> Val {
    let mut result = Val::empty_obj();
    if let Some(global) = parsed.and_then(|v| v.get("global")) {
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

/// `writePreferences`: the data as given, pretty-printed.
pub fn write_preferences(file_path: &str, data: &Val) -> Result<(), String> {
    write_atomic(file_path, &data.pretty().unwrap_or_default())
}

/// `updatePreferences`, for the process that owns the settings files: `edit`
/// changes what the global file holds, `global` validated and every other key
/// as it is. A missing or invalid file counts as empty.
pub fn update_preferences(file_path: &str, edit: impl FnOnce(&mut Val)) -> Result<(), String> {
    settings_files::change(file_path, |text| {
        let file = text.and_then(Val::parse).filter(Val::is_obj).unwrap_or_else(Val::empty_obj);
        let mut next = validated_file(Some(&file));
        if let Val::Obj(entries) = file {
            for (key, value) in entries.into_iter().filter(|(key, _)| key != "global") {
                next.set(&key, value);
            }
        }
        edit(&mut next);
        next.pretty().unwrap_or_default()
    })
}

/// `updatePreferences`, for the process that owns the settings files: the file
/// holds what `edit` makes of the global preferences.
pub fn update_global_preferences(
    file_path: &str,
    edit: impl FnOnce(&Val) -> Val,
) -> Result<(), String> {
    settings_files::change(file_path, |text| {
        let mut file = validated_file(text.and_then(parse_object).as_ref());
        let global = edit(file.get("global").unwrap_or(&Val::empty_obj()));
        file.set("global", global);
        file.pretty().unwrap_or_default()
    })
}

/// `readRepoPreferences`: validated, `{}` when missing or invalid.
pub fn read_repo_preferences(file_path: &str, policy: &ToolPolicy) -> Val {
    validated(read_object(file_path), policy)
}

fn validated(parsed: Option<Val>, policy: &ToolPolicy) -> Val {
    parsed.map_or_else(Val::empty_obj, |parsed| validate_per_repo_preferences(&parsed, policy))
}

/// `updateRepoPreferences`, for the process that owns the settings files:
/// `edit` changes the validated preferences, which are validated again and
/// written.
pub fn update_repo_preferences(
    file_path: &str,
    policy: &ToolPolicy,
    edit: impl FnOnce(&mut Val),
) -> Result<(), String> {
    try_update_repo_preferences(file_path, policy, |preferences| {
        edit(preferences);
        Ok::<_, std::convert::Infallible>(())
    })
    .map(|changed| changed.unwrap_or_else(|never| match never {}))
}

/// [`update_repo_preferences`] for an edit that may refuse (the inner `Err`):
/// then nothing is written, like a change that throws in Node.
pub fn try_update_repo_preferences<E>(
    file_path: &str,
    policy: &ToolPolicy,
    edit: impl FnOnce(&mut Val) -> Result<(), E>,
) -> Result<Result<(), E>, String> {
    settings_files::try_change(file_path, |text| {
        let mut preferences = validated(text.and_then(parse_object), policy);
        edit(&mut preferences)?;
        Ok(validate_per_repo_preferences(&preferences, policy).pretty().unwrap_or_default())
    })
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
