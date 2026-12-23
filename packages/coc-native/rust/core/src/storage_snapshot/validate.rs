//! coc's `validateExportPayload`: the top-level shape of an export payload.

use super::json::{number_to_string, JsJson};

/// Current export schema version. Bump when the payload shape changes.
pub const EXPORT_SCHEMA_VERSION: f64 = 1.0;

/// The lists whose entries are read. An import must refuse an empty one before
/// it deletes anything.
const LISTS: [&str; 6] =
    ["processes", "workspaces", "queueHistory", "imageBlobs", "repoPreferences", "scheduleHistory"];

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
    for key in ["imageBlobs", "repoPreferences", "scheduleHistory"] {
        if raw.get(key).is_some() && !is_array(raw.get(key)) {
            return Some(format!("Field \"{key}\" must be an array when present"));
        }
    }
    None
}
