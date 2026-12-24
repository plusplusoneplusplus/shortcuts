//! Schedule files read back: user schedules in
//! `<dataDir>/repos/<repoId>/schedules/*.yaml` and repo schedules in
//! `<root>/.github/schedules/*.{yaml,yml}`.
//!
//! A file that is not a schedule is left out and named in
//! [`Loaded::skipped`]; only a folder that cannot be listed fails. Whichever
//! process owns the store, both read the files themselves.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::repo_file::{repo_schedule_from_file, repo_schedule_id, RepoScheduleFile};
use super::request::{normalize_chat_mode, parse_events};
use super::set_key;
use crate::forge_skills::node_fs::{node_error, read_dir};
use crate::js_yaml_load;
use crate::transcripts::json::Json;

/// A file left out, and why.
#[derive(Clone, Debug, PartialEq)]
pub struct Skipped {
    pub file: PathBuf,
    pub reason: String,
}

/// A folder's schedules, in file name order.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Loaded {
    pub entries: Vec<Json>,
    pub skipped: Vec<Skipped>,
}

/// `<dataDir>/repos/<repoId>/schedules`.
pub fn user_dir(data_dir: &Path, repo_id: &str) -> PathBuf {
    data_dir.join("repos").join(repo_id).join("schedules")
}

/// `<root>/.github/schedules`.
pub fn repo_dir(root: &Path) -> PathBuf {
    root.join(".github").join("schedules")
}

/// `<dataDir>/repos/<repoId>/repo-schedule-overrides.json`.
pub fn overrides_file(data_dir: &Path, repo_id: &str) -> PathBuf {
    data_dir.join("repos").join(repo_id).join("repo-schedule-overrides.json")
}

/// The names in `dir` with one of `extensions`, in JavaScript's `sort()`
/// order; none when `dir` is missing.
fn file_names(dir: &Path, extensions: &[&str]) -> Result<Vec<String>, String> {
    let shown = dir.to_string_lossy();
    let mut names: Vec<String> = match read_dir(&shown) {
        Ok(entries) => entries.into_iter().map(|entry| entry.name).collect(),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(node_error(&e, "scandir", Some(&shown), None)),
    };
    names.retain(|name| extensions.iter().any(|extension| name.ends_with(extension)));
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Ok(names)
}

fn read_yaml(file: &Path) -> Result<Json, String> {
    let bytes =
        fs::read(file).map_err(|e| node_error(&e, "open", Some(&file.to_string_lossy()), None))?;
    match js_yaml_load::load(&String::from_utf8_lossy(&bytes)).map_err(|e| e.to_string())? {
        Some(document) => {
            document.to_json().ok_or_else(|| "it holds a value JSON has no form for".to_owned())
        }
        None => Ok(Json::Null),
    }
}

fn load(
    dir: &Path,
    extensions: &[&str],
    read: impl Fn(&str, &Path) -> Result<Option<Json>, String>,
) -> Result<Loaded, String> {
    let mut loaded = Loaded::default();
    for name in file_names(dir, extensions)? {
        let file = dir.join(&name);
        match read(&name, &file) {
            Ok(entry) => loaded.entries.extend(entry),
            Err(reason) => loaded.skipped.push(Skipped { file, reason }),
        }
    }
    Ok(loaded)
}

/// The user schedule in `<stem>.yaml`.
fn user_entry(stem: &str, file: &Path) -> Result<Json, String> {
    let mut entry = read_yaml(file)?;
    let filled = |key: &str| entry.get(key).and_then(Json::as_str).is_some_and(|v| !v.is_empty());
    if !filled("id") || !filled("name") || (entry.get("cron").is_some() && !filled("cron")) {
        return Err("missing required fields".to_owned());
    }
    parse_events(entry.get("events")).map_err(|error| format!("invalid events: {error}"))?;
    if entry.get("id").and_then(Json::as_str) != Some(stem) {
        return Err("its id does not match the file name".to_owned());
    }
    if entry.get("targetType").and_then(Json::as_str) == Some("memory-promote") {
        return Err("schedules of the first memory system no longer run".to_owned());
    }
    if let (Some(mode), Json::Obj(fields)) = (normalize_chat_mode(entry.get("mode")), &mut entry) {
        set_key(fields, "mode", Json::Str(mode.to_owned()));
    }
    Ok(entry)
}

/// Every user schedule in `dir`.
pub fn load_user(dir: &Path) -> Result<Loaded, String> {
    load(dir, &[".yaml"], |name, file| {
        user_entry(name.strip_suffix(".yaml").unwrap_or(name), file).map(Some)
    })
}

/// One user schedule; `None` when there is no readable one with this id.
pub fn load_user_entry(dir: &Path, id: &str) -> Option<Json> {
    if id.is_empty() || id.contains(['/', '\\', '\0']) {
        return None;
    }
    user_entry(id, &dir.join(format!("{id}.yaml"))).ok()
}

/// Every schedule in a repo's schedule folder, with its machine-local
/// status and API trigger from `overrides` (see [`super::repo_overrides`]).
pub fn load_repo(dir: &Path, overrides: &Json, now_ms: f64) -> Result<Loaded, String> {
    load(dir, &[".yaml", ".yml"], |name, file| {
        let parsed = read_yaml(file)?;
        let local = overrides.get(&repo_schedule_id(name));
        let status = local.and_then(|o| o.get("status")).unwrap_or(&Json::Null);
        match repo_schedule_from_file(name, &parsed, status, now_ms)? {
            RepoScheduleFile::Entry(mut entry) => {
                let api = local.and_then(|o| o.get("api")).filter(|api| **api != Json::Null);
                if let (Some(api), Json::Obj(fields)) = (api, &mut entry) {
                    fields.push(("api".to_owned(), api.clone()));
                }
                Ok(Some(entry))
            }
            RepoScheduleFile::Ignored => Ok(None),
            RepoScheduleFile::TopLevelTriggers => Err("top-level cron/events; move them under \
                 on: (schedule, pull_request, ...)"
                .to_owned()),
            RepoScheduleFile::InvalidOn(error) => Err(format!("an invalid on: block: {error}")),
        }
    })
}
