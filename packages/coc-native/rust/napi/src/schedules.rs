//! N-API bindings for coc's crons and wakeups: their stores, and the cron
//! tick and lifecycle rules.
//!
//! Stores are synchronous on the shared database's writer connection, like
//! the process store.

use coc_native_core::schedules::cron_policy::{
    self, CronSkipReason, CronTickAction, CronTickInput, CronTickOutcome,
};
use coc_native_core::sqlite::Database;
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn failure(message: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, message.to_string())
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
