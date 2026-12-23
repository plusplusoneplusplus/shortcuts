//! Orphaned output files and stale queue entries (was the file work of coc's
//! `server/processes/output-pruner.ts`).
//!
//! Output files live at `<dataDir>/repos/<workspace>/outputs/<processId>.<ext>`;
//! a file whose process is gone from the store is deleted. `queue.json`
//! entries whose `processId` is gone are dropped. Every IO error is
//! swallowed, as before.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use crate::canvas::js;
use crate::transcripts::json::Json;

/// `path.basename(file, path.extname(file))` for a bare file name, with
/// Node's `extname` rules (a leading dot starts no extension; `..` has none).
fn process_id_of(file: &str) -> &str {
    let bytes = file.as_bytes();
    let mut start_dot: Option<usize> = None;
    let mut pre_dot_state = 0i8;
    for i in (0..bytes.len()).rev() {
        if bytes[i] == b'.' {
            if start_dot.is_none() {
                start_dot = Some(i);
            } else if pre_dot_state != 1 {
                pre_dot_state = 1;
            }
        } else if start_dot.is_some() {
            pre_dot_state = -1;
        }
    }
    match start_dot {
        None => file,
        Some(_) if pre_dot_state == 0 => file,
        Some(dot) if pre_dot_state == 1 && dot + 1 == bytes.len() && dot == 1 => file,
        Some(dot) => &file[..dot],
    }
}

/// Delete every file under a `repos/*/outputs/` directory whose process id
/// is not in `process_ids`. Returns how many were deleted.
pub fn cleanup_orphan_outputs(data_dir: &str, process_ids: &HashSet<String>) -> u32 {
    let repos = Path::new(data_dir).join("repos");
    let Ok(entries) = fs::read_dir(&repos) else { return 0 };
    let mut output_dirs: Vec<_> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.path().join("outputs"))
        .collect();
    output_dirs.sort();
    let mut deleted = 0;
    for dir in output_dirs {
        let Ok(files) = fs::read_dir(&dir) else { continue };
        let mut names: Vec<String> =
            files.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in names {
            if process_ids.contains(process_id_of(&name)) {
                continue;
            }
            if fs::remove_file(dir.join(&name)).is_ok() {
                deleted += 1;
            }
        }
    }
    deleted
}

/// Why a queue file could not be cleaned.
#[derive(Debug, PartialEq)]
pub enum QueueCleanupError {
    /// A `null` where the old code read a property: the `TypeError` message
    /// it threw.
    Null(&'static str),
}

const NULL_STATE: &str = "Cannot read properties of null (reading 'pending')";
const NULL_ENTRY: &str = "Cannot read properties of null (reading 'processId')";

fn keep_entry(entry: &Json, process_ids: &HashSet<String>) -> Result<bool, QueueCleanupError> {
    if matches!(entry, Json::Null) {
        return Err(QueueCleanupError::Null(NULL_ENTRY));
    }
    let process_id = entry.get("processId");
    if !js::truthy(process_id) {
        return Ok(true);
    }
    Ok(matches!(process_id, Some(Json::Str(id)) if process_ids.contains(id)))
}

/// Drop `queue.json` `pending` / `history` entries whose `processId` is
/// not in `process_ids`, rewriting the file (pretty-printed, through a temp
/// file) only when something was removed. Returns how many were removed.
pub fn cleanup_stale_queue_entries(
    data_dir: &str,
    process_ids: &HashSet<String>,
) -> Result<u32, QueueCleanupError> {
    let queue_path = Path::new(data_dir).join("queue.json");
    let Ok(bytes) = fs::read(&queue_path) else { return Ok(0) };
    let Some(mut state) = js::parse(&String::from_utf8_lossy(&bytes)) else { return Ok(0) };
    if matches!(state, Json::Null) {
        return Err(QueueCleanupError::Null(NULL_STATE));
    }
    let mut removed = 0u32;
    for key in ["pending", "history"] {
        if let Some(Json::Arr(items)) = state.get(key) {
            let before = items.len();
            let mut kept: Vec<Json> = Vec::new();
            for entry in items {
                if keep_entry(entry, process_ids)? {
                    kept.push(entry.clone());
                }
            }
            removed += (before - kept.len()) as u32;
            js::set(&mut state, key, Json::Arr(kept));
        }
    }
    if removed > 0 {
        let mut tmp = queue_path.clone().into_os_string();
        tmp.push(".tmp");
        let written =
            fs::write(&tmp, js::pretty(&state)).and_then(|_| fs::rename(&tmp, &queue_path));
        if written.is_err() {
            let _ = fs::remove_file(&tmp);
        }
    }
    Ok(removed)
}
