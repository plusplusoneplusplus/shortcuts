//! `coc admin move-db` as a person runs it: to the Postgres server that
//! `COC_TEST_POSTGRES` names, as in CI on Linux, and back.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use coc_native_core::sqlite::{Database, Parameters};
use coc_native_core::store::schema;

/// The exit code and what it said.
fn move_db(folder: &Path, back: bool, input: &str) -> (i32, String) {
    let mut command = Command::new(env!("CARGO_BIN_EXE_coc-server"));
    command.args(["coc", "--", "admin", "move-db", "--no-color", "--data-dir"]).arg(folder);
    if back {
        command.arg("--back");
    }
    let mut child = command
        .env("HOME", folder)
        .env("USERPROFILE", folder)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // It may end without reading.
    let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
    let ended = child.wait_with_output().unwrap();
    let said = String::from_utf8([ended.stdout, ended.stderr].concat()).unwrap();
    (ended.status.code().unwrap(), said)
}

fn add_chat(database: &Database, id: &str) {
    let sql = "INSERT INTO processes (id, workspace_id, type, status, start_time) VALUES ($id, 'ws', 'chat', 'completed', '2026')";
    database.prepare(sql.replace("$id", &format!("'{id}'"))).run(&Parameters::None).unwrap();
}

fn with_a_chat(folder: &Path) -> Database {
    let database = Database::open(folder.join("processes.db"), false).unwrap();
    schema::initialize(&database).unwrap();
    add_chat(&database, "first");
    database
}

#[test]
fn a_move_that_can_not_be_made_changes_nothing() {
    let folder = tempfile::tempdir().unwrap();
    let folder = folder.path();
    let (code, said) = move_db(folder, false, "");
    assert!(code == 1 && said.contains("No process database at "), "{said}");
    let (code, said) = move_db(folder, true, "");
    assert!(code == 1 && said.contains("The chats are not in a Postgres database."), "{said}");

    let database = with_a_chat(folder);
    let (code, said) = move_db(folder, false, "postgres://nobody@127.0.0.1:1/x\n");
    assert!(code == 1 && said.contains("open in another process"), "{said}");
    database.close().unwrap();
    let (code, said) = move_db(folder, false, "postgres://u:secret@127.0.0.1:1/x\n");
    assert!(code == 1 && said.contains("CoC can't reach its Postgres database"), "{said}");
    assert!(!said.contains("secret"), "{said}");
    assert!(folder.join("processes.db").exists());
    assert!(!folder.join("chat-database.json").exists());
}

#[test]
fn moves_the_chats_there_and_back() {
    let address = std::env::var("COC_TEST_POSTGRES").unwrap_or_default();
    if address.is_empty() {
        return;
    }
    let folder = tempfile::tempdir().unwrap();
    let folder = folder.path();
    with_a_chat(folder).close().unwrap();

    // A schema of its own in the database the tests share.
    let schema = format!("move_db_{}", std::process::id());
    let server = Database::connect(&address).unwrap();
    server.exec(&format!("CREATE SCHEMA {schema}")).unwrap();
    server.close().unwrap();
    let join = if address.contains('?') { '&' } else { '?' };
    let address = format!("{address}{join}options=-csearch_path%3D{schema}");

    let (code, said) = move_db(folder, false, &format!("{address}\n"));
    assert!(code == 0 && said.contains("Copied 1 chats with 0 messages"), "{said}");
    assert!(!folder.join("processes.db").exists());
    assert!(folder.join("processes.db.before-postgres").exists());
    let (code, said) = move_db(folder, false, &format!("{address}\n"));
    assert!(code == 1 && said.contains("in a Postgres database already"), "{said}");

    let there = Database::connect(&address).unwrap();
    add_chat(&there, "second");
    // As a server that still runs.
    let (code, said) = move_db(folder, true, "");
    assert!(code == 1 && said.contains("another CoC server uses this"), "{said}");
    there.close().unwrap();

    let (code, said) = move_db(folder, true, "");
    assert!(code == 0 && said.contains("Copied 2 chats"), "{said}");
    assert!(folder.join("processes.db").exists());
    assert!(!folder.join("chat-database.json").exists());
}
