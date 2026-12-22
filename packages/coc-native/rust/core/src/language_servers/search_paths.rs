//! Workspace executable search paths.
//!
//! A desktop app often starts with a short inherited `PATH` that lacks
//! per-user tool folders such as `~/.cargo/bin`. A workspace may list extra
//! folders; they go in front of the inherited `PATH` for executable discovery
//! and for every server process, so a server's own child tools resolve the
//! same way. The inherited `PATH` is kept, never replaced.

use serde::Serialize;
use serde_json::Value;

use coc_base::workspace::node_path_join;

use crate::transcripts::turns::js_trim;

use super::schema::DefinitionError;

pub const MAX_SEARCH_PATHS: usize = 32;
pub const MAX_SEARCH_PATH_LENGTH: usize = 1024;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPathsValidation {
    pub search_paths: Vec<String>,
    pub errors: Vec<DefinitionError>,
}

fn is_home_relative(value: &str) -> bool {
    value == "~" || value.starts_with("~/") || value.starts_with("~\\")
}

/// `path.posix.isAbsolute` or `path.win32.isAbsolute`.
fn is_absolute(value: &str, win32: bool) -> bool {
    let bytes = value.as_bytes();
    if !win32 {
        return bytes.first() == Some(&b'/');
    }
    let sep = |b: u8| b == b'/' || b == b'\\';
    match bytes {
        [] => false,
        [first, ..] if sep(*first) => true,
        [drive, b':', third, ..] => drive.is_ascii_alphabetic() && sep(*third),
        _ => false,
    }
}

const fn delimiter(win32: bool) -> char {
    if win32 {
        ';'
    } else {
        ':'
    }
}

/// Validate and normalize a stored or submitted list given as JSON text.
/// Each entry must be an absolute folder for the owning host (`win32` picks
/// the Windows rules) or start with `~`. Entries are trimmed and duplicates
/// dropped; errors are addressed by index.
pub fn validate_search_paths(raw: &Value, win32: bool) -> SearchPathsValidation {
    let mut result = SearchPathsValidation::default();
    let mut error =
        |field: String, message: String| result.errors.push(DefinitionError { field, message });
    let Some(entries) = raw.as_array() else {
        error(String::new(), "Search paths must be a list of folders".to_owned());
        return result;
    };
    if entries.len() > MAX_SEARCH_PATHS {
        error(String::new(), format!("Use at most {MAX_SEARCH_PATHS} search paths"));
    }
    let mut search_paths: Vec<String> = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        let field = index.to_string();
        let Some(entry) = entry.as_str() else {
            error(field, "Search path must be text".to_owned());
            continue;
        };
        let value = js_trim(entry);
        if value.is_empty() {
            error(field, "Search path cannot be empty".to_owned());
        } else if value.encode_utf16().count() > MAX_SEARCH_PATH_LENGTH {
            error(field, format!("Search path is longer than {MAX_SEARCH_PATH_LENGTH} characters"));
        } else if value.contains(['\0', '\r', '\n']) {
            error(field, "Search path cannot contain control characters".to_owned());
        } else if value.contains(delimiter(win32)) {
            error(
                field,
                format!(
                    "Add one folder per entry; do not join folders with \"{}\"",
                    delimiter(win32)
                ),
            );
        } else if !is_home_relative(value) && !is_absolute(value, win32) {
            error(field, "Search path must be an absolute folder or start with ~".to_owned());
        } else if !search_paths.iter().any(|known| known == value) {
            search_paths.push(value.to_owned());
        }
    }
    result.search_paths = search_paths;
    result
}

/// [`validate_search_paths`] over JSON text, answering JSON text.
pub fn validate_search_paths_json(raw: &str, win32: bool) -> String {
    let raw: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    serde_json::to_string(&validate_search_paths(&raw, win32)).expect("validation serializes")
}

/// The `PATH` variable a server environment sets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathEntry {
    /// The inherited spelling (`Path` on Windows), `PATH` elsewhere.
    pub key: String,
    pub value: String,
}

/// The `PATH` entry for discovery and server processes, or `None` when the
/// workspace adds nothing and the environment is inherited unchanged.
/// `env` is the inherited environment in key order. Configured folders come
/// first (`~` expanded against `home_dir`), then the inherited value when it
/// is not empty.
pub fn language_server_path_entry(
    search_paths: &[String],
    win32: bool,
    env: &[(String, Option<String>)],
    home_dir: &str,
) -> Option<PathEntry> {
    if search_paths.is_empty() {
        return None;
    }
    let key = if win32 {
        env.iter()
            .map(|(key, _)| key)
            .find(|key| key.to_uppercase() == "PATH")
            .cloned()
            .unwrap_or_else(|| "Path".to_owned())
    } else {
        "PATH".to_owned()
    };
    let inherited = env
        .iter()
        .find(|(k, _)| *k == key)
        .and_then(|(_, value)| value.as_deref())
        .filter(|value| !value.is_empty());
    let mut parts: Vec<String> = search_paths
        .iter()
        .map(|entry| {
            if entry == "~" {
                home_dir.to_owned()
            } else if is_home_relative(entry) {
                node_path_join(win32, &[home_dir, &entry[2..]])
            } else {
                entry.clone()
            }
        })
        .collect();
    parts.extend(inherited.map(str::to_owned));
    Some(PathEntry { key, value: parts.join(&delimiter(win32).to_string()) })
}
