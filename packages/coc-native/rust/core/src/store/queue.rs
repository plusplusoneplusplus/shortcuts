//! Queue persistence: `queue_tasks` rows (tasks and pause markers) and
//! per-repo `queue_repo_state`.
//!
//! Ported from forge's `SqliteQueueStore`; forge keeps serializing tasks to
//! rows and back.

use super::queue_persistence::INTERRUPTED_BY_RESTART;
use super::sql::{named, optional_text, placeholders, positional, text, upsert_sql};
use crate::sqlite::{Database, Result, Row, Value};

/// Columns `upsert_queue_task` writes, in the TypeScript statement's order.
pub const QUEUE_TASK_COLUMNS: [&str; 25] = [
    "id",
    "repo_id",
    "folder_path",
    "type",
    "priority",
    "status",
    "created_at",
    "started_at",
    "completed_at",
    "display_name",
    "process_id",
    "error",
    "retry_count",
    "concurrency_mode",
    "frozen",
    "frozen_until",
    "admitted",
    "kind",
    "queue_position",
    "duration_hours",
    "scope",
    "payload",
    "config",
    "result",
    "bot_control",
];

const QUEUE_TASK_DEFAULTS: [(&str, &str); 5] = [
    ("priority", "normal"),
    ("status", "queued"),
    ("kind", "task"),
    ("payload", "{}"),
    ("config", "{}"),
];

/// Insert or replace a queue row (a task or a pause marker). Missing columns
/// bind NULL, or their default when they can't be NULL; unknown keys are
/// ignored.
pub fn upsert_queue_task(database: &Database, row: &Row) -> Result<()> {
    let mut row = row.clone();
    for (column, default) in QUEUE_TASK_DEFAULTS {
        let value = row.entry(column.to_owned()).or_insert(Value::Null);
        if *value == Value::Null {
            *value = text(default);
        }
    }
    database
        .prepare(upsert_sql("queue_tasks", &QUEUE_TASK_COLUMNS, &["id"]))
        .run(&named(&QUEUE_TASK_COLUMNS, &row))?;
    Ok(())
}

pub fn get_queue_task_row(database: &Database, id: &str) -> Result<Option<Row>> {
    database.prepare("SELECT * FROM queue_tasks WHERE id = ?").get(&positional(vec![text(id)]))
}

/// Delete one queue row; returns the number deleted.
pub fn remove_queue_task(database: &Database, id: &str) -> Result<u64> {
    Ok(database
        .prepare("DELETE FROM queue_tasks WHERE id = ?")
        .run(&positional(vec![text(id)]))?
        .changes)
}

/// Remove a chat's finished tasks: the ones that ran it, and the one it is
/// named after when that has no other chat.
pub fn remove_finished_tasks_of(database: &Database, process_id: &str) -> Result<u64> {
    let task_id = crate::forge_queue::to_task_id(process_id);
    Ok(database
        .prepare(
            "DELETE FROM queue_tasks
             WHERE status IN ('completed', 'failed', 'cancelled')
               AND (COALESCE(process_id, json_extract(payload, '$.processId')) = ?
                 OR (id = ? AND COALESCE(process_id, json_extract(payload, '$.processId')) IS NULL))",
        )
        .run(&positional(vec![text(process_id), text(task_id.as_deref().unwrap_or(process_id))]))?
        .changes)
}

/// Whether a task of the chat waits or runs.
pub fn has_open_task(database: &Database, process_id: &str) -> Result<bool> {
    Ok(get_open_task_row(database, process_id)?.is_some())
}

/// The `status` and `relay_request_id` of a chat's running task, else of one
/// that waits.
pub fn get_open_task_row(database: &Database, process_id: &str) -> Result<Option<Row>> {
    let task_id = crate::forge_queue::to_task_id(process_id);
    database
        .prepare(
            "SELECT status, json_extract(payload, '$.relayRequestId') AS relay_request_id
             FROM queue_tasks
             WHERE status IN ('queued', 'running')
               AND (COALESCE(process_id, json_extract(payload, '$.processId')) = ? OR id = ?)
             ORDER BY status = 'running' DESC LIMIT 1",
        )
        .get(&positional(vec![text(process_id), text(task_id.as_deref().unwrap_or(process_id))]))
}

/// A task that waits or runs.
pub struct OpenTask {
    pub running: bool,
    pub payload: serde_json::Value,
}

/// The tasks of the chat that wait or run, in the queue's order.
pub fn open_tasks_of(database: &Database, process_id: &str) -> Result<Vec<OpenTask>> {
    let task_id = crate::forge_queue::to_task_id(process_id);
    let rows = database
        .prepare(
            "SELECT status, payload FROM queue_tasks
             WHERE status IN ('queued', 'running')
               AND (COALESCE(process_id, json_extract(payload, '$.processId')) = ? OR id = ?)
             ORDER BY queue_position IS NULL, queue_position, created_at",
        )
        .all(&positional(vec![text(process_id), text(task_id.as_deref().unwrap_or(process_id))]))?;
    let task = |row: Row| OpenTask {
        running: matches!(row.get("status"), Some(Value::Text(status)) if status == "running"),
        payload: match row.get("payload") {
            Some(Value::Text(payload)) => serde_json::from_str(payload).unwrap_or_default(),
            _ => serde_json::Value::Null,
        },
    };
    Ok(rows.into_iter().map(task).collect())
}

/// Queue rows, optionally of one repo and in the given statuses (none means
/// any). `tasks_only` leaves out pause markers. Ordered by queue position
/// (unpositioned last), then creation time.
pub fn get_queue_task_rows(
    database: &Database,
    repo_id: Option<&str>,
    statuses: &[String],
    tasks_only: bool,
) -> Result<Vec<Row>> {
    let mut clauses = Vec::new();
    let mut values = Vec::new();
    if let Some(repo_id) = repo_id {
        clauses.push("repo_id = ?".to_owned());
        values.push(text(repo_id));
    }
    if !statuses.is_empty() {
        clauses.push(format!("status IN ({})", placeholders(statuses.len())));
        values.extend(statuses.iter().map(|status| text(status)));
    }
    if tasks_only {
        clauses.push("(kind IS NULL OR kind = 'task')".to_owned());
    }
    let mut sql = "SELECT * FROM queue_tasks".to_owned();
    if !clauses.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&clauses.join(" AND "));
    }
    sql.push_str(
        " ORDER BY CASE WHEN queue_position IS NULL THEN 1 ELSE 0 END, queue_position ASC, created_at ASC",
    );
    database.prepare(sql).all(&positional(values))
}

/// The task that carries a message, by its relay request id: one that is not
/// over before one that is, then the newest.
pub fn get_request_task_row(database: &Database, request_id: &str) -> Result<Option<Row>> {
    database
        .prepare(
            "SELECT * FROM queue_tasks
             WHERE (kind IS NULL OR kind = 'task')
               AND json_extract(payload, '$.relayRequestId') = ?
             ORDER BY status IN ('completed', 'failed', 'cancelled'), created_at DESC",
        )
        .get(&positional(vec![text(request_id)]))
}

/// Whether a message of the chat has a task, other than one that a restart cut
/// off: the task `task_id`, or another that carries the message.
pub fn has_task_of_message(
    database: &Database,
    task_id: &str,
    process_id: &str,
    message_id: &str,
) -> Result<bool> {
    let task = database.prepare(
        "SELECT 1 FROM queue_tasks
         WHERE (id = ? OR (json_extract(payload, '$.processId') = ?
             AND json_extract(payload, '$.deferredMessage.id') = ?))
           AND error IS DISTINCT FROM ?",
    );
    let of = [task_id, process_id, message_id, INTERRUPTED_BY_RESTART];
    Ok(task.get(&positional(of.map(text).into()))?.is_some())
}

/// Whether the task waits and carries the message.
pub fn is_waiting_task_of_message(
    database: &Database,
    task_id: &str,
    message_id: &str,
) -> Result<bool> {
    let task = database.prepare(
        "SELECT 1 FROM queue_tasks WHERE id = ? AND status = 'queued'
           AND json_extract(payload, '$.deferredMessage.id') = ?",
    );
    Ok(task.get(&positional([task_id, message_id].map(text).into()))?.is_some())
}

/// Delete one repo's queue rows, or every row; returns the number deleted.
pub fn clear_queue_tasks(database: &Database, repo_id: Option<&str>) -> Result<u64> {
    let run = match repo_id {
        Some(repo_id) => database
            .prepare("DELETE FROM queue_tasks WHERE repo_id = ?")
            .run(&positional(vec![text(repo_id)]))?,
        None => database.prepare("DELETE FROM queue_tasks").run(&positional(Vec::new()))?,
    };
    Ok(run.changes)
}

pub fn get_queue_repo_state_row(database: &Database, repo_id: &str) -> Result<Option<Row>> {
    database
        .prepare("SELECT * FROM queue_repo_state WHERE repo_id = ?")
        .get(&positional(vec![text(repo_id)]))
}

pub fn get_all_queue_repo_state_rows(database: &Database) -> Result<Vec<Row>> {
    database.prepare("SELECT * FROM queue_repo_state").all(&positional(Vec::new()))
}

/// Set a repo's legacy pause flag and reason (JSON), keeping its other state.
pub fn set_queue_repo_state(
    database: &Database,
    repo_id: &str,
    is_paused: bool,
    pause_reason: Option<&str>,
) -> Result<()> {
    database
        .prepare(
            "INSERT INTO queue_repo_state (repo_id, is_paused, pause_reason) \
             VALUES (?, ?, ?) \
             ON CONFLICT(repo_id) DO UPDATE SET \
                 is_paused = excluded.is_paused, \
                 pause_reason = excluded.pause_reason",
        )
        .run(&positional(vec![
            text(repo_id),
            Value::Integer(i64::from(is_paused)),
            optional_text(pause_reason),
        ]))?;
    Ok(())
}

/// Manager-level queue and autopilot pause state of one repo queue. Numbers
/// bind as given; `Value::Null` clears.
#[derive(Clone, Debug, PartialEq)]
pub struct QueueControlState {
    pub queue_paused: bool,
    pub queue_paused_until: Value,
    pub autopilot_paused: bool,
    pub autopilot_paused_until: Value,
    pub task_delay_minutes: Value,
    pub autopilot_task_delay_minutes: Value,
}

/// Persist a repo's queue and autopilot pause state, keeping its other state.
pub fn set_queue_control_state(
    database: &Database,
    repo_id: &str,
    state: &QueueControlState,
) -> Result<()> {
    database
        .prepare(
            "INSERT INTO queue_repo_state ( \
                 repo_id, queue_paused, queue_paused_until, autopilot_paused, \
                 autopilot_paused_until, task_delay_minutes, autopilot_task_delay_minutes) \
             VALUES (?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(repo_id) DO UPDATE SET \
                 queue_paused = excluded.queue_paused, \
                 queue_paused_until = excluded.queue_paused_until, \
                 autopilot_paused = excluded.autopilot_paused, \
                 autopilot_paused_until = excluded.autopilot_paused_until, \
                 task_delay_minutes = excluded.task_delay_minutes, \
                 autopilot_task_delay_minutes = excluded.autopilot_task_delay_minutes",
        )
        .run(&positional(vec![
            text(repo_id),
            Value::Integer(i64::from(state.queue_paused)),
            state.queue_paused_until.clone(),
            Value::Integer(i64::from(state.autopilot_paused)),
            state.autopilot_paused_until.clone(),
            state.task_delay_minutes.clone(),
            state.autopilot_task_delay_minutes.clone(),
        ]))?;
    Ok(())
}

/// Persist (`Some`, JSON) or clear a repo's implement-plan chain gate.
pub fn set_repo_gate_state(database: &Database, repo_id: &str, gate: Option<&str>) -> Result<()> {
    database
        .prepare(
            "INSERT INTO queue_repo_state (repo_id, pr_gate) VALUES (?, ?) \
             ON CONFLICT(repo_id) DO UPDATE SET pr_gate = excluded.pr_gate",
        )
        .run(&positional(vec![text(repo_id), optional_text(gate)]))?;
    Ok(())
}

/// Delete a repo's state; returns the number deleted.
pub fn remove_queue_repo_state(database: &Database, repo_id: &str) -> Result<u64> {
    Ok(database
        .prepare("DELETE FROM queue_repo_state WHERE repo_id = ?")
        .run(&positional(vec![text(repo_id)]))?
        .changes)
}
