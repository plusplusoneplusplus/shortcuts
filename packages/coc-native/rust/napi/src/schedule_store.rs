//! N-API bindings for the storage snapshot's schedule files and its
//! `schedule_runs` export and import.
//!
//! Values whose key order matters cross as JSON text. The calls are
//! synchronous, as their TypeScript callers are. Failures carry Node's `fs` error text
//! (`EISDIR: illegal operation on a directory, unlink '<path>'`).

use std::collections::HashSet;
use std::path::PathBuf;

use coc_native_core::schedules::yaml_store;
use coc_native_core::store::schedule_run;
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn failure(message: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, message.to_string())
}

fn parse_json(text: &str) -> Result<Json> {
    Json::parse(text).ok_or_else(|| Error::new(Status::InvalidArg, "invalid JSON"))
}

fn parse_array(text: &str) -> Result<Vec<Json>> {
    match parse_json(text)? {
        Json::Arr(items) => Ok(items),
        _ => Err(Error::new(Status::InvalidArg, "expected a JSON array")),
    }
}

// ============================================================================
// Schedule files
// ============================================================================

/// Restore a snapshot's schedule files into `dir` (js-yaml output, no
/// folding). With `existingIds` (a merge import) those ids are skipped.
#[napi]
pub fn write_snapshot_schedule_yamls(
    dir: String,
    schedules_json: String,
    existing_ids: Option<Vec<String>>,
) -> Result<()> {
    let schedules = parse_array(&schedules_json)?;
    let mut existing: Option<HashSet<String>> = existing_ids.map(|ids| ids.into_iter().collect());
    yaml_store::write_snapshot_schedules(&PathBuf::from(dir), &schedules, existing.as_mut())
        .map_err(failure)
}

// ============================================================================
// Snapshot schedule runs
// ============================================================================

/// Every run as the storage snapshot exports it, as JSON text:
/// `[[repoId, runs], ...]` in the order each repo's newest run appears.
#[napi]
pub fn snapshot_schedule_runs(database: &NativeDatabaseHandle) -> Result<String> {
    let groups = schedule_run::snapshot_runs_by_repo(&database.database).map_err(to_napi_error)?;
    let json = Json::Arr(
        groups
            .into_iter()
            .map(|(repo, runs)| Json::Arr(vec![Json::Str(repo), Json::Arr(runs)]))
            .collect(),
    );
    Ok(json.stringify())
}

/// Restore a snapshot's runs (JSON text) for a repository, replacing rows
/// with the same id.
#[napi]
pub fn import_snapshot_schedule_runs(
    database: &NativeDatabaseHandle,
    repo_id: String,
    runs_json: String,
) -> Result<()> {
    let runs = parse_array(&runs_json)?;
    schedule_run::import_snapshot_runs(&database.database, &repo_id, &runs).map_err(to_napi_error)
}

#[napi]
pub fn count_schedule_runs(database: &NativeDatabaseHandle) -> Result<f64> {
    schedule_run::count_runs(&database.database).map_err(to_napi_error)
}

#[napi]
pub fn delete_all_schedule_runs(database: &NativeDatabaseHandle) -> Result<()> {
    schedule_run::delete_all_runs(&database.database).map_err(to_napi_error)
}
