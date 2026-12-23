//! One row per completed agent turn (`turn_performance`): when it was queued,
//! started, first answered and ended, its tokens and the derived rates.
//!
//! Ported from coc's `TurnPerformanceStore`. The table and its indexes are
//! created when the store opens, so it works against databases that predate
//! the schema. Aggregation is [`crate::forge_ai::turn_performance`]'s.

use super::sql::{optional_text, placeholders, positional, text, text_column};
use crate::schedules::iso_from_ms;
use crate::sqlite::{Database, Error, Parameters, Result, Row, Value};

const TABLE: &str = "
    CREATE TABLE IF NOT EXISTS turn_performance (
        id                TEXT PRIMARY KEY,
        process_id        TEXT NOT NULL,
        turn_index        INTEGER NOT NULL,
        workspace_id      TEXT,
        provider          TEXT,
        model             TEXT,
        effort_tier       TEXT,
        mode              TEXT,
        kind              TEXT,
        enqueued_at       TEXT,
        started_at        TEXT NOT NULL,
        first_output_at   TEXT,
        ended_at          TEXT NOT NULL,
        ttft_ms           INTEGER,
        queue_wait_ms     INTEGER,
        generation_ms     INTEGER,
        wall_ms           INTEGER NOT NULL,
        input_tokens      INTEGER,
        output_tokens     INTEGER,
        total_tokens      INTEGER,
        tps_generation    REAL,
        tps_wall          REAL,
        status            TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_turn_perf_process_id ON turn_performance(process_id);
    CREATE INDEX IF NOT EXISTS idx_turn_perf_started_at ON turn_performance(started_at);
    CREATE INDEX IF NOT EXISTS idx_turn_perf_workspace  ON turn_performance(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_turn_perf_model      ON turn_performance(model);";

const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

/// One `turn_performance` row. Counters are JavaScript numbers; `None` is an
/// unknown value, never 0.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TurnPerformanceRecord {
    pub id: String,
    pub process_id: String,
    pub turn_index: f64,
    pub workspace_id: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort_tier: Option<String>,
    pub mode: Option<String>,
    pub kind: Option<String>,
    pub enqueued_at: Option<String>,
    pub started_at: String,
    pub first_output_at: Option<String>,
    pub ended_at: String,
    pub ttft_ms: Option<f64>,
    pub queue_wait_ms: Option<f64>,
    pub generation_ms: Option<f64>,
    pub wall_ms: f64,
    pub input_tokens: Option<f64>,
    pub output_tokens: Option<f64>,
    pub total_tokens: Option<f64>,
    pub tps_generation: Option<f64>,
    pub tps_wall: Option<f64>,
    pub status: String,
}

/// Which turns to read; an unset field does not restrict.
#[derive(Clone, Debug, Default)]
pub struct TurnPerformanceFilter {
    /// Started within this many days of the given `now` (epoch ms).
    pub days: Option<(f64, f64)>,
    pub process_id: Option<String>,
    /// Only the first turn of each chat.
    pub first_turn_only: bool,
    /// Any of these terminal statuses; empty is all of them.
    pub statuses: Vec<String>,
}

/// Create the table and its indexes. Idempotent.
pub fn ensure_turn_performance_table(database: &Database) -> Result<()> {
    database.exec(TABLE)
}

/// Bound as `NativeDatabase` binds a JavaScript number: whole numbers as
/// INTEGER, anything else as REAL.
fn number(value: f64) -> Value {
    if value.fract() == 0.0 {
        Value::Integer(value as i64)
    } else {
        Value::Real(value)
    }
}

fn optional_number(value: Option<f64>) -> Value {
    value.map_or(Value::Null, number)
}

fn number_column(row: &Row, column: &str) -> Option<f64> {
    match row.get(column) {
        Some(Value::Integer(value)) => Some(*value as f64),
        Some(Value::Real(value)) => Some(*value),
        _ => None,
    }
}

fn columns(record: &TurnPerformanceRecord) -> Vec<(&'static str, Value)> {
    let optional = |value: &Option<String>| optional_text(value.as_deref());
    vec![
        ("id", text(&record.id)),
        ("process_id", text(&record.process_id)),
        ("turn_index", number(record.turn_index)),
        ("workspace_id", optional(&record.workspace_id)),
        ("provider", optional(&record.provider)),
        ("model", optional(&record.model)),
        ("effort_tier", optional(&record.effort_tier)),
        ("mode", optional(&record.mode)),
        ("kind", optional(&record.kind)),
        ("enqueued_at", optional(&record.enqueued_at)),
        ("started_at", text(&record.started_at)),
        ("first_output_at", optional(&record.first_output_at)),
        ("ended_at", text(&record.ended_at)),
        ("ttft_ms", optional_number(record.ttft_ms)),
        ("queue_wait_ms", optional_number(record.queue_wait_ms)),
        ("generation_ms", optional_number(record.generation_ms)),
        ("wall_ms", number(record.wall_ms)),
        ("input_tokens", optional_number(record.input_tokens)),
        ("output_tokens", optional_number(record.output_tokens)),
        ("total_tokens", optional_number(record.total_tokens)),
        ("tps_generation", optional_number(record.tps_generation)),
        ("tps_wall", optional_number(record.tps_wall)),
        ("status", text(&record.status)),
    ]
}

/// Write one turn. A row with the same id is replaced, so a retried
/// settlement cannot count twice.
pub fn record_turn(database: &Database, record: &TurnPerformanceRecord) -> Result<()> {
    let columns = columns(record);
    let names: Vec<&str> = columns.iter().map(|(name, _)| *name).collect();
    let values: Vec<String> = names.iter().map(|name| format!("@{name}")).collect();
    let updates: Vec<String> =
        names.iter().skip(1).map(|name| format!("{name} = excluded.{name}")).collect();
    let sql = format!(
        "INSERT INTO turn_performance ({}) VALUES ({}) ON CONFLICT(id) DO UPDATE SET {}",
        names.join(", "),
        values.join(", "),
        updates.join(", ")
    );
    let parameters = Parameters::Named(
        columns.into_iter().map(|(name, value)| (name.to_owned(), value)).collect(),
    );
    database.prepare(&sql).run(&parameters)?;
    Ok(())
}

fn from_row(row: &Row) -> TurnPerformanceRecord {
    let string = |column| text_column(row, column).unwrap_or_default().to_owned();
    let optional = |column| text_column(row, column).map(str::to_owned);
    let number = |column| number_column(row, column);
    TurnPerformanceRecord {
        id: string("id"),
        process_id: string("process_id"),
        turn_index: number("turn_index").unwrap_or_default(),
        workspace_id: optional("workspace_id"),
        provider: optional("provider"),
        model: optional("model"),
        effort_tier: optional("effort_tier"),
        mode: optional("mode"),
        kind: optional("kind"),
        enqueued_at: optional("enqueued_at"),
        started_at: string("started_at"),
        first_output_at: optional("first_output_at"),
        ended_at: string("ended_at"),
        ttft_ms: number("ttft_ms"),
        queue_wait_ms: number("queue_wait_ms"),
        generation_ms: number("generation_ms"),
        wall_ms: number("wall_ms").unwrap_or_default(),
        input_tokens: number("input_tokens"),
        output_tokens: number("output_tokens"),
        total_tokens: number("total_tokens"),
        tps_generation: number("tps_generation"),
        tps_wall: number("tps_wall"),
        status: string("status"),
    }
}

/// The matching turns, newest first.
pub fn query_turns(
    database: &Database,
    filter: &TurnPerformanceFilter,
) -> Result<Vec<TurnPerformanceRecord>> {
    let mut clauses = Vec::new();
    let mut values = Vec::new();
    if let Some((days, now_ms)) = filter.days {
        let cutoff = iso_from_ms(now_ms - days * DAY_MS).map_err(Error::InvalidArgument)?;
        clauses.push("started_at >= ?".to_owned());
        values.push(Value::Text(cutoff));
    }
    if let Some(process_id) = &filter.process_id {
        clauses.push("process_id = ?".to_owned());
        values.push(text(process_id));
    }
    if filter.first_turn_only {
        clauses.push("turn_index = 0".to_owned());
    }
    if !filter.statuses.is_empty() {
        clauses.push(format!("status IN ({})", placeholders(filter.statuses.len())));
        values.extend(filter.statuses.iter().map(|status| text(status)));
    }
    let filter = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    let rows = database
        .prepare(format!(
            "SELECT * FROM turn_performance{filter} ORDER BY started_at DESC, turn_index DESC"
        ))
        .all(&positional(values))?;
    Ok(rows.iter().map(from_row).collect())
}

/// Delete the turns that started before the ISO `cutoff`. Returns how many.
pub fn prune_turns(database: &Database, cutoff: &str) -> Result<i64> {
    let done = database
        .prepare("DELETE FROM turn_performance WHERE started_at < ?")
        .run(&positional(vec![text(cutoff)]))?;
    Ok(done.changes as i64)
}

/// Delete every turn.
pub fn delete_all_turns(database: &Database) -> Result<()> {
    database.exec("DELETE FROM turn_performance")
}
