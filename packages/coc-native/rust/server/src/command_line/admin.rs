//! `coc admin`: delete all runtime data (`packages/coc/src/commands/wipe-data.ts`)
//! and shrink the chat database (`compact-db.ts`). Both work on the files
//! themselves, for a CoC server that is stopped.

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use coc_native_core::ado::response::parse_int;
use coc_native_core::executors::js_trim;
use coc_native_core::forge_skills::node_fs::{exists, node_error, remove_all};
use coc_native_core::forge_skills::node_path::join;
use coc_native_core::ralph::json::Js;
use coc_native_core::sandbox_manager::to_fixed;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::storage_snapshot::wipe_plan::{WipePlan, WipeSummary};
use coc_native_core::store::process_ops::repair_injected_prompt_previews;
use coc_native_core::store::tool_output::{
    compact_result_batch, compact_turn_batch, CompactionBatch,
};

use super::console::{ask, Console};
use super::move_db;
use super::parser::Parsed;
use super::place::Place;
use crate::chat_database::{self, hosted};

/// `EXIT_CODES` of coc's `exit-codes.ts`.
pub(super) const SUCCESS: u8 = 0;
pub(super) const EXECUTION_ERROR: u8 = 1;
const CONFIG_ERROR: u8 = 2;

/// Rows per write transaction, and batches between checkpoints of the WAL.
const BATCH_SIZE: i64 = 500;
const CHECKPOINT_EVERY_BATCHES: usize = 20;
const REPORT_EVERY: Duration = Duration::from_secs(5);

pub fn run(command: &str, parsed: &Parsed) -> u8 {
    let console = Console::of(parsed);
    // Read before the options that turn colors off.
    let place = match Place::of(parsed, Console::COLORED) {
        Ok(place) => place,
        Err(error) => return Console::COLORED.thrown(&error),
    };
    let done = match command {
        "wipe-data" => wipe_data(&place, parsed, console),
        "move-db" => move_db::run(&place, parsed, console),
        _ => compact_db(&place, parsed, console),
    };
    done.unwrap_or_else(|error| console.thrown(&error))
}

fn database_file(place: &Place) -> String {
    join(&[&place.data_dir, "processes.db"])
}

/// Open the chat database file, made and upgraded first when that is due. With
/// `keep`, coc-server's own database is backed up before an upgrade.
pub(super) fn open_file(place: &Place, console: Console, keep: bool) -> Result<Database, String> {
    if place.read_again(console)?.prop("store").prop("backend") == Js::str("file") {
        console.warning("store.backend: file is unsupported; using the SQLite process store.");
    }
    let file = database_file(place);
    let file = Path::new(&file);
    let database = match keep && chat_database::moved(file) {
        true => chat_database::open_backed_up(file)?,
        false => chat_database::open_and_upgrade(file).map_err(|error| match error {
            Error::SchemaTooOld(version) => chat_database::too_old(version),
            error => error.to_string(),
        })?,
    };
    // Only what the chat list shows; it is tried again at the next start.
    let _ = repair_injected_prompt_previews(&database);
    Ok(database)
}

// ── wipe-data ───────────────────────────────────────────────────────────────

fn wipe_data(place: &Place, parsed: &Parsed, console: Console) -> Result<u8, String> {
    console.info(&format!("Data directory: {}", place.data_dir));
    let database = match hosted::address(Path::new(&place.data_dir))? {
        Some(address) => hosted::open(&address)?,
        None => open_file(place, console, false)?,
    };
    let done = wipe(&database, &place.data_dir, parsed, console);
    let _ = database.close();
    Ok(done.unwrap_or_else(|error| {
        console.error(&format!("Wipe failed: {error}"));
        EXECUTION_ERROR
    }))
}

fn wipe(
    database: &Database,
    data_dir: &str,
    parsed: &Parsed,
    console: Console,
) -> Result<u8, String> {
    let preview = WipePlan::read(data_dir)?.summary(database);
    if preview.is_empty() {
        console.info("Nothing to delete — data directory is already clean.");
        return Ok(SUCCESS);
    }
    print_summary(&preview, true, console);
    if parsed.flag("dry-run") {
        return Ok(SUCCESS);
    }
    if !parsed.flag("confirm") {
        console.info("");
        console.warning(&console.red(&console.bold("⚠  This action is irreversible!")));
        console
            .info(&format!("   Config files ({}) will be preserved.", console.dim("config.yaml")));
        console.info("");
        let answer = ask(&console.yellow("Type 'DELETE ALL DATA' to proceed: "));
        if js_trim(&answer.map_err(|error| error.to_string())?) != "DELETE ALL DATA" {
            console.info("Aborted — no data was deleted.");
            return Ok(SUCCESS);
        }
    }

    // Planned again: time has passed since the preview.
    let plan = WipePlan::read(data_dir)?;
    let mut wiped = plan.summary(database);
    wiped.errors.extend(plan.execute(database));
    print_summary(&wiped, false, console);
    if !wiped.errors.is_empty() {
        console.warning("Wipe completed with some errors.");
        return Ok(EXECUTION_ERROR);
    }
    console.success("All runtime data wiped successfully.");
    Ok(SUCCESS)
}

fn print_summary(summary: &WipeSummary, dry_run: bool, console: Console) {
    let (prefix, verb) = if dry_run { ("[DRY RUN] ", "Would delete") } else { ("", "Deleted") };
    let any = |there: bool| if there { verb } else { "None to delete" };
    console.info("");
    console.info(&format!("{prefix}{}", console.bold("Wipe Summary:")));
    for (name, count) in [
        ("Processes:    ", summary.processes),
        ("Workspaces:   ", summary.workspaces),
        ("Queue files:  ", summary.queues),
        ("Schedules:    ", summary.schedules),
        ("Git ops:      ", summary.git_ops),
        ("Repo prefs:   ", summary.repo_preferences),
    ] {
        console.info(&format!("  {name}{verb} {}", console.cyan(&count.to_string())));
    }
    console.info(&format!("  Preferences:  {}", any(summary.preferences)));
    console.info(&format!("  Sandbox local files: {}", any(summary.sandbox_local_files)));
    if !summary.preserved_files.is_empty() {
        console.info("");
        console.info(&format!("  {}", console.bold("Preserved:")));
        for file in &summary.preserved_files {
            console.info(&format!("    ✓ {}", console.dim(file)));
        }
    }
    if !summary.errors.is_empty() {
        console.info("");
        let title = console.bold("Errors:");
        console.warning(&format!("  {title} {}", summary.errors.len()));
        for error in &summary.errors {
            console.error(&format!("    ✗ {error}"));
        }
    }
}

// ── compact-db ──────────────────────────────────────────────────────────────

fn mb(bytes: u64) -> String {
    format!("{} MB", to_fixed(bytes as f64 / (1024.0 * 1024.0), 1))
}

fn file_size(file: &str) -> u64 {
    fs::metadata(file).map(|found| found.len()).unwrap_or(0)
}

fn seconds(since: Instant) -> String {
    to_fixed(since.elapsed().as_millis() as f64 / 1000.0, 1)
}

/// What the batches so far read and rewrote.
#[derive(Default)]
struct Compacted {
    turns_scanned: u64,
    turns_rewritten: u64,
    results_rewritten: u64,
    bytes_before: u64,
    bytes_after: u64,
}

impl std::fmt::Display for Compacted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Self { turns_scanned, turns_rewritten, results_rewritten, .. } = self;
        let (before, after) = (mb(self.bytes_before), mb(self.bytes_after));
        write!(f, "{turns_rewritten}/{turns_scanned} turns, {results_rewritten} run results, {before} -> {after} of JSON")
    }
}

fn compact_db(place: &Place, parsed: &Parsed, console: Console) -> Result<u8, String> {
    if hosted::address(Path::new(&place.data_dir))?.is_some() {
        console.error("The chats are in a Postgres database, which compacts itself.");
        return Ok(CONFIG_ERROR);
    }
    let file = database_file(place);
    if !exists(&file) {
        console.error(&format!("No process database at {file}"));
        return Ok(CONFIG_ERROR);
    }
    console.warning("Stop the CoC server before running this command.");
    let size_before = file_size(&file);
    console.info(&format!("Database: {file} ({})", mb(size_before)));

    // The copy replaces the file, so a server would go on writing the old one.
    let vacuum = parsed.flag("vacuum");
    if vacuum && Database::in_use(&file).map_err(|error| error.to_string())? {
        console.error(
            "The database is open in another process. Stop the CoC server, then run this again.",
        );
        return Ok(EXECUTION_ERROR);
    }

    let batch_size = parsed.text("batch-size").map_or(BATCH_SIZE, |text| parse_int(text) as i64);
    let copy = format!("{file}.vacuum-tmp");
    let database = open_file(place, console, true)?;
    let done = compact(&database, batch_size.max(1), console).and_then(|()| {
        if vacuum {
            swap_in(&database, &file, &copy, console)
        } else {
            Ok(())
        }
    });
    let code = match done {
        Ok(()) => SUCCESS,
        Err(error) => {
            console.error(&format!("compact-db failed: {error}"));
            if exists(&copy) && exists(&file) {
                let _ = fs::remove_file(&copy);
            }
            EXECUTION_ERROR
        }
    };
    // Closed already when the copy took its place.
    let _ = database.close();
    console.info(&format!("Database size: {} -> {}", mb(size_before), mb(file_size(&file))));
    Ok(code)
}

fn checkpoint(database: &Database) -> Result<(), String> {
    let done = database.pragma("wal_checkpoint(TRUNCATE)");
    done.map(drop).map_err(|error| error.to_string())
}

/// Keep the arguments and output of every tool call once.
fn compact(database: &Database, batch_size: i64, console: Console) -> Result<(), String> {
    let started = Instant::now();
    let mut reported: Option<Instant> = None;
    let mut total = Compacted::default();
    let mut batches = 0;
    type Batch = fn(&Database, i64, i64) -> Result<CompactionBatch, Error>;
    for (turns, batch) in [(true, compact_turn_batch as Batch), (false, compact_result_batch)] {
        let mut after = 0;
        loop {
            let step = batch(database, after, batch_size).map_err(|error| error.to_string())?;
            if step.scanned == 0 {
                break;
            }
            after = step.last_id;
            if turns {
                total.turns_scanned += step.scanned;
                total.turns_rewritten += step.rewritten;
            } else {
                total.results_rewritten += step.rewritten;
            }
            total.bytes_before += step.bytes_before;
            total.bytes_after += step.bytes_after;
            if reported.is_none_or(|at| at.elapsed() >= REPORT_EVERY) {
                reported = Some(Instant::now());
                console.info(&format!("  ... {total}"));
            }
            // Or the WAL grows to the size of everything rewritten.
            batches += 1;
            if batches % CHECKPOINT_EVERY_BATCHES == 0 {
                checkpoint(database)?;
            }
        }
    }
    checkpoint(database)?;
    console.success(&format!("Compacted tool output in {} s: {total}", seconds(started)));
    Ok(())
}

/// Put a copy without free pages in the place of the database, which is kept.
fn swap_in(database: &Database, file: &str, copy: &str, console: Console) -> Result<(), String> {
    let backup = format!("{file}.pre-vacuum.bak");
    for stale in [copy, backup.as_str()] {
        if exists(stale) {
            return Err(format!("{stale} already exists; move it away first"));
        }
    }
    console.info(&format!(
        "Writing a compacted copy to {copy} (needs free disk about the size of the live data)..."
    ));
    let started = Instant::now();
    let failed = |error: Error| error.to_string();
    checkpoint(database)?;
    database.exec(&format!("VACUUM INTO '{}'", copy.replace('\'', "''"))).map_err(failed)?;
    database.close().map_err(failed)?;
    // The WAL was copied back and the database closed: its file holds everything.
    for sidecar in [format!("{file}-wal"), format!("{file}-shm")] {
        if exists(&sidecar) {
            remove_all(&sidecar)?;
        }
    }
    let rename = |from: &str, to: &str| {
        fs::rename(from, to).map_err(|error| node_error(&error, "rename", Some(from), Some(to)))
    };
    rename(file, &backup)?;
    rename(copy, file)?;
    console.success(&format!(
        "VACUUM done in {} s. Previous file kept as {backup}; delete it once CoC runs fine.",
        seconds(started)
    ));
    Ok(())
}
