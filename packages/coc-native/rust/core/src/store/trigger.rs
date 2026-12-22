//! Trigger records (`triggers`) in the shared process database.
//!
//! Ported from coc's `TriggerStore`: the table creates itself (so in-memory
//! test databases work without the schema migration) and the Sentinel to-do
//! columns are added to older tables. `event`, `action`, `binding` and
//! `delivery` are JSON text the caller serializes and parses; a trigger that
//! never expires stores an empty `expires_at` so the NOT NULL column holds.

use super::sql::{integer, optional_text, positional, text, text_column};
use crate::sqlite::{Database, Error, Parameters, Result, Row, Value};

/// Most `active` triggers the server holds at once.
pub const MAX_ACTIVE_TRIGGERS: i64 = 50;

/// One `triggers` row as the caller reads and writes it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TriggerRecord {
    pub id: String,
    pub workspace_id: String,
    pub process_id: String,
    pub status: String,
    /// JSON text.
    pub event: String,
    /// JSON text.
    pub action: String,
    pub in_flight: bool,
    pub created_at: String,
    /// `None` never expires (stored as `''`).
    pub expires_at: Option<String>,
    pub last_tick_at: Option<String>,
    pub next_tick_at: Option<String>,
    pub revision: f64,
    /// JSON text.
    pub binding: Option<String>,
    pub outcome: Option<String>,
    pub outcome_reason: Option<String>,
    /// JSON text.
    pub delivery: Option<String>,
}

const COLUMNS: [&str; 16] = [
    "id",
    "workspace_id",
    "process_id",
    "status",
    "event",
    "action",
    "in_flight",
    "created_at",
    "expires_at",
    "last_tick_at",
    "next_tick_at",
    "revision",
    "binding",
    "outcome",
    "outcome_reason",
    "delivery",
];

/// Create the table, its indexes and the to-do columns when missing.
pub fn ensure_table(database: &Database) -> Result<()> {
    database.exec(
        "CREATE TABLE IF NOT EXISTS triggers (
            id            TEXT PRIMARY KEY,
            workspace_id  TEXT NOT NULL,
            process_id    TEXT NOT NULL,
            status        TEXT NOT NULL DEFAULT 'active',
            event         TEXT NOT NULL,
            action        TEXT NOT NULL,
            in_flight     INTEGER NOT NULL DEFAULT 0,
            created_at    TEXT NOT NULL,
            expires_at    TEXT NOT NULL,
            last_tick_at  TEXT,
            next_tick_at  TEXT
        )",
    )?;
    database.exec(
        "CREATE INDEX IF NOT EXISTS idx_triggers_process_id ON triggers(process_id);
         CREATE INDEX IF NOT EXISTS idx_triggers_workspace_id ON triggers(workspace_id);
         CREATE INDEX IF NOT EXISTS idx_triggers_status ON triggers(status);",
    )?;
    let columns: Vec<String> = database
        .prepare("PRAGMA table_info(triggers)")
        .all(&Parameters::None)?
        .iter()
        .filter_map(|row| text_column(row, "name").map(str::to_owned))
        .collect();
    for (name, kind) in [
        ("revision", "INTEGER NOT NULL DEFAULT 1"),
        ("binding", "TEXT"),
        ("outcome", "TEXT"),
        ("outcome_reason", "TEXT"),
        ("delivery", "TEXT"),
    ] {
        if !columns.iter().any(|column| column == name) {
            database.exec(&format!("ALTER TABLE triggers ADD COLUMN {name} {kind}"))?;
        }
    }
    Ok(())
}

fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9.007_199_254_740_992e15 {
        Value::Integer(value as i64)
    } else {
        Value::Real(value)
    }
}

fn values(record: &TriggerRecord) -> Vec<Value> {
    vec![
        text(&record.id),
        text(&record.workspace_id),
        text(&record.process_id),
        text(&record.status),
        text(&record.event),
        text(&record.action),
        Value::Integer(i64::from(record.in_flight)),
        text(&record.created_at),
        text(record.expires_at.as_deref().unwrap_or_default()),
        optional_text(record.last_tick_at.as_deref()),
        optional_text(record.next_tick_at.as_deref()),
        number(record.revision),
        optional_text(record.binding.as_deref()),
        optional_text(record.outcome.as_deref()),
        optional_text(record.outcome_reason.as_deref()),
        optional_text(record.delivery.as_deref()),
    ]
}

fn set_clause() -> String {
    COLUMNS[1..].iter().map(|column| format!("{column} = ?")).collect::<Vec<_>>().join(", ")
}

/// `values` reordered for `UPDATE ... SET <all but id> WHERE id = ?`.
fn update_values(record: &TriggerRecord) -> Vec<Value> {
    let mut values = values(record);
    let id = values.remove(0);
    values.push(id);
    values
}

/// Insert a trigger; an `active` one fails once the server-wide limit is reached.
pub fn insert(database: &Database, record: &TriggerRecord) -> Result<()> {
    if record.status == "active" && count_active(database)? >= MAX_ACTIVE_TRIGGERS {
        return Err(Error::InvalidArgument(format!(
            "Server-wide active trigger limit reached ({MAX_ACTIVE_TRIGGERS})"
        )));
    }
    let sql = format!(
        "INSERT INTO triggers ({}) VALUES ({})",
        COLUMNS.join(", "),
        vec!["?"; COLUMNS.len()].join(", ")
    );
    database.prepare(sql).run(&positional(values(record)))?;
    Ok(())
}

/// Overwrite a trigger by id (no row: nothing happens).
pub fn update(database: &Database, record: &TriggerRecord) -> Result<()> {
    let sql = format!("UPDATE triggers SET {} WHERE id = ?", set_clause());
    database.prepare(sql).run(&positional(update_values(record)))?;
    Ok(())
}

/// Overwrite a trigger only while its stored revision is still
/// `expected_revision`; `false` (nothing written) on a lost race.
pub fn update_if_revision(
    database: &Database,
    record: &TriggerRecord,
    expected_revision: f64,
) -> Result<bool> {
    let sql = format!("UPDATE triggers SET {} WHERE id = ? AND revision = ?", set_clause());
    let mut values = update_values(record);
    values.push(number(expected_revision));
    Ok(database.prepare(sql).run(&positional(values))?.changes > 0)
}

fn non_empty(row: &Row, column: &str) -> Option<String> {
    text_column(row, column).filter(|value| !value.is_empty()).map(str::to_owned)
}

fn record(row: &Row) -> TriggerRecord {
    let owned = |column: &str| text_column(row, column).unwrap_or_default().to_owned();
    TriggerRecord {
        id: owned("id"),
        workspace_id: owned("workspace_id"),
        process_id: owned("process_id"),
        status: owned("status"),
        event: owned("event"),
        action: owned("action"),
        in_flight: integer(row, "in_flight").unwrap_or(0) != 0,
        created_at: owned("created_at"),
        expires_at: non_empty(row, "expires_at"),
        last_tick_at: text_column(row, "last_tick_at").map(str::to_owned),
        next_tick_at: text_column(row, "next_tick_at").map(str::to_owned),
        revision: match row.get("revision") {
            Some(Value::Integer(value)) => *value as f64,
            Some(Value::Real(value)) => *value,
            _ => 1.0,
        },
        binding: non_empty(row, "binding"),
        outcome: non_empty(row, "outcome"),
        outcome_reason: non_empty(row, "outcome_reason"),
        delivery: non_empty(row, "delivery"),
    }
}

fn select(database: &Database, sql: &str, parameters: Vec<Value>) -> Result<Vec<TriggerRecord>> {
    Ok(database.prepare(sql).all(&positional(parameters))?.iter().map(record).collect())
}

/// A trigger by id.
pub fn get_by_id(database: &Database, id: &str) -> Result<Option<TriggerRecord>> {
    Ok(database
        .prepare("SELECT * FROM triggers WHERE id = ?")
        .get(&positional(vec![text(id)]))?
        .as_ref()
        .map(record))
}

/// A conversation's triggers, newest first.
pub fn get_by_process(database: &Database, process_id: &str) -> Result<Vec<TriggerRecord>> {
    select(
        database,
        "SELECT * FROM triggers WHERE process_id = ? ORDER BY created_at DESC",
        vec![text(process_id)],
    )
}

/// A workspace's triggers, newest first.
pub fn get_by_workspace(database: &Database, workspace_id: &str) -> Result<Vec<TriggerRecord>> {
    select(
        database,
        "SELECT * FROM triggers WHERE workspace_id = ? ORDER BY created_at DESC",
        vec![text(workspace_id)],
    )
}

/// Every active trigger, oldest first.
pub fn get_active(database: &Database) -> Result<Vec<TriggerRecord>> {
    select(
        database,
        "SELECT * FROM triggers WHERE status = 'active' ORDER BY created_at ASC",
        Vec::new(),
    )
}

/// Every trigger, newest first.
pub fn get_all(database: &Database) -> Result<Vec<TriggerRecord>> {
    select(database, "SELECT * FROM triggers ORDER BY created_at DESC", Vec::new())
}

/// Delete a trigger; `true` when one was deleted.
pub fn delete(database: &Database, id: &str) -> Result<bool> {
    Ok(database
        .prepare("DELETE FROM triggers WHERE id = ?")
        .run(&positional(vec![text(id)]))?
        .changes
        > 0)
}

/// Active triggers server-wide.
pub fn count_active(database: &Database) -> Result<i64> {
    let row = database
        .prepare("SELECT COUNT(*) as cnt FROM triggers WHERE status = 'active'")
        .get(&Parameters::None)?;
    Ok(row.as_ref().and_then(|row| integer(row, "cnt")).unwrap_or(0))
}

/// Take the SQLite writer inside an open transaction before reading state
/// shared with the to-do ledger.
pub fn reserve_writer(database: &Database) -> Result<()> {
    database.prepare("UPDATE triggers SET revision = revision WHERE 0").run(&Parameters::None)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// PR auto-repair ledger (`pr_auto_repair_armed`)
// ---------------------------------------------------------------------------

/// Create the ledger of (origin, PR, task) a project thread's PR monitor was
/// auto-armed for, so a person's later opt-out is never overridden.
pub fn ensure_auto_repair_table(database: &Database) -> Result<()> {
    database.exec(
        "CREATE TABLE IF NOT EXISTS pr_auto_repair_armed (
            origin_id TEXT NOT NULL,
            pr_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            armed_at TEXT NOT NULL,
            PRIMARY KEY (origin_id, pr_id, task_id)
        )",
    )
}

/// Whether the PR was auto-armed for the task before.
pub fn auto_repair_armed(
    database: &Database,
    origin_id: &str,
    pr_id: &str,
    task_id: &str,
) -> Result<bool> {
    Ok(database
        .prepare(
            "SELECT 1 AS hit FROM pr_auto_repair_armed WHERE origin_id = ? AND pr_id = ? AND task_id = ?",
        )
        .get(&positional(vec![text(origin_id), text(pr_id), text(task_id)]))?
        .is_some())
}

/// Record an auto-arm (an existing row is kept).
pub fn record_auto_repair(
    database: &Database,
    origin_id: &str,
    pr_id: &str,
    task_id: &str,
    armed_at: &str,
) -> Result<()> {
    database
        .prepare(
            "INSERT OR IGNORE INTO pr_auto_repair_armed (origin_id, pr_id, task_id, armed_at) VALUES (?, ?, ?, ?)",
        )
        .run(&positional(vec![text(origin_id), text(pr_id), text(task_id), text(armed_at)]))?;
    Ok(())
}
