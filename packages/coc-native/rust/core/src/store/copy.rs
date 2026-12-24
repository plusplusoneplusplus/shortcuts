//! Copying a whole chat database into another one: from the SQLite file to a
//! Postgres server, or back.
//!
//! It is one transaction of the target. Each row that was read is compared
//! with what the target holds before that ends, so a copy that differs, or that
//! was cut off, leaves the target as empty as it was.

use std::collections::{BTreeMap, BTreeSet};

use super::sql::{integer, positional, text, text_column};
use super::{
    cron, documents, queue_persistence, schema, thread_resolves, tool_inventory, trigger,
    turn_performance,
};
use crate::sqlite::{Database, Error, Parameters, Result, Row, Value};

/// Rows read at once, and the most one statement writes.
const ROWS: usize = 200;
const BYTES: usize = 4 * 1024 * 1024;
/// SQLite takes 32,766 parameters in a statement.
const PARAMETERS: usize = 30_000;

/// Tables whose rows belong to a chat. SQLite files can hold rows of chats that
/// are gone, which nothing shows and Postgres refuses.
const OF_CHATS: [&str; 2] = ["conversation_turns", "conversation_tool_inventory"];
/// They count changes of a chat's history; a copy changes none.
const HISTORY_TRIGGERS: [&str; 2] = ["history_turn_insert", "history_turn_replace"];

/// What a copy moved.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Copied {
    /// The rows of each table.
    pub tables: BTreeMap<String, u64>,
    /// Rows left behind, because their chat is gone.
    pub without_chat: u64,
}

/// What a column of the Postgres side holds, whose values are the narrower ones.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Whole,
    Real,
    Bytes,
    Text,
}

impl Kind {
    /// By the declared type, with SQLite's rules, which fit Postgres's names.
    fn of(declared: &str) -> Self {
        let declared = declared.to_uppercase();
        if declared.contains("INT") {
            Self::Whole
        } else if ["REAL", "FLOA", "DOUB"].iter().any(|name| declared.contains(name)) {
            Self::Real
        } else if declared.contains("BLOB") || declared == "BYTEA" {
            Self::Bytes
        } else {
            Self::Text
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Whole => "INTEGER",
            Self::Real => "REAL",
            Self::Bytes => "BLOB",
            Self::Text => "TEXT",
        }
    }

    /// The value as such a column keeps it.
    fn keeps(self, value: Value) -> Result<Value> {
        Ok(match (self, value) {
            (Self::Whole, Value::Real(number)) if number.is_finite() => {
                Value::Integer(number.round() as i64)
            }
            (Self::Real, Value::Integer(number)) => Value::Real(number as f64),
            (Self::Text, Value::Integer(number)) => Value::Text(number.to_string()),
            (Self::Text, Value::Real(number)) => Value::Text(number.to_string()),
            (Self::Text, Value::Text(text)) if text.contains('\0') => {
                Value::Text(text.replace('\0', "\u{fffd}"))
            }
            (_, Value::Null) => Value::Null,
            (Self::Whole, value @ Value::Integer(_))
            | (Self::Real, value @ Value::Real(_))
            | (Self::Bytes, value @ Value::Blob(_))
            | (Self::Text, value @ Value::Text(_)) => value,
            (kind, _) => {
                return Err(Error::InvalidArgument(format!(
                    "a value that a column of type {} can't hold",
                    kind.name()
                )))
            }
        })
    }
}

/// The number of rows and a sum of their hashes, which has no order.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Tally {
    rows: u64,
    sum: u128,
}

impl Tally {
    fn add(&mut self, row: &[Value]) {
        let mut hash = blake3::Hasher::new();
        for value in row {
            let (kind, bytes) = match value {
                Value::Null => (0, Vec::new()),
                Value::Integer(number) => (1, number.to_le_bytes().to_vec()),
                Value::Real(number) => (2, number.to_le_bytes().to_vec()),
                Value::Text(text) => (3, text.as_bytes().to_vec()),
                Value::Blob(bytes) => (4, bytes.clone()),
            };
            hash.update(&[kind]).update(&(bytes.len() as u64).to_le_bytes()).update(&bytes);
        }
        let hash = hash.finalize();
        let first = hash.as_bytes().first_chunk().expect("a hash has 32 bytes");
        self.sum = self.sum.wrapping_add(u128::from_le_bytes(*first));
        self.rows += 1;
    }
}

/// Create the tables that a store creates when it first opens.
pub fn create_every_table(database: &Database) -> Result<()> {
    cron::ensure_crons_table(database)?;
    cron::ensure_wakeups_table(database)?;
    documents::create_table(database)?;
    database.exec(queue_persistence::REPO_PATHS_TABLE_SQL)?;
    thread_resolves::ThreadResolveRequests::new(database.clone())?;
    tool_inventory::ensure_tool_inventory_table(database)?;
    trigger::ensure_table(database)?;
    trigger::ensure_auto_repair_table(database)?;
    turn_performance::ensure_turn_performance_table(database)
}

/// Whether nothing was ever stored in the database.
pub fn is_empty(database: &Database) -> Result<bool> {
    for table in tables(database)?.iter().filter(|table| *table != "sentinel_mirror_migrations") {
        let any = format!("SELECT 1 AS hit FROM \"{table}\" LIMIT 1");
        if database.prepare(any).get(&Parameters::None)?.is_some() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Copy everything `source` holds into `target`, a new chat database, and
/// compare the two. `progress` hears of each table with its rows so far.
/// Nothing else may write `source` meanwhile.
pub fn copy(
    source: &Database,
    target: &Database,
    progress: &mut dyn FnMut(&str, u64),
) -> Result<Copied> {
    for database in [source, target] {
        let version = database.schema_version()?;
        if version != schema::SCHEMA_VERSION {
            return Err(Error::NotUpgraded(version));
        }
    }
    // A transaction of the source too: Postgres reads in parts only in one.
    source.transaction(|| target.transaction(|| copy_tables(source, target, progress)))
}

fn copy_tables(
    source: &Database,
    target: &Database,
    progress: &mut dyn FnMut(&str, u64),
) -> Result<Copied> {
    create_every_table(target)?;
    if !is_empty(target)? {
        return Err(Error::InvalidArgument("the database to copy to already holds chats".into()));
    }
    if target.has_table("sentinel_mirror_migrations")? {
        target.prepare("DELETE FROM sentinel_mirror_migrations").run(&Parameters::None)?;
    }
    let paused = pause_history(target)?;

    let mut names: Vec<String> = tables(source)?.into_iter().collect();
    // The others refer to them.
    names.sort_by_key(|name| name != "processes");
    let mut copied = Copied::default();
    for table in names {
        let in_table = |error: Error| match error {
            error @ (Error::Unreachable(_) | Error::Closed) => error,
            error => Error::InvalidArgument(format!("table {table}: {error}")),
        };
        let known = columns(target, &table)?;
        let mut kinds = columns(source, &table)?;
        create_missing(target, &table, &kinds, &known)?;
        if target.is_postgres() {
            // Its own, which are the narrower ones.
            for (name, kind) in &mut kinds {
                *kind = known.get(name).copied().unwrap_or(*kind);
            }
        }
        let read = copy_table(source, target, &table, &kinds, progress).map_err(in_table)?;
        let mut kept = Tally::default();
        scan(target, &table, &kinds, "", &mut |row| {
            kept.add(&row);
            Ok(())
        })
        .map_err(in_table)?;
        if kept != read {
            return Err(Error::InvalidArgument(format!(
                "table {table}: the copy differs from the original ({} rows of {})",
                kept.rows, read.rows
            )));
        }
        if OF_CHATS.contains(&table.as_str()) {
            copied.without_chat += count(source, &table)? - read.rows;
        }
        copied.tables.insert(table, read.rows);
    }

    resume_history(target, paused)?;
    continue_ids(target)?;
    Ok(copied)
}

fn copy_table(
    source: &Database,
    target: &Database,
    table: &str,
    columns: &BTreeMap<String, Kind>,
    progress: &mut dyn FnMut(&str, u64),
) -> Result<Tally> {
    let names = quoted(columns);
    let marks = format!("({})", vec!["?"; columns.len()].join(", "));
    let most = ROWS.min(PARAMETERS / columns.len().max(1));
    let write = |values: Vec<Value>| -> Result<()> {
        let rows = values.len() / columns.len().max(1);
        if rows == 0 {
            return Ok(());
        }
        let marks = vec![marks.as_str(); rows].join(", ");
        let sql = format!("INSERT INTO \"{table}\" ({names}) VALUES {marks}");
        target.prepare(sql).run(&positional(values)).map(drop)
    };
    let of_chats =
        if OF_CHATS.contains(&table) { "process_id IN (SELECT id FROM processes)" } else { "" };
    let mut tally = Tally::default();
    let (mut waiting, mut rows, mut bytes) = (Vec::new(), 0, 0);
    progress(table, 0);
    scan(source, table, columns, of_chats, &mut |row| {
        tally.add(&row);
        bytes += row.iter().map(size).sum::<usize>();
        rows += 1;
        waiting.extend(row);
        if rows == most || bytes >= BYTES {
            write(std::mem::take(&mut waiting))?;
            (rows, bytes) = (0, 0);
            progress(table, tally.rows);
        }
        Ok(())
    })?;
    write(waiting)?;
    progress(table, tally.rows);
    Ok(tally)
}

fn size(value: &Value) -> usize {
    match value {
        Value::Text(text) => text.len(),
        Value::Blob(bytes) => bytes.len(),
        _ => 8,
    }
}

fn quoted(columns: &BTreeMap<String, Kind>) -> String {
    let names: Vec<String> = columns.keys().map(|name| format!("\"{name}\"")).collect();
    names.join(", ")
}

/// Visit every row in parts, with the values as `columns` keep them, in their
/// order. In a transaction.
fn scan(
    database: &Database,
    table: &str,
    columns: &BTreeMap<String, Kind>,
    only: &str,
    visit: &mut dyn FnMut(Vec<Value>) -> Result<()>,
) -> Result<()> {
    let mut each = |mut row: Row| {
        let values =
            columns.iter().map(|(name, kind)| kind.keeps(row.remove(name).unwrap_or(Value::Null)));
        visit(values.collect::<Result<_>>()?)
    };
    let names = quoted(columns);
    if database.is_postgres() {
        let run = |sql: String| database.prepare(sql).run(&Parameters::None).map(drop);
        let only = if only.is_empty() { String::new() } else { format!(" WHERE {only}") };
        run(format!("DECLARE \"copy_{table}\" CURSOR FOR SELECT {names} FROM \"{table}\"{only}"))?;
        let next = database.prepare(format!("FETCH {ROWS} FROM \"copy_{table}\""));
        loop {
            let rows = next.all(&Parameters::None)?;
            if rows.is_empty() {
                return run(format!("CLOSE \"copy_{table}\""));
            }
            rows.into_iter().try_for_each(&mut each)?;
        }
    }
    let only = if only.is_empty() { String::new() } else { format!(" AND {only}") };
    let next = database.prepare(format!(
        "SELECT rowid AS copied_rowid, {names} FROM \"{table}\" WHERE rowid > ?{only} ORDER BY rowid LIMIT {ROWS}"
    ));
    let mut after = i64::MIN;
    loop {
        let rows = next.all(&positional(vec![Value::Integer(after)]))?;
        let Some(last) = rows.last() else { return Ok(()) };
        after = integer(last, "copied_rowid").unwrap_or(i64::MAX);
        rows.into_iter().try_for_each(&mut each)?;
    }
}

fn count(database: &Database, table: &str) -> Result<u64> {
    let sql = format!("SELECT COUNT(*) AS rows_there FROM \"{table}\"");
    let row = database.prepare(sql).get(&Parameters::None)?;
    Ok(row.and_then(|row| integer(&row, "rows_there")).unwrap_or(0) as u64)
}

/// Every table but the search index, which the turns fill, and what each
/// database keeps for itself.
fn tables(database: &Database) -> Result<BTreeSet<String>> {
    let sql = if database.is_postgres() {
        "SELECT tablename::text AS name FROM pg_tables WHERE schemaname = current_schema()"
    } else {
        "SELECT name FROM sqlite_master WHERE type = 'table'"
    };
    let rows = database.prepare(sql).all(&Parameters::None)?;
    let names = rows.iter().filter_map(|row| text_column(row, "name"));
    let own = |name: &&str| {
        name.starts_with("sqlite_")
            || name.starts_with("conversation_search")
            || *name == "coc_schema"
    };
    Ok(names.filter(|name| !own(name)).map(str::to_owned).collect())
}

fn columns(database: &Database, table: &str) -> Result<BTreeMap<String, Kind>> {
    let sql = if database.is_postgres() {
        "SELECT column_name::text AS name, data_type::text AS type FROM information_schema.columns \
         WHERE table_schema = current_schema() AND table_name = ?"
    } else {
        "SELECT name, type FROM pragma_table_info(?)"
    };
    let rows = database.prepare(sql).all(&positional(vec![text(table)]))?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let kind = Kind::of(text_column(row, "type").unwrap_or_default());
            Some((text_column(row, "name")?.to_owned(), kind))
        })
        .collect())
}

/// Tables and columns that this CoC doesn't use, such as an archive, are kept
/// as plain ones.
fn create_missing(
    target: &Database,
    table: &str,
    wanted: &BTreeMap<String, Kind>,
    known: &BTreeMap<String, Kind>,
) -> Result<()> {
    let missing = wanted.iter().filter(|(name, _)| !known.contains_key(*name));
    let missing: Vec<String> =
        missing.map(|(name, kind)| format!("\"{name}\" {}", kind.name())).collect();
    if known.is_empty() {
        return target.exec(&format!("CREATE TABLE \"{table}\" ({})", missing.join(", ")));
    }
    let add = |column| target.exec(&format!("ALTER TABLE \"{table}\" ADD COLUMN {column}"));
    missing.iter().try_for_each(add)
}

/// Stop [`HISTORY_TRIGGERS`]; answers what makes them again.
fn pause_history(target: &Database) -> Result<Vec<String>> {
    let mut resume = Vec::new();
    for name in HISTORY_TRIGGERS {
        if target.is_postgres() {
            target.define(&format!("ALTER TABLE conversation_turns DISABLE TRIGGER {name}"))?;
            resume.push(format!("ALTER TABLE conversation_turns ENABLE TRIGGER {name}"));
            continue;
        }
        let made = "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?";
        let made = target.prepare(made).get(&positional(vec![text(name)]))?;
        let made = made.as_ref().and_then(|row| text_column(row, "sql"));
        resume
            .push(made.ok_or_else(|| Error::InvalidArgument(format!("no trigger {name}")))?.into());
        target.exec(&format!("DROP TRIGGER {name}"))?;
    }
    Ok(resume)
}

fn resume_history(target: &Database, resume: Vec<String>) -> Result<()> {
    resume.iter().try_for_each(|sql| target.define(sql))
}

/// New rows get ids after the copied ones; SQLite sees to that itself.
fn continue_ids(target: &Database) -> Result<()> {
    if !target.is_postgres() {
        return Ok(());
    }
    let counted = target
        .prepare(
            "SELECT table_name::text AS of_table, column_name::text AS id FROM information_schema.columns \
             WHERE table_schema = current_schema() AND is_identity = 'YES'",
        )
        .all(&Parameters::None)?;
    for row in &counted {
        let (Some(table), Some(id)) = (text_column(row, "of_table"), text_column(row, "id")) else {
            continue;
        };
        target
            .prepare(format!(
                "SELECT setval(pg_get_serial_sequence('\"{table}\"', '{id}'), \
                 GREATEST((SELECT MAX(\"{id}\") FROM \"{table}\"), 1)) AS last_id"
            ))
            .get(&Parameters::None)?;
    }
    Ok(())
}
