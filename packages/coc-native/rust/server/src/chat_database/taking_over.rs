//! Moving the chat database here from the Node server, by itself at the first
//! start that owns it. The file and its format stay the same, so the move is:
//! back it up to [`BACKUP`], check the copy, upgrade the schema while counting
//! that no chat is lost, and write [`RECORD`], which later starts go by. When a
//! step fails, the start stops with the reason; the chats are as they were, and
//! the backup is gone.
//!
//! A later schema upgrade goes the same way, and its backup takes the place of
//! the one before; that one stays when the upgrade fails. A backup is deleted
//! [`KEPT`] after it was made, if the database is sound.
//!
//! Going back needs nothing: with Node as the owner again, Node opens the same
//! file.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use coc_native_core::sandbox_manager::disk_free_bytes;
use coc_native_core::schedules::yaml_store::write_file_atomic;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::schema;
use coc_native_core::store::task_group_domain::now_iso;
use serde_json::json;

use super::{describe, share};

/// The database as it was before the move or the last schema upgrade, beside
/// it. A data wipe deletes it too (coc's `storage/data-wiper.ts`).
const BACKUP: &str = "processes.db.before-rust";
/// Says that the move is done; its `backup` is null when there was nothing to
/// back up.
const RECORD: &str = "chat-database-move.json";
/// How long a backup is kept.
const KEPT: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// The start of each line about the move or an upgrade. The desktop app looks for it
/// (`coc-desktop/src/server-front.ts`).
const MOVING: &str = "[coc-server] moving the chat database: ";
/// Free space left over once everything is written.
const SPARE: u64 = 64 * 1024 * 1024;

/// Whether the database has moved here.
pub(crate) fn moved(path: &Path) -> bool {
    path.with_file_name(RECORD).exists()
}

/// Open the database, moving it here or upgrading it first when that is still to
/// do. The error is for the user.
pub(crate) fn open(path: &Path) -> Result<Database, String> {
    open_with(path, size(path), disk_free_bytes)
}

/// The bytes of the database and its log; 0 for a new one.
fn size(path: &Path) -> u64 {
    let bytes = |file: &Path| fs::metadata(file).map_or(0, |file| file.len());
    match bytes(path) {
        0 => 0,
        main => main + bytes(&beside(path, "-wal")),
    }
}

fn beside(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn open_with(
    path: &Path,
    size: u64,
    free: impl Fn(&str) -> io::Result<Option<f64>>,
) -> Result<Database, String> {
    let started = Instant::now();
    let record = path.with_file_name(RECORD);
    let moved = moved(path);
    let stopped = |reason: &str| stopped(moved, reason);
    let database = Database::open(path, false).map_err(|error| stopped(&error.to_string()))?;
    let version = schema::schema_version(&database).map_err(|error| stopped(&error.to_string()))?;
    // Nothing to lose yet, or nothing to do.
    if version == 0 || (moved && version >= schema::SCHEMA_VERSION) {
        schema::initialize(&database).map_err(|error| describe(&error))?;
        if !moved {
            note(&record, None).map_err(|error| stopped(&error))?;
        }
        share(&database);
        return Ok(database);
    }
    if version < schema::MIN_SUPPORTED_SCHEMA_VERSION {
        return Err(describe(&Error::SchemaTooOld(version)));
    }
    // The upgrade's log can take as much again as the backup.
    let upgrade = if version < schema::SCHEMA_VERSION { size } else { 0 };
    let needed = size + upgrade + SPARE;
    let folder = path.parent().unwrap_or(Path::new(".")).to_string_lossy().into_owned();
    let free = free(&folder).map_err(|error| stopped(&error.to_string()))?;
    if let Some(free) = free.filter(|free| *free < needed as f64) {
        return Err(stopped(&format!(
            "a backup needs {} free on the disk with {folder}, and {} is free. \
             Free some space, then start CoC again",
            gigabytes(needed),
            gigabytes(free as u64)
        )));
    }

    let backup = path.with_file_name(BACKUP);
    let copy = beside(&backup, ".part");
    let upgraded = || {
        eprintln!("{MOVING}backing up {}", gigabytes(size));
        prepare(path, &copy).map_err(|error| error.to_string())?;
        database.back_up(&copy).map_err(|error| error.to_string())?;
        eprintln!("{MOVING}checking the backup");
        check(&copy)?;
        fs::rename(&copy, &backup).map_err(|error| error.to_string())?;
        schema::initialize_keeping_rows(&database).map_err(|error| error.to_string())?;
        if moved {
            return Ok(());
        }
        note(&record, Some(version))
    };
    if let Err(reason) = upgraded() {
        remove(&copy);
        if !moved {
            remove(&backup);
        }
        return Err(stopped(&reason));
    }
    share(&database);
    eprintln!("{MOVING}done in {:.1} s, backup in {BACKUP}", started.elapsed().as_secs_f64());
    Ok(database)
}

/// An empty file for the copy, open only to those who can read the database.
fn prepare(path: &Path, copy: &Path) -> io::Result<()> {
    remove(copy);
    fs::File::create(copy)?;
    fs::set_permissions(copy, fs::metadata(path)?.permissions())
}

/// Refuse a damaged copy: its pages are the database's own.
fn check(copy: &Path) -> Result<(), String> {
    // Damage can also stop the check itself.
    let damaged = |damage: String| format!("the check found it damaged ({damage})");
    let database = Database::open(copy, false).map_err(|error| damaged(error.to_string()))?;
    let damage = database.damage();
    let _ = database.close();
    match damage {
        Ok(None) => Ok(()),
        Ok(Some(damage)) => Err(damaged(damage)),
        Err(error) => Err(damaged(error.to_string())),
    }
}

/// Whether the move is done and its or a later backup has been kept long enough.
pub(super) fn backup_is_old(path: &Path) -> bool {
    let made = fs::metadata(path.with_file_name(BACKUP)).and_then(|file| file.modified());
    let age = made.ok().and_then(|made| made.elapsed().ok());
    age.is_some_and(|age| age >= KEPT) && moved(path)
}

/// Delete the backup, unless the database it stands in for is damaged.
pub(super) fn delete_backup(path: &Path) -> Result<(), String> {
    let database = Database::open(path, true).map_err(|error| error.to_string())?;
    let damage = database.damage();
    let _ = database.close();
    if let Some(damage) = damage.map_err(|error| error.to_string())? {
        return Err(format!("the chat database is damaged ({damage})"));
    }
    fs::remove_file(path.with_file_name(BACKUP)).map_err(|error| error.to_string())
}

fn remove(file: &Path) {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let _ = fs::remove_file(beside(file, suffix));
    }
}

fn note(record: &Path, from: Option<i64>) -> Result<(), String> {
    let done = json!({
        "movedAt": now_iso(),
        "backup": from.map(|_| BACKUP),
        "schemaVersion": from,
    });
    write_file_atomic(record, &format!("{done:#}\n"))
}

/// The desktop app shows a button in place of the last sentence
/// (`coc-desktop/src/server-front.ts`).
fn stopped(moved: bool, reason: &str) -> String {
    let what = match moved {
        true => "be upgraded",
        false => "move to the new server",
    };
    format!(
        "your chat database could not {what}: {reason}. Your chats are unchanged. \
         To open CoC with the old server, start it with COC_STORE_OWNER_SQLITE=node."
    )
}

fn gigabytes(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9)
}

#[cfg(test)]
mod tests {
    use coc_native_core::sqlite::{Parameters, Value};

    use super::*;

    const CHATS: i64 = 3;

    /// A database Node wrote with an older schema, still in its log.
    fn node_wrote(folder: &Path) -> (PathBuf, Database) {
        let path = folder.join("processes.db");
        let node = Database::open(&path, false).unwrap();
        schema::initialize(&node).unwrap();
        for n in 0..CHATS {
            node.exec(&format!(
                "INSERT INTO processes (id, workspace_id, type, prompt_preview, full_prompt, status, start_time) \
                 VALUES ('chat-{n}', 'w', 'chat', 'p', 'p', 'completed', '2026-12-24T00:00:00.000Z')"
            ))
            .unwrap();
        }
        node.exec("PRAGMA user_version = 47").unwrap();
        (path, node)
    }

    fn chats(database: &Database) -> i64 {
        let row = database.prepare("SELECT count(*) AS n FROM processes").get(&Parameters::None);
        match row.unwrap().unwrap()["n"] {
            Value::Integer(n) => n,
            _ => panic!("not a count"),
        }
    }

    fn version(database: &Database) -> i64 {
        schema::schema_version(database).unwrap()
    }

    fn files(folder: &Path) -> Vec<String> {
        let names = fs::read_dir(folder).unwrap().map(|file| file.unwrap().file_name());
        let mut names: Vec<_> = names.map(|name| name.into_string().unwrap()).collect();
        names.retain(|name| !name.ends_with("-wal") && !name.ends_with("-shm"));
        names.sort();
        names
    }

    #[test]
    fn backs_up_and_upgrades_the_first_time_only() {
        let folder = tempfile::tempdir().unwrap();
        let (path, node) = node_wrote(folder.path());
        let database = open(&path).unwrap();
        assert_eq!(files(folder.path()), [RECORD, "processes.db", BACKUP]);
        assert_eq!((version(&database), chats(&database)), (schema::SCHEMA_VERSION, CHATS));
        let backup = folder.path().join(BACKUP);
        let old = Database::open(&backup, false).unwrap();
        assert_eq!((version(&old), chats(&old)), (47, CHATS));
        old.close().unwrap();
        node.close().unwrap();
        database.close().unwrap();

        fs::write(&backup, "kept").unwrap();
        open(&path).unwrap().close().unwrap();
        assert_eq!(fs::read_to_string(&backup).unwrap(), "kept");
    }

    #[cfg(unix)]
    #[test]
    fn the_backup_is_as_private_as_the_database() {
        use std::os::unix::fs::PermissionsExt;
        let folder = tempfile::tempdir().unwrap();
        let (path, _node) = node_wrote(folder.path());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let _database = open(&path).unwrap();
        let mode = fs::metadata(folder.path().join(BACKUP)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn a_new_database_has_nothing_to_back_up() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("processes.db");
        for _ in 0..2 {
            open(&path).unwrap().close().unwrap();
        }
        assert_eq!(files(folder.path()), [RECORD, "processes.db"]);
    }

    #[test]
    fn stops_without_a_change_when_the_disk_is_too_full() {
        let folder = tempfile::tempdir().unwrap();
        let (path, node) = node_wrote(folder.path());
        let error = open_with(&path, 2_000_000_000, |_| Ok(Some(1e9))).err().unwrap();
        assert!(error.contains("needs 4.1 GB free"), "{error}");
        assert!(error.contains("1.0 GB is free"), "{error}");
        assert_eq!(files(folder.path()), ["processes.db"]);
        assert_eq!((version(&node), chats(&node)), (47, CHATS));
    }

    #[test]
    fn stops_without_a_change_when_the_database_is_damaged() {
        let folder = tempfile::tempdir().unwrap();
        let (path, node) = node_wrote(folder.path());
        node.pragma("wal_checkpoint(TRUNCATE)").unwrap();
        node.close().unwrap();
        let mut bytes = fs::read(&path).unwrap();
        let half = bytes.len() / 2;
        bytes[half..].fill(0xAB);
        fs::write(&path, &bytes).unwrap();
        let error = open(&path).err().unwrap();
        assert!(error.contains("the check found it damaged"), "{error}");
        assert_eq!(files(folder.path()), ["processes.db"]);
        assert!(fs::read(&path).unwrap() == bytes, "the database changed");
    }

    #[test]
    fn a_move_that_was_cut_off_starts_over() {
        let folder = tempfile::tempdir().unwrap();
        let (path, _node) = node_wrote(folder.path());
        for left in [format!("{BACKUP}.part"), BACKUP.into()] {
            fs::write(folder.path().join(left), "half").unwrap();
        }
        let database = open(&path).unwrap();
        assert_eq!(chats(&database), CHATS);
        assert_eq!(files(folder.path()), [RECORD, "processes.db", BACKUP]);
        assert!(fs::read(folder.path().join(BACKUP)).unwrap().starts_with(b"SQLite format 3"));
    }

    /// An older release writes its own, lower schema version over this one's.
    #[test]
    fn an_older_release_can_use_it_in_between() {
        let folder = tempfile::tempdir().unwrap();
        let (path, node) = node_wrote(folder.path());
        node.close().unwrap();
        open(&path).unwrap().close().unwrap();
        let older = Database::open(&path, false).unwrap();
        older.exec("PRAGMA user_version = 47; DELETE FROM processes WHERE id = 'chat-0'").unwrap();
        older.close().unwrap();
        let database = open(&path).unwrap();
        assert_eq!((version(&database), chats(&database)), (schema::SCHEMA_VERSION, CHATS - 1));
        // The upgrade it needed again made a new backup.
        let backup = Database::open(folder.path().join(BACKUP), true).unwrap();
        assert_eq!((version(&backup), chats(&backup)), (47, CHATS - 1));
    }

    #[test]
    fn an_upgrade_that_fails_keeps_the_backup_before_it() {
        let folder = tempfile::tempdir().unwrap();
        let (path, node) = node_wrote(folder.path());
        open(&path).unwrap().close().unwrap();
        node.exec("PRAGMA user_version = 47").unwrap();
        let backup = folder.path().join(BACKUP);
        let before = fs::read(&backup).unwrap();
        let error = open_with(&path, 2_000_000_000, |_| Ok(Some(1e9))).err().unwrap();
        assert!(error.contains("could not be upgraded: a backup needs 4.1 GB"), "{error}");
        assert!(fs::read(&backup).unwrap() == before, "the backup changed");
        assert_eq!((version(&node), chats(&node)), (47, CHATS));
    }

    #[test]
    fn a_first_start_that_was_cut_off_before_any_table_goes_on() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("processes.db");
        let cut_off = Database::open(&path, false).unwrap();
        cut_off.pragma("journal_mode = WAL").unwrap();
        cut_off.close().unwrap();
        assert!(size(&path) > 0);
        assert_eq!(version(&open(&path).unwrap()), schema::SCHEMA_VERSION);
        assert_eq!(files(folder.path()), [RECORD, "processes.db"]);
    }

    /// Make the backup look `days` old.
    fn age(folder: &Path, days: u64) {
        let backup = fs::File::options().write(true).open(folder.join(BACKUP)).unwrap();
        let made = std::time::SystemTime::now() - Duration::from_secs(days * 24 * 60 * 60);
        backup.set_modified(made).unwrap();
    }

    #[test]
    fn a_backup_is_old_after_thirty_days_and_a_finished_move() {
        let folder = tempfile::tempdir().unwrap();
        let (path, _node) = node_wrote(folder.path());
        assert!(!backup_is_old(&path));
        let _database = open(&path).unwrap();
        age(folder.path(), 29);
        assert!(!backup_is_old(&path));
        age(folder.path(), 31);
        assert!(backup_is_old(&path));
        fs::remove_file(folder.path().join(RECORD)).unwrap();
        assert!(!backup_is_old(&path));
    }

    #[test]
    fn the_backup_goes_only_while_the_database_is_sound() {
        let folder = tempfile::tempdir().unwrap();
        let (path, node) = node_wrote(folder.path());
        node.close().unwrap();
        let database = open(&path).unwrap();
        delete_backup(&path).unwrap();
        assert_eq!(files(folder.path()), [RECORD, "processes.db"]);
        assert_eq!(chats(&database), CHATS);

        database.close().unwrap();
        fs::write(folder.path().join(BACKUP), "kept").unwrap();
        let mut bytes = fs::read(&path).unwrap();
        let half = bytes.len() / 2;
        bytes[half..].fill(0xAB);
        fs::write(&path, &bytes).unwrap();
        delete_backup(&path).unwrap_err();
        assert_eq!(files(folder.path()), [RECORD, "processes.db", BACKUP]);
    }
}
