//! N-API bindings for the schedule YAML coc writes (user schedules, repo
//! schedules, snapshot imports), the storage snapshot's `schedule_runs`
//! export and import, and the repo event diff.
//!
//! Values whose key order matters cross as JSON text. File writes for live
//! schedules run off the Node thread; the snapshot calls stay synchronous,
//! as their TypeScript callers are. Failures carry Node's `fs` error text
//! (`EISDIR: illegal operation on a directory, unlink '<path>'`).

use std::collections::HashSet;
use std::path::PathBuf;

use coc_base::store_owner::StoreId;
use coc_native_core::schedules::repo_event_diff::{self, DiffInput};
use coc_native_core::schedules::{store_service, yaml_store};
use coc_native_core::store::schedule_run;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Error, Result, Status, Task};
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

pub enum ScheduleFileOp {
    SaveSchedule { dir: PathBuf, entry: Json },
    SaveRepo { dir: PathBuf, entries: Vec<Json> },
    DeleteSchedule { dir: PathBuf, id: String },
    DeleteRepo { dir: PathBuf },
    WriteRepoSchedule { dir: PathBuf, stem: String, entry: Json, repo_id: String },
}

pub struct ScheduleFileTask(Option<ScheduleFileOp>);

impl Task for ScheduleFileTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<()> {
        let result = match self.0.take().expect("a task runs once") {
            ScheduleFileOp::SaveSchedule { dir, entry } => yaml_store::save_schedule(&dir, &entry),
            ScheduleFileOp::SaveRepo { dir, entries } => yaml_store::save_repo(&dir, &entries),
            ScheduleFileOp::DeleteSchedule { dir, id } => yaml_store::delete_schedule(&dir, &id),
            ScheduleFileOp::DeleteRepo { dir } => yaml_store::delete_repo_files(&dir),
            ScheduleFileOp::WriteRepoSchedule { dir, stem, entry, repo_id } => {
                yaml_store::write_repo_schedule(&dir, &stem, &entry, &repo_id)
            }
        };
        result.map_err(failure)
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> Result<()> {
        Ok(())
    }
}

/// The files belong to the `schedules` store, so only its owner writes them.
fn task(op: ScheduleFileOp) -> Result<AsyncTask<ScheduleFileTask>> {
    crate::store_owner::node_may_open(StoreId::Schedules)?;
    Ok(AsyncTask::new(ScheduleFileTask(Some(op))))
}

pub struct ScheduleStoreCallTask {
    data_dir: String,
    op: String,
    args: String,
}

impl Task for ScheduleStoreCallTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        Ok(store_service::call_json(&self.data_dir, &self.op, &self.args))
    }

    fn resolve(&mut self, _env: Env, output: String) -> Result<String> {
        Ok(output)
    }
}

/// Run one of `schedules::store_service`'s operations with JSON arguments;
/// resolves `{ answer }` or `{ error }` as JSON text. Throws when coc-server owns the `schedules`
/// store: call it over the internal channel then.
#[napi(ts_return_type = "Promise<string>")]
pub fn schedule_store_call_json(
    data_dir: String,
    op: String,
    args_json: String,
) -> Result<AsyncTask<ScheduleStoreCallTask>> {
    crate::store_owner::node_may_open(StoreId::Schedules)?;
    Ok(AsyncTask::new(ScheduleStoreCallTask { data_dir, op, args: args_json }))
}

/// Write `<dir>/<entry.id>.yaml` atomically (js-yaml output, width 120).
#[napi(ts_return_type = "Promise<void>")]
pub fn save_schedule_yaml(dir: String, entry_json: String) -> Result<AsyncTask<ScheduleFileTask>> {
    task(ScheduleFileOp::SaveSchedule { dir: dir.into(), entry: parse_json(&entry_json)? })
}

/// Write every entry of a repo and delete the other `*.yaml` files in `dir`;
/// an empty list removes the YAML files and the directory.
#[napi(ts_return_type = "Promise<void>")]
pub fn save_repo_schedule_yamls(
    dir: String,
    entries_json: String,
) -> Result<AsyncTask<ScheduleFileTask>> {
    task(ScheduleFileOp::SaveRepo { dir: dir.into(), entries: parse_array(&entries_json)? })
}

/// Delete `<dir>/<id>.yaml`; a missing file is fine.
#[napi(ts_return_type = "Promise<void>")]
pub fn delete_schedule_yaml(dir: String, id: String) -> Result<AsyncTask<ScheduleFileTask>> {
    task(ScheduleFileOp::DeleteSchedule { dir: dir.into(), id })
}

/// Delete every `*.yaml` in `dir`, then `dir` unless other files remain.
#[napi(ts_return_type = "Promise<void>")]
pub fn delete_repo_schedule_yamls(dir: String) -> Result<AsyncTask<ScheduleFileTask>> {
    task(ScheduleFileOp::DeleteRepo { dir: dir.into() })
}

/// Write a repo schedule's `.github/schedules/<stem>.yaml` into
/// `scheduleDir`; rejects with the `on:` block error for invalid triggers.
#[napi(ts_return_type = "Promise<void>")]
pub fn write_repo_schedule_yaml(
    schedule_dir: String,
    stem: String,
    entry_json: String,
    repo_id: String,
) -> Result<AsyncTask<ScheduleFileTask>> {
    task(ScheduleFileOp::WriteRepoSchedule {
        dir: schedule_dir.into(),
        stem,
        entry: parse_json(&entry_json)?,
        repo_id,
    })
}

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

// ============================================================================
// Repo event diff
// ============================================================================

#[napi(object)]
pub struct NativeRepoEventSnapshotLimits {
    pub retention_ms: f64,
    pub max_items: u32,
}

#[napi]
pub fn repo_event_snapshot_limits() -> NativeRepoEventSnapshotLimits {
    NativeRepoEventSnapshotLimits {
        retention_ms: repo_event_diff::SNAPSHOT_RETENTION_MS,
        max_items: repo_event_diff::MAX_SNAPSHOT_ITEMS as u32,
    }
}

/// `{ events, snapshot }` (JSON text) for one poll. `previousJson` is the
/// snapshot map and `pageJson` the items, as JSON text.
#[napi]
pub fn diff_repo_event_items(
    kind: String,
    repo: String,
    previous_json: String,
    page_json: String,
    new_since: String,
    now_ms: f64,
) -> Result<String> {
    let previous = match parse_json(&previous_json)? {
        Json::Obj(entries) => entries,
        _ => return Err(Error::new(Status::InvalidArg, "expected a JSON object")),
    };
    let page = parse_array(&page_json)?;
    let result = repo_event_diff::diff_repo_items(&DiffInput {
        kind: &kind,
        repo: &repo,
        previous: &previous,
        page: &page,
        new_since: &new_since,
        now_ms,
    })
    .map_err(failure)?;
    Ok(Json::Obj(vec![
        ("events".to_owned(), Json::Arr(result.events)),
        ("snapshot".to_owned(), Json::Obj(result.snapshot)),
    ])
    .stringify())
}
