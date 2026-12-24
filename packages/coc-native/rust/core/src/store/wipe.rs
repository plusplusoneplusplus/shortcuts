//! Emptying the chat database's tables when all data is deleted
//! (`storage_snapshot::wipe_plan`).

use super::schema::has_table;
use super::{documents, schedule_run};
use crate::sqlite::{Database, Error, Parameters, Result, Value};

const QUEUE_TABLES: [&str; 2] = ["queue_tasks", "queue_repo_state"];
const TODO_TABLES: [&str; 3] =
    ["sentinel_todo_jobs", "sentinel_todo_items", "sentinel_todo_ledgers"];
/// Tables of features that a database may not have, emptied before the others.
const OPTIONAL_TODO_TABLES: [&str; 17] = [
    "sentinel_scheduled_job_runs",
    "sentinel_scheduled_jobs",
    "sentinel_todo_category_sets",
    "sentinel_pr_outcome_controls",
    "sentinel_dependency_ralph_starts",
    "sentinel_dependency_admissions",
    "sentinel_dependency_polls",
    "sentinel_dependency_wakes",
    "sentinel_todo_dependency_generations",
    "sentinel_todo_evaluations",
    "sentinel_todo_evidence",
    "sentinel_todo_dependencies",
    "sentinel_todo_references",
    "scrubber_findings",
    "scrubber_runs",
    "scrubber_dismissals",
    "scrubber_config",
];
const MIRROR_TABLES: [&str; 4] = [
    "sentinel_mirror_receipts",
    "sentinel_mirror_deliveries",
    "sentinel_mirror_requests",
    "sentinel_mirror_imports",
];
const MIRROR_ARCHIVES: [&str; 3] = [
    "sentinel_mirror_requests_baileys_archive",
    "sentinel_mirror_deliveries_baileys_archive",
    "sentinel_mirror_receipts_baileys_archive",
];

fn empty(database: &Database, table: &str) -> Result<()> {
    database.prepare(format!("DELETE FROM {table}")).run(&Parameters::None).map(drop)
}

fn empty_if_there(database: &Database, table: &str) -> Result<()> {
    if has_table(database, table)? {
        empty(database, table)?;
    }
    Ok(())
}

/// The rows of the queue's tables.
pub fn count_queue(database: &Database) -> Result<i64> {
    let mut rows = 0;
    for table in QUEUE_TABLES {
        let counted = database.prepare(format!("SELECT COUNT(*) AS cnt FROM {table}"));
        if let Some(Value::Integer(count)) =
            counted.get(&Parameters::None)?.and_then(|row| row.get("cnt").cloned())
        {
            rows += count;
        }
    }
    Ok(rows)
}

/// Empty the queue's tables.
pub fn clear_queue(database: &Database) -> Result<()> {
    for table in QUEUE_TABLES {
        empty(database, table)?;
    }
    empty_if_there(database, "queue_repo_paths")
}

/// Empty the schedule runs. An older store may not have the table.
pub fn clear_runs(database: &Database) -> Result<()> {
    if has_table(database, "schedule_runs")? {
        schedule_run::delete_all_runs(database)?;
    }
    Ok(())
}

/// Empty the to-do ledger Sentinel mode had.
pub fn clear_todo_ledger(database: &Database) -> Result<()> {
    clear_ledger(database, &TODO_TABLES, &OPTIONAL_TODO_TABLES)
}

/// Empty the ledger of mirrored messages.
pub fn clear_mirror_ledger(database: &Database) -> Result<()> {
    clear_ledger(database, &MIRROR_TABLES, &MIRROR_ARCHIVES)
}

/// Empty a ledger's tables together; a database without any of `tables` never
/// had it.
fn clear_ledger(database: &Database, tables: &[&str], optional: &[&str]) -> Result<()> {
    let mut missing = Vec::new();
    for &table in tables {
        if !has_table(database, table)? {
            missing.push(table);
        }
    }
    if missing.len() == tables.len() {
        return Ok(());
    }
    if !missing.is_empty() {
        return Err(Error::InvalidArgument(format!(
            "Incomplete SQLite ledger schema: missing {}",
            missing.join(", ")
        )));
    }
    database.transaction(|| {
        for table in optional {
            empty_if_there(database, table)?;
        }
        for table in tables {
            empty(database, table)?;
        }
        Ok(())
    })
}

/// Delete every document, of all collections.
pub fn clear_documents(database: &Database) -> Result<()> {
    documents::note_written();
    empty_if_there(database, "documents")
}
