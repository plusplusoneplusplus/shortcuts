//! Schedule run history (`schedule_runs`) in the shared process database.
//!
//! Ported from coc's `SqliteScheduleRunPersistence`. The table comes from the
//! process database schema; this module only reads and writes rows.

use std::collections::HashSet;

use super::sql::{optional_text, positional, text, text_column};
use crate::sqlite::{Database, Parameters, Result, Row, Value};
use crate::transcripts::json::Json;

/// Runs kept per repository unless the caller asks for another limit.
pub const MAX_RUNS_DEFAULT: usize = 100;

/// One `schedule_runs` row; absent optional columns are NULL.
#[derive(Clone, Debug, PartialEq)]
pub struct ScheduleRunRow {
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

/// One schedule's runs, newest first.
#[derive(Clone, Debug, PartialEq)]
pub struct ScheduleRunGroup {
    pub repo_id: String,
    pub schedule_id: String,
    pub runs: Vec<ScheduleRunRow>,
}

fn number(value: f64) -> Value {
    if value.fract() == 0.0 {
        Value::Integer(value as i64)
    } else {
        Value::Real(value)
    }
}

fn string(row: &Row, column: &str) -> String {
    text_column(row, column).unwrap_or_default().to_owned()
}

fn optional(row: &Row, column: &str) -> Option<String> {
    text_column(row, column).map(str::to_owned)
}

fn from_row(row: &Row) -> ScheduleRunRow {
    ScheduleRunRow {
        id: string(row, "id"),
        schedule_id: string(row, "schedule_id"),
        repo_id: string(row, "repo_id"),
        started_at: string(row, "started_at"),
        completed_at: optional(row, "completed_at"),
        status: string(row, "status"),
        trigger: string(row, "trigger"),
        summary: optional(row, "summary"),
        error: optional(row, "error"),
        duration_ms: match row.get("duration_ms") {
            Some(Value::Integer(value)) => Some(*value as f64),
            Some(Value::Real(value)) => Some(*value),
            _ => None,
        },
        process_id: optional(row, "process_id"),
        task_id: optional(row, "task_id"),
    }
}

/// Insert a run or overwrite every column of the run with its id.
pub fn upsert_run(database: &Database, run: &ScheduleRunRow) -> Result<()> {
    let parameters = vec![
        ("id", text(&run.id)),
        ("scheduleId", text(&run.schedule_id)),
        ("repoId", text(&run.repo_id)),
        ("startedAt", text(&run.started_at)),
        ("completedAt", optional_text(run.completed_at.as_deref())),
        ("status", text(&run.status)),
        ("trigger", text(&run.trigger)),
        ("summary", optional_text(run.summary.as_deref())),
        ("error", optional_text(run.error.as_deref())),
        ("durationMs", run.duration_ms.map_or(Value::Null, number)),
        ("processId", optional_text(run.process_id.as_deref())),
        ("taskId", optional_text(run.task_id.as_deref())),
    ];
    database
        .prepare(
            "INSERT INTO schedule_runs (id, schedule_id, repo_id, started_at, completed_at, status, trigger, summary, error, duration_ms, process_id, task_id)
            VALUES (@id, @scheduleId, @repoId, @startedAt, @completedAt, @status, @trigger, @summary, @error, @durationMs, @processId, @taskId)
            ON CONFLICT(id) DO UPDATE SET
                schedule_id  = excluded.schedule_id,
                repo_id      = excluded.repo_id,
                started_at   = excluded.started_at,
                completed_at = excluded.completed_at,
                status       = excluded.status,
                trigger      = excluded.trigger,
                summary      = excluded.summary,
                error        = excluded.error,
                duration_ms  = excluded.duration_ms,
                process_id   = excluded.process_id,
                task_id      = excluded.task_id",
        )
        .run(&Parameters::Named(
            parameters.into_iter().map(|(name, value)| (name.to_owned(), value)).collect(),
        ))?;
    Ok(())
}

fn runs_of_repo(database: &Database, repo_id: &str) -> Result<Vec<ScheduleRunRow>> {
    Ok(database
        .prepare("SELECT * FROM schedule_runs WHERE repo_id = ? ORDER BY started_at DESC")
        .all(&positional(vec![text(repo_id)]))?
        .iter()
        .map(from_row)
        .collect())
}

/// Every run grouped by `(repo_id, schedule_id)`, groups in the order their
/// newest run appears and runs newest first. Rows without a schedule id are
/// skipped.
pub fn load_all_runs(database: &Database) -> Result<Vec<ScheduleRunGroup>> {
    let rows = database
        .prepare("SELECT * FROM schedule_runs ORDER BY started_at DESC")
        .all(&Parameters::None)?;
    let mut groups: Vec<ScheduleRunGroup> = Vec::new();
    for row in rows.iter().map(from_row) {
        if row.schedule_id.is_empty() {
            continue;
        }
        match groups
            .iter_mut()
            .find(|group| group.repo_id == row.repo_id && group.schedule_id == row.schedule_id)
        {
            Some(group) => group.runs.push(row),
            None => groups.push(ScheduleRunGroup {
                repo_id: row.repo_id.clone(),
                schedule_id: row.schedule_id.clone(),
                runs: vec![row],
            }),
        }
    }
    Ok(groups)
}

/// The newest run of each schedule of a repository.
pub fn load_latest_runs(database: &Database, repo_id: &str) -> Result<Vec<ScheduleRunRow>> {
    let mut seen = HashSet::new();
    let mut runs = runs_of_repo(database, repo_id)?;
    runs.retain(|run| seen.insert(run.schedule_id.clone()));
    Ok(runs)
}

/// One schedule's newest runs, newest first.
pub fn load_runs(
    database: &Database,
    repo_id: &str,
    schedule_id: &str,
) -> Result<Vec<ScheduleRunRow>> {
    let sql = format!(
        "SELECT * FROM schedule_runs WHERE repo_id = ? AND schedule_id = ? \
         ORDER BY started_at DESC LIMIT {MAX_RUNS_DEFAULT}"
    );
    let rows = database.prepare(&sql).all(&positional(vec![text(repo_id), text(schedule_id)]))?;
    Ok(rows.iter().map(from_row).collect())
}

/// The runs that are still going, or were when their server stopped, started
/// before `time`; oldest first.
pub fn load_running_before(database: &Database, time: &str) -> Result<Vec<ScheduleRunRow>> {
    let rows = database
        .prepare(
            "SELECT * FROM schedule_runs WHERE status = 'running' AND started_at < ? \
             ORDER BY started_at",
        )
        .all(&positional(vec![text(time)]))?;
    Ok(rows.iter().map(from_row).collect())
}

/// Keep a repository's newest `max_runs` runs: running and missed runs always
/// stay and count toward the limit; the oldest finished runs go.
pub fn trim_runs(database: &Database, repo_id: &str, max_runs: usize) -> Result<()> {
    // Counting first keeps the usual case, nothing to remove, off the write lock.
    let count = database
        .prepare("SELECT COUNT(*) as cnt FROM schedule_runs WHERE repo_id = ?")
        .get(&positional(vec![text(repo_id)]))?
        .and_then(|row| match row.get("cnt") {
            Some(Value::Integer(value)) => Some(*value as usize),
            _ => None,
        })
        .unwrap_or(0);
    if count <= max_runs {
        return Ok(());
    }
    database.transaction(|| {
        let runs = runs_of_repo(database, repo_id)?;
        let protected = runs.iter().filter(|run| run.status == "running" || run.status == "missed");
        let keep = max_runs.saturating_sub(protected.count());
        let remove: Vec<&ScheduleRunRow> = runs
            .iter()
            .filter(|run| matches!(run.status.as_str(), "completed" | "failed" | "cancelled"))
            .skip(keep)
            .collect();
        let statement = database.prepare("DELETE FROM schedule_runs WHERE id = ?");
        for run in remove {
            statement.run(&positional(vec![text(&run.id)]))?;
        }
        Ok(())
    })
}

// ============================================================================
// Admin storage snapshot
// ============================================================================

fn snapshot_field(fields: &mut Vec<(String, Json)>, key: &str, value: Option<Json>) {
    if let Some(value) = value {
        fields.push((key.to_owned(), value));
    }
}

/// A row as the storage snapshot exports it: the string columns (absent
/// optional ones omitted), `durationMs` when numeric; no trigger or summary.
fn snapshot_run(row: &Row) -> Json {
    let string = |column: &str| text_column(row, column).map(|v| Json::Str(v.to_owned()));
    let required = |column: &str| Some(string(column).unwrap_or(Json::Str(String::new())));
    let mut fields = Vec::new();
    snapshot_field(&mut fields, "id", required("id"));
    snapshot_field(&mut fields, "scheduleId", required("schedule_id"));
    snapshot_field(&mut fields, "repoId", required("repo_id"));
    snapshot_field(&mut fields, "startedAt", required("started_at"));
    snapshot_field(&mut fields, "completedAt", string("completed_at"));
    snapshot_field(&mut fields, "status", required("status"));
    snapshot_field(&mut fields, "error", string("error"));
    let duration = match row.get("duration_ms") {
        Some(Value::Integer(value)) => Some(Json::Num(*value as f64)),
        Some(Value::Real(value)) => Some(Json::Num(*value)),
        _ => None,
    };
    snapshot_field(&mut fields, "durationMs", duration);
    snapshot_field(&mut fields, "processId", string("process_id"));
    snapshot_field(&mut fields, "taskId", string("task_id"));
    Json::Obj(fields)
}

/// Every run for the storage snapshot, grouped by repository (groups in the
/// order their newest run appears, runs newest first); rows without a
/// repository are skipped.
pub fn snapshot_runs_by_repo(database: &Database) -> Result<Vec<(String, Vec<Json>)>> {
    let rows = database
        .prepare("SELECT * FROM schedule_runs ORDER BY started_at DESC")
        .all(&Parameters::None)?;
    let mut groups: Vec<(String, Vec<Json>)> = Vec::new();
    for row in &rows {
        let Some(repo_id) = text_column(row, "repo_id").filter(|id| !id.is_empty()) else {
            continue;
        };
        let run = snapshot_run(row);
        match groups.iter_mut().find(|(id, _)| id == repo_id) {
            Some((_, runs)) => runs.push(run),
            None => groups.push((repo_id.to_owned(), vec![run])),
        }
    }
    Ok(groups)
}

/// Restore a snapshot's runs for `repo_id` in one transaction, replacing
/// rows with the same id. Runs without a non-empty string id are skipped;
/// fields of the wrong type take the column's import default.
pub fn import_snapshot_runs(database: &Database, repo_id: &str, runs: &[Json]) -> Result<()> {
    if runs.is_empty() {
        return Ok(());
    }
    let statement = database.prepare(
        "INSERT INTO schedule_runs (id, schedule_id, repo_id, started_at, completed_at, status, trigger, summary, error, duration_ms, process_id, task_id)
            VALUES (@id, @scheduleId, @repoId, @startedAt, @completedAt, @status, @trigger, @summary, @error, @durationMs, @processId, @taskId)
            ON CONFLICT (id) DO UPDATE SET schedule_id = excluded.schedule_id, repo_id = excluded.repo_id,
                started_at = excluded.started_at, completed_at = excluded.completed_at, status = excluded.status,
                trigger = excluded.trigger, summary = excluded.summary, error = excluded.error,
                duration_ms = excluded.duration_ms, process_id = excluded.process_id, task_id = excluded.task_id",
    );
    database.transaction(|| {
        for run in runs {
            let Some(id) = run.get("id").and_then(Json::as_str).filter(|id| !id.is_empty()) else {
                continue;
            };
            let field = |key: &str| run.get(key).and_then(Json::as_str);
            let or = |key: &str, default: &str| text(field(key).unwrap_or(default));
            let parameters = vec![
                ("id", text(id)),
                ("scheduleId", or("scheduleId", "")),
                ("repoId", or("repoId", repo_id)),
                ("startedAt", or("startedAt", "")),
                ("completedAt", optional_text(field("completedAt"))),
                ("status", or("status", "completed")),
                ("trigger", or("trigger", "cron")),
                ("summary", optional_text(field("summary"))),
                ("error", optional_text(field("error"))),
                (
                    "durationMs",
                    match run.get("durationMs") {
                        Some(Json::Num(value)) => number(*value),
                        _ => Value::Null,
                    },
                ),
                ("processId", optional_text(field("processId"))),
                ("taskId", optional_text(field("taskId"))),
            ];
            statement.run(&Parameters::Named(
                parameters.into_iter().map(|(name, value)| (name.to_owned(), value)).collect(),
            ))?;
        }
        Ok(())
    })
}

/// How many runs the table holds.
pub fn count_runs(database: &Database) -> Result<f64> {
    Ok(database
        .prepare("SELECT COUNT(*) as cnt FROM schedule_runs")
        .get(&Parameters::None)?
        .and_then(|row| match row.get("cnt") {
            Some(Value::Integer(value)) => Some(*value as f64),
            _ => None,
        })
        .unwrap_or(0.0))
}

/// Delete every run (a storage wipe).
pub fn delete_all_runs(database: &Database) -> Result<()> {
    database.prepare("DELETE FROM schedule_runs").run(&Parameters::None)?;
    Ok(())
}
