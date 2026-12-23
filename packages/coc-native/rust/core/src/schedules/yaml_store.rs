//! The schedule YAML files coc writes: user schedules in
//! `<dataDir>/repos/<repoId>/schedules/<id>.yaml`, repo schedules in
//! `.github/schedules/<stem>.yaml`, and the schedule files an admin snapshot
//! import restores.
//!
//! Ported from coc's `ScheduleYamlPersistence` (writes and deletes),
//! `ScheduleManager.writeRepoScheduleYaml` and the snapshot repository's
//! writers. The YAML is [`crate::js_yaml::dump`], so the bytes match what
//! js-yaml wrote; errors read like Node's (`EISDIR: illegal operation on a
//! directory, unlink '<path>'`). [`super::files`] reads them back.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::repo_on::{repo_on_block_error, to_on_block};
use super::{js_string, truthy};
use crate::forge_skills::node_fs::{node_error, read_dir};
use crate::js_yaml;
use crate::transcripts::json::Json;

/// Line width of user and repo schedule files.
pub const SCHEDULE_LINE_WIDTH: i64 = 120;
/// Snapshot imports write without folding.
pub const SNAPSHOT_LINE_WIDTH: i64 = -1;

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// `` `${entry.id}.yaml` ``: the file a schedule entry is stored in. A
/// `null` entry fails as reading `entry.id` did.
pub fn schedule_file_name(entry: &Json) -> Result<String, String> {
    match (entry, entry.get("id")) {
        (Json::Null, _) => Err("Cannot read properties of null (reading 'id')".to_owned()),
        (_, Some(id)) => Ok(format!("{}.yaml", js_string(id))),
        (_, None) => Ok("undefined.yaml".to_owned()),
    }
}

fn mkdir_p(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", Some(&display(dir)), None))
}

/// mkdir -p the parent, write `<file>.tmp`, rename it over `file`; the temp
/// file is removed when the write or rename fails.
pub fn write_file_atomic(file: &Path, content: &str) -> Result<(), String> {
    if let Some(dir) = file.parent() {
        mkdir_p(dir)?;
    }
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let result = fs::write(&tmp, content)
        .map_err(|e| node_error(&e, "open", Some(&display(&tmp)), None))
        .and_then(|()| {
            fs::rename(&tmp, file)
                .map_err(|e| node_error(&e, "rename", Some(&display(&tmp)), Some(&display(file))))
        });
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Write (or overwrite) one user schedule's YAML in `dir`.
pub fn save_schedule(dir: &Path, entry: &Json) -> Result<(), String> {
    write_file_atomic(
        &dir.join(schedule_file_name(entry)?),
        &js_yaml::dump(entry, SCHEDULE_LINE_WIDTH),
    )
}

fn yaml_names(dir: &Path) -> std::io::Result<Vec<String>> {
    Ok(read_dir(&display(dir))?
        .into_iter()
        .map(|entry| entry.name)
        .filter(|name| name.ends_with(".yaml"))
        .collect())
}

fn unlink(file: &Path) -> Result<(), String> {
    fs::remove_file(file).map_err(|e| node_error(&e, "unlink", Some(&display(file)), None))
}

/// A repo's whole schedule list: one file per entry, other `*.yaml` files
/// deleted; an empty list deletes the directory's YAML and the directory.
pub fn save_repo(dir: &Path, entries: &[Json]) -> Result<(), String> {
    if entries.is_empty() {
        return delete_repo_files(dir);
    }
    for entry in entries {
        save_schedule(dir, entry)?;
    }
    let keep: HashSet<String> = entries.iter().filter_map(|e| schedule_file_name(e).ok()).collect();
    let names =
        yaml_names(dir).map_err(|e| node_error(&e, "scandir", Some(&display(dir)), None))?;
    for name in names.iter().filter(|name| !keep.contains(*name)) {
        unlink(&dir.join(name))?;
    }
    Ok(())
}

/// Delete `<id>.yaml`; a missing file is fine.
pub fn delete_schedule(dir: &Path, id: &str) -> Result<(), String> {
    let file = dir.join(format!("{id}.yaml"));
    match fs::remove_file(&file) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(node_error(&e, "unlink", Some(&display(&file)), None)),
        Ok(()) => Ok(()),
    }
}

/// Delete every `*.yaml` in `dir`, then `dir` itself unless other files
/// remain. A missing directory is fine.
pub fn delete_repo_files(dir: &Path) -> Result<(), String> {
    let names = match yaml_names(dir) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(node_error(&e, "scandir", Some(&display(dir)), None)),
        Ok(names) => names,
    };
    for name in &names {
        unlink(&dir.join(name))?;
    }
    match fs::remove_dir(dir) {
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::DirectoryNotEmpty) => Ok(()),
        Err(e) => Err(node_error(&e, "rmdir", Some(&display(dir)), None)),
        Ok(()) => Ok(()),
    }
}

/// The document a repo schedule is checked in as: name, `on:`, target,
/// params and onFailure, then the fields that differ from their defaults.
pub fn repo_schedule_document(entry: &Json, repo_id: &str) -> Json {
    let events = entry.get("events").and_then(Json::as_array).unwrap_or(&[]);
    let cron = entry.get("cron").and_then(Json::as_str);
    let mut doc: Vec<(String, Json)> = Vec::new();
    let copy = |doc: &mut Vec<(String, Json)>, key: &str| {
        if let Some(value) = entry.get(key) {
            doc.push((key.to_owned(), value.clone()));
        }
    };
    copy(&mut doc, "name");
    if let Some(on) = to_on_block(cron, events) {
        doc.push(("on".to_owned(), on));
    }
    copy(&mut doc, "target");
    copy(&mut doc, "params");
    copy(&mut doc, "onFailure");
    let differs = |key: &str, default: &str| {
        truthy(entry.get(key)) && entry.get(key).and_then(Json::as_str) != Some(default)
    };
    if differs("targetType", "prompt") {
        copy(&mut doc, "targetType");
    }
    if differs("outputFolder", &format!("~/.coc/repos/{repo_id}/tasks")) {
        copy(&mut doc, "outputFolder");
    }
    if truthy(entry.get("model")) {
        copy(&mut doc, "model");
    }
    if differs("mode", "autopilot") {
        copy(&mut doc, "mode");
    }
    if truthy(entry.get("provider")) {
        copy(&mut doc, "provider");
    }
    if truthy(entry.get("chatPolicy")) {
        copy(&mut doc, "chatPolicy");
    }
    Json::Obj(doc)
}

/// The YAML text of [`repo_schedule_document`], with `on` written bare as
/// GitHub Actions files do (js-yaml quotes it as a YAML 1.1 boolean).
pub fn repo_schedule_yaml(entry: &Json, repo_id: &str) -> String {
    let text = js_yaml::dump(&repo_schedule_document(entry, repo_id), SCHEDULE_LINE_WIDTH);
    // `.replace(/^'on':/m, 'on:')`: the first line that starts with it.
    let at = if text.starts_with("'on':") { Some(0) } else { text.find("\n'on':").map(|i| i + 1) };
    match at {
        Some(at) => format!("{}on:{}", &text[..at], &text[at + 5..]),
        None => text,
    }
}

/// Write `<scheduleDir>/<stem>.yaml` for a repo schedule, or `<stem>.yml`
/// when only that file exists. The directory is created first; invalid event
/// triggers fail with the `on:` block error.
pub fn write_repo_schedule(
    schedule_dir: &Path,
    stem: &str,
    entry: &Json,
    repo_id: &str,
) -> Result<(), String> {
    mkdir_p(schedule_dir)?;
    let events: &[Json] = match entry.get("events") {
        Some(Json::Arr(events)) => events,
        _ => &[],
    };
    if let Some(error) = repo_on_block_error(events) {
        return Err(error);
    }
    let mut file = schedule_dir.join(format!("{stem}.yaml"));
    let yml = schedule_dir.join(format!("{stem}.yml"));
    if !file.exists() && yml.is_file() {
        file = yml;
    }
    fs::write(&file, repo_schedule_yaml(entry, repo_id))
        .map_err(|e| node_error(&e, "open", Some(&display(&file)), None))
}

/// Restore a snapshot's schedule files into `dir`: each entry with a
/// non-empty string `id` becomes `<id>.yaml`. With `existing` (a merge
/// import), ids already present are skipped and each written id is added.
pub fn write_snapshot_schedules(
    dir: &Path,
    schedules: &[Json],
    mut existing: Option<&mut HashSet<String>>,
) -> Result<(), String> {
    mkdir_p(dir)?;
    for schedule in schedules {
        let Some(id) = schedule.get("id").and_then(Json::as_str).filter(|id| !id.is_empty()) else {
            continue;
        };
        if existing.as_ref().is_some_and(|ids| ids.contains(id)) {
            continue;
        }
        write_file_atomic(
            &dir.join(format!("{id}.yaml")),
            &js_yaml::dump(schedule, SNAPSHOT_LINE_WIDTH),
        )?;
        if let Some(ids) = existing.as_deref_mut() {
            ids.insert(id.to_owned());
        }
    }
    Ok(())
}
