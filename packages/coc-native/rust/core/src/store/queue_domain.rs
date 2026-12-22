//! Queue rows to and from the domain objects forge works with.
//!
//! Writes take `JSON.stringify` of forge's `QueuedTask` or `PauseMarker` and
//! build the `queue_tasks` row: `payload`, `config`, `result` and
//! `botControl` stored as their raw JSON text, flags as 0/1. Reads turn rows
//! into the JSON of a `QueuedTask`, `PauseMarker` or `QueueRepoState`:
//! camelCase keys in the order forge's mapping wrote them, JSON columns
//! parsed, absent values left out. A JSON column that does not parse fails
//! the read, as `JSON.parse` threw. Ported from forge's
//! `sqlite-queue-store.ts`; `tests/fixtures/queue_domain/golden.json` pins the
//! TypeScript it replaced.

use super::queue;
use super::raw_json::{
    array, is_one, js_string_of, number_value, parse_column, raw_to_value, raw_truthy, Object,
    Writer,
};
use crate::sqlite::{Database, Error, Result, Row, Value};

/// `JSON.stringify` of a domain object, as an object.
fn parse_input(json: &str, what: &str) -> Result<Object> {
    Object::parse(json)
        .ok_or_else(|| Error::InvalidArgument(format!("{what} must be a JSON object")))
}

/// `field ?? fallback` bound as a column.
fn or_value(object: &Object, field: &str, fallback: Value) -> Result<Value> {
    match object.get(field) {
        None | Some("null") => Ok(fallback),
        Some(raw) => raw_to_value(raw, field),
    }
}

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn flag(object: &Object, field: &str) -> Value {
    Value::Integer(i64::from(object.get(field).is_some_and(raw_truthy)))
}

/// `JSON.stringify(field)`: the raw text when present, NULL when absent.
fn json_column(object: &Object, field: &str) -> Value {
    object.get(field).map_or(Value::Null, text)
}

fn position(queue_position: Option<f64>) -> Value {
    queue_position.map_or(Value::Null, number_value)
}

/// The row of a `QueuedTask`.
pub fn task_to_row(task_json: &str, queue_position: Option<f64>) -> Result<Row> {
    let task = parse_input(task_json, "queued task")?;
    let mut row = Row::new();
    row.insert("id".into(), or_value(&task, "id", Value::Null)?);
    row.insert("repo_id".into(), or_value(&task, "repoId", text(""))?);
    row.insert("folder_path".into(), or_value(&task, "folderPath", Value::Null)?);
    row.insert("type".into(), or_value(&task, "type", Value::Null)?);
    row.insert("priority".into(), or_value(&task, "priority", Value::Null)?);
    row.insert("status".into(), or_value(&task, "status", Value::Null)?);
    row.insert("created_at".into(), or_value(&task, "createdAt", Value::Null)?);
    row.insert("started_at".into(), or_value(&task, "startedAt", Value::Null)?);
    row.insert("completed_at".into(), or_value(&task, "completedAt", Value::Null)?);
    row.insert("display_name".into(), or_value(&task, "displayName", Value::Null)?);
    row.insert("process_id".into(), or_value(&task, "processId", Value::Null)?);
    row.insert("error".into(), or_value(&task, "error", Value::Null)?);
    row.insert("retry_count".into(), or_value(&task, "retryCount", Value::Integer(0))?);
    row.insert("concurrency_mode".into(), or_value(&task, "concurrencyMode", Value::Null)?);
    row.insert("frozen".into(), flag(&task, "frozen"));
    row.insert("frozen_until".into(), or_value(&task, "frozenUntil", Value::Null)?);
    row.insert("admitted".into(), flag(&task, "admitted"));
    row.insert("kind".into(), text("task"));
    row.insert("queue_position".into(), position(queue_position));
    row.insert("duration_hours".into(), Value::Null);
    row.insert("scope".into(), Value::Null);
    row.insert("bot_control".into(), json_column(&task, "botControl"));
    row.insert("payload".into(), json_column(&task, "payload"));
    row.insert("config".into(), json_column(&task, "config"));
    row.insert("result".into(), json_column(&task, "result"));
    Ok(row)
}

/// The row of a `PauseMarker`; `repo_id` stands in for a marker without one.
fn pause_marker_to_row(marker: &Object, repo_id: &str, queue_position: Option<f64>) -> Result<Row> {
    let mut row = Row::new();
    row.insert("id".into(), or_value(marker, "id", Value::Null)?);
    row.insert("repo_id".into(), or_value(marker, "repoId", text(repo_id))?);
    row.insert("folder_path".into(), Value::Null);
    row.insert("type".into(), text("pause-marker"));
    row.insert("priority".into(), text("normal"));
    row.insert("status".into(), text("queued"));
    row.insert("created_at".into(), or_value(marker, "createdAt", Value::Null)?);
    for column in ["started_at", "completed_at", "display_name", "process_id", "error"] {
        row.insert(column.into(), Value::Null);
    }
    row.insert("retry_count".into(), Value::Integer(0));
    row.insert("concurrency_mode".into(), Value::Null);
    row.insert("frozen".into(), Value::Integer(0));
    row.insert("frozen_until".into(), Value::Null);
    row.insert("admitted".into(), Value::Integer(0));
    row.insert("kind".into(), text("pause-marker"));
    row.insert("queue_position".into(), position(queue_position));
    row.insert("duration_hours".into(), or_value(marker, "durationHours", Value::Null)?);
    row.insert("scope".into(), or_value(marker, "scope", Value::Null)?);
    row.insert("bot_control".into(), Value::Null);
    row.insert("payload".into(), text("{}"));
    row.insert("config".into(), text("{}"));
    row.insert("result".into(), Value::Null);
    Ok(row)
}

/// Insert or replace a task.
pub fn upsert_queue_task_json(
    database: &Database,
    task_json: &str,
    queue_position: Option<f64>,
) -> Result<()> {
    queue::upsert_queue_task(database, &task_to_row(task_json, queue_position)?)
}

/// Insert or replace a task or pause marker (`kind: 'pause-marker'`).
pub fn upsert_queue_item_json(
    database: &Database,
    item_json: &str,
    repo_id: &str,
    queue_position: Option<f64>,
) -> Result<()> {
    let item = parse_input(item_json, "queue item")?;
    let row = if item.get("kind") == Some("\"pause-marker\"") {
        pause_marker_to_row(&item, repo_id, queue_position)?
    } else {
        task_to_row(item_json, queue_position)?
    };
    queue::upsert_queue_task(database, &row)
}

fn column<'a>(row: &'a Row, name: &str) -> &'a Value {
    row.get(name).unwrap_or(&Value::Null)
}

fn is_text(value: &Value, expected: &str) -> bool {
    matches!(value, Value::Text(text) if text == expected)
}

/// `JSON.parse(row[name])` as raw JSON.
fn parsed(row: &Row, name: &str) -> Result<String> {
    match column(row, name) {
        Value::Text(text) => {
            let id = js_string_of(column(row, "id"));
            parse_column(text, &format!("queue_tasks.{name} of {id}")).map(str::to_owned)
        }
        other => {
            let mut out = String::new();
            super::raw_json::write_value(&mut out, other);
            Ok(out)
        }
    }
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Integer(n) => *n != 0,
        Value::Real(n) => *n != 0.0 && !n.is_nan(),
        Value::Text(text) => !text.is_empty(),
        Value::Blob(_) => true,
    }
}

/// A `queue_tasks` row as a `QueuedTask`.
pub fn row_to_task(row: &Row) -> Result<String> {
    let mut out = Writer::new();
    out.value("id", column(row, "id"));
    out.value("type", column(row, "type"));
    out.value("priority", column(row, "priority"));
    out.value("status", column(row, "status"));
    out.value("createdAt", column(row, "created_at"));
    out.raw("payload", &parsed(row, "payload")?);
    out.raw("config", &parsed(row, "config")?);
    let repo_id = column(row, "repo_id");
    if js_truthy(repo_id) {
        out.value("repoId", repo_id);
    }
    for (name, key) in [
        ("folder_path", "folderPath"),
        ("started_at", "startedAt"),
        ("completed_at", "completedAt"),
        ("display_name", "displayName"),
        ("process_id", "processId"),
    ] {
        if !matches!(column(row, name), Value::Null) {
            out.value(key, column(row, name));
        }
    }
    if !matches!(column(row, "result"), Value::Null) {
        out.raw("result", &parsed(row, "result")?);
    }
    if !matches!(column(row, "error"), Value::Null) {
        out.value("error", column(row, "error"));
    }
    let retry_count = column(row, "retry_count");
    if !matches!(retry_count, Value::Integer(0))
        && !matches!(retry_count, Value::Real(n) if *n == 0.0)
    {
        out.value("retryCount", retry_count);
    }
    if !matches!(column(row, "concurrency_mode"), Value::Null) {
        out.value("concurrencyMode", column(row, "concurrency_mode"));
    }
    if is_one(row.get("frozen")) {
        out.raw("frozen", "true");
    }
    if !matches!(column(row, "frozen_until"), Value::Null) {
        out.value("frozenUntil", column(row, "frozen_until"));
    }
    if is_one(row.get("admitted")) {
        out.raw("admitted", "true");
    }
    if !matches!(column(row, "bot_control"), Value::Null) {
        out.raw("botControl", &parsed(row, "bot_control")?);
    }
    Ok(out.finish())
}

/// A stored pause duration: absent, or a number in (0, 24].
fn pause_duration_hours(value: &Value) -> Result<Option<f64>> {
    let number = match value {
        Value::Null => return Ok(None),
        Value::Integer(n) => Some(*n as f64),
        Value::Real(n) => Some(*n),
        _ => None,
    };
    match number {
        Some(n) if n.is_finite() && n > 0.0 && n <= 24.0 => Ok(Some(n)),
        _ => Err(Error::InvalidArgument(format!(
            "Invalid persisted pause marker durationHours: {}",
            js_string_of(value)
        ))),
    }
}

/// A `queue_tasks` row as a `PauseMarker` or `QueuedTask`.
pub fn row_to_queue_item(row: &Row) -> Result<String> {
    if !is_text(column(row, "kind"), "pause-marker")
        && !is_text(column(row, "type"), "pause-marker")
    {
        return row_to_task(row);
    }
    let duration_hours = column(row, "duration_hours");
    let has_duration = pause_duration_hours(duration_hours)?.is_some();
    let mut out = Writer::new();
    out.raw("kind", "\"pause-marker\"");
    out.value("id", column(row, "id"));
    let repo_id = column(row, "repo_id");
    if js_truthy(repo_id) {
        out.value("repoId", repo_id);
    }
    out.value("createdAt", column(row, "created_at"));
    if has_duration {
        out.value("durationHours", duration_hours);
    }
    match column(row, "scope") {
        Value::Null => {}
        scope if is_text(scope, "autopilot") => out.string("scope", "autopilot"),
        _ => out.string("scope", "all"),
    }
    Ok(out.finish())
}

/// Tasks (no pause markers) as a JSON array of `QueuedTask`, in queue order.
pub fn get_queue_tasks_json(
    database: &Database,
    repo_id: Option<&str>,
    statuses: &[String],
) -> Result<String> {
    let rows = queue::get_queue_task_rows(database, repo_id, statuses, true)?;
    Ok(array(rows.iter().map(row_to_task).collect::<Result<Vec<_>>>()?))
}

/// Tasks and pause markers as a JSON array, in queue order.
pub fn get_queue_items_json(
    database: &Database,
    repo_id: Option<&str>,
    statuses: &[String],
) -> Result<String> {
    let rows = queue::get_queue_task_rows(database, repo_id, statuses, false)?;
    Ok(array(rows.iter().map(row_to_queue_item).collect::<Result<Vec<_>>>()?))
}

/// A `queue_repo_state` row as a `QueueRepoState`.
pub fn row_to_repo_state(row: &Row) -> Result<String> {
    let repo = js_string_of(column(row, "repo_id"));
    let json = |name: &str| -> Result<Option<String>> {
        match column(row, name) {
            Value::Null => Ok(None),
            Value::Text(text) => parse_column(text, &format!("queue_repo_state.{name} of {repo}"))
                .map(|raw| Some(raw.to_owned())),
            other => {
                let mut out = String::new();
                super::raw_json::write_value(&mut out, other);
                Ok(Some(out))
            }
        }
    };
    let pause_reason = json("pause_reason")?;
    let pr_gate = json("pr_gate")?;
    let mut out = Writer::new();
    let flag = |out: &mut Writer, key: &str, name: &str| {
        out.raw(key, if is_one(row.get(name)) { "true" } else { "false" });
    };
    let optional = |out: &mut Writer, key: &str, name: &str| {
        if !matches!(column(row, name), Value::Null) {
            out.value(key, column(row, name));
        }
    };
    flag(&mut out, "isPaused", "is_paused");
    if let Some(reason) = &pause_reason {
        out.raw("pauseReason", reason);
    }
    flag(&mut out, "queuePaused", "queue_paused");
    optional(&mut out, "queuePausedUntil", "queue_paused_until");
    flag(&mut out, "autopilotPaused", "autopilot_paused");
    optional(&mut out, "autopilotPausedUntil", "autopilot_paused_until");
    optional(&mut out, "taskDelayMinutes", "task_delay_minutes");
    optional(&mut out, "autopilotTaskDelayMinutes", "autopilot_task_delay_minutes");
    if let Some(gate) = &pr_gate {
        out.raw("prGate", gate);
    }
    Ok(out.finish())
}

/// One repo's `QueueRepoState`, or `None` when it has none.
pub fn get_queue_repo_state_json(database: &Database, repo_id: &str) -> Result<Option<String>> {
    queue::get_queue_repo_state_row(database, repo_id)?.as_ref().map(row_to_repo_state).transpose()
}

/// Every repo's state as a JSON array of `[repoId, QueueRepoState]` pairs.
pub fn get_all_queue_repo_states_json(database: &Database) -> Result<String> {
    let rows = queue::get_all_queue_repo_state_rows(database)?;
    let pairs = rows
        .iter()
        .map(|row| {
            let mut out = String::from("[");
            super::raw_json::write_value(&mut out, column(row, "repo_id"));
            out.push(',');
            out.push_str(&row_to_repo_state(row)?);
            out.push(']');
            Ok(out)
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(array(pairs))
}
