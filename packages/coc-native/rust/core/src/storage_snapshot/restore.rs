//! The queue and image blob snapshot domains: collect for export, replace and
//! merge for import. Repo queue files are `<dataDir>/repos/<repoId>/
//! queues.json` (version 3); blob files are `<dataDir>/blobs/<taskId>.images.json`
//! holding the image array.

use std::collections::HashSet;

use crate::forge_skills::node_path::join;

use super::fs::{atomic_write_json, exists, read_json, ReadJson};
use super::json::{number_to_string, JsJson, ObjectBuilder};
use super::layout::{
    list_blob_names, list_repo_dirs, repo_data_path, IMAGE_BLOB_SUFFIX, QUEUES_FILE_NAME,
};
use super::{Message, Thrown};

/// What a collect pass gathered, and the non-fatal warnings.
#[derive(Debug, Default)]
pub struct Collected {
    pub items: Vec<JsJson>,
    pub warnings: Vec<Message>,
}

/// What a restore pass wrote, and the per-item errors.
#[derive(Debug, Default)]
pub struct Restored {
    pub written: u32,
    pub errors: Vec<Message>,
}

fn skipped(label: &str, path: &str, read: ReadJson) -> Result<JsJson, Message> {
    match read {
        ReadJson::Value(value) => Ok(value),
        ReadJson::ReadError(message) => {
            Err(Message::Text(format!("Skipped {label} {path}: {message}")))
        }
        ReadJson::BadJson(text) => {
            Err(Message::BadJson { prefix: format!("Skipped {label} {path}: "), text })
        }
    }
}

fn null_property(value: &JsJson, key: &str) -> Result<(), Thrown> {
    if matches!(value, JsJson::Null) {
        return Err(Thrown::type_error(format!(
            "Cannot read properties of null (reading '{key}')"
        )));
    }
    Ok(())
}

fn array_or_empty(value: Option<&JsJson>) -> JsJson {
    match value {
        Some(JsJson::Arr(items)) => JsJson::Arr(items.clone()),
        _ => JsJson::Arr(Vec::new()),
    }
}

fn string_or_empty(value: Option<&JsJson>) -> JsJson {
    match value {
        Some(s @ JsJson::Str(_)) => s.clone(),
        _ => JsJson::string(""),
    }
}

/// Node's `ERR_INVALID_ARG_TYPE` text for a `path` argument that is not a string.
fn invalid_path_message(value: &JsJson) -> String {
    let received = match value {
        JsJson::Null => "Received null".to_owned(),
        JsJson::Arr(_) => "Received an instance of Array".to_owned(),
        JsJson::Obj(_) => "Received an instance of Object".to_owned(),
        JsJson::Bool(b) => format!("Received type boolean ({b})"),
        JsJson::Num(n) => {
            let mut inspected = if *n == 0.0 && n.is_sign_negative() {
                "-0".to_owned()
            } else {
                number_to_string(*n)
            };
            if inspected.len() > 28 {
                inspected = format!("{}...", &inspected[..25]);
            }
            format!("Received type number ({inspected})")
        }
        JsJson::Str(_) => unreachable!("strings are valid paths"),
    };
    format!("The \"path\" argument must be of type string. {received}")
}

/// `getRepoDataPath(dataDir, repoId, filename)`, throwing like `path.join`
/// for a repo id that is not a string.
pub(super) fn repo_path(
    data_dir: &str,
    repo_id: &JsJson,
    filename: &str,
) -> Result<String, String> {
    match repo_id {
        JsJson::Str(units) => {
            Ok(repo_data_path(data_dir, &String::from_utf16_lossy(units), filename))
        }
        other => Err(invalid_path_message(other)),
    }
}

/// Collect `queues.json` of every repo directory as queue snapshots
/// `{ repoRootPath, repoId, pending, history, isPaused? }`. A parsed `null`
/// file throws the `TypeError` the TypeScript threw.
pub fn collect_queues(data_dir: &str) -> Result<Collected, Thrown> {
    let mut collected = Collected::default();
    for repo in list_repo_dirs(data_dir).map_err(Thrown::error)? {
        let file = join(&[&repo.dir, QUEUES_FILE_NAME]);
        if !exists(&file) {
            continue;
        }
        let value = match skipped("queue file", &file, read_json(&file)) {
            Ok(value) => value,
            Err(warning) => {
                collected.warnings.push(warning);
                continue;
            }
        };
        null_property(&value, "repoRootPath")?;
        let paused = matches!(value.get("isPaused"), Some(JsJson::Bool(true)));
        collected.items.push(
            ObjectBuilder::new()
                .set("repoRootPath", Some(string_or_empty(value.get("repoRootPath"))))
                .set("repoId", Some(string_or_empty(value.get("repoId"))))
                .set("pending", Some(array_or_empty(value.get("pending"))))
                .set("history", Some(array_or_empty(value.get("history"))))
                .set("isPaused", paused.then_some(JsJson::Bool(true)))
                .build(),
        );
    }
    Ok(collected)
}

/// A payload snapshot's `repoRootPath` and `repoId` when both are truthy;
/// a `null` snapshot throws.
fn queue_target(snap: &JsJson) -> Result<Option<(&JsJson, &JsJson)>, Thrown> {
    null_property(snap, "repoRootPath")?;
    let root = snap.get("repoRootPath").filter(|v| v.truthy());
    let id = snap.get("repoId").filter(|v| v.truthy());
    Ok(root.zip(id))
}

/// `snap.isPaused ?? false`.
fn paused_or_false(snap: &JsJson) -> JsJson {
    match snap.get("isPaused") {
        None | Some(JsJson::Null) => JsJson::Bool(false),
        Some(value) => value.clone(),
    }
}

fn queue_file(
    saved_at: &str,
    root: &JsJson,
    id: &JsJson,
    pending: Option<JsJson>,
    history: Option<JsJson>,
    paused: JsJson,
) -> JsJson {
    ObjectBuilder::new()
        .set("version", Some(JsJson::Num(3.0)))
        .set("savedAt", Some(JsJson::string(saved_at)))
        .set("repoRootPath", Some(root.clone()))
        .set("repoId", Some(id.clone()))
        .set("pending", pending)
        .set("history", history)
        .set("isPaused", Some(paused))
        .build()
}

/// Replace restore: write each snapshot's queue file whole.
pub fn write_queues(
    data_dir: &str,
    snapshots: &[JsJson],
    saved_at: &str,
) -> Result<Restored, Thrown> {
    let mut restored = Restored::default();
    for snap in snapshots {
        let Some((root, id)) = queue_target(snap)? else { continue };
        let written = repo_path(data_dir, id, QUEUES_FILE_NAME).and_then(|file| {
            let body = queue_file(
                saved_at,
                root,
                id,
                snap.get("pending").cloned(),
                snap.get("history").cloned(),
                paused_or_false(snap),
            );
            atomic_write_json(&file, Some(&body))
        });
        match written {
            Ok(()) => restored.written += 1,
            Err(message) => restored.errors.push(Message::Text(format!(
                "Failed to write queue file for {}: {message}",
                root.to_js_string()
            ))),
        }
    }
    Ok(restored)
}

/// The SameValueZero identity of a task's `id` for the merge's `Set`, or
/// `None` for an object id, which never equals another parse's object.
#[derive(PartialEq, Eq, Hash)]
enum TaskId {
    Undefined,
    Null,
    Bool(bool),
    Num(u64),
    Str(Vec<u16>),
}

fn task_id(task: &JsJson) -> Option<TaskId> {
    if !task.is_js_object() {
        return Some(TaskId::Undefined);
    }
    match task.get("id") {
        None => Some(TaskId::Undefined),
        Some(JsJson::Null) => Some(TaskId::Null),
        Some(JsJson::Bool(b)) => Some(TaskId::Bool(*b)),
        // `+ 0.0` folds -0 into 0, as SameValueZero does.
        Some(JsJson::Num(n)) => Some(TaskId::Num((n + 0.0).to_bits())),
        Some(JsJson::Str(s)) => Some(TaskId::Str(s.clone())),
        Some(_) => None,
    }
}

/// `for (const task of value)`: array items, a string's code points, or the
/// `TypeError` V8 throws for anything else.
fn iterate(value: Option<&JsJson>, name: &str) -> Result<Vec<JsJson>, String> {
    match value {
        Some(JsJson::Arr(items)) => Ok(items.clone()),
        Some(JsJson::Str(units)) => Ok(char::decode_utf16(units.iter().copied())
            .map(|unit| match unit {
                Ok(c) => JsJson::Str(c.encode_utf16(&mut [0; 2]).to_vec()),
                Err(lone) => JsJson::Str(vec![lone.unpaired_surrogate()]),
            })
            .collect()),
        _ => Err(format!("{name} is not iterable")),
    }
}

fn merge_list(existing: Vec<JsJson>, incoming: Vec<JsJson>) -> Vec<JsJson> {
    let known: HashSet<TaskId> = existing.iter().filter_map(task_id).collect();
    let mut merged = existing;
    for task in incoming {
        if !task_id(&task).is_some_and(|id| known.contains(&id)) {
            merged.push(task);
        }
    }
    merged
}

fn merge_queue_file(
    file: &str,
    snap: &JsJson,
    root: &JsJson,
    id: &JsJson,
    saved_at: &str,
) -> Result<(), Message> {
    let mut existing_pending = Vec::new();
    let mut existing_history = Vec::new();
    let mut existing_paused = false;
    if exists(file) {
        let existing = match read_json(file) {
            ReadJson::Value(value) => value,
            ReadJson::ReadError(message) => return Err(Message::Text(message)),
            ReadJson::BadJson(text) => {
                return Err(Message::BadJson { prefix: String::new(), text })
            }
        };
        if matches!(existing, JsJson::Null) {
            return Err(Message::Text(
                "Cannot read properties of null (reading 'pending')".to_owned(),
            ));
        }
        existing_pending = existing
            .get("pending")
            .and_then(JsJson::as_array)
            .map(<[JsJson]>::to_vec)
            .unwrap_or_default();
        existing_history = existing
            .get("history")
            .and_then(JsJson::as_array)
            .map(<[JsJson]>::to_vec)
            .unwrap_or_default();
        existing_paused = matches!(existing.get("isPaused"), Some(JsJson::Bool(true)));
    }
    let pending = iterate(snap.get("pending"), "snap.pending").map_err(Message::Text)?;
    let history = iterate(snap.get("history"), "snap.history").map_err(Message::Text)?;
    let paused = if existing_paused { JsJson::Bool(true) } else { paused_or_false(snap) };
    let body = queue_file(
        saved_at,
        root,
        id,
        Some(JsJson::Arr(merge_list(existing_pending, pending))),
        Some(JsJson::Arr(merge_list(existing_history, history))),
        paused,
    );
    atomic_write_json(file, Some(&body)).map_err(Message::Text)
}

/// Merge restore: add the tasks whose ids the repo's queue file lacks; a
/// paused queue stays paused.
pub fn merge_queues(
    data_dir: &str,
    snapshots: &[JsJson],
    saved_at: &str,
) -> Result<Restored, Thrown> {
    let mut restored = Restored::default();
    for snap in snapshots {
        let Some((root, id)) = queue_target(snap)? else { continue };
        let file = repo_path(data_dir, id, QUEUES_FILE_NAME).map_err(Thrown::type_error)?;
        match merge_queue_file(&file, snap, root, id, saved_at) {
            Ok(()) => restored.written += 1,
            Err(error) => restored.errors.push(prefixed(
                format!("Failed to merge queue file for {}: ", root.to_js_string()),
                error,
            )),
        }
    }
    Ok(restored)
}

fn prefixed(prefix: String, message: Message) -> Message {
    match message {
        Message::Text(text) => Message::Text(format!("{prefix}{text}")),
        Message::BadJson { prefix: inner, text } => {
            Message::BadJson { prefix: format!("{prefix}{inner}"), text }
        }
    }
}

/// Collect every `<dataDir>/blobs/*.images.json` as `{ taskId, images }`
/// (a file that is not an array contributes `[]`).
pub fn collect_blobs(data_dir: &str) -> Result<Collected, Thrown> {
    let mut collected = Collected::default();
    let blobs_dir = join(&[data_dir, "blobs"]);
    for name in list_blob_names(data_dir).map_err(Thrown::error)? {
        let file = join(&[&blobs_dir, &name]);
        let value = match skipped("image blob file", &file, read_json(&file)) {
            Ok(value) => value,
            Err(warning) => {
                collected.warnings.push(warning);
                continue;
            }
        };
        let task_id = name.strip_suffix(IMAGE_BLOB_SUFFIX).unwrap_or(&name);
        collected.items.push(
            ObjectBuilder::new()
                .set("taskId", Some(JsJson::string(task_id)))
                .set("images", Some(array_or_empty(Some(&value))))
                .build(),
        );
    }
    Ok(collected)
}

/// A payload blob entry's truthy `taskId` as its file path; a `null` entry throws.
fn blob_target(data_dir: &str, entry: &JsJson) -> Result<Option<(String, String)>, Thrown> {
    null_property(entry, "taskId")?;
    Ok(entry.get("taskId").filter(|v| v.truthy()).map(|id| {
        let id = id.to_js_string();
        (join(&[data_dir, "blobs", &format!("{id}{IMAGE_BLOB_SUFFIX}")]), id)
    }))
}

fn write_blob(file: &str, task_id: &str, entry: &JsJson, restored: &mut Restored) {
    match atomic_write_json(file, entry.get("images")) {
        Ok(()) => restored.written += 1,
        Err(message) => restored.errors.push(Message::Text(format!(
            "Failed to write blob file for task {task_id}: {message}"
        ))),
    }
}

/// Replace restore: write every entry's blob file.
pub fn write_blobs(data_dir: &str, entries: &[JsJson]) -> Result<Restored, Thrown> {
    let mut restored = Restored::default();
    for entry in entries {
        if let Some((file, task_id)) = blob_target(data_dir, entry)? {
            write_blob(&file, &task_id, entry, &mut restored);
        }
    }
    Ok(restored)
}

/// Merge restore: write only the blob files that do not exist yet.
pub fn merge_blobs(data_dir: &str, entries: &[JsJson]) -> Result<Restored, Thrown> {
    let mut restored = Restored::default();
    for entry in entries {
        if let Some((file, task_id)) = blob_target(data_dir, entry)? {
            if !exists(&file) {
                write_blob(&file, &task_id, entry, &mut restored);
            }
        }
    }
    Ok(restored)
}
