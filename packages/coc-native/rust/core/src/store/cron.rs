//! Chat-loop crons (`crons`) and one-shot wakeups (`wakeups`) in the shared
//! process database.
//!
//! Ported from coc's `CronStore` and `WakeupStore`. Both create their table
//! and indexes when opened, so they work against databases that predate the
//! schema (in-memory test databases included), and add `crons.workspace_id`
//! to databases created before crons recorded their workspace.

use super::sql::{optional_text, positional, text, text_column};
use crate::sqlite::{Database, Error, Parameters, Result, Row, Value};

/// Most crons that may be active at once, server-wide.
pub const MAX_ACTIVE_CRONS: i64 = 50;

/// One `crons` row. Counters and the interval are JavaScript numbers.
#[derive(Clone, Debug, PartialEq)]
pub struct CronRecord {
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

/// One `wakeups` row.
#[derive(Clone, Debug, PartialEq)]
pub struct WakeupRecord {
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

const CRONS_TABLE: &str = "
    CREATE TABLE IF NOT EXISTS crons (
        id                    TEXT PRIMARY KEY,
        process_id            TEXT NOT NULL,
        description           TEXT NOT NULL DEFAULT '',
        interval_ms           INTEGER NOT NULL,
        status                TEXT NOT NULL DEFAULT 'active',
        created_at            TEXT NOT NULL,
        last_tick_at          TEXT,
        next_tick_at          TEXT,
        tick_count            INTEGER NOT NULL DEFAULT 0,
        consecutive_failures  INTEGER NOT NULL DEFAULT 0,
        expires_at            TEXT NOT NULL,
        paused_reason         TEXT,
        prompt                TEXT NOT NULL DEFAULT '',
        model                 TEXT,
        workspace_id          TEXT
    )";

const CRONS_INDEXES: &str = "
    CREATE INDEX IF NOT EXISTS idx_crons_process_id ON crons(process_id);
    CREATE INDEX IF NOT EXISTS idx_crons_status ON crons(status);
    CREATE INDEX IF NOT EXISTS idx_crons_workspace_id ON crons(workspace_id);";

const WAKEUPS_TABLE: &str = "
    CREATE TABLE IF NOT EXISTS wakeups (
        id              TEXT PRIMARY KEY,
        process_id      TEXT NOT NULL,
        prompt          TEXT NOT NULL DEFAULT '',
        model           TEXT,
        status          TEXT NOT NULL DEFAULT 'pending',
        created_at      TEXT NOT NULL,
        fires_at        TEXT NOT NULL,
        fired_at        TEXT,
        failure_reason  TEXT,
        workspace_id    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_wakeups_process_id ON wakeups(process_id);
    CREATE INDEX IF NOT EXISTS idx_wakeups_status ON wakeups(status);
    CREATE INDEX IF NOT EXISTS idx_wakeups_workspace_id ON wakeups(workspace_id);";

/// A JavaScript number bound the way `NativeDatabase` binds one: whole
/// numbers as INTEGER, anything else as REAL.
fn number(value: f64) -> Value {
    if value.fract() == 0.0 {
        Value::Integer(value as i64)
    } else {
        Value::Real(value)
    }
}

fn number_column(row: &Row, column: &str) -> f64 {
    match row.get(column) {
        Some(Value::Integer(value)) => *value as f64,
        Some(Value::Real(value)) => *value,
        _ => 0.0,
    }
}

fn string_column(row: &Row, column: &str) -> String {
    text_column(row, column).unwrap_or_default().to_owned()
}

fn optional_column(row: &Row, column: &str) -> Option<String> {
    text_column(row, column).map(str::to_owned)
}

fn named(values: Vec<(&str, Value)>) -> Parameters {
    Parameters::Named(values.into_iter().map(|(name, value)| (name.to_owned(), value)).collect())
}

// ============================================================================
// Crons
// ============================================================================

/// Create `crons`, add `workspace_id` where it is missing, and create the
/// indexes. Idempotent.
pub fn ensure_crons_table(database: &Database) -> Result<()> {
    database.exec(CRONS_TABLE)?;
    let columns = database.pragma("table_info(crons)")?;
    let has_workspace =
        columns.iter().any(|column| text_column(column, "name") == Some("workspace_id"));
    if !has_workspace {
        database.exec("ALTER TABLE crons ADD COLUMN workspace_id TEXT")?;
    }
    database.exec(CRONS_INDEXES)
}

fn cron_parameters(cron: &CronRecord, with_identity: bool) -> Parameters {
    let mut values = vec![("id", text(&cron.id))];
    if with_identity {
        values.push(("processId", text(&cron.process_id)));
        values.push(("createdAt", text(&cron.created_at)));
    }
    values.extend([
        ("description", text(&cron.description)),
        ("intervalMs", number(cron.interval_ms)),
        ("status", text(&cron.status)),
        ("lastTickAt", optional_text(cron.last_tick_at.as_deref())),
        ("nextTickAt", optional_text(cron.next_tick_at.as_deref())),
        ("tickCount", number(cron.tick_count)),
        ("consecutiveFailures", number(cron.consecutive_failures)),
        ("expiresAt", text(&cron.expires_at)),
        ("pausedReason", optional_text(cron.paused_reason.as_deref())),
        ("prompt", text(&cron.prompt)),
        ("model", optional_text(cron.model.as_deref())),
        ("workspaceId", optional_text(cron.workspace_id.as_deref())),
    ]);
    named(values)
}

fn cron_from_row(row: &Row) -> CronRecord {
    CronRecord {
        id: string_column(row, "id"),
        process_id: string_column(row, "process_id"),
        description: string_column(row, "description"),
        interval_ms: number_column(row, "interval_ms"),
        status: string_column(row, "status"),
        created_at: string_column(row, "created_at"),
        last_tick_at: optional_column(row, "last_tick_at"),
        next_tick_at: optional_column(row, "next_tick_at"),
        tick_count: number_column(row, "tick_count"),
        consecutive_failures: number_column(row, "consecutive_failures"),
        expires_at: string_column(row, "expires_at"),
        paused_reason: optional_column(row, "paused_reason"),
        prompt: string_column(row, "prompt"),
        model: optional_column(row, "model"),
        workspace_id: optional_column(row, "workspace_id"),
    }
}

fn crons(database: &Database, sql: &str, parameters: Parameters) -> Result<Vec<CronRecord>> {
    Ok(database.prepare(sql).all(&parameters)?.iter().map(cron_from_row).collect())
}

/// Active crons server-wide.
pub fn count_active_crons(database: &Database) -> Result<i64> {
    let row = database
        .prepare("SELECT COUNT(*) as cnt FROM crons WHERE status = 'active'")
        .get(&Parameters::None)?;
    Ok(row.map_or(0, |row| number_column(&row, "cnt") as i64))
}

/// Insert a new cron. An active cron past the server-wide limit is refused
/// with `Server-wide active cron limit reached (50)`.
pub fn insert_cron(database: &Database, cron: &CronRecord) -> Result<()> {
    let active = count_active_crons(database)?;
    if cron.status == "active" && active >= MAX_ACTIVE_CRONS {
        return Err(Error::InvalidArgument(format!(
            "Server-wide active cron limit reached ({MAX_ACTIVE_CRONS})"
        )));
    }
    database
        .prepare(
            "INSERT INTO crons (
                id, process_id, description, interval_ms, status,
                created_at, last_tick_at, next_tick_at, tick_count,
                consecutive_failures, expires_at, paused_reason,
                prompt, model, workspace_id
            ) VALUES (
                @id, @processId, @description, @intervalMs, @status,
                @createdAt, @lastTickAt, @nextTickAt, @tickCount,
                @consecutiveFailures, @expiresAt, @pausedReason,
                @prompt, @model, @workspaceId
            )",
        )
        .run(&cron_parameters(cron, true))?;
    Ok(())
}

/// Overwrite a cron's mutable fields (everything but its process and
/// creation time), matched by id.
pub fn update_cron(database: &Database, cron: &CronRecord) -> Result<()> {
    database
        .prepare(
            "UPDATE crons SET
                description = @description,
                interval_ms = @intervalMs,
                status = @status,
                last_tick_at = @lastTickAt,
                next_tick_at = @nextTickAt,
                tick_count = @tickCount,
                consecutive_failures = @consecutiveFailures,
                expires_at = @expiresAt,
                paused_reason = @pausedReason,
                prompt = @prompt,
                model = @model,
                workspace_id = @workspaceId
            WHERE id = @id",
        )
        .run(&cron_parameters(cron, false))?;
    Ok(())
}

pub fn get_cron(database: &Database, id: &str) -> Result<Option<CronRecord>> {
    Ok(database
        .prepare("SELECT * FROM crons WHERE id = ?")
        .get(&positional(vec![text(id)]))?
        .as_ref()
        .map(cron_from_row))
}

/// A process's crons, newest first.
pub fn crons_by_process(database: &Database, process_id: &str) -> Result<Vec<CronRecord>> {
    crons(
        database,
        "SELECT * FROM crons WHERE process_id = ? ORDER BY created_at DESC",
        positional(vec![text(process_id)]),
    )
}

/// A workspace's crons, newest first.
pub fn crons_by_workspace(database: &Database, workspace_id: &str) -> Result<Vec<CronRecord>> {
    crons(
        database,
        "SELECT * FROM crons WHERE workspace_id = ? ORDER BY created_at DESC",
        positional(vec![text(workspace_id)]),
    )
}

/// Active crons, oldest first.
pub fn active_crons(database: &Database) -> Result<Vec<CronRecord>> {
    crons(
        database,
        "SELECT * FROM crons WHERE status = 'active' ORDER BY created_at ASC",
        Parameters::None,
    )
}

/// Every cron, newest first.
pub fn all_crons(database: &Database) -> Result<Vec<CronRecord>> {
    crons(database, "SELECT * FROM crons ORDER BY created_at DESC", Parameters::None)
}

// ============================================================================
// Wakeups
// ============================================================================

/// Create `wakeups` and its indexes. Idempotent.
pub fn ensure_wakeups_table(database: &Database) -> Result<()> {
    database.exec(WAKEUPS_TABLE)
}

fn wakeup_from_row(row: &Row) -> WakeupRecord {
    WakeupRecord {
        id: string_column(row, "id"),
        process_id: string_column(row, "process_id"),
        prompt: string_column(row, "prompt"),
        model: optional_column(row, "model"),
        status: string_column(row, "status"),
        created_at: string_column(row, "created_at"),
        fires_at: string_column(row, "fires_at"),
        fired_at: optional_column(row, "fired_at"),
        failure_reason: optional_column(row, "failure_reason"),
        workspace_id: optional_column(row, "workspace_id"),
    }
}

fn wakeups(database: &Database, sql: &str, parameters: Parameters) -> Result<Vec<WakeupRecord>> {
    Ok(database.prepare(sql).all(&parameters)?.iter().map(wakeup_from_row).collect())
}

pub fn insert_wakeup(database: &Database, wakeup: &WakeupRecord) -> Result<()> {
    database
        .prepare(
            "INSERT INTO wakeups (
                id, process_id, prompt, model, status,
                created_at, fires_at, fired_at, failure_reason, workspace_id
            ) VALUES (
                @id, @processId, @prompt, @model, @status,
                @createdAt, @firesAt, @firedAt, @failureReason, @workspaceId
            )",
        )
        .run(&named(vec![
            ("id", text(&wakeup.id)),
            ("processId", text(&wakeup.process_id)),
            ("prompt", text(&wakeup.prompt)),
            ("model", optional_text(wakeup.model.as_deref())),
            ("status", text(&wakeup.status)),
            ("createdAt", text(&wakeup.created_at)),
            ("firesAt", text(&wakeup.fires_at)),
            ("firedAt", optional_text(wakeup.fired_at.as_deref())),
            ("failureReason", optional_text(wakeup.failure_reason.as_deref())),
            ("workspaceId", optional_text(wakeup.workspace_id.as_deref())),
        ]))?;
    Ok(())
}

pub fn get_wakeup(database: &Database, id: &str) -> Result<Option<WakeupRecord>> {
    Ok(database
        .prepare("SELECT * FROM wakeups WHERE id = ?")
        .get(&positional(vec![text(id)]))?
        .as_ref()
        .map(wakeup_from_row))
}

/// A process's wakeups, newest first.
pub fn wakeups_by_process(database: &Database, process_id: &str) -> Result<Vec<WakeupRecord>> {
    wakeups(
        database,
        "SELECT * FROM wakeups WHERE process_id = ? ORDER BY created_at DESC",
        positional(vec![text(process_id)]),
    )
}

/// A workspace's wakeups, newest first.
pub fn wakeups_by_workspace(database: &Database, workspace_id: &str) -> Result<Vec<WakeupRecord>> {
    wakeups(
        database,
        "SELECT * FROM wakeups WHERE workspace_id = ? ORDER BY created_at DESC",
        positional(vec![text(workspace_id)]),
    )
}

/// Pending wakeups, soonest first.
pub fn pending_wakeups(database: &Database) -> Result<Vec<WakeupRecord>> {
    wakeups(
        database,
        "SELECT * FROM wakeups WHERE status = 'pending' ORDER BY fires_at ASC",
        Parameters::None,
    )
}

/// Every wakeup, newest first.
pub fn all_wakeups(database: &Database) -> Result<Vec<WakeupRecord>> {
    wakeups(database, "SELECT * FROM wakeups ORDER BY created_at DESC", Parameters::None)
}

fn changed(database: &Database, sql: &str, parameters: Parameters) -> Result<u64> {
    Ok(database.prepare(sql).run(&parameters)?.changes)
}

/// Mark a pending wakeup fired; false when it is missing or already terminal.
pub fn mark_wakeup_fired(database: &Database, id: &str, fired_at: &str) -> Result<bool> {
    Ok(changed(
        database,
        "UPDATE wakeups SET status = 'fired', fired_at = @firedAt, failure_reason = NULL \
         WHERE id = @id AND status = 'pending'",
        named(vec![("id", text(id)), ("firedAt", text(fired_at))]),
    )? > 0)
}

/// Mark a pending wakeup failed with a reason; false when it is missing or
/// already terminal.
pub fn mark_wakeup_failed(
    database: &Database,
    id: &str,
    failure_reason: &str,
    fired_at: &str,
) -> Result<bool> {
    Ok(changed(
        database,
        "UPDATE wakeups SET status = 'failed', fired_at = @firedAt, failure_reason = @failureReason \
         WHERE id = @id AND status = 'pending'",
        named(vec![
            ("id", text(id)),
            ("failureReason", text(failure_reason)),
            ("firedAt", text(fired_at)),
        ]),
    )? > 0)
}

/// Cancel a pending wakeup; false when it is missing or already terminal.
pub fn cancel_wakeup(database: &Database, id: &str) -> Result<bool> {
    Ok(changed(
        database,
        "UPDATE wakeups SET status = 'cancelled', fired_at = NULL WHERE id = @id AND status = 'pending'",
        named(vec![("id", text(id))]),
    )? > 0)
}

/// Delete terminal wakeups created before `cutoff` (an ISO string compared
/// as text); pending ones are kept. Returns the number deleted.
pub fn prune_terminal_wakeups(database: &Database, cutoff: &str) -> Result<u64> {
    changed(
        database,
        "DELETE FROM wakeups WHERE status != 'pending' AND created_at < ?",
        positional(vec![text(cutoff)]),
    )
}
