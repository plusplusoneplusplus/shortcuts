//! N-API bindings for coc's crons, wakeups and repo schedules: the cron,
//! wakeup and schedule-run stores, the cron tick and lifecycle rules, repo
//! schedule files and their machine-local overrides.
//!
//! Stores are synchronous on the shared database's writer connection, like
//! the process store. Override files are small and their TypeScript callers
//! synchronous, so they are read and written synchronously too, as before.
//! JSON values whose key order matters (parsed YAML, overrides, `on:` blocks)
//! cross as JSON text.

use std::path::Path;

use coc_base::store_owner::StoreId;
use coc_native_core::schedules::cron_policy::{
    self, CronResume, CronSkipReason, CronTickAction, CronTickInput, CronTickOutcome,
};
use coc_native_core::schedules::repo_file::{self, RepoScheduleFile};
use coc_native_core::schedules::repo_on;
use coc_native_core::schedules::repo_overrides::{self, OverrideField};
use coc_native_core::sqlite::Database;
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use coc_native_core::store::schedule_run::{self, ScheduleRunGroup, ScheduleRunRow};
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

// ============================================================================
// Crons
// ============================================================================

/// A `crons` row. Absent optional fields are `null` in the database.
#[napi(object)]
pub struct NativeCronEntry {
    pub id: String,
    pub process_id: String,
    pub description: String,
    pub interval_ms: f64,
    pub status: String,
    pub created_at: String,
    pub last_tick_at: Option<String>,
    pub next_tick_at: Option<String>,
    pub tick_count: f64,
    pub consecutive_failures: f64,
    pub expires_at: String,
    pub paused_reason: Option<String>,
    pub prompt: String,
    pub model: Option<String>,
    pub workspace_id: Option<String>,
}

impl From<NativeCronEntry> for CronRecord {
    fn from(entry: NativeCronEntry) -> Self {
        Self {
            id: entry.id,
            process_id: entry.process_id,
            description: entry.description,
            interval_ms: entry.interval_ms,
            status: entry.status,
            created_at: entry.created_at,
            last_tick_at: entry.last_tick_at,
            next_tick_at: entry.next_tick_at,
            tick_count: entry.tick_count,
            consecutive_failures: entry.consecutive_failures,
            expires_at: entry.expires_at,
            paused_reason: entry.paused_reason,
            prompt: entry.prompt,
            model: entry.model,
            workspace_id: entry.workspace_id,
        }
    }
}

impl From<CronRecord> for NativeCronEntry {
    fn from(record: CronRecord) -> Self {
        Self {
            id: record.id,
            process_id: record.process_id,
            description: record.description,
            interval_ms: record.interval_ms,
            status: record.status,
            created_at: record.created_at,
            last_tick_at: record.last_tick_at,
            next_tick_at: record.next_tick_at,
            tick_count: record.tick_count,
            consecutive_failures: record.consecutive_failures,
            expires_at: record.expires_at,
            paused_reason: record.paused_reason,
            prompt: record.prompt,
            model: record.model,
            workspace_id: record.workspace_id,
        }
    }
}

fn cron_list(records: Vec<CronRecord>) -> Vec<NativeCronEntry> {
    records.into_iter().map(NativeCronEntry::from).collect()
}

/// The cron store over one shared `NativeDatabaseHandle`. Creating it
/// creates the `crons` table, its indexes and the `workspace_id` column.
#[napi]
pub struct NativeCronStoreHandle {
    database: Database,
}

#[napi]
impl NativeCronStoreHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        cron::ensure_crons_table(&database.database).map_err(to_napi_error)?;
        Ok(Self { database: database.database.clone() })
    }

    /// Insert a cron; an active one past the server-wide limit (50) throws.
    #[napi]
    pub fn insert(&self, cron: NativeCronEntry) -> Result<()> {
        cron::insert_cron(&self.database, &cron.into()).map_err(to_napi_error)
    }

    #[napi]
    pub fn update(&self, cron: NativeCronEntry) -> Result<()> {
        cron::update_cron(&self.database, &cron.into()).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_by_id(&self, id: String) -> Result<Option<NativeCronEntry>> {
        cron::get_cron(&self.database, &id)
            .map(|found| found.map(Into::into))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_by_process(&self, process_id: String) -> Result<Vec<NativeCronEntry>> {
        cron::crons_by_process(&self.database, &process_id).map(cron_list).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_by_workspace(&self, workspace_id: String) -> Result<Vec<NativeCronEntry>> {
        cron::crons_by_workspace(&self.database, &workspace_id)
            .map(cron_list)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_active(&self) -> Result<Vec<NativeCronEntry>> {
        cron::active_crons(&self.database).map(cron_list).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_all(&self) -> Result<Vec<NativeCronEntry>> {
        cron::all_crons(&self.database).map(cron_list).map_err(to_napi_error)
    }
}

// ============================================================================
// Wakeups
// ============================================================================

#[napi(object)]
pub struct NativeWakeupEntry {
    pub id: String,
    pub process_id: String,
    pub prompt: String,
    pub model: Option<String>,
    pub status: String,
    pub created_at: String,
    pub fires_at: String,
    pub fired_at: Option<String>,
    pub failure_reason: Option<String>,
    pub workspace_id: Option<String>,
}

impl From<NativeWakeupEntry> for WakeupRecord {
    fn from(entry: NativeWakeupEntry) -> Self {
        Self {
            id: entry.id,
            process_id: entry.process_id,
            prompt: entry.prompt,
            model: entry.model,
            status: entry.status,
            created_at: entry.created_at,
            fires_at: entry.fires_at,
            fired_at: entry.fired_at,
            failure_reason: entry.failure_reason,
            workspace_id: entry.workspace_id,
        }
    }
}

impl From<WakeupRecord> for NativeWakeupEntry {
    fn from(record: WakeupRecord) -> Self {
        Self {
            id: record.id,
            process_id: record.process_id,
            prompt: record.prompt,
            model: record.model,
            status: record.status,
            created_at: record.created_at,
            fires_at: record.fires_at,
            fired_at: record.fired_at,
            failure_reason: record.failure_reason,
            workspace_id: record.workspace_id,
        }
    }
}

fn wakeup_list(records: Vec<WakeupRecord>) -> Vec<NativeWakeupEntry> {
    records.into_iter().map(NativeWakeupEntry::from).collect()
}

/// The wakeup store over one shared `NativeDatabaseHandle`. Creating it
/// creates the `wakeups` table and its indexes.
#[napi]
pub struct NativeWakeupStoreHandle {
    database: Database,
}

#[napi]
impl NativeWakeupStoreHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        cron::ensure_wakeups_table(&database.database).map_err(to_napi_error)?;
        Ok(Self { database: database.database.clone() })
    }

    #[napi]
    pub fn insert(&self, wakeup: NativeWakeupEntry) -> Result<()> {
        cron::insert_wakeup(&self.database, &wakeup.into()).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_by_id(&self, id: String) -> Result<Option<NativeWakeupEntry>> {
        cron::get_wakeup(&self.database, &id)
            .map(|found| found.map(Into::into))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_by_process(&self, process_id: String) -> Result<Vec<NativeWakeupEntry>> {
        cron::wakeups_by_process(&self.database, &process_id)
            .map(wakeup_list)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_by_workspace(&self, workspace_id: String) -> Result<Vec<NativeWakeupEntry>> {
        cron::wakeups_by_workspace(&self.database, &workspace_id)
            .map(wakeup_list)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_pending(&self) -> Result<Vec<NativeWakeupEntry>> {
        cron::pending_wakeups(&self.database).map(wakeup_list).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_all(&self) -> Result<Vec<NativeWakeupEntry>> {
        cron::all_wakeups(&self.database).map(wakeup_list).map_err(to_napi_error)
    }

    #[napi]
    pub fn mark_fired(&self, id: String, fired_at: String) -> Result<bool> {
        cron::mark_wakeup_fired(&self.database, &id, &fired_at).map_err(to_napi_error)
    }

    #[napi]
    pub fn mark_failed(
        &self,
        id: String,
        failure_reason: String,
        fired_at: String,
    ) -> Result<bool> {
        cron::mark_wakeup_failed(&self.database, &id, &failure_reason, &fired_at)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn cancel(&self, id: String) -> Result<bool> {
        cron::cancel_wakeup(&self.database, &id).map_err(to_napi_error)
    }

    #[napi]
    pub fn prune_terminal_before(&self, cutoff_iso: String) -> Result<f64> {
        cron::prune_terminal_wakeups(&self.database, &cutoff_iso)
            .map(|count| count as f64)
            .map_err(to_napi_error)
    }
}

// ============================================================================
// Schedule runs
// ============================================================================

#[napi(object)]
pub struct NativeScheduleRun {
    pub id: String,
    pub schedule_id: String,
    pub repo_id: String,
    pub started_at: String,
    pub completed_at: Option<String>,
    pub status: String,
    pub trigger: String,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub duration_ms: Option<f64>,
    pub process_id: Option<String>,
    pub task_id: Option<String>,
}

impl From<NativeScheduleRun> for ScheduleRunRow {
    fn from(run: NativeScheduleRun) -> Self {
        Self {
            id: run.id,
            schedule_id: run.schedule_id,
            repo_id: run.repo_id,
            started_at: run.started_at,
            completed_at: run.completed_at,
            status: run.status,
            trigger: run.trigger,
            summary: run.summary,
            error: run.error,
            duration_ms: run.duration_ms,
            process_id: run.process_id,
            task_id: run.task_id,
        }
    }
}

impl From<ScheduleRunRow> for NativeScheduleRun {
    fn from(run: ScheduleRunRow) -> Self {
        Self {
            id: run.id,
            schedule_id: run.schedule_id,
            repo_id: run.repo_id,
            started_at: run.started_at,
            completed_at: run.completed_at,
            status: run.status,
            trigger: run.trigger,
            summary: run.summary,
            error: run.error,
            duration_ms: run.duration_ms,
            process_id: run.process_id,
            task_id: run.task_id,
        }
    }
}

/// One schedule's runs, newest first.
#[napi(object)]
pub struct NativeScheduleRunGroup {
    pub repo_id: String,
    pub schedule_id: String,
    pub runs: Vec<NativeScheduleRun>,
}

impl From<ScheduleRunGroup> for NativeScheduleRunGroup {
    fn from(group: ScheduleRunGroup) -> Self {
        Self {
            repo_id: group.repo_id,
            schedule_id: group.schedule_id,
            runs: group.runs.into_iter().map(Into::into).collect(),
        }
    }
}

/// Schedule run history over one shared `NativeDatabaseHandle`, trimmed to
/// `maxRuns` (default 100) per repository.
#[napi]
pub struct NativeScheduleRunStoreHandle {
    database: Database,
    max_runs: usize,
}

#[napi]
impl NativeScheduleRunStoreHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle, max_runs: Option<u32>) -> Self {
        Self {
            database: database.database.clone(),
            max_runs: max_runs.map_or(schedule_run::MAX_RUNS_DEFAULT, |max| max as usize),
        }
    }

    #[napi]
    pub fn upsert(&self, run: NativeScheduleRun) -> Result<()> {
        schedule_run::upsert_run(&self.database, &run.into()).map_err(to_napi_error)
    }

    /// Every run grouped by repository and schedule, newest first.
    #[napi]
    pub fn load_all(&self) -> Result<Vec<NativeScheduleRunGroup>> {
        schedule_run::load_all_runs(&self.database)
            .map(|groups| groups.into_iter().map(Into::into).collect())
            .map_err(to_napi_error)
    }

    /// Drop a repository's oldest finished runs past the limit.
    #[napi]
    pub fn trim(&self, repo_id: String) -> Result<()> {
        schedule_run::trim_runs(&self.database, &repo_id, self.max_runs).map_err(to_napi_error)
    }
}

// ============================================================================
// Cron rules
// ============================================================================

#[napi(object)]
pub struct NativeCronTickInput {
    pub status: String,
    /// `Date.parse(expiresAt)`; `NaN` never expires.
    pub expires_at_ms: f64,
    pub now_ms: f64,
    pub wakeup_count: f64,
    pub inflight: bool,
    pub process_status: Option<String>,
}

/// `skip-inactive`, `expire`, `pause` (with `reason`), `skip-inflight`,
/// `skip-running` or `enqueue`.
#[napi(object)]
pub struct NativeCronTickAction {
    pub action: String,
    pub reason: Option<String>,
}

/// What a tick of a cron in this state does.
#[napi]
pub fn cron_tick_action(input: NativeCronTickInput) -> NativeCronTickAction {
    let action = cron_policy::cron_tick_action(&CronTickInput {
        status: input.status,
        expires_at_ms: input.expires_at_ms,
        now_ms: input.now_ms,
        wakeup_count: input.wakeup_count,
        inflight: input.inflight,
        process_status: input.process_status,
    });
    let (action, reason) = match action {
        CronTickAction::SkipInactive => ("skip-inactive", None),
        CronTickAction::Expire => ("expire", None),
        CronTickAction::Pause(reason) => ("pause", Some(reason)),
        CronTickAction::Reschedule(CronSkipReason::Inflight) => ("skip-inflight", None),
        CronTickAction::Reschedule(CronSkipReason::ProcessRunning) => ("skip-running", None),
        CronTickAction::Enqueue => ("enqueue", None),
    };
    NativeCronTickAction { action: action.to_owned(), reason }
}

/// A cron after a change, what the change did, and the error to report.
#[napi(object)]
pub struct NativeCronChange {
    pub cron: NativeCronEntry,
    pub outcome: String,
    pub error: Option<String>,
}

fn change(cron: CronRecord, outcome: &str, error: Option<String>) -> NativeCronChange {
    NativeCronChange { cron: cron.into(), outcome: outcome.to_owned(), error }
}

/// Count a finished tick: outcome `ignored`, `paused` or `reschedule`.
#[napi]
pub fn complete_cron_tick(
    cron: NativeCronEntry,
    success: bool,
    now_ms: f64,
) -> Result<NativeCronChange> {
    let mut cron: CronRecord = cron.into();
    let outcome = cron_policy::complete_cron_tick(&mut cron, success, now_ms).map_err(failure)?;
    let outcome = match outcome {
        CronTickOutcome::Ignored => "ignored",
        CronTickOutcome::Paused => "paused",
        CronTickOutcome::Reschedule => "reschedule",
    };
    Ok(change(cron, outcome, None))
}

/// Pause a cron (outcome `paused`). With `requireActive`, a cron that is not
/// active is left as is (outcome `refused`, with the error).
#[napi]
pub fn pause_cron_entry(
    cron: NativeCronEntry,
    reason: String,
    require_active: bool,
) -> NativeCronChange {
    let mut cron: CronRecord = cron.into();
    if !require_active {
        cron_policy::pause_cron(&mut cron, &reason);
        return change(cron, "paused", None);
    }
    match cron_policy::pause_active_cron(&mut cron, &reason) {
        Ok(()) => change(cron, "paused", None),
        Err(error) => change(cron, "refused", Some(error)),
    }
}

#[napi]
pub fn expire_cron_entry(cron: NativeCronEntry) -> NativeCronChange {
    let mut cron: CronRecord = cron.into();
    cron_policy::expire_cron(&mut cron);
    change(cron, "expired", None)
}

#[napi]
pub fn cancel_cron_entry(cron: NativeCronEntry) -> NativeCronChange {
    let mut cron: CronRecord = cron.into();
    cron_policy::cancel_cron(&mut cron);
    change(cron, "cancelled", None)
}

/// Resume a paused cron: outcome `resumed`, `expired` (with an error) or
/// `refused` (not paused; with an error).
#[napi]
pub fn resume_cron_entry(
    cron: NativeCronEntry,
    now_ms: f64,
    expires_at_ms: f64,
) -> Result<NativeCronChange> {
    let mut cron: CronRecord = cron.into();
    Ok(match cron_policy::resume_cron(&mut cron, now_ms, expires_at_ms).map_err(failure)? {
        CronResume::Resumed => change(cron, "resumed", None),
        CronResume::Expired(error) => change(cron, "expired", Some(error)),
        CronResume::Refused(error) => change(cron, "refused", Some(error)),
    })
}

/// Milliseconds until a wakeup at `Date.parse(firesAt)` is due, never negative.
#[napi]
pub fn wakeup_delay_ms(fires_at_ms: f64, now_ms: f64) -> f64 {
    cron_policy::wakeup_delay_ms(fires_at_ms, now_ms)
}

#[napi(object)]
pub struct NativeWakeupTimes {
    pub created_at: String,
    pub fires_at: String,
}

/// A new wakeup's `createdAt` (now) and `firesAt` (now plus the delay).
#[napi]
pub fn wakeup_times(now_ms: f64, delay_ms: f64) -> Result<NativeWakeupTimes> {
    let (created_at, fires_at) = cron_policy::wakeup_times(now_ms, delay_ms).map_err(failure)?;
    Ok(NativeWakeupTimes { created_at, fires_at })
}

// ============================================================================
// Repo schedule files
// ============================================================================

/// Parse an `on:` block given as JSON text: `{ ok: true, value: { cron?,
/// events } }` or `{ ok: false, error }`, as JSON text.
#[napi]
pub fn parse_repo_schedule_on_block(raw_json: String) -> Result<String> {
    let raw = parse_json(&raw_json)?;
    let result = match repo_on::parse_on_block(&raw) {
        Ok(triggers) => {
            let mut value = Vec::new();
            if let Some(cron) = triggers.cron {
                value.push(("cron".to_owned(), Json::Str(cron)));
            }
            value.push(("events".to_owned(), Json::Arr(triggers.events)));
            Json::Obj(vec![
                ("ok".to_owned(), Json::Bool(true)),
                ("value".to_owned(), Json::Obj(value)),
            ])
        }
        Err(error) => Json::Obj(vec![
            ("ok".to_owned(), Json::Bool(false)),
            ("error".to_owned(), Json::Str(error)),
        ]),
    };
    Ok(result.stringify())
}

fn events(events_json: Option<String>) -> Result<Vec<Json>> {
    match events_json.as_deref().map(parse_json).transpose()? {
        Some(Json::Arr(items)) => Ok(items),
        _ => Ok(Vec::new()),
    }
}

/// Why a repo schedule file can't hold these event triggers (JSON text), or
/// `null`.
#[napi]
pub fn repo_schedule_on_block_error(events_json: Option<String>) -> Result<Option<String>> {
    Ok(repo_on::repo_on_block_error(&events(events_json)?))
}

/// The `on:` block (JSON text) for a timer and event triggers, or `null`
/// when there are neither.
#[napi]
pub fn to_repo_schedule_on_block(
    cron: Option<String>,
    events_json: Option<String>,
) -> Result<Option<String>> {
    Ok(repo_on::to_on_block(cron.as_deref(), &events(events_json)?).map(|block| block.stringify()))
}

/// The id of the schedule a `.github/schedules/` file defines.
#[napi]
pub fn repo_schedule_id(file: String) -> String {
    repo_file::repo_schedule_id(&file)
}

/// `kind` is `entry` (with `entryJson`), `ignored`, `top-level-triggers` or
/// `invalid-on` (with `error`).
#[napi(object)]
pub struct NativeRepoScheduleFile {
    pub kind: String,
    pub entry_json: Option<String>,
    pub error: Option<String>,
}

/// A parsed schedule file (JSON text) to a schedule entry. `statusJson` is
/// the override status as JSON text (`null` for none).
#[napi]
pub fn repo_schedule_from_file(
    file: String,
    parsed_json: String,
    status_json: String,
    now_ms: f64,
) -> Result<NativeRepoScheduleFile> {
    let parsed = parse_json(&parsed_json)?;
    let status = parse_json(&status_json)?;
    let result =
        repo_file::repo_schedule_from_file(&file, &parsed, &status, now_ms).map_err(failure)?;
    let (kind, entry_json, error) = match result {
        RepoScheduleFile::Entry(entry) => ("entry", Some(entry.stringify()), None),
        RepoScheduleFile::Ignored => ("ignored", None, None),
        RepoScheduleFile::TopLevelTriggers => ("top-level-triggers", None, None),
        RepoScheduleFile::InvalidOn(error) => ("invalid-on", None, Some(error)),
    };
    Ok(NativeRepoScheduleFile { kind: kind.to_owned(), entry_json, error })
}

// ============================================================================
// Repo schedule overrides
// ============================================================================

/// The overrides file's value as JSON text; `{}` when it is missing or
/// unreadable.
#[napi]
pub fn load_repo_schedule_overrides(path: String) -> String {
    repo_overrides::load_overrides(Path::new(&path)).stringify()
}

/// Write the overrides (JSON text) atomically.
#[napi]
pub fn save_repo_schedule_overrides(path: String, overrides_json: String) -> Result<()> {
    crate::store_owner::node_may_open(StoreId::Schedules)?;
    let overrides = parse_json(&overrides_json)?;
    repo_overrides::save_overrides(Path::new(&path), &overrides).map_err(failure)
}

/// Set (or clear, with `null`) a schedule's `status` or `api` override.
#[napi]
pub fn set_repo_schedule_override(
    path: String,
    schedule_id: String,
    field: String,
    value_json: Option<String>,
) -> Result<()> {
    crate::store_owner::node_may_open(StoreId::Schedules)?;
    let field = match field.as_str() {
        "status" => OverrideField::Status,
        "api" => OverrideField::Api,
        other => {
            return Err(Error::new(Status::InvalidArg, format!("unknown override field: {other}")))
        }
    };
    let value = value_json.as_deref().map(parse_json).transpose()?;
    repo_overrides::patch_override(Path::new(&path), &schedule_id, field, value).map_err(failure)
}

/// Drop a schedule's override.
#[napi]
pub fn remove_repo_schedule_override(path: String, schedule_id: String) -> Result<()> {
    crate::store_owner::node_may_open(StoreId::Schedules)?;
    repo_overrides::remove_override(Path::new(&path), &schedule_id).map_err(failure)
}
