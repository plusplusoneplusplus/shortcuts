//! Machine-local state for repo-sourced schedules: their status
//! (active/paused) and API trigger token hash, kept in
//! `<dataDir>/repos/<workspaceId>/repo-schedule-overrides.json` because the
//! schedule files themselves are checked in.
//!
//! The file is a JSON object keyed by schedule id, read with `JSON.parse`
//! rules (key order kept, unknown fields kept) and written as
//! `JSON.stringify(overrides, null, 2)` through a temp file and rename.

use std::fs;
use std::path::Path;

use super::{set_key, truthy};
use crate::ado::request::pretty_json;
use crate::transcripts::json::Json;

/// The file's parsed value; `{}` when it is missing, unreadable or not JSON.
pub fn load_overrides(path: &Path) -> Json {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| Json::parse(&text))
        .unwrap_or(Json::Obj(Vec::new()))
}

/// Write `overrides` atomically, creating the directory.
pub fn save_overrides(path: &Path, overrides: &Json) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut temp = path.as_os_str().to_owned();
    temp.push(".tmp");
    fs::write(&temp, pretty_json(overrides))?;
    fs::rename(&temp, path)
}

fn entries(overrides: Json) -> Vec<(String, Json)> {
    match overrides {
        Json::Obj(entries) => entries,
        _ => Vec::new(),
    }
}

/// Which override field a patch changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverrideField {
    Status,
    Api,
}

impl OverrideField {
    fn key(self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::Api => "api",
        }
    }
}

/// Set (or, with a falsy value, clear) one field of a schedule's override.
/// Falsy `status` and `api` fields are dropped, and an override left empty is
/// removed.
pub fn patch_override(
    path: &Path,
    schedule_id: &str,
    field: OverrideField,
    value: Option<Json>,
) -> std::io::Result<()> {
    let mut overrides = entries(load_overrides(path));
    let mut next = match overrides.iter().find(|(key, _)| key == schedule_id) {
        Some((_, Json::Obj(existing))) => existing.clone(),
        _ => Vec::new(),
    };
    set_key(&mut next, field.key(), value.unwrap_or(Json::Null));
    for key in ["api", "status"] {
        if let Some(at) = next.iter().position(|(k, value)| k == key && !truthy(Some(value))) {
            next.remove(at);
        }
    }
    if next.is_empty() {
        overrides.retain(|(key, _)| key != schedule_id);
    } else {
        set_key(&mut overrides, schedule_id, Json::Obj(next));
    }
    save_overrides(path, &Json::Obj(overrides))
}

/// Drop a schedule's override; the file is left untouched when it has none.
pub fn remove_override(path: &Path, schedule_id: &str) -> std::io::Result<()> {
    let mut overrides = entries(load_overrides(path));
    let before = overrides.len();
    overrides.retain(|(key, _)| key != schedule_id);
    if overrides.len() == before {
        return Ok(());
    }
    save_overrides(path, &Json::Obj(overrides))
}
