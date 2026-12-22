//! N-API binding for the CoC data directory as export, import and wipe see it
//! (`core::storage_snapshot`): per-repo file layout, the queue and image blob
//! snapshot domains, export payload validation and the wipe deletions.
//! Synchronous, as the `fs.*Sync` code it replaces. Values cross as JSON
//! text; `src/storage-snapshot.ts` wraps it.

use coc_native_core::storage_snapshot::json::JsJson;
use coc_native_core::storage_snapshot::restore::{self, Collected, Restored};
use coc_native_core::storage_snapshot::{layout, validate, wipe, Message, Thrown};
use napi::{Error, Result};
use napi_derive::napi;

/// A per-repo data directory, `<dataDir>/repos/<repoId>`.
#[napi(object)]
pub struct StorageRepoDir {
    pub repo_id: String,
    pub dir: String,
}

/// A warning or error: `text`, or `prefix` followed by the message
/// `JSON.parse(json)` throws.
#[napi(object)]
pub struct StorageMessage {
    pub text: Option<String>,
    pub prefix: Option<String>,
    pub json: Option<String>,
}

/// An exception to rethrow: a `TypeError` or an `Error` with this message.
#[napi(object)]
pub struct StorageThrown {
    pub type_error: bool,
    pub message: String,
}

/// A collect pass: the snapshots as JSON array text, and the warnings.
#[napi(object)]
pub struct StorageCollected {
    pub items_json: String,
    pub warnings: Vec<StorageMessage>,
    pub thrown: Option<StorageThrown>,
}

/// A restore pass: how many files were written, and the errors.
#[napi(object)]
pub struct StorageRestored {
    pub written: u32,
    pub errors: Vec<StorageMessage>,
    pub thrown: Option<StorageThrown>,
}

fn message(message: Message) -> StorageMessage {
    match message {
        Message::Text(text) => StorageMessage { text: Some(text), prefix: None, json: None },
        Message::BadJson { prefix, text } => {
            StorageMessage { text: None, prefix: Some(prefix), json: Some(text) }
        }
    }
}

fn thrown(thrown: Thrown) -> StorageThrown {
    StorageThrown { type_error: thrown.type_error, message: thrown.message }
}

fn collected(result: std::result::Result<Collected, Thrown>) -> StorageCollected {
    match result {
        Ok(collected) => StorageCollected {
            items_json: JsJson::Arr(collected.items).stringify(),
            warnings: collected.warnings.into_iter().map(message).collect(),
            thrown: None,
        },
        Err(error) => StorageCollected {
            items_json: "[]".to_owned(),
            warnings: Vec::new(),
            thrown: Some(thrown(error)),
        },
    }
}

fn restored(result: std::result::Result<Restored, Thrown>) -> StorageRestored {
    match result {
        Ok(restored) => StorageRestored {
            written: restored.written,
            errors: restored.errors.into_iter().map(message).collect(),
            thrown: None,
        },
        Err(error) => {
            StorageRestored { written: 0, errors: Vec::new(), thrown: Some(thrown(error)) }
        }
    }
}

fn items(items_json: &str) -> Result<Vec<JsJson>> {
    match JsJson::parse(items_json) {
        Ok(JsJson::Arr(items)) => Ok(items),
        _ => Err(Error::from_reason("storage snapshot items must be a JSON array")),
    }
}

/// The first problem with an export payload (given as `JSON.stringify`
/// text), or `null` when it is valid.
#[napi]
pub fn storage_validate_export_payload(payload_json: String) -> Option<String> {
    match JsJson::parse(&payload_json) {
        Ok(payload) => validate::validate_export_payload(&payload),
        Err(_) => Some("Payload must be a non-null object".to_owned()),
    }
}

/// True when `path` exists and is a directory. Never throws.
#[napi]
pub fn storage_is_directory(path: String) -> bool {
    coc_native_core::storage_snapshot::fs::is_directory(&path)
}

/// Every repo data directory under `<dataDir>/repos`, sorted by repo id.
#[napi]
pub fn storage_list_repo_dirs(data_dir: String) -> Result<Vec<StorageRepoDir>> {
    layout::list_repo_dirs(&data_dir)
        .map(|dirs| {
            dirs.into_iter().map(|d| StorageRepoDir { repo_id: d.repo_id, dir: d.dir }).collect()
        })
        .map_err(Error::from_reason)
}

/// Existing `<repoDir>/<filename>` paths across every repo directory.
#[napi]
pub fn storage_list_repo_files(data_dir: String, filename: String) -> Result<Vec<String>> {
    layout::list_repo_files(&data_dir, &filename).map_err(Error::from_reason)
}

/// Sorted `<dataDir>/blobs/*.images.json` paths.
#[napi]
pub fn storage_list_blob_files(data_dir: String) -> Result<Vec<String>> {
    layout::list_blob_files(&data_dir).map_err(Error::from_reason)
}

/// A repo's root path from its `queues.json`, or `""`.
#[napi]
pub fn storage_read_repo_root_path(repo_dir: String) -> String {
    layout::read_repo_root_path_from_queue_file(&repo_dir)
}

/// `<dataDir>/config.yaml` and `<dataDir>/skills`, those that exist.
#[napi]
pub fn storage_preserved_files(data_dir: String) -> Vec<String> {
    layout::preserved_files(&data_dir)
}

/// The queue snapshots of every repo's `queues.json`.
#[napi]
pub fn storage_collect_queues(data_dir: String) -> StorageCollected {
    collected(restore::collect_queues(&data_dir))
}

/// The image blob entries of every `<dataDir>/blobs/*.images.json`.
#[napi]
pub fn storage_collect_blobs(data_dir: String) -> StorageCollected {
    collected(restore::collect_blobs(&data_dir))
}

/// Restore queue snapshots (`mode` `replace` or `merge`); `savedAt` stamps
/// every file written.
#[napi]
pub fn storage_write_queues(
    data_dir: String,
    items_json: String,
    mode: String,
    saved_at: String,
) -> Result<StorageRestored> {
    let items = items(&items_json)?;
    Ok(restored(if mode == "merge" {
        restore::merge_queues(&data_dir, &items, &saved_at)
    } else {
        restore::write_queues(&data_dir, &items, &saved_at)
    }))
}

/// Restore image blob entries (`mode` `replace` or `merge`).
#[napi]
pub fn storage_write_blobs(
    data_dir: String,
    items_json: String,
    mode: String,
) -> Result<StorageRestored> {
    let items = items(&items_json)?;
    Ok(restored(if mode == "merge" {
        restore::merge_blobs(&data_dir, &items)
    } else {
        restore::write_blobs(&data_dir, &items)
    }))
}

/// Unlink each file; one `<prefix><path>: <message>` per failure.
#[napi]
pub fn storage_delete_files(files: Vec<String>, prefix: String) -> Vec<String> {
    wipe::delete_files(&files, &prefix)
}

/// Unlink each file, a missing one not failing; one `<prefix><message>` per failure.
#[napi]
pub fn storage_delete_files_missing_ok(files: Vec<String>, prefix: String) -> Vec<String> {
    wipe::delete_files_missing_ok(&files, &prefix)
}

/// Remove each directory recursively (missing ones are fine); one
/// `<prefix><path>: <message>` per failure.
#[napi]
pub fn storage_delete_directories(dirs: Vec<String>, prefix: String) -> Vec<String> {
    wipe::delete_directories(&dirs, &prefix)
}

/// Unlink one file: its Node error message, or `null`.
#[napi]
pub fn storage_delete_file(file: String) -> Option<String> {
    wipe::delete_file(&file)
}
