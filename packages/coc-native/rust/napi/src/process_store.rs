//! N-API bindings for the process database schema and the process store's
//! row queries.
//!
//! Every method is synchronous and runs on the shared database's writer
//! connection, exactly like the prepared statements it replaces, so it joins
//! an enclosing `NativeDatabase.transaction`. Rows cross as plain SQLite rows;
//! forge maps them to domain objects.

use coc_native_core::sqlite::{Database, Row};
use coc_native_core::store::process::{self, HistoryPage, ProcessRecord};
use coc_native_core::store::schema;
use napi::Result;
use napi_derive::napi;

use crate::sqlite::{
    process_read_filter, to_core_value, to_js_row, to_js_rows, to_napi_error, JsSqliteRow,
    JsSqliteValue, NativeDatabaseHandle, NativeProcessReadFilter,
};

/// Apply the process database schema and migrations, then stamp the current
/// `user_version`. A database below the supported floor is refused, before
/// anything is written, with a `[sqlite-schema:too-old:<version>]` error.
#[napi]
pub fn initialize_process_database(database: &NativeDatabaseHandle) -> Result<()> {
    schema::initialize(&database.database).map_err(to_napi_error)
}

#[napi(object)]
pub struct NativeProcessSchemaInfo {
    pub version: i64,
    pub min_supported_version: i64,
}

/// The schema version `initializeProcessDatabase` stamps and the oldest one
/// it upgrades.
#[napi]
pub fn process_schema_info() -> NativeProcessSchemaInfo {
    NativeProcessSchemaInfo {
        version: schema::SCHEMA_VERSION,
        min_supported_version: schema::MIN_SUPPORTED_SCHEMA_VERSION,
    }
}

#[napi(object)]
pub struct NativeProcessRecord {
    #[napi(ts_type = "Record<string, number | string | Buffer | null>")]
    pub process: JsSqliteRow,
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub turns: Vec<JsSqliteRow>,
}

#[napi(object)]
pub struct NativeProcessHistoryPage {
    #[napi(ts_type = "Record<string, number | string | Buffer | null>")]
    pub process: JsSqliteRow,
    /// Oldest first.
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub turns: Vec<JsSqliteRow>,
    pub total_turns: f64,
    pub has_more: bool,
}

#[napi(object)]
pub struct NativePendingAskUserCount {
    pub process_id: String,
    pub count: f64,
}

#[napi(object)]
pub struct NativePinOrderEntry {
    pub id: String,
    pub pinned_at: String,
}

#[napi(object)]
pub struct NativeSeenEntry {
    pub process_id: String,
    /// `null` marks the process unseen.
    pub seen_at: Option<String>,
}

fn record(record: ProcessRecord) -> NativeProcessRecord {
    NativeProcessRecord { process: to_js_row(record.process), turns: to_js_rows(record.turns) }
}

fn history(page: HistoryPage) -> NativeProcessHistoryPage {
    NativeProcessHistoryPage {
        process: to_js_row(page.process),
        turns: to_js_rows(page.turns),
        total_turns: page.total_turns as f64,
        has_more: page.has_more,
    }
}

fn core_row(row: JsSqliteRow) -> Row {
    row.into_iter().map(|(name, value)| (name, to_core_value(value))).collect()
}

/// The process store's queries over one shared `NativeDatabaseHandle`.
#[napi]
pub struct NativeProcessStoreHandle {
    database: Database,
}

#[napi]
impl NativeProcessStoreHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Self {
        Self { database: database.database.clone() }
    }

    /// Insert a process and its turns in one transaction.
    #[napi(
        ts_args_type = "process: Record<string, number | string | Buffer | null>, turns: Array<Record<string, number | string | Buffer | null>>"
    )]
    pub fn insert_process(&self, process: JsSqliteRow, turns: Vec<JsSqliteRow>) -> Result<()> {
        let turns = turns.into_iter().map(core_row).collect::<Vec<_>>();
        process::insert_process(&self.database, &core_row(process), &turns).map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Record<string, number | string | Buffer | null> | null")]
    pub fn get_process_row(&self, id: String) -> Result<Option<JsSqliteRow>> {
        process::get_process_row(&self.database, &id)
            .map(|row| row.map(to_js_row))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_process(&self, id: String) -> Result<Option<NativeProcessRecord>> {
        process::get_process(&self.database, &id)
            .map(|found| found.map(record))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_process_by_sdk_session_id(
        &self,
        sdk_session_id: String,
    ) -> Result<Option<NativeProcessRecord>> {
        process::get_process_by_sdk_session_id(&self.database, &sdk_session_id)
            .map(|found| found.map(record))
            .map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub fn get_turn_rows(&self, process_id: String) -> Result<Vec<JsSqliteRow>> {
        process::get_turn_rows(&self.database, &process_id).map(to_js_rows).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_sdk_session_ids(&self, workspace_id: String) -> Result<Vec<String>> {
        process::get_sdk_session_ids(&self.database, &workspace_id).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_pending_ask_user_counts(
        &self,
        process_ids: Vec<String>,
    ) -> Result<Vec<NativePendingAskUserCount>> {
        process::get_pending_ask_user_counts(&self.database, &process_ids)
            .map(|counts| {
                counts
                    .into_iter()
                    .map(|(process_id, count)| NativePendingAskUserCount {
                        process_id,
                        count: count as f64,
                    })
                    .collect()
            })
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_process_history(
        &self,
        id: String,
        workspace_id: Option<String>,
        limit: i64,
        before_turn_index: Option<i64>,
    ) -> Result<Option<NativeProcessHistoryPage>> {
        process::get_process_history(
            &self.database,
            &id,
            workspace_id.as_deref(),
            limit,
            before_turn_index,
        )
        .map(|page| page.map(history))
        .map_err(to_napi_error)
    }

    #[napi]
    pub fn count_processes(&self, filter: Option<NativeProcessReadFilter>) -> Result<f64> {
        process::count_processes(&self.database, &process_read_filter(filter))
            .map(|count| count as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_process_ids(&self, filter: Option<NativeProcessReadFilter>) -> Result<Vec<String>> {
        process::get_process_ids(&self.database, &process_read_filter(filter))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn clear_processes(&self, filter: Option<NativeProcessReadFilter>) -> Result<f64> {
        process::clear_processes(&self.database, &process_read_filter(filter))
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn delete_process(&self, id: String) -> Result<f64> {
        process::delete_process(&self.database, &id)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// Assign `columns[i] = values[i]`; `syncSessionId` also moves the active
    /// provider binding's `sessionId`. Unknown columns are rejected.
    #[napi(
        ts_args_type = "id: string, columns: string[], values: Array<number | string | Buffer | null>, syncSessionId?: string | null"
    )]
    pub fn update_process(
        &self,
        id: String,
        columns: Vec<String>,
        values: Vec<JsSqliteValue>,
        sync_session_id: Option<String>,
    ) -> Result<f64> {
        if columns.len() != values.len() {
            return Err(napi::Error::new(
                napi::Status::InvalidArg,
                "process update columns and values must have the same length",
            ));
        }
        let assignments =
            columns.into_iter().zip(values.into_iter().map(to_core_value)).collect::<Vec<_>>();
        process::update_process(&self.database, &id, &assignments, sync_session_id.as_deref())
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn set_process_pinned(&self, id: String, pinned_at: Option<String>) -> Result<f64> {
        process::set_process_pinned(&self.database, &id, pinned_at.as_deref())
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn set_pin_order(
        &self,
        workspace_id: String,
        entries: Vec<NativePinOrderEntry>,
    ) -> Result<Vec<String>> {
        let entries =
            entries.into_iter().map(|entry| (entry.id, entry.pinned_at)).collect::<Vec<_>>();
        process::set_pin_order(&self.database, &workspace_id, &entries).map_err(to_napi_error)
    }

    #[napi]
    pub fn set_processes_archived(&self, ids: Vec<String>, archived: bool) -> Result<f64> {
        process::set_processes_archived(&self.database, &ids, archived)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub fn get_pinned_process_rows(&self, workspace_id: String) -> Result<Vec<JsSqliteRow>> {
        process::get_pinned_process_rows(&self.database, &workspace_id)
            .map(to_js_rows)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn set_turn_deleted(
        &self,
        process_id: String,
        turn_index: i64,
        deleted_at: Option<String>,
    ) -> Result<f64> {
        process::set_turn_deleted(&self.database, &process_id, turn_index, deleted_at.as_deref())
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn hard_delete_turn(&self, process_id: String, turn_index: i64) -> Result<f64> {
        process::hard_delete_turn(&self.database, &process_id, turn_index)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn set_turn_pinned(
        &self,
        process_id: String,
        turn_index: i64,
        pinned_at: Option<String>,
    ) -> Result<f64> {
        process::set_turn_pinned(&self.database, &process_id, turn_index, pinned_at.as_deref())
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn set_turn_archived(
        &self,
        process_id: String,
        turn_index: i64,
        archived: bool,
    ) -> Result<f64> {
        process::set_turn_archived(&self.database, &process_id, turn_index, archived)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub fn get_pinned_turn_rows(&self, process_id: String) -> Result<Vec<JsSqliteRow>> {
        process::get_pinned_turn_rows(&self.database, &process_id)
            .map(to_js_rows)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn update_turn_content(
        &self,
        process_id: String,
        turn_index: i64,
        content: String,
    ) -> Result<f64> {
        process::update_turn_content(&self.database, &process_id, turn_index, &content)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// `field` is `sdk_event_id`, `repo_group_context` or `chat_mode_context`.
    #[napi]
    pub fn update_user_turn_field(
        &self,
        process_id: String,
        turn_index: i64,
        field: String,
        value: String,
    ) -> Result<f64> {
        process::update_user_turn_field(&self.database, &process_id, turn_index, &field, &value)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn copy_turns(
        &self,
        target_id: String,
        source_id: String,
        up_to_turn_index: Option<i64>,
    ) -> Result<f64> {
        process::copy_turns(&self.database, &target_id, &source_id, up_to_turn_index)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_seen_map(&self, workspace_id: String) -> Result<Vec<NativeSeenEntry>> {
        process::get_seen_map(&self.database, &workspace_id)
            .map(|entries| {
                entries
                    .into_iter()
                    .map(|(process_id, seen_at)| NativeSeenEntry {
                        process_id,
                        seen_at: Some(seen_at),
                    })
                    .collect()
            })
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn mark_seen(&self, entries: Vec<NativeSeenEntry>) -> Result<()> {
        let entries =
            entries.into_iter().map(|entry| (entry.process_id, entry.seen_at)).collect::<Vec<_>>();
        process::mark_seen(&self.database, &entries).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_unseen_count(&self, workspace_id: String) -> Result<f64> {
        process::get_unseen_count(&self.database, &workspace_id)
            .map(|count| count as f64)
            .map_err(to_napi_error)
    }
}
