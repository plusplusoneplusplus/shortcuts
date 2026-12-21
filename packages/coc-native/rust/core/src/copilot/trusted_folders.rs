//! The Copilot CLI's `trusted_folders` list in `~/.copilot/config.json`
//! (layer 5 step 8 slice 6b), so a new working directory never stops a turn
//! on the CLI's interactive "Confirm folder trust" prompt.
//!
//! The file is JSONC since CLI 1.0.40 (full-line `//` comments). A missing,
//! unreadable or unparsable file reads as `{}`. Folders compare after
//! [`normalize_folder`]; a new one is appended and the file is rewritten as
//! `JSON.stringify(config, null, 2) + "\n"`, every other field kept.

use std::path::Path;
use std::sync::OnceLock;

use coc_base::paths::{
    is_linux_absolute_path, is_wsl_unc_path, to_forward_slashes, trim_trailing_path_separators,
};
use coc_base::workspace::node_path_resolve;
use regex::Regex;

use crate::ado::request::pretty_json;
use crate::transcripts::json::Json;

const KEY: &str = "trusted_folders";

/// Drop full-line `//` comments, like the TypeScript's
/// `text.replace(/^\s*\/\/[^\n]*/gm, '')` (leading whitespace may span lines).
pub fn strip_jsonc_comments(text: &str) -> String {
    static COMMENT: OnceLock<Regex> = OnceLock::new();
    COMMENT
        .get_or_init(|| Regex::new(r"(?m)^[\s\x{FEFF}]*//[^\n]*").expect("valid regex"))
        .replace_all(text, "")
        .into_owned()
}

/// A folder as stored and compared: WSL UNC paths (and, on Windows, Linux
/// absolute paths) keep their text with forward slashes; anything else is
/// `path.resolve`d. Trailing separators go.
pub fn normalize_folder(win32: bool, folder: &str) -> String {
    if is_wsl_unc_path(folder) || (win32 && is_linux_absolute_path(folder)) {
        return trim_trailing_path_separators(&to_forward_slashes(folder)).to_owned();
    }
    trim_trailing_path_separators(&node_path_resolve(win32, folder)).to_owned()
}

/// The config's top-level fields; `{}` for a missing or unreadable file, bad
/// JSON or a value that is not an object.
pub fn read_config(path: &Path) -> Vec<(String, Json)> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    match serde_json::from_str::<Json>(&strip_jsonc_comments(&text)) {
        Ok(Json::Obj(fields)) => fields,
        _ => Vec::new(),
    }
}

fn trusted(config: &[(String, Json)]) -> Option<&[Json]> {
    config.iter().find(|(key, _)| key == KEY).and_then(|(_, value)| value.as_array())
}

fn contains(config: &[(String, Json)], win32: bool, normalized: &str) -> bool {
    trusted(config).is_some_and(|folders| {
        folders
            .iter()
            .filter_map(Json::as_str)
            .any(|folder| normalize_folder(win32, folder) == normalized)
    })
}

/// Whether `folder` is in the list.
pub fn is_trusted(config_path: &Path, win32: bool, folder: &str) -> bool {
    contains(&read_config(config_path), win32, &normalize_folder(win32, folder))
}

/// What [`ensure_trusted`] did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Trust {
    /// Already listed; the file was not touched.
    AlreadyTrusted(String),
    /// Appended and written.
    Added(String),
}

/// Make sure `folder` is listed, writing the file (and its folder) when it
/// is not. A `trusted_folders` that is not an array is replaced by a new list.
pub fn ensure_trusted(config_path: &Path, win32: bool, folder: &str) -> std::io::Result<Trust> {
    let normalized = normalize_folder(win32, folder);
    let mut config = read_config(config_path);
    if contains(&config, win32, &normalized) {
        return Ok(Trust::AlreadyTrusted(normalized));
    }
    let mut folders = trusted(&config).map(<[Json]>::to_vec).unwrap_or_default();
    folders.push(Json::Str(normalized.clone()));
    match config.iter_mut().find(|(key, _)| key == KEY) {
        Some(entry) => entry.1 = Json::Arr(folders),
        None => config.push((KEY.to_owned(), Json::Arr(folders))),
    }
    if let Some(dir) = config_path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(config_path, pretty_json(&Json::Obj(config)) + "\n")?;
    Ok(Trust::Added(normalized))
}

#[cfg(test)]
mod tests;
