//! The conversation search index holds a user turn's own text, never the
//! blocks the server injects in front of it (chat style, selected skills,
//! chat mode), so search can't match or show them.

use coc_native_core::sqlite::process_search::{search_conversations, SearchFilter};
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::store::schema;
use tempfile::tempdir;

const STYLE: &str = "<chat-style>\nSelected style: Direct.\nAvoid defensive language, \
                     self-protective disclaimers, unnecessary caveats.\n</chat-style>";

fn open(directory: &tempfile::TempDir) -> Database {
    let database = Database::open(directory.path().join("processes.db"), false).unwrap();
    schema::initialize(&database).unwrap();
    database
        .exec(
            "INSERT INTO processes (id, workspace_id, type, status, start_time, last_event_at)
             VALUES ('chat', 'ws', 'chat', 'completed', '2026-12-14', '2026-12-14')",
        )
        .unwrap();
    database
}

fn add_turn(database: &Database, index: i64, role: &str, content: &str) {
    database
        .prepare(
            "INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
             VALUES ('chat', ?, ?, ?, '2026-12-14')",
        )
        .run(&Parameters::Positional(vec![
            Value::Integer(index),
            Value::Text(role.into()),
            Value::Text(content.into()),
        ]))
        .unwrap();
}

fn search(database: &Database, query: &str) -> Vec<(i64, String)> {
    let filter = SearchFilter { limit: 50, ..SearchFilter::default() };
    let mut hits = search_conversations(database, query, &filter)
        .unwrap()
        .results
        .into_iter()
        .map(|hit| (hit.turn_index, hit.snippet))
        .collect::<Vec<_>>();
    hits.sort();
    hits
}

fn indexed(database: &Database) -> Vec<Value> {
    database
        .prepare("SELECT content FROM conversation_search ORDER BY rowid")
        .all(&Parameters::None)
        .unwrap()
        .into_iter()
        .map(|mut row| row.remove("content").unwrap())
        .collect()
}

#[test]
fn user_turns_are_indexed_without_injected_blocks() {
    let directory = tempdir().unwrap();
    let database = open(&directory);
    add_turn(&database, 0, "user", &format!("{STYLE}\n\nFix stale restart"));
    add_turn(
        &database,
        1,
        "user",
        "<coc-chat-mode>ask</coc-chat-mode>\n<selected_skills>how</selected_skills>\n\
         <chat-style>terse</chat-style>  Explain the queue <chat-style>quoted</chat-style> ",
    );
    add_turn(&database, 2, "user", "<chat-style>cut inside the block");
    add_turn(&database, 3, "assistant", "<chat-style>an assistant quoting it</chat-style> stale");

    assert_eq!(
        indexed(&database),
        vec![
            Value::Text("Fix stale restart".into()),
            Value::Text("Explain the queue <chat-style>quoted</chat-style>".into()),
            Value::Text(String::new()),
            Value::Text("<chat-style>an assistant quoting it</chat-style> stale".into()),
        ]
    );
    assert_eq!(
        search(&database, "Fix stale restart"),
        vec![(0, "<mark>Fix</mark> <mark>stale</mark> <mark>restart</mark>".into())]
    );
    assert!(search(&database, "defensive").is_empty());
    assert!(search(&database, "terse").is_empty());
    assert_eq!(search(&database, "quoted").len(), 1, "a quoted block in the user's text stays");
    assert_eq!(search(&database, "assistant").len(), 1, "assistant turns are indexed as stored");

    database
        .exec(&format!(
            "UPDATE conversation_turns SET content = '{STYLE} Fix stale cron' WHERE turn_index = 0"
        ))
        .unwrap();
    assert_eq!(search(&database, "cron"), vec![(0, "Fix stale <mark>cron</mark>".into())]);
    assert!(search(&database, "defensive").is_empty());

    database.exec("DELETE FROM conversation_turns WHERE turn_index = 0").unwrap();
    assert!(search(&database, "cron").is_empty());
}

#[test]
fn upgrading_from_v43_reindexes_turns_indexed_with_their_injected_blocks() {
    let directory = tempdir().unwrap();
    let database = open(&directory);
    // A v43 database: its triggers indexed the whole stored turn.
    database
        .exec(
            "DROP TRIGGER conversation_search_ai;
             DROP TRIGGER conversation_search_au;
             CREATE TRIGGER conversation_search_ai AFTER INSERT ON conversation_turns BEGIN
                 INSERT INTO conversation_search(rowid, content) VALUES (new.id, new.content);
             END;
             PRAGMA user_version = 43;",
        )
        .unwrap();
    add_turn(&database, 0, "user", &format!("{STYLE}\n\nFix stale restart"));
    add_turn(&database, 1, "user", "plain prompt about caveats");
    add_turn(&database, 2, "assistant", "No defensive answer here");
    assert_eq!(search(&database, "defensive").len(), 2);

    schema::initialize(&database).unwrap();

    assert_eq!(schema::schema_version(&database).unwrap(), schema::SCHEMA_VERSION);
    assert_eq!(
        search(&database, "defensive"),
        vec![(2, "No <mark>defensive</mark> answer here".into())]
    );
    assert_eq!(search(&database, "stale"), vec![(0, "Fix <mark>stale</mark> restart".into())]);
    assert_eq!(search(&database, "caveats").len(), 1, "user turns without blocks are untouched");

    add_turn(&database, 3, "user", &format!("{STYLE} Second prompt"));
    assert_eq!(search(&database, "Second"), vec![(3, "<mark>Second</mark> prompt".into())]);
    assert_eq!(search(&database, "defensive").len(), 1);

    // Starting again changes nothing.
    schema::initialize(&database).unwrap();
    assert_eq!(search(&database, "stale").len(), 1);
    assert_eq!(search(&database, "defensive").len(), 1);
}
