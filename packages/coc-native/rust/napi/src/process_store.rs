//! N-API bindings for the process database schema and the process store's
//! row queries.
//!
//! Every method is synchronous and runs on the shared database's writer
//! connection, exactly like the prepared statements it replaces, so it joins
//! an enclosing `NativeDatabase.transaction`. Rows cross as plain SQLite rows;
//! forge maps them to domain objects.

use std::collections::HashMap;
use std::sync::Arc;

use coc_base::store_owner::{process_store_owners, StoreId, StoreOwner};
use coc_native_core::sqlite::process_writes::{self, StreamingTurnInput};
use coc_native_core::sqlite::{Database, Row};
use coc_native_core::store::process::{self, HistoryPage, ProcessRecord};
use coc_native_core::store::process_index::{self, ReplyPreviews};
use coc_native_core::store::process_ops::{self, PendingMessageEdit};
use coc_native_core::store::prompt_history::{self, AutocompleteQuery};
use coc_native_core::store::relay::{self, RelayProjection};
use coc_native_core::store::tool_output::{self, CompactionBatch};
use coc_native_core::store::{conversation, domain, schema, workspace};
use napi::bindgen_prelude::AsyncTask;
use napi::{Error, Result};
use napi_derive::napi;

use crate::task::Blocking;

use crate::sqlite::{
    process_read_filter, recent_filter, to_core_value, to_js_row, to_js_rows, to_napi_error,
    JsSqliteRow, JsSqliteValue, NativeDatabaseHandle, NativeProcessReadFilter,
    NativeRecentProcessFilter,
};

/// Apply the process database schema and migrations, then stamp the current
/// `user_version`. A database below the supported floor is refused, before
/// anything is written, with a `[sqlite-schema:too-old:<version>]` error.
/// When coc-server owns the database it has done this: Node then only joins,
/// and never migrates or checkpoints.
#[napi]
pub fn initialize_process_database(database: &NativeDatabaseHandle) -> Result<()> {
    let owners = process_store_owners().map_err(|e| Error::from_reason(e.to_string()))?;
    match owners.owner(StoreId::Sqlite) {
        StoreOwner::Node => schema::initialize(&database.database),
        StoreOwner::Server => schema::join(&database.database),
    }
    .map_err(to_napi_error)
}

/// Whether a process has the process database at `path` open.
#[napi]
pub fn process_database_in_use(path: String) -> Result<bool> {
    Database::in_use(path).map_err(to_napi_error)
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

#[napi(object)]
pub struct NativeStorageCounts {
    pub processes: f64,
    pub workspaces: f64,
}

#[napi(object)]
pub struct NativePromptCompletion {
    pub text: String,
    /// `initial` or `follow-up`.
    pub source: String,
}

#[napi(object)]
pub struct NativePromptAutocompleteQuery {
    /// Escaped with `\`.
    pub like_pattern: String,
    pub workspace_id: Option<String>,
    pub process_id: Option<String>,
    pub limit: i64,
    pub include_global_history: bool,
}

/// Rows of `text`, `source`, `workspaceId`, `processId` and `timestamp`.
#[napi(object)]
pub struct NativePromptAutocompleteRows {
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub exact_prefix_matches: Vec<JsSqliteRow>,
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub recent_workspace_prompts: Vec<JsSqliteRow>,
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub recent_process_turns: Vec<JsSqliteRow>,
}

#[napi(object)]
pub struct NativeRelayFailure {
    pub interrupted: bool,
    pub interruption_reason: Option<String>,
    pub content: String,
}

#[napi(object)]
pub struct NativeRelayProjection {
    pub found: bool,
    pub pending: bool,
    pub closed: bool,
    pub answer: Option<String>,
    pub failure: Option<NativeRelayFailure>,
}

fn relay_projection(projection: RelayProjection) -> NativeRelayProjection {
    NativeRelayProjection {
        found: projection.found,
        pending: projection.pending,
        closed: projection.closed,
        answer: projection.answer,
        failure: projection.failure.map(|failure| NativeRelayFailure {
            interrupted: failure.interrupted,
            interruption_reason: failure.interruption_reason,
            content: failure.content,
        }),
    }
}

pub(crate) fn assignments(
    columns: Vec<String>,
    values: Vec<JsSqliteValue>,
) -> Result<Vec<(String, coc_native_core::sqlite::Value)>> {
    if columns.len() != values.len() {
        return Err(napi::Error::new(
            napi::Status::InvalidArg,
            "update columns and values must have the same length",
        ));
    }
    Ok(columns.into_iter().zip(values.into_iter().map(to_core_value)).collect())
}

pub(crate) fn core_row(row: JsSqliteRow) -> Row {
    row.into_iter().map(|(name, value)| (name, to_core_value(value))).collect()
}

/// The process store's queries over one shared `NativeDatabaseHandle`.
#[napi]
pub struct NativeProcessStoreHandle {
    database: Database,
    previews: Arc<ReplyPreviews>,
}

#[napi]
impl NativeProcessStoreHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Self {
        Self { database: database.database.clone(), previews: Arc::default() }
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
        light: Option<bool>,
    ) -> Result<Option<NativeProcessHistoryPage>> {
        process::get_process_history(
            &self.database,
            &id,
            workspace_id.as_deref(),
            limit,
            before_turn_index,
            light.unwrap_or(false),
        )
        .map(|page| page.map(history))
        .map_err(to_napi_error)
    }

    /**
     * `getProcessHistory` on a libuv worker, so a long chat's page read never
     * holds the Node thread (GetChat, ListMessages).
     */
    #[napi(ts_return_type = "Promise<NativeProcessHistoryPage | null>")]
    pub fn get_process_history_async(
        &self,
        id: String,
        workspace_id: Option<String>,
        limit: i64,
        before_turn_index: Option<i64>,
        light: Option<bool>,
    ) -> AsyncTask<Blocking<Option<NativeProcessHistoryPage>>> {
        let database = self.database.clone();
        AsyncTask::new(Blocking::new(move || {
            process::get_process_history(
                &database,
                &id,
                workspace_id.as_deref(),
                limit,
                before_turn_index,
                light.unwrap_or(false),
            )
            .map(|page| page.map(history))
            .map_err(to_napi_error)
        }))
    }

    /** `getProcess` (header and every turn) on a libuv worker. */
    #[napi(ts_return_type = "Promise<NativeProcessRecord | null>")]
    pub fn get_process_async(
        &self,
        id: String,
    ) -> AsyncTask<Blocking<Option<NativeProcessRecord>>> {
        let database = self.database.clone();
        AsyncTask::new(Blocking::new(move || {
            process::get_process(&database, &id)
                .map(|found| found.map(record))
                .map_err(to_napi_error)
        }))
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

    /// Deletes some of the matching processes; call it until it returns 0.
    #[napi]
    pub fn clear_processes(&self, filter: Option<NativeProcessReadFilter>) -> Result<f64> {
        process::clear_processes(&self.database, &process_read_filter(filter))
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// Deletes a batch and returns the heads of the removed processes.
    #[napi]
    pub fn clear_processes_with_heads(
        &self,
        filter: Option<NativeProcessReadFilter>,
    ) -> Result<Vec<String>> {
        process::clear_processes_with_heads(&self.database, &process_read_filter(filter))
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
        let assignments = assignments(columns, values)?;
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

    // ── Conversation appends and truncation ─────────────────────────────

    /// The index for a turn about to be appended; `filterStreaming` first
    /// drops live streaming placeholders and reuses the assistant one's index.
    #[napi]
    pub fn claim_turn_index(&self, process_id: String, filter_streaming: bool) -> Result<f64> {
        conversation::claim_turn_index(&self.database, &process_id, filter_streaming)
            .map(|index| index as f64)
            .map_err(to_napi_error)
    }

    #[napi(ts_args_type = "turns: Array<Record<string, number | string | Buffer | null>>")]
    pub fn insert_turns(&self, turns: Vec<JsSqliteRow>) -> Result<()> {
        let turns = turns.into_iter().map(core_row).collect::<Vec<_>>();
        process::insert_turns(&self.database, &turns).map_err(to_napi_error)
    }

    /// Stamp `last_event_at`; `preview` also replaces `last_message_preview`.
    #[napi]
    pub fn touch_process(
        &self,
        process_id: String,
        last_event_at: String,
        preview: Option<String>,
    ) -> Result<f64> {
        conversation::touch_process(&self.database, &process_id, &last_event_at, preview.as_deref())
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// Hard-delete turns from `fromTurnIndex` on; returns them in order.
    #[napi(ts_return_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub fn truncate_turns(
        &self,
        process_id: String,
        from_turn_index: i64,
    ) -> Result<Vec<JsSqliteRow>> {
        conversation::truncate_turns(&self.database, &process_id, from_turn_index)
            .map(to_js_rows)
            .map_err(to_napi_error)
    }

    // ── Workspaces ──────────────────────────────────────────────────────

    #[napi(ts_args_type = "workspace: Record<string, number | string | Buffer | null>")]
    pub fn register_workspace(&self, workspace: JsSqliteRow) -> Result<()> {
        workspace::register_workspace(&self.database, &core_row(workspace)).map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub fn get_workspace_rows(&self) -> Result<Vec<JsSqliteRow>> {
        workspace::get_workspace_rows(&self.database).map(to_js_rows).map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Record<string, number | string | Buffer | null> | null")]
    pub fn get_workspace_row(&self, id: String) -> Result<Option<JsSqliteRow>> {
        workspace::get_workspace_row(&self.database, &id)
            .map(|row| row.map(to_js_row))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn remove_workspace(&self, id: String) -> Result<f64> {
        workspace::remove_workspace(&self.database, &id)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn clear_workspaces(&self) -> Result<f64> {
        workspace::clear_workspaces(&self.database)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// Assign `columns[i] = values[i]`; unknown columns (and `id`) are rejected.
    #[napi(
        ts_args_type = "id: string, columns: string[], values: Array<number | string | Buffer | null>"
    )]
    pub fn update_workspace(
        &self,
        id: String,
        columns: Vec<String>,
        values: Vec<JsSqliteValue>,
    ) -> Result<f64> {
        let assignments = assignments(columns, values)?;
        workspace::update_workspace(&self.database, &id, &assignments)
            .map(|changes| changes as f64)
            .map_err(to_napi_error)
    }

    /// Re-key every reference to a workspace; false (nothing changed) for an
    /// unknown old id or a taken new one.
    #[napi]
    pub fn rename_workspace_id(&self, old_id: String, new_id: String) -> Result<bool> {
        workspace::rename_workspace_id(&self.database, &old_id, &new_id).map_err(to_napi_error)
    }

    #[napi]
    pub fn storage_counts(&self) -> Result<NativeStorageCounts> {
        workspace::storage_counts(&self.database)
            .map(|(processes, workspaces)| NativeStorageCounts {
                processes: processes as f64,
                workspaces: workspaces as f64,
            })
            .map_err(to_napi_error)
    }

    // ── Prompt history ──────────────────────────────────────────────────

    /// `likePattern` is escaped with `\`; candidates must be longer than
    /// `minLength` characters.
    #[napi]
    pub fn best_prompt_completion(
        &self,
        like_pattern: String,
        min_length: i64,
    ) -> Result<Option<NativePromptCompletion>> {
        prompt_history::best_prompt_completion(&self.database, &like_pattern, min_length)
            .map(|found| {
                found.map(|completion| NativePromptCompletion {
                    text: completion.text,
                    source: completion.source,
                })
            })
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn prompt_autocomplete_rows(
        &self,
        query: NativePromptAutocompleteQuery,
    ) -> Result<NativePromptAutocompleteRows> {
        let query = AutocompleteQuery {
            like_pattern: query.like_pattern,
            workspace_id: query.workspace_id,
            process_id: query.process_id,
            limit: query.limit,
            include_global_history: query.include_global_history,
        };
        prompt_history::prompt_autocomplete_rows(&self.database, &query)
            .map(|rows| NativePromptAutocompleteRows {
                exact_prefix_matches: to_js_rows(rows.exact_prefix_matches),
                recent_workspace_prompts: to_js_rows(rows.recent_workspace_prompts),
                recent_process_turns: to_js_rows(rows.recent_process_turns),
            })
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn recent_user_prompts(&self, workspace_id: String, limit: i64) -> Result<Vec<String>> {
        prompt_history::recent_user_prompts(&self.database, &workspace_id, limit)
            .map_err(to_napi_error)
    }

    // ── Relay projections ───────────────────────────────────────────────

    /// `id`, `status`, `error`, `owner` and `mode`.
    #[napi(ts_return_type = "Record<string, number | string | Buffer | null> | null")]
    pub fn get_process_owner_row(&self, id: String) -> Result<Option<JsSqliteRow>> {
        relay::get_process_owner_row(&self.database, &id)
            .map(|row| row.map(to_js_row))
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn has_relay_request_admission(
        &self,
        process_id: String,
        relay_request_id: String,
    ) -> Result<bool> {
        relay::has_relay_request_admission(&self.database, &process_id, &relay_request_id)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn has_relay_receipt_turn(
        &self,
        process_id: String,
        relay_request_id: String,
    ) -> Result<bool> {
        relay::has_relay_receipt_turn(&self.database, &process_id, &relay_request_id)
            .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_relay_request_projection(
        &self,
        process_id: String,
        relay_request_id: String,
    ) -> Result<NativeRelayProjection> {
        relay::get_relay_request_projection(&self.database, &process_id, &relay_request_id)
            .map(relay_projection)
            .map_err(to_napi_error)
    }

    // ── Tool output compaction ──────────────────────────────────────────

    /**
     * Pack up to `batchSize` finished turns after row id `afterId` that were
     * stored before tool args and results were stored once per turn. One
     * write transaction; `scanned` 0 means nothing is left.
     */
    #[napi]
    pub fn compact_turn_tool_output(
        &self,
        after_id: i64,
        batch_size: i64,
    ) -> Result<NativeCompactionBatch> {
        tool_output::compact_turn_batch(&self.database, after_id, batch_size)
            .map(compaction_batch)
            .map_err(to_napi_error)
    }

    /** Drop the fields the final turn holds from up to `batchSize` stored results after `afterRowId`. */
    #[napi]
    pub fn compact_process_results(
        &self,
        after_row_id: i64,
        batch_size: i64,
    ) -> Result<NativeCompactionBatch> {
        tool_output::compact_result_batch(&self.database, after_row_id, batch_size)
            .map(compaction_batch)
            .map_err(to_napi_error)
    }

    // -- Domain JSON (`store::domain`): forge's AIProcess, ConversationTurn and
    // WorkspaceInfo shapes with date fields as stored; the wrapper revives Dates.

    /** The process and every turn, as `AIProcess` JSON, on a libuv worker. */
    #[napi(ts_return_type = "Promise<string | null>")]
    pub fn get_process_json_async(&self, id: String) -> AsyncTask<Blocking<Option<String>>> {
        let database = self.database.clone();
        AsyncTask::new(Blocking::new(move || {
            process_ops::get_process_json(&database, &id).map_err(to_napi_error)
        }))
    }

    /** The process without turns; `info` leaves out the full prompt and results. */
    #[napi]
    pub fn get_process_head_json(&self, id: String, info: bool) -> Result<Option<String>> {
        process_ops::get_process_head_json(&self.database, &id, info).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_process_by_sdk_session_id_json(
        &self,
        sdk_session_id: String,
    ) -> Result<Option<String>> {
        process_ops::get_process_by_sdk_session_id_json(&self.database, &sdk_session_id)
            .map_err(to_napi_error)
    }

    /** `{ process, turns, hasMore, totalTurns, historyRevision }` on a libuv worker. */
    #[napi(ts_return_type = "Promise<string | null>")]
    pub fn get_process_history_json_async(
        &self,
        id: String,
        workspace_id: Option<String>,
        limit: i64,
        before_turn_index: Option<i64>,
        light: Option<bool>,
    ) -> AsyncTask<Blocking<Option<String>>> {
        let database = self.database.clone();
        AsyncTask::new(Blocking::new(move || {
            process_ops::get_process_history_json(
                &database,
                &id,
                workspace_id.as_deref(),
                limit,
                before_turn_index,
                light.unwrap_or(false),
            )
            .map_err(to_napi_error)
        }))
    }

    #[napi]
    pub fn get_turns_json(&self, process_id: String) -> Result<String> {
        process_ops::get_turns_json(&self.database, &process_id).map_err(to_napi_error)
    }

    #[napi]
    pub fn get_pinned_turns_json(&self, process_id: String) -> Result<String> {
        process_ops::get_pinned_turns_json(&self.database, &process_id).map_err(to_napi_error)
    }

    /** A process's turns on a read connection. */
    #[napi(ts_return_type = "Promise<string>")]
    pub fn get_conversation_turns_json_async(
        &self,
        process_id: String,
    ) -> AsyncTask<Blocking<String>> {
        let database = self.database.clone();
        AsyncTask::new(Blocking::new(move || {
            process_ops::get_conversation_turns_json(&database, &process_id).map_err(to_napi_error)
        }))
    }

    /// Rewind: hard-delete the turns at or after `fromTurnIndex` and restamp
    /// the process from the rest. `{ removed, allTurns }`, or null when missing.
    #[napi]
    pub fn truncate_conversation_json(
        &self,
        process_id: String,
        from_turn_index: i64,
    ) -> Result<Option<String>> {
        process_ops::truncate_conversation_json(&self.database, &process_id, from_turn_index)
            .map_err(to_napi_error)
    }

    /// Buffer a message (JSON); the process's pending messages, or null when missing.
    #[napi]
    pub fn append_pending_message_json(
        &self,
        process_id: String,
        message_json: String,
    ) -> Result<Option<String>> {
        let edit = PendingMessageEdit::Append(&message_json);
        process_ops::edit_pending_messages(&self.database, &process_id, edit).map_err(to_napi_error)
    }

    /// Drop a buffered message; the process's pending messages, or null when missing.
    #[napi]
    pub fn remove_pending_message_json(
        &self,
        process_id: String,
        message_id: String,
    ) -> Result<Option<String>> {
        let edit = PendingMessageEdit::Remove(&message_id);
        process_ops::edit_pending_messages(&self.database, &process_id, edit).map_err(to_napi_error)
    }

    // -- Chat lists (`store::process_index`): forge's `ProcessIndexEntry` shape.

    /// `{ entries, total }`, reply previews included. `lastOutput` holds the
    /// ISO time each streaming chat last produced output.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn get_process_summaries_json(
        &self,
        filter: Option<NativeProcessReadFilter>,
        last_output: HashMap<String, String>,
    ) -> AsyncTask<Blocking<String>> {
        let (database, previews) = (self.database.clone(), self.previews.clone());
        let filter = process_read_filter(filter);
        AsyncTask::new(Blocking::new(move || {
            process_index::summaries_json(&database, &previews, &filter, &last_output)
                .map_err(to_napi_error)
        }))
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn list_recent_processes_json(
        &self,
        filter: Option<NativeRecentProcessFilter>,
    ) -> AsyncTask<Blocking<String>> {
        let database = self.database.clone();
        let filter = recent_filter(filter);
        AsyncTask::new(Blocking::new(move || {
            process_index::recent_json(&database, &filter).map_err(to_napi_error)
        }))
    }

    #[napi]
    pub fn get_pinned_processes_json(&self, workspace_id: String) -> Result<String> {
        process_index::pinned_json(&self.database, &workspace_id).map_err(to_napi_error)
    }

    /// A workspace's chat heads as JSON rows; every status when `statuses` is empty.
    #[napi]
    pub fn process_heads_json(
        &self,
        workspace_id: String,
        statuses: Vec<String>,
    ) -> Result<String> {
        process_index::heads_json(&self.database, &workspace_id, &statuses).map_err(to_napi_error)
    }

    #[napi]
    pub fn next_turn_index(&self, process_id: String) -> Result<f64> {
        process_index::next_turn_index(&self.database, &process_id)
            .map(|index| index as f64)
            .map_err(to_napi_error)
    }

    /** `getAllProcesses` on a read connection, as an `AIProcess[]` JSON. */
    #[napi(ts_return_type = "Promise<string>")]
    pub fn get_all_processes_json_async(
        &self,
        filter: Option<NativeProcessReadFilter>,
        without_tool_calls: bool,
    ) -> AsyncTask<Blocking<String>> {
        let database = self.database.clone();
        let filter = process_read_filter(filter);
        AsyncTask::new(Blocking::new(move || {
            process_ops::get_all_processes_json(&database, &filter, without_tool_calls)
                .map_err(to_napi_error)
        }))
    }

    /** Insert `JSON.stringify(process)` (without turns) and `JSON.stringify(turns)`. */
    #[napi]
    pub fn insert_process_json(&self, process: String, turns: String) -> Result<()> {
        process_ops::insert_process_json(&self.database, &process, &turns).map_err(to_napi_error)
    }

    #[napi]
    pub fn insert_turn_json(&self, process_id: String, turn: String) -> Result<()> {
        process_ops::insert_turn_json(&self.database, &process_id, &turn).map_err(to_napi_error)
    }

    /**
     * Apply `JSON.stringify(updates)`; `keys` is `Object.keys(updates)`.
     * With `madeFrom`, the metadata (JSON) that new `metadata` was made from,
     * only the fields that differ between the two are written. False when
     * there was nothing to write.
     */
    #[napi]
    pub fn update_process_json(
        &self,
        id: String,
        updates: String,
        keys: Vec<String>,
        made_from: Option<String>,
    ) -> Result<bool> {
        match made_from {
            Some(from) => {
                process_ops::change_process_json(&self.database, &id, &updates, &keys, &from)
            }
            None => process_ops::update_process_json(&self.database, &id, &updates, &keys),
        }
        .map_err(to_napi_error)
    }

    #[napi]
    pub fn get_workspaces_json(&self) -> Result<String> {
        process_ops::get_workspaces_json(&self.database).map_err(to_napi_error)
    }

    #[napi]
    pub fn register_workspace_json(&self, workspace: String) -> Result<()> {
        process_ops::register_workspace_json(&self.database, &workspace).map_err(to_napi_error)
    }

    /** Apply a workspace update; the workspace afterwards, or null when missing. */
    #[napi]
    pub fn update_workspace_json(
        &self,
        id: String,
        updates: String,
        keys: Vec<String>,
    ) -> Result<Option<String>> {
        process_ops::update_workspace_json(&self.database, &id, &updates, &keys)
            .map_err(to_napi_error)
    }

    /**
     * Create or update the process's live assistant turn on a libuv worker;
     * `timeline` is `JSON.stringify` of its domain timeline items.
     */
    #[napi(ts_return_type = "Promise<void>")]
    pub fn upsert_streaming_turn_json(
        &self,
        process_id: String,
        content: String,
        streaming: bool,
        timeline: String,
        timestamp: String,
    ) -> AsyncTask<Blocking<()>> {
        let database = self.database.clone();
        AsyncTask::new(Blocking::new(move || {
            let timeline = domain::timeline_column(&timeline).map_err(to_napi_error)?;
            let input = StreamingTurnInput { process_id, content, streaming, timeline, timestamp };
            process_writes::upsert_streaming_turn(&database, &input).map_err(to_napi_error)
        }))
    }

    /** Copy a process as a finished chat stamped `now`; the copy with its turns. */
    #[napi]
    pub fn fork_process_json(
        &self,
        source_id: String,
        new_id: String,
        up_to_turn_index: Option<i64>,
        options: NativeForkOptions,
        now: String,
    ) -> Result<String> {
        let options = process_ops::ForkOptions {
            workspace_id: options.workspace_id,
            working_directory: options.working_directory,
            keep_title: options.keep_title.unwrap_or(false),
        };
        process_ops::fork_process(
            &self.database,
            &source_id,
            &new_id,
            up_to_turn_index,
            &options,
            &now,
        )
        .map_err(to_napi_error)
    }

    /** Clear a conversation; false for a missing process. */
    #[napi]
    pub fn reset_conversation(&self, id: String, start: Option<NativeResetStart>) -> Result<bool> {
        let start = start.map(|start| process_ops::ResetStart {
            provider: start.provider,
            model: start.model,
            reasoning_effort: start.reasoning_effort,
        });
        process_ops::reset_conversation(&self.database, &id, start.as_ref()).map_err(to_napi_error)
    }

    /** Rebuild previews that start with an injected block; how many were repaired. */
    #[napi]
    pub fn repair_injected_prompt_previews(&self) -> Result<f64> {
        process_ops::repair_injected_prompt_previews(&self.database)
            .map(|count| count as f64)
            .map_err(to_napi_error)
    }

    /** The completion suffix for a typed prefix, or null. */
    #[napi]
    pub fn prompt_completion(
        &self,
        prefix: String,
        min_prefix_len: f64,
    ) -> Result<Option<NativePromptCompletion>> {
        prompt_history::best_completion(&self.database, &prefix, min_prefix_len)
            .map(|found| found.map(|c| NativePromptCompletion { text: c.text, source: c.source }))
            .map_err(to_napi_error)
    }

    /** forge's `PromptAutocompleteContext` as JSON. */
    #[napi]
    pub fn prompt_autocomplete_context_json(
        &self,
        prefix: String,
        options: Option<NativeAutocompleteOptions>,
    ) -> Result<String> {
        let options = options.unwrap_or_default();
        let options = prompt_history::AutocompleteOptions {
            workspace_id: options.workspace_id,
            process_id: options.process_id,
            limit: options.limit,
            include_global_history: options.include_global_history.unwrap_or(false),
        };
        prompt_history::autocomplete_context(&self.database, &prefix, &options)
            .map(|context| context.to_json())
            .map_err(to_napi_error)
    }
}

#[napi(object)]
pub struct NativeForkOptions {
    pub workspace_id: Option<String>,
    pub working_directory: Option<String>,
    pub keep_title: Option<bool>,
}

#[napi(object)]
pub struct NativeResetStart {
    pub provider: String,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}

#[napi(object)]
#[derive(Default)]
pub struct NativeAutocompleteOptions {
    pub workspace_id: Option<String>,
    pub process_id: Option<String>,
    pub limit: Option<f64>,
    pub include_global_history: Option<bool>,
}

/// One compaction batch. Bytes are UTF-16 code units of the rewritten columns.
#[napi(object)]
pub struct NativeCompactionBatch {
    pub scanned: f64,
    pub rewritten: f64,
    pub bytes_before: f64,
    pub bytes_after: f64,
    /// The cursor for the next batch.
    pub last_id: f64,
}

fn compaction_batch(batch: CompactionBatch) -> NativeCompactionBatch {
    NativeCompactionBatch {
        scanned: batch.scanned as f64,
        rewritten: batch.rewritten as f64,
        bytes_before: batch.bytes_before as f64,
        bytes_after: batch.bytes_after as f64,
        last_id: batch.last_id as f64,
    }
}

/// A chat result object's JSON (`JSON.stringify`) without `toolCalls`,
/// `timeline` and `pendingSuggestions`, which its final turn already stores.
#[napi]
pub fn process_result_text(json: String) -> String {
    tool_output::process_result_text(&json)
}
