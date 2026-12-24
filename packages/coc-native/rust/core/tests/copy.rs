//! Copying a chat database into another one. With `COC_TEST_POSTGRES` set the
//! other one is on the Postgres server; else both are SQLite.

#[path = "support/chat_database.rs"]
mod chat_database;

use std::fs;
use std::path::Path;

use coc_native_core::sqlite::process_search::{search_conversations, SearchFilter};
use coc_native_core::sqlite::{Database, Error, Parameters, Value};
use coc_native_core::store::copy::{copy, create_every_table, is_empty, Copied};
use coc_native_core::store::{documents::Documents, schema};
use regex::Regex;

fn sqlite() -> Database {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    database
}

fn new() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    database
}

fn run(database: &Database, sql: &str, values: Vec<Value>) {
    database.prepare(sql).run(&Parameters::Positional(values)).unwrap();
}

fn text(value: &str) -> Value {
    Value::Text(value.into())
}

fn number(database: &Database, sql: &str) -> i64 {
    let row = database.prepare(sql).get(&Parameters::None).unwrap().unwrap();
    match row.into_values().next() {
        Some(Value::Integer(number)) => number,
        other => panic!("{other:?}"),
    }
}

fn copied(from: &Database, to: &Database) -> Copied {
    copy(from, to, &mut |_, _| {}).unwrap()
}

/// 3 chats, one with 450 turns, and one of each oddity.
fn filled() -> Database {
    let database = sqlite();
    for chat in ["a", "b", "c"] {
        run(
            &database,
            "INSERT INTO processes (id, workspace_id, type, status, start_time, metadata, history_revision) \
             VALUES (?, 'ws', 'chat', 'completed', '2026', '{\"mode\":\"ask\"}', 7)",
            vec![text(chat)],
        );
    }
    let turn = "INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp) VALUES (?, ?, ?, ?, '2026')";
    // Newest first, which the history triggers would count as changes.
    for index in (0..450).rev() {
        let said = format!("message {index} about héllo");
        run(
            &database,
            turn,
            vec![text("a"), Value::Integer(index), text("assistant"), text(&said)],
        );
    }
    run(&database, turn, vec![text("b"), Value::Integer(0), text("user"), text("a\0b")]);
    run(&database, "UPDATE processes SET history_revision = 7", vec![]);
    run(
        &database,
        "UPDATE processes SET current_tokens = ? WHERE id = 'a'",
        vec![Value::Real(12.5)],
    );
    Documents::new(database.clone(), "pads").unwrap().put("ws", "one", "{\"x\":1}", 1).unwrap();
    database.exec("CREATE TABLE old_archive AS SELECT id, turn_index FROM conversation_turns WHERE turn_index < 3").unwrap();
    database.exec("ALTER TABLE wakeups ADD COLUMN from_long_ago TEXT").unwrap();
    // A turn of a chat that is gone.
    database.pragma("foreign_keys = OFF").unwrap();
    run(&database, turn, vec![text("gone"), Value::Integer(0), text("user"), text("lost")]);
    database.pragma("foreign_keys = ON").unwrap();
    database
}

#[test]
fn copies_everything_and_back() {
    let (original, there, back) = (filled(), new(), sqlite());
    let done = copied(&original, &there);
    assert_eq!(done.tables["processes"], 3);
    assert_eq!(done.tables["conversation_turns"], 451);
    assert_eq!(done.tables["documents"], 1);
    assert_eq!(done.tables["old_archive"], 4);
    assert_eq!(done.without_chat, 1);

    // Copying is no change of a chat, and later changes count again.
    let revision = "SELECT history_revision FROM processes WHERE id = 'a'";
    assert_eq!(number(&there, revision), 7);
    run(&there, "INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp) VALUES ('a', -1, 'user', 'new', '2026')", vec![]);
    assert_eq!(number(&there, revision), 8);
    run(&there, "DELETE FROM conversation_turns WHERE turn_index = -1", vec![]);
    let found =
        search_conversations(&there, "\"449\"", &SearchFilter { limit: 5, ..Default::default() });
    assert_eq!(found.unwrap().total, 1);

    let returned = copied(&there, &back);
    let filled = |copied: Copied| copied.tables.into_iter().filter(|(_, rows)| *rows > 0);
    assert!(filled(returned.clone()).eq(filled(done)));
    assert_eq!(returned.without_chat, 0);
    let there_again = "SELECT COUNT(*) AS n FROM conversation_turns WHERE content LIKE '%héllo'";
    assert_eq!(number(&back, there_again), 450);
}

#[test]
fn fills_only_an_empty_database() {
    let (original, there) = (filled(), new());
    assert!(is_empty(&there).unwrap());
    run(&there, "INSERT INTO workspaces (id, name, root_path) VALUES ('w', 'w', '/w')", vec![]);
    assert!(!is_empty(&there).unwrap());
    let refused = copy(&original, &there, &mut |_, _| {}).unwrap_err();
    assert_eq!(refused.to_string(), "the database to copy to already holds chats");
}

#[test]
fn a_copy_that_fails_leaves_nothing() {
    let (original, there) = (filled(), new());
    run(
        &original,
        "UPDATE conversation_turns SET token_usage = ? WHERE turn_index = 400",
        vec![Value::Blob(vec![1])],
    );
    let failed = copy(&original, &there, &mut |_, _| {}).unwrap_err();
    assert!(matches!(&failed, Error::InvalidArgument(_)), "{failed:?}");
    assert!(failed.to_string().starts_with("table conversation_turns: "), "{failed}");
    assert!(is_empty(&there).unwrap());
    // And it can be tried again.
    run(&original, "UPDATE conversation_turns SET token_usage = NULL", vec![]);
    copied(&original, &there);
}

/// A store's own table has keys and defaults that a plain copy of it lacks.
#[test]
fn knows_every_table_a_store_creates() {
    let database = sqlite();
    create_every_table(&database).unwrap();
    let created = Regex::new(r"CREATE TABLE IF NOT EXISTS (\w+)").unwrap();
    for file in fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/store")).unwrap() {
        let path = file.unwrap().path();
        let Ok(code) = fs::read_to_string(&path) else { continue };
        let code = code.split("#[cfg(test)]").next().unwrap();
        for table in created.captures_iter(code) {
            assert!(database.has_table(&table[1]).unwrap(), "{} of {}", &table[1], path.display());
        }
    }
}
