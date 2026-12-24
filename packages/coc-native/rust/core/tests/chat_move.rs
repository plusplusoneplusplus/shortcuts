//! A chat moves between two databases, whichever kind each is.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::{Database, Parameters, Row, Value};
use coc_native_core::store::chat_move::{chats_of, check, read, write, Rename};
use coc_native_core::store::{cron, schema, thread_resolves, tool_inventory};

fn ready(database: Database) -> Database {
    schema::initialize(&database).unwrap();
    tool_inventory::ensure_tool_inventory_table(&database).unwrap();
    cron::ensure_crons_table(&database).unwrap();
    cron::ensure_wakeups_table(&database).unwrap();
    thread_resolves::ThreadResolveRequests::new(database.clone()).unwrap();
    database
}

fn all(database: &Database, sql: &str) -> Vec<Row> {
    database.prepare(sql).all(&Parameters::Positional(Vec::new())).unwrap()
}

fn packed(database: &Database, id: &str) -> Vec<u8> {
    let mut out = Vec::new();
    write(database, id, &mut out).unwrap();
    out
}

fn rename(from: &str, to: &str) -> Rename {
    let pair = |kind: &str| (format!("{kind}{from}"), format!("{kind}{to}"));
    Rename { workspace: pair("ws-"), root: pair("/") }
}

#[test]
fn a_chat_moves_there_and_back() {
    let home = ready(Database::open(":memory:", false).unwrap());
    let away = ready(chat_database::open());
    home.exec(
        "INSERT INTO processes (id, workspace_id, status, start_time, working_directory) VALUES \
         ('late', 'ws-a', 'completed', '2', '/a'), ('chat', 'ws-a', 'completed', '1', '/a/app');
         INSERT INTO process_results (process_id, result) VALUES ('chat', 'done');
         INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp) VALUES \
         ('late', 0, 'user', 'x', 't'), ('chat', 0, 'user', 'hi', 't'), \
         ('chat', 1, 'assistant', 'ünï', 't');
         INSERT INTO wakeups (id, process_id, created_at, fires_at, workspace_id) \
         VALUES ('w', 'chat', 't', 'later', 'ws-a');",
    )
    .unwrap();
    assert_eq!(chats_of(&home, "ws-a").unwrap(), ["chat", "late"]);

    let first = packed(&home, "chat");
    check(&away, "chat", &rename("a", "b"), &first[..]).unwrap();
    assert!(chats_of(&away, "ws-b").unwrap().is_empty());
    // The second time it replaces the first.
    for _ in 0..2 {
        read(&away, "chat", &rename("a", "b"), &first[..]).unwrap();
    }
    assert_eq!(chats_of(&away, "ws-b").unwrap(), ["chat"]);
    let turns = all(&away, "SELECT content FROM conversation_turns ORDER BY turn_index");
    let said: Vec<_> = turns.into_iter().map(|mut row| row.remove("content").unwrap()).collect();
    assert_eq!(said, [Value::Text("hi".into()), Value::Text("ünï".into())]);

    read(&home, "chat", &rename("b", "a"), &packed(&away, "chat")[..]).unwrap();
    assert_eq!(packed(&home, "chat"), first);
}
