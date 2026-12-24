//! Workspace rows, the workspace id rename and storage counts of
//! `store::workspace`.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::{Database, Error, Parameters, Row, Value};
use coc_native_core::store::{process, schema, workspace};

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn open() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    database
}

fn workspace_row(id: &str) -> Row {
    let mut row = Row::new();
    row.insert("id".into(), text(id));
    row.insert("name".into(), text(id));
    row.insert("root_path".into(), text(&format!("/repos/{id}")));
    row.insert("virtual".into(), Value::Integer(0));
    row
}

fn process_row(id: &str, workspace: &str, metadata: Option<&str>) -> Row {
    let mut row = Row::new();
    row.insert("id".into(), text(id));
    row.insert("workspace_id".into(), text(workspace));
    row.insert("type".into(), text("clarification"));
    row.insert("status".into(), text("completed"));
    row.insert("start_time".into(), text("2026-01-01T00:00:00.000Z"));
    row.insert("metadata".into(), metadata.map_or(Value::Null, text));
    row
}

#[test]
fn registers_updates_and_removes_workspaces() {
    let database = open();
    workspace::register_workspace(&database, &workspace_row("a")).unwrap();
    workspace::register_workspace(&database, &workspace_row("b")).unwrap();
    assert_eq!(workspace::get_workspace_rows(&database).unwrap().len(), 2);

    let changed = workspace::update_workspace(
        &database,
        "a",
        &[("color".into(), text("#fff")), ("virtual".into(), Value::Integer(1))],
    )
    .unwrap();
    assert_eq!(changed, 1);
    let row = workspace::get_workspace_row(&database, "a").unwrap().unwrap();
    assert_eq!(row["color"], text("#fff"));
    assert_eq!(row["virtual"], Value::Integer(1));
    assert_eq!(workspace::update_workspace(&database, "a", &[]).unwrap(), 0);
    let rejected = workspace::update_workspace(&database, "a", &[("id".into(), text("z"))]);
    assert!(matches!(rejected, Err(Error::InvalidArgument(_))));

    assert_eq!(workspace::storage_counts(&database).unwrap(), (0, 2));
    assert_eq!(workspace::remove_workspace(&database, "a").unwrap(), 1);
    assert_eq!(workspace::clear_workspaces(&database).unwrap(), 1);
}

#[test]
fn rename_rekeys_processes_metadata_and_references() {
    let database = open();
    workspace::register_workspace(&database, &workspace_row("old")).unwrap();
    process::insert_process(
        &database,
        &process_row("p1", "old", Some("{\"a\":1,\"workspaceId\":\"old\",\"z\":2}")),
        &[],
    )
    .unwrap();
    process::insert_process(&database, &process_row("p2", "old", None), &[]).unwrap();
    process::insert_process(&database, &process_row("p3", "old", Some("not json")), &[]).unwrap();
    process::insert_process(
        &database,
        &process_row("p4", "other", Some("{\"workspaceId\":\"other\"}")),
        &[],
    )
    .unwrap();
    database
        .prepare("INSERT INTO queue_repo_state (repo_id, is_paused) VALUES ('old', 1)")
        .run(&Parameters::None)
        .unwrap();

    assert!(workspace::rename_workspace_id(&database, "old", "new").unwrap());
    let metadata =
        |id: &str| process::get_process_row(&database, id).unwrap().unwrap()["metadata"].clone();
    assert_eq!(metadata("p1"), text("{\"a\":1,\"workspaceId\":\"new\",\"z\":2}"));
    assert_eq!(metadata("p2"), text("{\"workspaceId\":\"new\"}"));
    assert_eq!(metadata("p3"), text("{\"workspaceId\":\"new\"}"));
    assert_eq!(metadata("p4"), text("{\"workspaceId\":\"other\"}"));
    assert_eq!(
        process::get_process_row(&database, "p1").unwrap().unwrap()["workspace_id"],
        text("new")
    );
    assert!(workspace::get_workspace_row(&database, "new").unwrap().is_some());
    let state = database
        .prepare("SELECT repo_id FROM queue_repo_state")
        .get(&Parameters::None)
        .unwrap()
        .unwrap();
    assert_eq!(state["repo_id"], text("new"));
    assert_eq!(workspace::storage_counts(&database).unwrap(), (4, 1));
}

#[test]
fn rename_refuses_unknown_taken_and_degenerate_ids() {
    let database = open();
    workspace::register_workspace(&database, &workspace_row("a")).unwrap();
    workspace::register_workspace(&database, &workspace_row("b")).unwrap();
    assert!(!workspace::rename_workspace_id(&database, "missing", "c").unwrap());
    assert!(!workspace::rename_workspace_id(&database, "a", "b").unwrap());
    assert!(!workspace::rename_workspace_id(&database, "a", "a").unwrap());
    assert!(!workspace::rename_workspace_id(&database, "", "c").unwrap());
    assert!(workspace::get_workspace_row(&database, "a").unwrap().is_some());
}
