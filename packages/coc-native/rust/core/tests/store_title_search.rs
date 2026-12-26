//! Chats found by the words of their title (or last message preview), in
//! SQL, whatever their age and workspace.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::process_search::{like_contains, search_titles, ChatText};
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::store::schema;

/// `(id, workspace, custom title, title, prompt, last message, archived, last active)`
type Chat<'a> = (&'a str, &'a str, &'a str, &'a str, &'a str, &'a str, i64, &'a str);

const CHATS: [Chat<'static>; 8] = [
    ("old-repo", "repo-1", "", "Fix the 50% off_banner bug", "", "", 0, "2025-01-01T00:00:00Z"),
    ("decoy", "repo-1", "", "Fix the 500 offXbanner bug", "", "", 0, "2026-12-01T00:00:00Z"),
    (
        "own-title",
        "global-workspace-00",
        "Rename Thing",
        "Generated words",
        "",
        "",
        0,
        "2026-11-01T00:00:00Z",
    ),
    ("prompt-only", "group-1", "", "", "Plan a 中文 trip", "", 0, "2026-10-01T00:00:00Z"),
    ("archived", "repo-1", "", "Fix the banner archived", "", "", 1, "2026-12-20T00:00:00Z"),
    ("cyrillic", "repo-2", "", "Привет мир", "", "", 0, "2026-09-01T00:00:00Z"),
    ("preview", "repo-2", "", "Something else", "", "the zebra answer", 0, "2026-08-01T00:00:00Z"),
    ("new-repo", "repo-2", "", "Fix the banner again", "", "", 0, "2026-12-10T00:00:00Z"),
];

fn open() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    for (id, workspace, custom, title, prompt, last, archived, active) in CHATS {
        let text = |value: &str| match value {
            "" => Value::Null,
            value => Value::Text(value.to_owned()),
        };
        database
            .prepare(
                "INSERT INTO processes (id, workspace_id, type, status, start_time, custom_title, \
                 title, prompt_preview, last_message_preview, archived, last_event_at) \
                 VALUES (?, ?, 'chat', 'completed', '2024-01-01T00:00:00Z', ?, ?, ?, ?, ?, ?)",
            )
            .run(&Parameters::Positional(vec![
                Value::Text(id.to_owned()),
                Value::Text(workspace.to_owned()),
                text(custom),
                text(title),
                text(prompt),
                text(last),
                Value::Integer(archived),
                Value::Text(active.to_owned()),
            ]))
            .unwrap();
    }
    database
}

fn titles(database: &Database, query: &str, workspace: Option<&str>) -> Vec<String> {
    search_titles(database, query, ChatText::Title, workspace, 50).unwrap()
}

#[test]
fn the_pattern_keeps_percent_and_underscore_literal_and_folds_ascii() {
    assert_eq!(like_contains("  Fix THE  bug "), "%fix the%bug%");
    assert_eq!(like_contains("50% off_banner\\"), "%50\\%%off\\_banner\\\\%");
    assert_eq!(like_contains("中文 Привет"), "%中文%______%");
    assert_eq!(like_contains(" \u{3000} "), "%%");
}

#[test]
fn a_title_matches_in_every_workspace_newest_first_and_archived_chats_stay_out() {
    let database = open();
    assert_eq!(titles(&database, "fix the", None), ["new-repo", "decoy", "old-repo"]);
    assert_eq!(titles(&database, "FIX THE BANNER AGAIN", None), ["new-repo"]);
    assert_eq!(titles(&database, "fix the", Some("repo-1")), ["decoy", "old-repo"]);
    assert!(titles(&database, "archived", None).is_empty());
}

#[test]
fn percent_and_underscore_are_taken_literally() {
    let database = open();
    assert_eq!(titles(&database, "50% off_banner", None), ["old-repo"]);
    assert_eq!(titles(&database, "%", None), ["old-repo"]);
    assert_eq!(titles(&database, "_", None), ["old-repo"]);
}

#[test]
fn the_title_shown_is_the_one_matched() {
    let database = open();
    // A chat's own title hides the generated one.
    assert_eq!(titles(&database, "rename thing", None), ["own-title"]);
    assert!(titles(&database, "generated", None).is_empty());
    // With no title, the prompt is the title; Chinese has no case to fold.
    assert_eq!(titles(&database, "中文", Some("group-1")), ["prompt-only"]);
    // Cyrillic folds only in the caller's own test: SQL lets it through.
    assert!(titles(&database, "ПРИВЕТ", None).contains(&"cyrillic".to_owned()));
    assert!(titles(&database, "zebra", None).is_empty());
}

#[test]
fn a_last_message_preview_is_searched_on_its_own() {
    let database = open();
    let found = search_titles(&database, "ZEBRA", ChatText::Preview, None, 50).unwrap();
    assert_eq!(found, ["preview"]);
    let found = search_titles(&database, "fix the", ChatText::Title, None, 2).unwrap();
    assert_eq!(found, ["new-repo", "decoy"]);
}
