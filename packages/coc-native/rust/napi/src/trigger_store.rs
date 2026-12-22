//! N-API bindings for the trigger store (`triggers` rows) over the shared
//! database. Synchronous on the writer connection, so calls join an
//! enclosing `NativeDatabase.transaction`. coc serializes and parses the
//! JSON columns.

use coc_native_core::store::trigger::{self, TriggerRecord};
use napi::Result;
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

/// One `triggers` row; `event`, `action`, `binding` and `delivery` are JSON text.
#[napi(object)]
pub struct NativeTriggerRecord {
    pub id: String,
    pub workspace_id: String,
    pub process_id: String,
    pub status: String,
    pub event: String,
    pub action: String,
    pub in_flight: bool,
    pub created_at: String,
    /// `null` never expires.
    pub expires_at: Option<String>,
    pub last_tick_at: Option<String>,
    pub next_tick_at: Option<String>,
    pub revision: f64,
    pub binding: Option<String>,
    pub outcome: Option<String>,
    pub outcome_reason: Option<String>,
    pub delivery: Option<String>,
}

fn to_core(record: NativeTriggerRecord) -> TriggerRecord {
    TriggerRecord {
        id: record.id,
        workspace_id: record.workspace_id,
        process_id: record.process_id,
        status: record.status,
        event: record.event,
        action: record.action,
        in_flight: record.in_flight,
        created_at: record.created_at,
        expires_at: record.expires_at,
        last_tick_at: record.last_tick_at,
        next_tick_at: record.next_tick_at,
        revision: record.revision,
        binding: record.binding,
        outcome: record.outcome,
        outcome_reason: record.outcome_reason,
        delivery: record.delivery,
    }
}

fn to_js(record: TriggerRecord) -> NativeTriggerRecord {
    NativeTriggerRecord {
        id: record.id,
        workspace_id: record.workspace_id,
        process_id: record.process_id,
        status: record.status,
        event: record.event,
        action: record.action,
        in_flight: record.in_flight,
        created_at: record.created_at,
        expires_at: record.expires_at,
        last_tick_at: record.last_tick_at,
        next_tick_at: record.next_tick_at,
        revision: record.revision,
        binding: record.binding,
        outcome: record.outcome,
        outcome_reason: record.outcome_reason,
        delivery: record.delivery,
    }
}

fn to_js_all(records: Vec<TriggerRecord>) -> Vec<NativeTriggerRecord> {
    records.into_iter().map(to_js).collect()
}

/// The trigger store's queries over one shared `NativeDatabaseHandle`.
#[napi]
pub struct NativeTriggerStoreHandle {
    database: coc_native_core::sqlite::Database,
}

#[napi]
impl NativeTriggerStoreHandle {
    /// Opens the store, creating the table (and the to-do columns) when missing.
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        let database = database.database.clone();
        trigger::ensure_table(&database).map_err(to_napi_error)?;
        Ok(Self { database })
    }

    /// Insert a trigger; an active one throws once the server-wide limit is reached.
    #[napi]
    pub fn insert(&self, record: NativeTriggerRecord) -> Result<()> {
        trigger::insert(&self.database, &to_core(record)).map_err(to_napi_error)
    }

    #[napi]
    pub fn update(&self, record: NativeTriggerRecord) -> Result<()> {
        trigger::update(&self.database, &to_core(record)).map_err(to_napi_error)
    }

    /// Write only while the stored revision is still `expectedRevision`.
    #[napi]
    pub fn update_if_revision(
        &self,
        record: NativeTriggerRecord,
        expected_revision: f64,
    ) -> Result<bool> {
        trigger::update_if_revision(&self.database, &to_core(record), expected_revision)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_by_id(&self, id: String) -> Result<Option<NativeTriggerRecord>> {
        trigger::get_by_id(&self.database, &id).map(|found| found.map(to_js)).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_by_process(&self, process_id: String) -> Result<Vec<NativeTriggerRecord>> {
        trigger::get_by_process(&self.database, &process_id).map(to_js_all).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_by_workspace(&self, workspace_id: String) -> Result<Vec<NativeTriggerRecord>> {
        trigger::get_by_workspace(&self.database, &workspace_id)
            .map(to_js_all)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_active(&self) -> Result<Vec<NativeTriggerRecord>> {
        trigger::get_active(&self.database).map(to_js_all).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_all(&self) -> Result<Vec<NativeTriggerRecord>> {
        trigger::get_all(&self.database).map(to_js_all).map_err(to_napi_error)
    }

    #[napi]
    pub fn delete(&self, id: String) -> Result<bool> {
        trigger::delete(&self.database, &id).map_err(to_napi_error)
    }

    #[napi]
    pub fn count_active(&self) -> Result<f64> {
        trigger::count_active(&self.database).map(|count| count as f64).map_err(to_napi_error)
    }

    /// Take the SQLite writer inside an open transaction.
    #[napi]
    pub fn reserve_writer(&self) -> Result<()> {
        trigger::reserve_writer(&self.database).map_err(to_napi_error)
    }
}

/// The PR auto-repair ledger (`pr_auto_repair_armed`) over one shared
/// `NativeDatabaseHandle`: which (origin, PR, task) a project thread's PR
/// monitor was auto-armed for.
#[napi]
pub struct NativePrAutoRepairLedgerHandle {
    database: coc_native_core::sqlite::Database,
}

#[napi]
impl NativePrAutoRepairLedgerHandle {
    /// Opens the ledger, creating its table when missing.
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        let database = database.database.clone();
        trigger::ensure_auto_repair_table(&database).map_err(to_napi_error)?;
        Ok(Self { database })
    }

    #[napi]
    pub fn has(&self, origin_id: String, pr_id: String, task_id: String) -> Result<bool> {
        trigger::auto_repair_armed(&self.database, &origin_id, &pr_id, &task_id)
            .map_err(to_napi_error)
    }

    /// Record an auto-arm; an existing row is kept.
    #[napi]
    pub fn record(
        &self,
        origin_id: String,
        pr_id: String,
        task_id: String,
        armed_at: String,
    ) -> Result<()> {
        trigger::record_auto_repair(&self.database, &origin_id, &pr_id, &task_id, &armed_at)
            .map_err(to_napi_error)
    }
}
