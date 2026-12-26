//! Process store row queries: process CRUD, history paging, pin/archive,
//! per-turn actions and seen state.
//!
//! Ported from forge's `SqliteProcessStore`; each function is the SQL one
//! TypeScript method ran. Everything runs on the writer connection, like the
//! prepared statements it replaces, so it sees uncommitted writes of an
//! enclosing TypeScript transaction and keeps that transaction atomic.
//! Rows cross back as raw SQLite rows; TypeScript maps them to domain objects.

use super::sql::{
    assignments as checked_assignments, insert_sql, integer, named, placeholders, positional, text,
    text_column,
};
use super::tool_output;
use crate::shared_runtime::RESIDUAL_PREFIX;
use crate::sqlite::process_reads::{
    where_clause, ProcessFilter, FULL_PROCESS_COLUMNS, FULL_PROCESS_FROM,
};
use crate::sqlite::{Database, Error, Parameters, Result, Row, Value};
use coc_api_core::chat_status::{self, Status};
use std::time::{Duration, Instant};

/// Columns `insert_process` writes, in the TypeScript statement's order.
pub const PROCESS_INSERT_COLUMNS: [&str; 34] = [
    "id",
    "workspace_id",
    "type",
    "prompt_preview",
    "full_prompt",
    "status",
    "start_time",
    "end_time",
    "error",
    "result",
    "result_file_path",
    "raw_stdout_file_path",
    "metadata",
    "group_metadata",
    "structured_result",
    "parent_process_id",
    "sdk_session_id",
    "active_provider_session",
    "backend",
    "working_directory",
    "title",
    "custom_title",
    "last_message_preview",
    "token_limit",
    "current_tokens",
    "system_tokens",
    "tool_definitions_tokens",
    "conversation_tokens",
    "cumulative_token_usage",
    "stale",
    "data_file_path",
    "archived",
    "pinned_at",
    "last_event_at",
];

/// Columns `insert_process` writes for each turn.
pub const TURN_INSERT_COLUMNS: [&str; 26] = [
    "process_id",
    "turn_index",
    "role",
    "content",
    "timestamp",
    "streaming",
    "interrupted",
    "interruption_reason",
    "tool_calls",
    "timeline",
    "images",
    "historical",
    "suggestions",
    "token_usage",
    "paste_externalized",
    "model",
    "mode",
    "sdk_event_id",
    "display_only",
    "compaction_summary",
    "repo_group_context",
    "chat_mode_context",
    "provider",
    "segment_id",
    "relay_request_id",
    "turn_source",
];

/// Process columns `update_process` may assign: every inserted column except
/// the key and the workspace, which only a workspace rename moves.
const PROCESS_UPDATE_COLUMNS: [&str; 31] = [
    "type",
    "prompt_preview",
    "full_prompt",
    "status",
    "start_time",
    "end_time",
    "error",
    "result",
    "result_file_path",
    "raw_stdout_file_path",
    "metadata",
    "group_metadata",
    "structured_result",
    "parent_process_id",
    "sdk_session_id",
    "active_provider_session",
    "backend",
    "working_directory",
    "title",
    "custom_title",
    "last_message_preview",
    "token_limit",
    "current_tokens",
    "system_tokens",
    "tool_definitions_tokens",
    "conversation_tokens",
    "cumulative_token_usage",
    "stale",
    "data_file_path",
    "archived",
    "pinned_at",
];

/// User-turn text columns `update_user_turn_field` may assign.
const USER_TURN_FIELDS: [&str; 3] = ["sdk_event_id", "repo_group_context", "chat_mode_context"];

/// Process columns stored in `process_results`, not the `processes` row.
const RESULT_COLUMNS: [&str; 2] = ["result", "structured_result"];

fn process_by(condition: &str) -> String {
    format!("SELECT {FULL_PROCESS_COLUMNS} FROM {FULL_PROCESS_FROM} WHERE {condition}")
}

/// Write the given result columns of one process; others keep their value.
fn upsert_results(database: &Database, id: &str, values: &[(&str, Value)]) -> Result<()> {
    if values.is_empty() {
        return Ok(());
    }
    let columns = values.iter().map(|(column, _)| *column).collect::<Vec<_>>();
    let updates =
        columns.iter().map(|column| format!("{column} = excluded.{column}")).collect::<Vec<_>>();
    let sql = format!(
        "INSERT INTO process_results (process_id, {}) VALUES (?, {}) \
         ON CONFLICT(process_id) DO UPDATE SET {}",
        columns.join(", "),
        placeholders(columns.len()),
        updates.join(", ")
    );
    let mut bound = vec![text(id)];
    bound.extend(values.iter().map(|(_, value)| value.clone()));
    database.prepare(sql).run(&positional(bound))?;
    Ok(())
}
const TURNS_BY_PROCESS: &str =
    "SELECT * FROM conversation_turns WHERE process_id = ? ORDER BY turn_index";

/// One process row and its turns in `turn_index` order.
#[derive(Clone, Debug, PartialEq)]
pub struct ProcessRecord {
    pub process: Row,
    pub turns: Vec<Row>,
}

/// A page of a process's history, newest turns first selected, oldest first
/// returned.
#[derive(Clone, Debug, PartialEq)]
pub struct HistoryPage {
    pub process: Row,
    pub turns: Vec<Row>,
    pub total_turns: i64,
    pub has_more: bool,
}

/// Insert a process and its turns in one transaction. Missing columns bind
/// NULL; unknown keys are ignored.
pub fn insert_process(database: &Database, process: &Row, turns: &[Row]) -> Result<()> {
    let mut row = process.clone();
    let results = RESULT_COLUMNS
        .iter()
        .filter_map(|column| match row.remove(*column) {
            Some(Value::Null) | None => None,
            Some(value) => Some((*column, value)),
        })
        .collect::<Vec<_>>();
    database.transaction(|| {
        database
            .prepare(insert_sql("processes", &PROCESS_INSERT_COLUMNS))
            .run(&named(&PROCESS_INSERT_COLUMNS, &row))?;
        let id = text_column(&row, "id").unwrap_or_default();
        upsert_results(database, id, &results)?;
        insert_turns(database, turns)
    })
}

/// Insert turns; each row carries its own `process_id`. Tool args and
/// results shared within a turn are stored once ([`tool_output`]).
pub fn insert_turns(database: &Database, turns: &[Row]) -> Result<()> {
    let statement = database.prepare(insert_sql("conversation_turns", &TURN_INSERT_COLUMNS));
    for turn in turns {
        let mut turn = turn.clone();
        tool_output::pack_turn_row(&mut turn);
        statement.run(&named(&TURN_INSERT_COLUMNS, &turn))?;
    }
    Ok(())
}

/// The process row alone.
/// The process columns without `process_results` and with `full_prompt` NULL.
/// Rows are maps, so the trailing NULL columns replace the row's own copies.
const LIGHT_PROCESS_COLUMNS: &str =
    "processes.*, NULL AS full_prompt, NULL AS result, NULL AS structured_result";

pub fn get_process_row(database: &Database, id: &str) -> Result<Option<Row>> {
    database.prepare(process_by("processes.id = ?")).get(&positional(vec![text(id)]))
}

/// A chat's status and its metadata's JSON text.
pub fn get_status_and_metadata(database: &Database, id: &str) -> Result<Option<(String, String)>> {
    let row = database
        .prepare("SELECT status, metadata FROM processes WHERE id = ?")
        .get(&positional(vec![text(id)]))?;
    Ok(row.map(|row| {
        let column = |name| text_column(&row, name).unwrap_or_default().to_owned();
        (column("status"), column("metadata"))
    }))
}

/// Every turn of a process, soft-deleted ones included.
pub fn get_turn_rows(database: &Database, process_id: &str) -> Result<Vec<Row>> {
    let rows = database.prepare(TURNS_BY_PROCESS).all(&positional(vec![text(process_id)]))?;
    Ok(tool_output::unpack_turn_rows(rows))
}

fn with_turns(database: &Database, process: Option<Row>) -> Result<Option<ProcessRecord>> {
    let Some(process) = process else { return Ok(None) };
    let id = text_column(&process, "id").unwrap_or_default().to_owned();
    let turns = get_turn_rows(database, &id)?;
    Ok(Some(ProcessRecord { process, turns }))
}

/// The process row and all its turns.
pub fn get_process(database: &Database, id: &str) -> Result<Option<ProcessRecord>> {
    with_turns(database, get_process_row(database, id)?)
}

/// The first process bound to an SDK session, with its turns.
pub fn get_process_by_sdk_session_id(
    database: &Database,
    sdk_session_id: &str,
) -> Result<Option<ProcessRecord>> {
    let row = database
        .prepare(process_by("processes.sdk_session_id = ? LIMIT 1"))
        .get(&positional(vec![text(sdk_session_id)]))?;
    with_turns(database, row)
}

/// Distinct non-empty SDK session ids of one workspace.
pub fn get_sdk_session_ids(database: &Database, workspace_id: &str) -> Result<Vec<String>> {
    let rows = database
        .prepare(
            "SELECT DISTINCT sdk_session_id FROM processes \
             WHERE workspace_id = ? AND sdk_session_id IS NOT NULL AND sdk_session_id <> ''",
        )
        .all(&positional(vec![text(workspace_id)]))?;
    Ok(rows
        .iter()
        .filter_map(|row| text_column(row, "sdk_session_id"))
        .map(str::to_owned)
        .collect())
}

/// `(id, count)` for each listed process with a positive pending ask-user count.
pub fn get_pending_ask_user_counts(
    database: &Database,
    process_ids: &[String],
) -> Result<Vec<(String, i64)>> {
    if process_ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT id, COALESCE(json_array_length(json_extract(metadata, '$.__pendingAskUser')), 0) AS cnt \
         FROM processes WHERE id IN ({})",
        vec!["?"; process_ids.len()].join(",")
    );
    let rows =
        database.prepare(sql).all(&positional(process_ids.iter().map(|id| text(id)).collect()))?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let count = integer(row, "cnt").unwrap_or(0);
            (count > 0).then(|| (text_column(row, "id").unwrap_or_default().to_owned(), count))
        })
        .collect())
}

/// A page of history: up to `limit` turns before `before_turn_index` (or the
/// newest), extended by one user turn when the page would otherwise start
/// with its answer. `None` for a missing process or another workspace's.
/// `light` leaves out the process's stored result and full prompt (NULL), which
/// can be megabytes and which chat views never show. Soft-deleted turns are
/// not part of the history: no page, count or `has_more` tells of them.
pub fn get_process_history(
    database: &Database,
    id: &str,
    workspace_id: Option<&str>,
    limit: i64,
    before_turn_index: Option<i64>,
    light: bool,
) -> Result<Option<HistoryPage>> {
    // Chat views read this every second; never wait behind a streaming write.
    database.read_transaction(|| {
        let (columns, from) = match light {
            true => (LIGHT_PROCESS_COLUMNS, "processes"),
            false => (FULL_PROCESS_COLUMNS, FULL_PROCESS_FROM),
        };
        // In one statement: each is a trip to a hosted database.
        let process = database
            .prepare(format!(
                "SELECT {columns}, (SELECT COUNT(*) FROM conversation_turns \
                 WHERE process_id = processes.id AND deleted_at IS NULL) AS total_turns FROM {from} WHERE processes.id = ?"
            ))
            .get(&positional(vec![text(id)]))?;
        let Some(mut process) = process else { return Ok(None) };
        let total_turns = integer(&process, "total_turns").unwrap_or(0);
        process.remove("total_turns");
        if workspace_id.is_some_and(|workspace| text_column(&process, "workspace_id") != Some(workspace)) {
            return Ok(None);
        }
        let mut values = vec![text(id)];
        let cursor = match before_turn_index {
            Some(before) => {
                values.push(Value::Integer(before));
                " AND turn_index < ?"
            }
            None => "",
        };
        // One that may join the page, and one that shows whether more are left.
        values.push(Value::Integer(limit.max(0) + 2));
        let mut rows = database
            .prepare(format!(
                "SELECT * FROM conversation_turns WHERE process_id = ? AND deleted_at IS NULL{cursor} \
                 ORDER BY turn_index DESC LIMIT ?"
            ))
            .all(&positional(values))?;
        let read = rows.len();
        let page_size = usize::try_from(limit).unwrap_or(0);
        let extra = if rows.len() > page_size { rows.drain(page_size..).next() } else { None };
        let starts_with_answer =
            rows.last().and_then(|row| text_column(row, "role")) == Some("assistant");
        if let Some(extra) = extra {
            if starts_with_answer && text_column(&extra, "role") == Some("user") {
                rows.push(extra);
            }
        }
        let has_more = !rows.is_empty() && read > rows.len();
        rows.reverse();
        let rows = tool_output::unpack_turn_rows(rows);
        Ok(Some(HistoryPage { process, turns: rows, total_turns, has_more }))
    })
}

/// `COUNT(*)` of processes matching the filter (start-time range).
pub fn count_processes(database: &Database, filter: &ProcessFilter) -> Result<i64> {
    let (sql, values) = where_clause(filter, false);
    Ok(database
        .prepare(format!("SELECT COUNT(*) AS cnt FROM processes {sql}"))
        .get(&positional(values))?
        .and_then(|row| integer(&row, "cnt"))
        .unwrap_or(0))
}

/// Matching process ids, newest activity first.
pub fn get_process_ids(database: &Database, filter: &ProcessFilter) -> Result<Vec<String>> {
    let (sql, values) = where_clause(filter, false);
    let rows = database
        .prepare(format!("SELECT id FROM processes {sql} ORDER BY last_event_at DESC"))
        .all(&positional(values))?;
    Ok(rows.iter().filter_map(|row| text_column(row, "id")).map(str::to_owned).collect())
}

/// How long one [`clear_processes`] call goes on taking chats.
const CLEAR_FOR: Duration = Duration::from_millis(100);

/// Delete some of the matching processes (turns cascade) in one transaction;
/// returns the number deleted, 0 when none is left. Call it until then: many
/// chats take many seconds, longer than another process's write waits.
pub fn clear_processes(database: &Database, filter: &ProcessFilter) -> Result<u64> {
    clear_processes_batch(database, filter, false).map(|(count, _)| count)
}

/// Delete a batch and return the ids of the processes actually removed.
pub fn clear_processes_with_ids(
    database: &Database,
    filter: &ProcessFilter,
) -> Result<Vec<String>> {
    clear_processes_batch(database, filter, true).map(|(_, ids)| ids)
}

fn clear_processes_batch(
    database: &Database,
    filter: &ProcessFilter,
    include_ids: bool,
) -> Result<(u64, Vec<String>)> {
    let (sql, values) = where_clause(filter, false);
    database.transaction(|| {
        let started = Instant::now();
        let rows = database
            .prepare(format!("SELECT id FROM processes {sql} LIMIT 500"))
            .all(&positional(values))?;
        let mut deleted = 0;
        let mut ids = Vec::new();
        for id in rows.iter().filter_map(|row| text_column(row, "id")) {
            let count = delete_process(database, id)?;
            deleted += count;
            if count > 0 && include_ids {
                ids.push(id.to_owned());
            }
            if started.elapsed() >= CLEAR_FOR {
                break;
            }
        }
        Ok((deleted, ids))
    })
}

/// Delete one process (turns cascade); returns the number deleted.
pub fn delete_process(database: &Database, id: &str) -> Result<u64> {
    Ok(database
        .prepare("DELETE FROM processes WHERE id = ?")
        .run(&positional(vec![text(id)]))?
        .changes)
}

/// Assign process columns. `sync_session_id`, when given, also moves the
/// active provider binding's `sessionId` in the same UPDATE, as writing
/// `sdk_session_id` alone must. Returns the number of rows changed.
pub fn update_process(
    database: &Database,
    id: &str,
    assignments: &[(String, Value)],
    sync_session_id: Option<&str>,
) -> Result<u64> {
    let guarded = guard_status_write(database, id, assignments)?;
    let assignments = guarded.as_deref().unwrap_or(assignments);
    let (row_assignments, results): (Vec<_>, Vec<_>) = assignments
        .iter()
        .cloned()
        .partition(|(column, _)| !RESULT_COLUMNS.contains(&column.as_str()));
    let (mut clauses, mut values) =
        checked_assignments(&PROCESS_UPDATE_COLUMNS, "process", &row_assignments)?;
    if !results.is_empty() {
        return database.transaction(|| {
            let changes = if clauses.is_empty() && sync_session_id.is_none() {
                let exists = database
                    .prepare("SELECT 1 FROM processes WHERE id = ?")
                    .get(&positional(vec![text(id)]))?
                    .is_some();
                u64::from(exists)
            } else {
                update_process(database, id, &row_assignments, sync_session_id)?
            };
            if changes > 0 {
                let results = results
                    .iter()
                    .map(|(column, value)| {
                        let column = RESULT_COLUMNS.iter().find(|c| **c == column.as_str());
                        (*column.expect("partitioned on RESULT_COLUMNS"), value.clone())
                    })
                    .collect::<Vec<_>>();
                upsert_results(database, id, &results)?;
            }
            Ok(changes)
        });
    }
    if let Some(session_id) = sync_session_id {
        clauses.push(
            "active_provider_session = CASE WHEN active_provider_session IS NULL THEN NULL \
             ELSE json_set(active_provider_session, '$.sessionId', ?) END"
                .to_owned(),
        );
        values.push(text(session_id));
    }
    if clauses.is_empty() {
        return Ok(0);
    }
    values.push(text(id));
    let sql = format!("UPDATE processes SET {} WHERE id = ?", clauses.join(", "));
    Ok(database.prepare(sql).run(&positional(values))?.changes)
}

/// Take the "still running" status line off every chat that isn't running: the
/// commands it names ended with the process that watched them. Returns the
/// number of chats changed.
pub fn clear_residual_statuses(database: &Database) -> Result<u64> {
    let sql = "UPDATE processes SET metadata = json_remove(metadata, '$.liveStatus') \
         WHERE status NOT IN ('running', 'cancelling') AND CASE WHEN json_valid(metadata) \
         THEN instr(json_extract(metadata, '$.liveStatus.text'), ?) = 1 END";
    Ok(database.prepare(sql).run(&positional(vec![text(RESIDUAL_PREFIX)]))?.changes)
}

/// Apply the Verus-proved status write rule (`coc_api_core::chat_status`):
/// "cancelling" is never written over a finished chat, so a Stop that races
/// the turn finishing cannot leave a finished chat showing as working. Returns
/// the assignments with such a status write dropped, or `None` to keep them.
/// The read and the write run in one synchronous store call, so no other
/// write lands between them.
fn guard_status_write(
    database: &Database,
    id: &str,
    assignments: &[(String, Value)],
) -> Result<Option<Vec<(String, Value)>>> {
    let Some(requested) = assignments.iter().find_map(|(column, value)| match value {
        Value::Text(status) if column == "status" => Some(status.as_str()),
        _ => None,
    }) else {
        return Ok(None);
    };
    let requested = Status::parse(requested);
    if !chat_status::is_cancelling(&requested) {
        return Ok(None);
    }
    let current = database
        .prepare("SELECT status FROM processes WHERE id = ?")
        .get(&positional(vec![text(id)]))?
        .and_then(|row| text_column(&row, "status").map(Status::parse));
    let Some(current) = current else { return Ok(None) };
    if chat_status::is_cancelling(&chat_status::status_write(&current, &requested)) {
        return Ok(None);
    }
    Ok(Some(assignments.iter().filter(|(column, _)| column != "status").cloned().collect()))
}

fn chat_ids(database: &Database, condition: &str) -> Result<Vec<String>> {
    let sql = format!("SELECT id FROM processes WHERE {condition}");
    let rows = database.prepare(sql).all(&Parameters::None)?;
    Ok(rows.iter().filter_map(|row| text_column(row, "id")).map(str::to_owned).collect())
}

/// The chats marked as running or stopping.
pub fn chats_marked_running(database: &Database) -> Result<Vec<String>> {
    chat_ids(database, "status IN ('running', 'cancelling')")
}

/// The chats whose person answered a question that no turn took yet.
pub fn chats_with_stored_answer(database: &Database) -> Result<Vec<String>> {
    chat_ids(database, "json_extract(metadata, '$.__pendingAskUserAnswer') IS NOT NULL")
}

/// The chats with an open card that asks for a secret; only the type of the
/// stored cards is looked at.
pub fn chats_with_secret_card(database: &Database) -> Result<Vec<String>> {
    chat_ids(
        database,
        "json_valid(metadata) \
         AND json_extract(metadata, '$.__pendingAskUser') LIKE '%sensitive-input%'",
    )
}

/// The finished chats with a plan to continue after a restart.
pub fn chats_with_restart_plan(database: &Database) -> Result<Vec<String>> {
    chat_ids(
        database,
        "status IN ('completed', 'cancelled') \
         AND json_extract(metadata, '$.restartResume') IS NOT NULL",
    )
}

/// The chats with a status line that are not running.
pub fn idle_chats_with_status_line(database: &Database) -> Result<Vec<String>> {
    chat_ids(
        database,
        "status NOT IN ('running', 'cancelling') \
         AND json_extract(metadata, '$.liveStatus.text') IS NOT NULL",
    )
}

/// Set or clear `pinned_at`.
pub fn set_process_pinned(database: &Database, id: &str, pinned_at: Option<&str>) -> Result<u64> {
    let (sql, values) = match pinned_at {
        Some(pinned_at) => {
            ("UPDATE processes SET pinned_at = ? WHERE id = ?", vec![text(pinned_at), text(id)])
        }
        None => ("UPDATE processes SET pinned_at = NULL WHERE id = ?", vec![text(id)]),
    };
    Ok(database.prepare(sql).run(&positional(values))?.changes)
}

/// Rewrite `pinned_at` of already-pinned processes in one workspace, in one
/// transaction. Returns the ids actually updated, in input order.
pub fn set_pin_order(
    database: &Database,
    workspace_id: &str,
    entries: &[(String, String)],
) -> Result<Vec<String>> {
    database.transaction(|| {
        let statement = database.prepare(
            "UPDATE processes SET pinned_at = ? WHERE id = ? AND workspace_id = ? AND pinned_at IS NOT NULL",
        );
        let mut updated = Vec::new();
        for (id, pinned_at) in entries {
            let changes = statement
                .run(&positional(vec![text(pinned_at), text(id), text(workspace_id)]))?
                .changes;
            if changes > 0 {
                updated.push(id.clone());
            }
        }
        Ok(updated)
    })
}

/// Set `archived` on every listed process.
pub fn set_processes_archived(database: &Database, ids: &[String], archived: bool) -> Result<u64> {
    if ids.is_empty() {
        return Ok(0);
    }
    let sql = format!(
        "UPDATE processes SET archived = {} WHERE id IN ({})",
        i32::from(archived),
        placeholders(ids.len())
    );
    Ok(database.prepare(sql).run(&positional(ids.iter().map(|id| text(id)).collect()))?.changes)
}

/// Pinned processes of a workspace as summary rows, most recently pinned first.
pub fn get_pinned_process_rows(database: &Database, workspace_id: &str) -> Result<Vec<Row>> {
    database
        .prepare(
            "SELECT id, workspace_id, status, type, start_time, end_time, prompt_preview, error, \
             parent_process_id, title, custom_title, last_message_preview, last_event_at, pinned_at, \
             archived, json_extract(metadata, '$.compaction') AS compaction_json, \
             metadata -> '$.botControl' AS bot_control_json, json_extract(metadata, '$.mode') AS mode_json, \
             json_extract(metadata, '$.workItemId') AS work_item_id_json, \
             json_extract(metadata, '$.sessionCategory') AS session_category_json \
             FROM processes WHERE workspace_id = ? AND pinned_at IS NOT NULL ORDER BY pinned_at DESC",
        )
        .all(&positional(vec![text(workspace_id)]))
}

fn turn_update(
    database: &Database,
    set: &str,
    mut values: Vec<Value>,
    process_id: &str,
    turn_index: i64,
) -> Result<u64> {
    values.push(text(process_id));
    values.push(Value::Integer(turn_index));
    let sql =
        format!("UPDATE conversation_turns SET {set} WHERE process_id = ? AND turn_index = ?");
    Ok(database.prepare(sql).run(&positional(values))?.changes)
}

/// Soft-delete (`Some(timestamp)`) or restore (`None`) a turn.
pub fn set_turn_deleted(
    database: &Database,
    process_id: &str,
    turn_index: i64,
    deleted_at: Option<&str>,
) -> Result<u64> {
    match deleted_at {
        Some(deleted_at) => {
            turn_update(database, "deleted_at = ?", vec![text(deleted_at)], process_id, turn_index)
        }
        None => turn_update(database, "deleted_at = NULL", Vec::new(), process_id, turn_index),
    }
}

/// Permanently remove a soft-deleted turn.
pub fn hard_delete_turn(database: &Database, process_id: &str, turn_index: i64) -> Result<u64> {
    Ok(database
        .prepare(
            "DELETE FROM conversation_turns WHERE process_id = ? AND turn_index = ? AND deleted_at IS NOT NULL",
        )
        .run(&positional(vec![text(process_id), Value::Integer(turn_index)]))?
        .changes)
}

/// Pin (`Some`, which also unarchives) or unpin (`None`) a turn.
pub fn set_turn_pinned(
    database: &Database,
    process_id: &str,
    turn_index: i64,
    pinned_at: Option<&str>,
) -> Result<u64> {
    match pinned_at {
        Some(pinned_at) => turn_update(
            database,
            "pinned_at = ?, archived = 0",
            vec![text(pinned_at)],
            process_id,
            turn_index,
        ),
        None => turn_update(database, "pinned_at = NULL", Vec::new(), process_id, turn_index),
    }
}

/// Archive or unarchive a turn.
pub fn set_turn_archived(
    database: &Database,
    process_id: &str,
    turn_index: i64,
    archived: bool,
) -> Result<u64> {
    let set = if archived { "archived = 1" } else { "archived = 0" };
    turn_update(database, set, Vec::new(), process_id, turn_index)
}

/// Pinned, not deleted turns of a process, most recently pinned first.
pub fn get_pinned_turn_rows(database: &Database, process_id: &str) -> Result<Vec<Row>> {
    let rows = database
        .prepare(
            "SELECT * FROM conversation_turns WHERE process_id = ? AND pinned_at IS NOT NULL \
             AND deleted_at IS NULL ORDER BY pinned_at DESC",
        )
        .all(&positional(vec![text(process_id)]))?;
    Ok(tool_output::unpack_turn_rows(rows))
}

/// Replace a turn's content. An explicit edit of a live streaming placeholder
/// is a history change, so it bumps `history_revision`; the update trigger
/// ignores streaming rows. Returns the number of turns changed.
pub fn update_turn_content(
    database: &Database,
    process_id: &str,
    turn_index: i64,
    content: &str,
) -> Result<u64> {
    database.transaction(|| {
        database
            .prepare(
                "UPDATE processes SET history_revision = history_revision + 1 WHERE id = ? \
                 AND EXISTS (SELECT 1 FROM conversation_turns WHERE process_id = ? \
                 AND turn_index = ? AND streaming = 1 AND content IS DISTINCT FROM ?)",
            )
            .run(&positional(vec![
                text(process_id),
                text(process_id),
                Value::Integer(turn_index),
                text(content),
            ]))?;
        turn_update(database, "content = ?", vec![text(content)], process_id, turn_index)
    })
}

/// Assign one text column of a user turn (`sdk_event_id`,
/// `repo_group_context` or `chat_mode_context`).
pub fn update_user_turn_field(
    database: &Database,
    process_id: &str,
    turn_index: i64,
    field: &str,
    value: &str,
) -> Result<u64> {
    if !USER_TURN_FIELDS.contains(&field) {
        return Err(Error::InvalidArgument(format!("turn column `{field}` cannot be updated")));
    }
    let sql = format!(
        "UPDATE conversation_turns SET {field} = ? WHERE process_id = ? AND turn_index = ? AND role = 'user'"
    );
    Ok(database
        .prepare(sql)
        .run(&positional(vec![text(value), text(process_id), Value::Integer(turn_index)]))?
        .changes)
}

/// [`update_user_turn_field`] on the last user turn.
pub fn update_last_user_turn_field(
    database: &Database,
    process_id: &str,
    field: &str,
    value: &str,
) -> Result<u64> {
    if !USER_TURN_FIELDS.contains(&field) {
        return Err(Error::InvalidArgument(format!("turn column `{field}` cannot be updated")));
    }
    let sql = format!(
        "UPDATE conversation_turns SET {field} = ?1 WHERE process_id = ?2 AND turn_index =
         (SELECT MAX(turn_index) FROM conversation_turns WHERE process_id = ?2 AND role = 'user')"
    );
    let params = positional(vec![text(value), text(process_id)]);
    Ok(database.prepare(sql).run(&params)?.changes)
}

/// Copy a process's visible turns (through `up_to_turn_index`) to another
/// process as historical, finished turns. Returns the number copied.
pub fn copy_turns(
    database: &Database,
    target_id: &str,
    source_id: &str,
    up_to_turn_index: Option<i64>,
) -> Result<u64> {
    let mut values = vec![text(target_id), text(source_id)];
    let filter = match up_to_turn_index {
        Some(index) => {
            values.push(Value::Integer(index));
            " AND turn_index <= ?"
        }
        None => "",
    };
    let sql = format!(
        "INSERT INTO conversation_turns \
           (process_id, turn_index, role, content, timestamp, streaming, \
            interrupted, interruption_reason, tool_calls, timeline, images, historical, suggestions, \
            token_usage, paste_externalized, model, mode, display_only, compaction_summary, \
            repo_group_context, chat_mode_context, provider, segment_id, relay_request_id, turn_source) \
         SELECT \
           ?, turn_index, role, content, timestamp, 0, \
           interrupted, interruption_reason, tool_calls, timeline, images, 1, suggestions, \
           token_usage, paste_externalized, model, mode, display_only, compaction_summary, \
           repo_group_context, chat_mode_context, provider, segment_id, relay_request_id, turn_source \
         FROM conversation_turns \
         WHERE process_id = ? AND deleted_at IS NULL{filter} \
         ORDER BY turn_index"
    );
    Ok(database.prepare(sql).run(&positional(values))?.changes)
}

/// `(id, seen_at)` for every process of a workspace that has been seen.
pub fn get_seen_map(database: &Database, workspace_id: &str) -> Result<Vec<(String, String)>> {
    let rows = database
        .prepare("SELECT id, seen_at FROM processes WHERE workspace_id = ? AND seen_at IS NOT NULL")
        .all(&positional(vec![text(workspace_id)]))?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            Some((text_column(row, "id")?.to_owned(), text_column(row, "seen_at")?.to_owned()))
        })
        .collect())
}

/// Set `seen_at` on each `(process id, seen_at)` in one transaction; `None`
/// marks the process unseen.
pub fn mark_seen(database: &Database, entries: &[(String, Option<String>)]) -> Result<()> {
    database.transaction(|| {
        let statement = database.prepare("UPDATE processes SET seen_at = ? WHERE id = ?");
        for (id, seen_at) in entries {
            let seen_at = seen_at.as_deref().map_or(Value::Null, text);
            statement.run(&positional(vec![seen_at, text(id)]))?;
        }
        Ok(())
    })
}

/// Finished processes of a workspace not seen since they ended.
pub fn get_unseen_count(database: &Database, workspace_id: &str) -> Result<i64> {
    Ok(database
        .prepare(
            "SELECT COUNT(*) as cnt FROM processes \
             WHERE workspace_id = ? \
               AND status IN ('completed', 'failed') \
               AND end_time IS NOT NULL \
               AND (seen_at IS NULL OR seen_at != end_time)",
        )
        .get(&positional(vec![text(workspace_id)]))?
        .and_then(|row| integer(&row, "cnt"))
        .unwrap_or(0))
}
