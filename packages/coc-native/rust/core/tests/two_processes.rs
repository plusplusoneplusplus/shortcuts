//! Two processes on one database file: no change is lost, no write fails
//! because the other process wrote first, and a killed writer leaves nothing
//! behind. The second process is this test binary, running `other_process`.

use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use coc_native_core::comments::stored::{StoredComments, StoredKind};
use coc_native_core::comments::JsJson;
use coc_native_core::sqlite::{Database, Error, Parameters, Value};
use coc_native_core::store::{documents::Documents, process_ops, schema};
use tempfile::tempdir;

const ROLE: &str = "COC_TEST_PROCESS_ROLE";
const FILE: &str = "COC_TEST_PROCESS_FILE";
const CHANGES: i64 = 150;

fn open(file: &Path) -> Database {
    let database = Database::open(file.to_str().unwrap(), false).unwrap();
    database
        .exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS counter (value INTEGER)")
        .unwrap();
    database
}

fn value(database: &Database) -> i64 {
    match database.prepare("SELECT value FROM counter").get(&Parameters::None).unwrap().unwrap()
        ["value"]
    {
        Value::Integer(value) => value,
        ref other => panic!("not a number: {other:?}"),
    }
}

fn set(database: &Database, value: i64) {
    let one = Parameters::Positional(vec![Value::Integer(value)]);
    database.prepare("UPDATE counter SET value = ?").run(&one).unwrap();
}

/// Reads, lets the other process in, then writes what follows from the read.
fn count(database: &Database) {
    for _ in 0..CHANGES {
        database
            .transaction(|| {
                let seen = value(database);
                std::thread::sleep(Duration::from_micros(200));
                set(database, seen + 1);
                Ok(())
            })
            .unwrap();
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// How long a process that writes in a row lets go of the lock.
const GAP: Duration = Duration::from_millis(1);

fn hold_a_while(database: &Database) {
    let change = || {
        set(database, value(database) + 1);
        std::thread::sleep(Duration::from_millis(30));
        Ok(())
    };
    database.transaction(change).unwrap();
}

fn comment(database: &Database, who: &str) {
    let comments = StoredComments::new(database.clone(), StoredKind::Task).unwrap();
    for n in 0..CHANGES {
        let fields = JsJson::parse(r#"{"comment":"hi"}"#).unwrap();
        comments.add("ws", "plan.md", fields, &format!("{who}-{n}"), "now", n).unwrap();
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn metadata(database: &Database) -> serde_json::Value {
    let head = process_ops::get_process_head_json(database, "chat", false).unwrap().unwrap();
    serde_json::from_str::<serde_json::Value>(&head).unwrap()["metadata"].take()
}

/// Adds to a field of its own in a chat's metadata, from a read that is over.
fn note(database: &Database, who: &str) {
    for n in 1..=CHANGES {
        let read = metadata(database);
        let mut next = read.clone();
        assert_eq!(next[who].as_i64().unwrap_or_default(), n - 1, "{who}'s own change was undone");
        next[who] = n.into();
        std::thread::sleep(Duration::from_micros(200));
        let updates = serde_json::json!({ "metadata": next }).to_string();
        let keys = ["metadata".to_owned()];
        process_ops::change_process_json(database, "chat", &updates, &keys, &read.to_string())
            .unwrap();
    }
}

fn start(role: &str, file: &Path) -> Child {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "other_process", "--nocapture"])
        .env(ROLE, role)
        .env(FILE, file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let ready = BufReader::new(child.stdout.as_mut().unwrap())
        .lines()
        .any(|line| line.unwrap().contains("process ready"));
    assert!(ready, "the other process did not start");
    child
}

/// The second process; does nothing in a normal test run.
#[test]
fn other_process() {
    let Ok(role) = std::env::var(ROLE) else { return };
    let database = open(Path::new(&std::env::var(FILE).unwrap()));
    let ready = || {
        println!("process ready");
        std::io::stdout().flush().unwrap();
        // The other side closes or writes to stdin when it is ready too.
        std::io::stdin().read_line(&mut String::new()).unwrap();
    };
    match role.as_str() {
        "count" => {
            ready();
            count(&database);
        }
        "comment" => {
            ready();
            comment(&database, "other");
        }
        "note" => {
            ready();
            note(&database, "other");
        }
        "hold" => database
            .transaction(|| {
                set(&database, 99);
                ready();
                Ok(())
            })
            .unwrap(),
        "document" => {
            ready();
            Documents::new(database.clone(), "c").unwrap().put("ws", "b", "2", 0).unwrap();
        }
        "greedy" => {
            ready();
            // Until it is killed; the limit is for a test that failed.
            let until = Instant::now() + Duration::from_secs(60);
            while Instant::now() < until {
                hold_a_while(&database);
                std::thread::sleep(GAP);
            }
        }
        "idle" => ready(),
        other => panic!("unknown role {other}"),
    }
}

fn go(child: &mut Child) {
    drop(child.stdin.take());
}

#[test]
fn changes_that_depend_on_a_read_are_not_lost_and_do_not_fail() {
    let directory = tempdir().unwrap();
    let file = directory.path().join("shared.db");
    let database = open(&file);
    database.exec("INSERT INTO counter VALUES (0)").unwrap();
    let mut other = start("count", &file);
    go(&mut other);
    count(&database);
    assert!(other.wait().unwrap().success());
    assert_eq!(value(&database), 2 * CHANGES);
}

#[test]
fn both_processes_change_fields_of_a_chats_metadata() {
    let directory = tempdir().unwrap();
    let file = directory.path().join("shared.db");
    let database = open(&file);
    schema::initialize(&database).unwrap();
    let chat = r#"{"id":"chat","type":"chat","promptPreview":"","fullPrompt":"","status":"running","startTime":"2026-01-01T00:00:00.000Z","metadata":{"type":"chat"}}"#;
    process_ops::insert_process_json(&database, chat, "[]").unwrap();
    let mut other = start("note", &file);
    go(&mut other);
    note(&database, "this");
    assert!(other.wait().unwrap().success());
    let expected = serde_json::json!({ "type": "chat", "this": CHANGES, "other": CHANGES });
    assert_eq!(metadata(&database), expected);
}

#[test]
fn comments_added_by_both_processes_are_all_kept() {
    let directory = tempdir().unwrap();
    let file = directory.path().join("shared.db");
    let database = open(&file);
    let mut other = start("comment", &file);
    go(&mut other);
    comment(&database, "this");
    assert!(other.wait().unwrap().success());
    let comments = StoredComments::new(database, StoredKind::Task).unwrap();
    assert_eq!(comments.read("ws", "plan.md").unwrap().len(), 2 * CHANGES as usize);
}

#[test]
fn a_process_killed_while_writing_leaves_nothing_behind() {
    let directory = tempdir().unwrap();
    let file = directory.path().join("shared.db");
    let database = open(&file);
    database.exec("INSERT INTO counter VALUES (1)").unwrap();
    let mut other = start("hold", &file);
    // SIGKILL, or TerminateProcess on Windows, inside its open transaction.
    other.kill().unwrap();
    other.wait().unwrap();

    assert_eq!(value(&database), 1);
    let started = Instant::now();
    database
        .transaction(|| {
            set(&database, 2);
            Ok(())
        })
        .unwrap();
    assert!(started.elapsed() < Duration::from_secs(4), "the lock outlived its process");
    assert_eq!(value(&database), 2);
    let check = database.prepare("PRAGMA integrity_check").get(&Parameters::None).unwrap().unwrap();
    assert_eq!(check["integrity_check"], Value::Text("ok".into()));
}

#[test]
fn a_write_waits_for_the_other_process() {
    let directory = tempdir().unwrap();
    let file = directory.path().join("shared.db");
    let database = open(&file);
    database.exec("INSERT INTO counter VALUES (1)").unwrap();
    let mut other = start("hold", &file);
    let writer = {
        let database = database.clone();
        std::thread::spawn(move || {
            database
                .transaction(|| {
                    let seen = value(&database);
                    set(&database, seen + 1);
                    Ok(())
                })
                .unwrap()
        })
    };
    std::thread::sleep(Duration::from_millis(200));
    assert!(!writer.is_finished());
    go(&mut other);
    writer.join().unwrap();
    assert!(other.wait().unwrap().success());
    assert_eq!(value(&database), 100);
}

#[test]
fn a_process_that_writes_in_a_row_does_not_keep_the_other_out() {
    let directory = tempdir().unwrap();
    let file = directory.path().join("shared.db");
    let database = open(&file);
    database.exec("INSERT INTO counter VALUES (0)").unwrap();
    let mut other = start("greedy", &file);
    go(&mut other);
    let waits: Vec<Duration> = (0..10)
        .map(|_| {
            std::thread::sleep(Duration::from_millis(10));
            let asked = Instant::now();
            set(&database, 0);
            asked.elapsed()
        })
        .collect();
    other.kill().unwrap();
    other.wait().unwrap();
    assert!(waits.iter().all(|wait| *wait < Duration::from_secs(2)), "{waits:?}");
}

#[test]
fn a_cached_listing_sees_what_the_other_process_wrote() {
    let directory = tempdir().unwrap();
    let file = directory.path().join("shared.db");
    let database = open(&file);
    database.share();
    let documents = Documents::new(database, "c").unwrap();
    documents.put("ws", "a", "1", 0).unwrap();
    let ids = || {
        let rows = documents.list_cached("ws").unwrap();
        rows.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>()
    };
    assert_eq!(ids(), ["a"]);
    let mut other = start("document", &file);
    assert_eq!(ids(), ["a"]);
    go(&mut other);
    assert!(other.wait().unwrap().success());
    assert_eq!(ids(), ["a", "b"]);
}

#[test]
fn a_database_open_in_an_idle_process_is_in_use() {
    let directory = tempdir().unwrap();
    let file = directory.path().join("shared.db");
    open(&file).exec("INSERT INTO counter VALUES (1)").unwrap();
    assert!(!Database::in_use(&file).unwrap());
    let mut other = start("idle", &file);
    assert!(Database::in_use(&file).unwrap());
    go(&mut other);
    assert!(other.wait().unwrap().success());
    assert!(!Database::in_use(&file).unwrap());
    assert_eq!(value(&open(&file)), 1);
}

#[test]
fn joining_never_upgrades_the_schema() {
    let directory = tempdir().unwrap();
    let file = directory.path().join("shared.db");
    let guest = Database::open(&file, false).unwrap();
    assert!(matches!(schema::join(&guest), Err(Error::NotUpgraded(0))));
    let owner = Database::open(&file, false).unwrap();
    schema::initialize(&owner).unwrap();
    schema::join(&guest).unwrap();
    owner.exec("PRAGMA user_version = 47").unwrap();
    assert!(matches!(schema::join(&guest), Err(Error::NotUpgraded(47))));
    assert_eq!(schema::schema_version(&owner).unwrap(), 47);
}
