//! `coc admin move-db`: move the chat database to a Postgres server, or with
//! `--back` into this computer's file again. For a CoC server that is stopped.
//!
//! The chats are copied and compared before anything changes which database
//! CoC uses, and what they were copied from stays as it is.

use std::fs;
use std::io::IsTerminal;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use coc_native_core::sqlite::Database;
use coc_native_core::store::copy::{copy, Copied};
use coc_native_core::store::schema;

use super::admin::{open_file, EXECUTION_ERROR, SUCCESS};
use super::console::{ask, Console};
use super::parser::Parsed;
use super::place::Place;
use crate::chat_database::hosted;

const FILE: &str = "processes.db";
/// The file the chats were moved from. A data wipe deletes it too.
const LEFT: &str = "processes.db.before-postgres";
const REPORT_EVERY: Duration = Duration::from_secs(5);

pub fn run(place: &Place, parsed: &Parsed, console: Console) -> Result<u8, String> {
    let data_dir = Path::new(&place.data_dir);
    let address = hosted::address(data_dir)?;
    let done = match (parsed.flag("back"), address) {
        (false, None) => there(place, data_dir, console),
        (true, Some(address)) => back(data_dir, &address, console),
        (false, Some(_)) => Err("The chats are in a Postgres database already.".into()),
        (true, None) => Err("The chats are not in a Postgres database.".into()),
    };
    Ok(match done {
        Ok(()) => SUCCESS,
        Err(error) => {
            console.error(&error);
            EXECUTION_ERROR
        }
    })
}

fn there(place: &Place, data_dir: &Path, console: Console) -> Result<(), String> {
    let (file, left) = (data_dir.join(FILE), data_dir.join(LEFT));
    if !file.exists() {
        return Err(format!("No process database at {}", file.display()));
    }
    not_in_use(&file)?;
    if left.exists() {
        return Err(format!(
            "Move or delete {} first; it is from an earlier move.",
            left.display()
        ));
    }
    let question =
        "Address of an empty Postgres database (postgres://user:password@host/database): ";
    let question = if std::io::stdin().is_terminal() { question } else { "" };
    let address = ask(question).map_err(|error| error.to_string())?.trim().to_owned();
    if address.is_empty() {
        return Err("No address was given.".into());
    }

    let target = hosted::open(&address)?;
    let source = open_file(place, console, true)?;
    let copied = copy_with(&source, &target, console);
    // Everything is in the one file then, for its new name.
    let whole = source.pragma("wal_checkpoint(TRUNCATE)").map_err(|error| error.to_string());
    let _ = (source.close(), target.close());
    say(&copied?, console);
    whole?;

    // From here on CoC uses the Postgres database.
    hosted::set_address(data_dir, &address)?;
    fs::rename(&file, &left).map_err(|error| {
        format!("The chats moved, but {} can't be renamed: {error}", file.display())
    })?;
    console.success("CoC keeps its chats in the Postgres database now.");
    console.info(&format!("  Before the move they were in {}, which stays.", left.display()));
    console.info("  `coc admin move-db --back` moves them back.");
    Ok(())
}

fn back(data_dir: &Path, address: &str, console: Console) -> Result<(), String> {
    let (file, part) = (data_dir.join(FILE), data_dir.join("processes.db.part"));
    if file.exists() {
        return Err(format!("Move or delete {} first; the chats go there.", file.display()));
    }
    let source = hosted::open(address)?;
    remove(&part)?;
    let copied = copy_into(&source, &part, console);
    let _ = source.close();
    match copied {
        Ok(copied) => say(&copied, console),
        Err(error) => {
            let _ = remove(&part);
            return Err(error);
        }
    }
    fs::rename(&part, &file).map_err(|error| error.to_string())?;
    hosted::remove_address(data_dir)?;
    console.success(&format!("CoC keeps its chats in {} again.", file.display()));
    console.info("  The Postgres database still has them; delete it when you don't need it.");
    Ok(())
}

fn copy_into(source: &Database, part: &Path, console: Console) -> Result<Copied, String> {
    let target = Database::open(part, false).map_err(|error| error.to_string())?;
    let copied = schema::initialize(&target)
        .map_err(|error| error.to_string())
        .and_then(|()| copy_with(source, &target, console))
        .and_then(|copied| {
            let whole = target.pragma("wal_checkpoint(TRUNCATE)");
            whole.map(|_| copied).map_err(|error| error.to_string())
        });
    let _ = target.close();
    copied
}

fn not_in_use(file: &Path) -> Result<(), String> {
    match Database::in_use(file) {
        Ok(false) => Ok(()),
        Ok(true) => Err(
            "The database is open in another process. Stop the CoC server, then run this again."
                .into(),
        ),
        Err(error) => Err(error.to_string()),
    }
}

/// The database and what SQLite keeps beside it.
fn remove(file: &Path) -> Result<(), String> {
    for suffix in ["", "-wal", "-shm"] {
        let mut name = file.as_os_str().to_owned();
        name.push(suffix);
        match fs::remove_file(PathBuf::from(name)) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(error.to_string())
            }
            _ => {}
        }
    }
    Ok(())
}

fn copy_with(source: &Database, target: &Database, console: Console) -> Result<Copied, String> {
    let mut reported = Instant::now();
    let mut progress = |table: &str, rows: u64| {
        if reported.elapsed() >= REPORT_EVERY {
            reported = Instant::now();
            console.info(&format!("  {table}: {rows} rows"));
        }
    };
    console.info("Copying the chats and comparing the copy with the original…");
    copy(source, target, &mut progress)
        .map_err(|error| format!("Nothing was moved, the chats are where they were: {error}"))
}

fn say(copied: &Copied, console: Console) {
    let rows = |table| copied.tables.get(table).copied().unwrap_or(0);
    let all: u64 = copied.tables.values().sum();
    console.info(&format!(
        "Copied {} chats with {} messages ({all} rows). The copy is the same as the original.",
        rows("processes"),
        rows("conversation_turns"),
    ));
    if copied.without_chat > 0 {
        console.info(&format!(
            "  Left out {} rows of chats that were deleted before.",
            copied.without_chat
        ));
    }
}
