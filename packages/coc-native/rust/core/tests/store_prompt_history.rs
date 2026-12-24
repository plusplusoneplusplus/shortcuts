//! Prompt completion, autocomplete rows and recent prompts of
//! `store::prompt_history`. forge's prompt suites cover the text handling.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::{Database, Row, Value};
use coc_native_core::store::prompt_history::{self, AutocompleteQuery};
use coc_native_core::store::{process, schema};

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn open() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    database
}

fn add(
    database: &Database,
    id: &str,
    workspace: &str,
    prompt: &str,
    start: &str,
    archived: bool,
    turns: &[(&str, &str)],
) {
    let mut row = Row::new();
    row.insert("id".into(), text(id));
    row.insert("workspace_id".into(), text(workspace));
    row.insert("type".into(), text("clarification"));
    row.insert("status".into(), text("completed"));
    row.insert("start_time".into(), text(start));
    row.insert("full_prompt".into(), text(prompt));
    row.insert("archived".into(), Value::Integer(i64::from(archived)));
    let turns = turns
        .iter()
        .enumerate()
        .map(|(index, (content, timestamp))| {
            let mut turn = Row::new();
            turn.insert("process_id".into(), text(id));
            turn.insert("turn_index".into(), Value::Integer(index as i64));
            turn.insert("role".into(), text("user"));
            turn.insert("content".into(), text(content));
            turn.insert("timestamp".into(), text(timestamp));
            turn
        })
        .collect::<Vec<_>>();
    process::insert_process(database, &row, &turns).unwrap();
}

fn seed(database: &Database) {
    add(
        database,
        "p1",
        "ws",
        "fix the build",
        "2026-01-01",
        false,
        &[("fix the tests", "2026-01-02"), ("   ", "2026-01-03")],
    );
    add(database, "p2", "ws", "fix the build", "2026-01-04", false, &[]);
    add(database, "p3", "other", "fix 100% of it", "2026-01-05", false, &[]);
    add(database, "p4", "ws", "fix archived", "2026-01-06", true, &[]);
}

#[test]
fn completion_prefers_the_most_frequent_text() {
    let database = open();
    seed(&database);
    let best = prompt_history::best_prompt_completion(&database, "FIX%", 3).unwrap().unwrap();
    assert_eq!(best.text, "fix the build");
    assert_eq!(best.source, "initial");
    let escaped =
        prompt_history::best_prompt_completion(&database, "fix 100\\%%", 8).unwrap().unwrap();
    assert_eq!(escaped.text, "fix 100% of it");
    assert!(prompt_history::best_prompt_completion(&database, "fix the build%", 13)
        .unwrap()
        .is_none());
}

#[test]
fn autocomplete_rows_scope_to_the_workspace_or_everything() {
    let database = open();
    seed(&database);
    let query = AutocompleteQuery {
        like_pattern: "fix%".into(),
        workspace_id: Some("ws".into()),
        process_id: Some("p1".into()),
        limit: 10,
        include_global_history: false,
    };
    let rows = prompt_history::prompt_autocomplete_rows(&database, &query).unwrap();
    let texts = |rows: &[Row]| rows.iter().map(|row| row["text"].clone()).collect::<Vec<_>>();
    assert_eq!(
        texts(&rows.exact_prefix_matches),
        [text("fix the build"), text("fix the tests"), text("fix the build")]
    );
    assert_eq!(rows.exact_prefix_matches[0]["processId"], text("p2"));
    assert_eq!(rows.recent_workspace_prompts.len(), 2);
    assert_eq!(texts(&rows.recent_process_turns), [text("fix the tests")]);
    assert_eq!(rows.recent_process_turns[0]["source"], text("follow-up"));

    let global = AutocompleteQuery { include_global_history: true, process_id: None, ..query };
    let rows = prompt_history::prompt_autocomplete_rows(&database, &global).unwrap();
    assert_eq!(rows.exact_prefix_matches.len(), 4);
    assert!(rows.recent_process_turns.is_empty());
}

#[test]
fn recent_prompts_are_distinct_newest_first() {
    let database = open();
    seed(&database);
    assert_eq!(
        prompt_history::recent_user_prompts(&database, "ws", 50).unwrap(),
        ["fix the build", "fix the tests"]
    );
    assert_eq!(prompt_history::recent_user_prompts(&database, "ws", 0).unwrap(), ["fix the build"]);
    assert!(prompt_history::recent_user_prompts(&database, "", 50).unwrap().is_empty());
}
