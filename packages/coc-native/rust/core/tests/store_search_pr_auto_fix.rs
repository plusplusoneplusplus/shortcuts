//! A PR auto-fix turn holds the repair prompt the CI/conflict monitor wrote,
//! not the user's words. Its `turn_source` marks it (`source: "trigger"` with a
//! `prAutoFix` object), and the search index holds only the row label the
//! dashboard shows, never the prompt. User text that only looks like the
//! prompt is indexed as typed.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::process_search::{search_conversations, SearchFilter};
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::store::schema;
use tempfile::tempdir;

const CONFLICT_PROMPT: &str = "PR #1623 has a confirmed merge conflict. \
                               This existing-PR repair is explicitly authorized.";
const CI_PROMPT: &str =
    "The CI for PR #1602 is failing. Please investigate and fix the failing CI checks.";

fn conflict_source() -> String {
    r#"{"source":"trigger","triggerId":"t","deliveryId":"d","prAutoFix":{"kind":"conflict","prNumber":"1623","prUrl":"https://github.com/o/r/pull/1623"}}"#.into()
}

fn ci_source(failing: &str) -> String {
    format!(
        r#"{{"source":"trigger","triggerId":"t","deliveryId":"d","prAutoFix":{{"kind":"ci","prNumber":"1602"{failing}}}}}"#
    )
}

fn open() -> Database {
    filled(chat_database::open())
}

/// A SQLite file, which an earlier CoC may have left with an older schema.
fn open_file(directory: &tempfile::TempDir) -> Database {
    filled(Database::open(directory.path().join("processes.db"), false).unwrap())
}

fn filled(database: Database) -> Database {
    schema::initialize(&database).unwrap();
    database
        .exec(
            "INSERT INTO processes (id, workspace_id, type, status, start_time, last_event_at)
             VALUES ('chat', 'ws', 'chat', 'completed', '2026-12-14', '2026-12-14')",
        )
        .unwrap();
    database
}

fn add_turn(database: &Database, index: i64, role: &str, content: &str, source: Option<&str>) {
    database
        .prepare(
            "INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, turn_source)
             VALUES ('chat', ?, ?, ?, '2026-12-14', ?)",
        )
        .run(&Parameters::Positional(vec![
            Value::Integer(index),
            Value::Text(role.into()),
            Value::Text(content.into()),
            source.map_or(Value::Null, |source| Value::Text(source.into())),
        ]))
        .unwrap();
}

fn search(database: &Database, query: &str) -> Vec<i64> {
    let filter = SearchFilter { limit: 50, ..SearchFilter::default() };
    let mut hits = search_conversations(database, query, &filter)
        .unwrap()
        .results
        .into_iter()
        .map(|hit| hit.turn_index)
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
fn pr_auto_fix_turns_index_only_their_label() {
    let database = open();
    add_turn(&database, 0, "user", CONFLICT_PROMPT, Some(&conflict_source()));
    add_turn(&database, 1, "user", CI_PROMPT, Some(&ci_source(r#","failingChecks":1"#)));
    add_turn(&database, 2, "user", CI_PROMPT, Some(&ci_source(r#","failingChecks":3"#)));
    add_turn(&database, 3, "user", CI_PROMPT, Some(&ci_source("")));
    add_turn(&database, 4, "user", CI_PROMPT, Some(&ci_source(r#","failingChecks":0"#)));

    assert_eq!(
        indexed(&database),
        vec![
            Value::Text("Auto-fix: merge conflict on #1623".into()),
            Value::Text("Auto-fix: 1 failing check on #1602".into()),
            Value::Text("Auto-fix: 3 failing checks on #1602".into()),
            Value::Text("Auto-fix: failing CI on #1602".into()),
            Value::Text("Auto-fix: failing CI on #1602".into()),
        ]
    );
    assert!(search(&database, "authorized").is_empty());
    assert!(search(&database, "investigate").is_empty());
    assert_eq!(search(&database, "conflict"), vec![0]);
}

#[test]
fn lookalike_user_text_and_other_sources_are_indexed_as_typed() {
    let database = open();
    // Typed by a user: no source.
    add_turn(&database, 0, "user", CONFLICT_PROMPT, None);
    // A cron turn, or a trigger turn without the marker.
    add_turn(
        &database,
        1,
        "user",
        CONFLICT_PROMPT,
        Some(r#"{"source":"cron","prAutoFix":{"kind":"conflict","prNumber":"1"}}"#),
    );
    add_turn(
        &database,
        2,
        "user",
        CONFLICT_PROMPT,
        Some(r#"{"source":"trigger","triggerId":"t"}"#),
    );
    // Malformed source text must not break the insert.
    add_turn(&database, 3, "user", CONFLICT_PROMPT, Some("{broken"));
    // The marker on an assistant turn means nothing.
    add_turn(&database, 4, "assistant", CONFLICT_PROMPT, Some(&conflict_source()));

    assert_eq!(search(&database, "authorized"), vec![0, 1, 2, 3, 4]);
}

#[test]
fn pr_auto_fix_index_follows_turn_source_updates() {
    let database = open();
    add_turn(&database, 0, "user", CONFLICT_PROMPT, None);
    assert_eq!(search(&database, "authorized"), vec![0]);

    database
        .prepare("UPDATE conversation_turns SET turn_source = ? WHERE turn_index = 0")
        .run(&Parameters::Positional(vec![Value::Text(conflict_source())]))
        .unwrap();
    assert!(search(&database, "authorized").is_empty());
    assert_eq!(indexed(&database), vec![Value::Text("Auto-fix: merge conflict on #1623".into())]);
}

#[test]
fn upgrading_from_v46_reindexes_pr_auto_fix_turns() {
    let directory = tempdir().unwrap();
    let database = open_file(&directory);
    // A v46 database: its triggers indexed a PR auto-fix turn's prompt.
    database
        .exec(
            "DROP TRIGGER conversation_search_ai;
             DROP TRIGGER conversation_search_au;
             CREATE TRIGGER conversation_search_ai AFTER INSERT ON conversation_turns BEGIN
                 INSERT INTO conversation_search(rowid, content) VALUES (new.id, trim(new.content));
             END;
             PRAGMA user_version = 46;",
        )
        .unwrap();
    add_turn(&database, 0, "user", CONFLICT_PROMPT, Some(&conflict_source()));
    add_turn(&database, 1, "user", CONFLICT_PROMPT, None);
    assert_eq!(search(&database, "authorized"), vec![0, 1]);

    schema::initialize(&database).unwrap();

    assert_eq!(database.schema_version().unwrap(), schema::SCHEMA_VERSION);
    assert_eq!(search(&database, "authorized"), vec![1]);
    assert_eq!(indexed(&database)[0], Value::Text("Auto-fix: merge conflict on #1623".into()));

    // New turns use the new triggers; starting again changes nothing.
    add_turn(&database, 2, "user", CI_PROMPT, Some(&ci_source(r#","failingChecks":2"#)));
    schema::initialize(&database).unwrap();
    assert!(search(&database, "investigate").is_empty());
    assert_eq!(search(&database, "failing"), vec![2]);
}
