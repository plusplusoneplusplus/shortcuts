//! coc's `DataWiper` (`server/storage/data-wiper.ts`): deletes everything CoC
//! stored but its settings (`layout::preserved_files`): the chats and other
//! rows of the chat database, and the files of every repo.
//!
//! The files are listed before anything is deleted. What can't be deleted is
//! reported and the rest carried on. Whatever writes these files or rows must
//! have stopped: Node's queue is reset and its canvas extensions are closed
//! first (coc's `server/admin/import-front.ts`).

use std::thread::sleep;
use std::time::Duration;

use crate::canvas::fsx::remove_managed_path;
use crate::forge_skills::node_path::join;
use crate::sqlite::process_reads::ProcessFilter;
use crate::sqlite::{Database, Error, Parameters, Result, Value};
use crate::store::{documents, process, schedule_run, workspace};

use super::export::schedule_files;
use super::fs::{exists, is_directory, remove_all};
use super::import::describe;
use super::layout::{
    list_blob_files, list_repo_files, preserved_files, PREFERENCES_FILE_NAME, QUEUES_FILE_NAME,
};
use super::wipe::{delete_directories, delete_file, delete_files, delete_files_missing_ok};

/// Lets other work, and a write of another process, in between.
const CLEAR_PAUSE: Duration = Duration::from_millis(5);
const TEAMS_CHANNEL_BINDINGS: &str = "teams-channel-bindings.json";

const SANDBOX_LOCAL_FILES: &str = "sandbox-local-files";
/// The chats as they were before `coc-server` took the database over.
const CHAT_DATABASE_BACKUP: &str = "processes.db.before-rust";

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

/// The files and folders a wipe deletes.
#[derive(Debug, Default)]
pub struct WipePlan {
    data_dir: String,
    queue_files: Vec<String>,
    blob_files: Vec<String>,
    repo_preference_files: Vec<String>,
    schedule_files: Vec<String>,
    schedule_dirs: Vec<String>,
    git_ops_files: Vec<String>,
    page_dirs: Vec<String>,
    extension_dirs: Vec<String>,
    delegation_files: Vec<String>,
    todo_dirs: Vec<String>,
    mirror_files: Vec<String>,
}

/// What a wipe deletes, counted: `WipeResult` of `data-wiper.ts`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WipeSummary {
    pub processes: i64,
    pub workspaces: i64,
    /// Rows of the queue tables and queue files.
    pub queues: i64,
    /// Schedule files and rows of finished runs.
    pub schedules: i64,
    pub git_ops: i64,
    pub repo_preferences: i64,
    /// Any preferences file.
    pub preferences: bool,
    pub sandbox_local_files: bool,
    /// What is there and stays.
    pub preserved_files: Vec<String>,
    /// What could not be counted, and after a wipe what could not be deleted.
    pub errors: Vec<String>,
}

impl WipeSummary {
    /// Nothing worth a wipe: schedules, Git operations and kept files alone
    /// don't count.
    pub fn is_empty(&self) -> bool {
        self.processes + self.workspaces + self.queues == 0
            && !self.preferences
            && !self.sandbox_local_files
    }
}

impl WipePlan {
    pub fn read(data_dir: &str) -> std::result::Result<Self, String> {
        let repo_files = |names: &[&str]| -> std::result::Result<Vec<String>, String> {
            let mut found = Vec::new();
            for name in names {
                found.extend(list_repo_files(data_dir, name)?);
            }
            Ok(found)
        };
        let mut schedule_dirs = repo_files(&["schedules"])?;
        schedule_dirs.retain(|dir| is_directory(dir));
        let mut files = Vec::new();
        for dir in &schedule_dirs {
            files.extend(schedule_files(dir)?);
        }
        Ok(WipePlan {
            data_dir: data_dir.to_owned(),
            queue_files: repo_files(&[QUEUES_FILE_NAME])?,
            blob_files: list_blob_files(data_dir)?,
            repo_preference_files: repo_files(&[PREFERENCES_FILE_NAME])?,
            schedule_files: files,
            schedule_dirs,
            git_ops_files: repo_files(&["git-ops.json"])?,
            page_dirs: repo_files(&["browser-screenshots", "page-comments"])?,
            extension_dirs: repo_files(&[
                &join(&["canvas-ext", "session-state"]),
                &join(&["canvas-ext", "generated"]),
            ])?,
            delegation_files: repo_files(&[
                "delegated-jobs.json",
                "remote-delegation-requests.json",
                "remote-delegation-admissions.json",
            ])?,
            todo_dirs: repo_files(&["sentinel-jobs"])?,
            mirror_files: repo_files(&["sentinel-mirror-outbox.json"])?,
        })
    }

    /// Count what [`Self::execute`] deletes.
    pub fn summary(&self, database: &Database) -> WipeSummary {
        let mut errors = Vec::new();
        // Two reads, each with its own error, as Node counts them.
        let processes = workspace::storage_counts(database).map_or_else(
            |why| {
                errors.push(format!("Failed to count process store data: {}", describe(&why)));
                0
            },
            |(processes, _)| processes,
        );
        let workspaces = workspace::get_workspace_rows(database).map_or_else(
            |why| {
                errors.push(format!("Failed to count workspaces: {}", describe(&why)));
                0
            },
            |rows| rows.len() as i64,
        );
        let files = |found: &[String]| found.len() as i64;
        let preferences = join(&[&self.data_dir, PREFERENCES_FILE_NAME]);
        let runs = schedule_run::count_runs(database).unwrap_or(0.0) as i64;
        WipeSummary {
            processes,
            workspaces,
            queues: count_queue(database).unwrap_or(0) + files(&self.queue_files),
            schedules: files(&self.schedule_files) + runs,
            git_ops: files(&self.git_ops_files),
            repo_preferences: files(&self.repo_preference_files),
            preferences: exists(&preferences) || !self.repo_preference_files.is_empty(),
            sandbox_local_files: exists(&join(&[&self.data_dir, SANDBOX_LOCAL_FILES])),
            preserved_files: preserved_files(&self.data_dir),
            errors,
        }
    }

    /// Delete it all, and what the chat `database` holds; answers what could
    /// not be deleted.
    pub fn execute(&self, database: &Database) -> Vec<String> {
        let mut errors = Vec::new();
        let mut attempt = |what: &str, result: Result<()>| {
            if let Err(error) = result {
                errors.push(format!("Failed to clear {what}: {error}"));
            }
        };
        attempt("processes", clear_processes(database));
        attempt("workspaces", workspace::clear_workspaces(database).map(drop));
        attempt("queue tables", clear_queue(database));
        attempt("schedule_runs table", clear_runs(database));
        attempt(
            "Sentinel to-do ledger",
            clear_ledger(database, &TODO_TABLES, &OPTIONAL_TODO_TABLES),
        );
        attempt("Sentinel mirror ledger", clear_ledger(database, &MIRROR_TABLES, &MIRROR_ARCHIVES));
        attempt("documents", clear_documents(database));

        errors.extend(delete_files(&self.queue_files, "Failed to delete queue file "));
        errors.extend(delete_files(&self.blob_files, "Failed to delete blob file "));
        errors.extend(delete_files(
            &self.repo_preference_files,
            "Failed to delete repo preferences ",
        ));
        let preferences = join(&[&self.data_dir, PREFERENCES_FILE_NAME]);
        if let Some(why) = exists(&preferences).then(|| delete_file(&preferences)).flatten() {
            errors.push(format!("Failed to delete preferences: {why}"));
        }
        errors.extend(delete_files(&self.schedule_files, "Failed to delete "));
        errors.extend(delete_directories(&self.schedule_dirs, "Failed to delete schedules dir "));
        errors.extend(delete_files(&self.git_ops_files, "Failed to delete "));
        errors.extend(delete_directories(&self.page_dirs, "Failed to delete "));
        for dir in &self.extension_dirs {
            if let Err(why) = remove_managed_path(&self.data_dir, dir) {
                errors.push(format!("Failed to delete {dir}: {}", why.message));
            }
        }
        errors.extend(delete_files(&self.delegation_files, "Failed to delete "));
        errors.extend(delete_directories(&self.todo_dirs, "Failed to delete "));
        errors.extend(delete_files(&self.mirror_files, "Failed to delete "));
        errors.extend(delete_files_missing_ok(
            &[join(&[&self.data_dir, TEAMS_CHANNEL_BINDINGS])],
            "Failed to delete Teams channel bindings: ",
        ));
        errors.extend(delete_files_missing_ok(
            &[join(&[&self.data_dir, CHAT_DATABASE_BACKUP])],
            "Failed to delete the chat database backup: ",
        ));
        if remove_all(&join(&[&self.data_dir, SANDBOX_LOCAL_FILES])).is_err() {
            errors.push("Failed to delete private sandbox local files".to_owned());
        }
        errors
    }
}

fn clear_processes(database: &Database) -> Result<()> {
    while process::clear_processes(database, &ProcessFilter::default())? > 0 {
        sleep(CLEAR_PAUSE);
    }
    Ok(())
}

fn empty(database: &Database, table: &str) -> Result<()> {
    database.prepare(format!("DELETE FROM {table}")).run(&Parameters::None).map(drop)
}

fn has_table(database: &Database, table: &str) -> Result<bool> {
    let sql = format!("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '{table}'");
    Ok(database.prepare(sql).get(&Parameters::None)?.is_some())
}

fn empty_if_there(database: &Database, table: &str) -> Result<()> {
    if has_table(database, table)? {
        empty(database, table)?;
    }
    Ok(())
}

fn count_queue(database: &Database) -> Result<i64> {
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

fn clear_queue(database: &Database) -> Result<()> {
    for table in QUEUE_TABLES {
        empty(database, table)?;
    }
    empty_if_there(database, "queue_repo_paths")
}

/// An older store may not have the table.
fn clear_runs(database: &Database) -> Result<()> {
    if has_table(database, "schedule_runs")? {
        schedule_run::delete_all_runs(database)?;
    }
    Ok(())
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

fn clear_documents(database: &Database) -> Result<()> {
    documents::note_written();
    empty_if_there(database, "documents")
}
