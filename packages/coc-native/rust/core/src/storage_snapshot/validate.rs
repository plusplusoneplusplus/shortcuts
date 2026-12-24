//! coc's `validateExportPayload`: the top-level shape of an export payload.

use super::json::{number_to_string, JsJson};

/// Current export schema version. Bump when the payload shape changes.
pub const EXPORT_SCHEMA_VERSION: f64 = 1.0;

/// The lists whose entries are read. An import must refuse an empty one before
/// it deletes anything.
const LISTS: [&str; 7] = [
    "processes",
    "workspaces",
    "queueHistory",
    "imageBlobs",
    "repoPreferences",
    "scheduleHistory",
    "attachmentFiles",
];

/// Entries whose id names a file or folder in the data directory.
const NAMED: [(&str, &str); 5] = [
    ("workspaces", "id"),
    ("queueHistory", "repoId"),
    ("imageBlobs", "taskId"),
    ("repoPreferences", "repoId"),
    ("scheduleHistory", "repoId"),
];

/// Whether `id` names one entry of a folder, on every system.
fn is_file_name(id: &str) -> bool {
    !id.contains(['/', '\\', '\0']) && !id.trim_end_matches(['.', ' ']).is_empty()
}

/// The problem with the first entry of `items` whose `id_key` could name a
/// file outside its folder. An entry without an id is skipped by the import.
fn bad_id(items: &[JsJson], list: &str, id_key: &str) -> Option<String> {
    let ids = items.iter().filter_map(|item| item.get(id_key)).filter(|id| id.truthy());
    let bad = ids.map(JsJson::to_js_string).find(|id| !is_file_name(id))?;
    Some(format!("Field \"{list}\" has an entry whose {id_key} is not a plain name: {bad:?}"))
}

fn is_object(value: Option<&JsJson>) -> bool {
    value.is_some_and(JsJson::is_js_object)
}

fn is_array(value: Option<&JsJson>) -> bool {
    matches!(value, Some(JsJson::Arr(_)))
}

/// `None` when `raw` (the payload as `JSON.parse` would give it) is a valid
/// export payload, else the first problem in the order the TypeScript
/// checked. Unknown extra fields are allowed for forward compatibility.
pub fn validate_export_payload(raw: &JsJson) -> Option<String> {
    if !raw.is_js_object() {
        return Some("Payload must be a non-null object".to_owned());
    }
    match raw.get("version") {
        None => return Some("Missing required field: version".to_owned()),
        Some(JsJson::Num(version)) => {
            if *version != EXPORT_SCHEMA_VERSION {
                return Some(format!(
                    "Unsupported schema version {} (expected {})",
                    number_to_string(*version),
                    number_to_string(EXPORT_SCHEMA_VERSION)
                ));
            }
        }
        Some(_) => return Some("Field \"version\" must be a number".to_owned()),
    }
    if !matches!(raw.get("exportedAt"), Some(JsJson::Str(_))) {
        return Some("Missing or invalid field: exportedAt (expected string)".to_owned());
    }
    let Some(metadata) = raw.get("metadata").filter(|m| m.is_js_object()) else {
        return Some("Missing or invalid field: metadata (expected object)".to_owned());
    };
    for key in ["processCount", "workspaceCount", "queueFileCount"] {
        if !matches!(metadata.get(key), Some(JsJson::Num(_))) {
            return Some(format!("metadata.{key} must be a number"));
        }
    }
    for key in ["processes", "workspaces", "queueHistory"] {
        if !is_array(raw.get(key)) {
            return Some(format!("Field \"{key}\" must be an array"));
        }
    }
    for key in LISTS {
        let items = raw.get(key).and_then(JsJson::as_array).unwrap_or_default();
        if items.iter().any(|item| matches!(item, JsJson::Null)) {
            return Some(format!("Field \"{key}\" holds an empty entry"));
        }
    }
    if !is_object(raw.get("preferences")) {
        return Some("Missing or invalid field: preferences (expected object)".to_owned());
    }
    for key in ["imageBlobs", "repoPreferences", "scheduleHistory", "attachmentFiles"] {
        if raw.get(key).is_some() && !is_array(raw.get(key)) {
            return Some(format!("Field \"{key}\" must be an array when present"));
        }
    }
    let list = |key: &str| raw.get(key).and_then(JsJson::as_array).unwrap_or_default();
    NAMED.iter().find_map(|(key, id)| bad_id(list(key), key, id)).or_else(|| {
        let schedules = list("scheduleHistory").iter().filter_map(|repo| repo.get("schedules"));
        schedules
            .filter_map(JsJson::as_array)
            .find_map(|schedules| bad_id(schedules, "scheduleHistory.schedules", "id"))
    })
}
