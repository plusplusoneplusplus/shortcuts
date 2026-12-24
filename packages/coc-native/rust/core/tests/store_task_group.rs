//! Task groups and child links of `store::task_group`. forge's
//! `SqliteTaskGroupStore` suite covers the record mapping end to end.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::{Database, Row, Value};
use coc_native_core::store::schema;
use coc_native_core::store::task_group::{self, ChildLink, GroupFilter};

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn open() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    database
}

fn group(workspace: &str, id: &str, kind: &str, status: &str, updated: &str) -> Row {
    let mut row = Row::new();
    row.insert("workspace_id".into(), text(workspace));
    row.insert("group_id".into(), text(id));
    row.insert("type".into(), text(kind));
    row.insert("status".into(), text(status));
    row.insert("hidden".into(), Value::Integer(0));
    row.insert("created_at".into(), text("2026-01-01T00:00:00.000Z"));
    row.insert("updated_at".into(), text(updated));
    row
}

fn link(role: &str, task: Option<&str>, process: Option<&str>, item: Option<&str>) -> ChildLink {
    ChildLink {
        role: role.to_owned(),
        task_id: task.map(str::to_owned),
        process_id: process.map(str::to_owned),
        item_key: item.map(str::to_owned),
        member_index: None,
        linked_at: "2026-01-01T00:00:00.000Z".to_owned(),
    }
}

fn column(rows: &[Row], name: &str) -> Vec<Value> {
    rows.iter().map(|row| row[name].clone()).collect()
}

#[test]
fn upsert_keeps_created_at_and_coalesces_nullable_fields() {
    let database = open();
    let mut first = group("ws", "g", "for-each", "draft", "2026-01-01T00:00:00.000Z");
    first.insert("title".into(), text("Run"));
    first.insert("extra".into(), text("{\"itemCount\":2}"));
    task_group::upsert_group(&database, &first).unwrap();
    let mut second = group("ws", "g", "for-each", "running", "2026-01-02T00:00:00.000Z");
    second.insert("created_at".into(), text("2027-01-01T00:00:00.000Z"));
    task_group::upsert_group(&database, &second).unwrap();

    let found = task_group::get_group(&database, "ws", "g").unwrap().unwrap();
    assert_eq!(found.group["status"], text("running"));
    assert_eq!(found.group["title"], text("Run"));
    assert_eq!(found.group["extra"], text("{\"itemCount\":2}"));
    assert_eq!(found.group["created_at"], text("2026-01-01T00:00:00.000Z"));
    assert!(found.members.is_empty());
    assert!(task_group::get_group(&database, "other", "g").unwrap().is_none());
    assert!(task_group::find_group_anywhere(&database, "g", Some("for-each")).unwrap().is_some());
    assert!(task_group::find_group_anywhere(&database, "g", Some("ralph")).unwrap().is_none());
}

#[test]
fn lists_by_type_status_and_visibility() {
    let database = open();
    task_group::upsert_group(&database, &group("ws", "a", "ralph", "running", "2026-01-01"))
        .unwrap();
    task_group::upsert_group(&database, &group("ws", "b", "ralph", "completed", "2026-01-03"))
        .unwrap();
    let mut hidden = group("ws", "c", "dream", "running", "2026-01-02");
    hidden.insert("hidden".into(), Value::Integer(1));
    task_group::upsert_group(&database, &hidden).unwrap();
    task_group::link_child(&database, "ws", "a", &link("iteration", Some("t1"), None, None))
        .unwrap();

    let all = task_group::list_groups(&database, "ws", &GroupFilter::default()).unwrap();
    assert_eq!(column(&all.groups, "group_id"), [text("b"), text("a")]);
    assert_eq!(all.members.len(), 1);
    let with_hidden = GroupFilter { include_hidden: true, ..GroupFilter::default() };
    assert_eq!(task_group::list_groups(&database, "ws", &with_hidden).unwrap().groups.len(), 3);
    let running = GroupFilter {
        group_type: Some("ralph".into()),
        statuses: vec!["running".into(), "draft".into()],
        include_hidden: false,
    };
    let list = task_group::list_groups(&database, "ws", &running).unwrap();
    assert_eq!(column(&list.groups, "group_id"), [text("a")]);
    let none = task_group::list_groups(&database, "empty", &GroupFilter::default()).unwrap();
    assert!(none.groups.is_empty() && none.members.is_empty());
}

#[test]
fn link_child_matches_task_then_process_then_item_key() {
    let database = open();
    task_group::upsert_group(&database, &group("ws", "g", "map-reduce", "running", "2026"))
        .unwrap();
    let mut by_item = link("item", None, None, Some("k1"));
    by_item.member_index = Some(2);
    task_group::link_child(&database, "ws", "g", &by_item).unwrap();
    // Same role and item key with no ids yet: fills in the task id.
    task_group::link_child(&database, "ws", "g", &link("item", Some("t1"), None, Some("k1")))
        .unwrap();
    // Same task id: fills in the process id, keeps the member index.
    task_group::link_child(&database, "ws", "g", &link("item", Some("t1"), Some("p1"), None))
        .unwrap();
    // Same process id, another role.
    task_group::link_child(&database, "ws", "g", &link("reduce", None, Some("p1"), None)).unwrap();
    let rows = task_group::get_member_rows(&database, "ws", "g").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["role"], text("reduce"));
    assert_eq!(rows[0]["task_id"], text("t1"));
    assert_eq!(rows[0]["process_id"], text("p1"));
    assert_eq!(rows[0]["item_key"], text("k1"));
    assert_eq!(rows[0]["member_index"], Value::Integer(2));

    // The item key no longer matches a link with ids: a retry adds a link.
    task_group::link_child(&database, "ws", "g", &link("reduce", None, None, Some("k1"))).unwrap();
    assert_eq!(task_group::get_member_rows(&database, "ws", "g").unwrap().len(), 2);
}

#[test]
fn memberships_unlink_and_remove() {
    let database = open();
    task_group::upsert_group(&database, &group("ws", "f1", "chat-folder", "draft", "1")).unwrap();
    task_group::upsert_group(&database, &group("ws", "f2", "chat-folder", "draft", "1")).unwrap();
    task_group::upsert_group(&database, &group("ws", "run", "ralph", "running", "1")).unwrap();
    let mut early = link("member", None, Some("p1"), None);
    early.linked_at = "2026-01-01".into();
    let mut late = link("member", None, Some("p1"), None);
    late.linked_at = "2026-02-01".into();
    task_group::link_child(&database, "ws", "f1", &early).unwrap();
    task_group::link_child(&database, "ws", "f2", &late).unwrap();
    task_group::link_child(&database, "ws", "run", &link("iteration", None, Some("p2"), None))
        .unwrap();

    let found =
        task_group::find_membership(&database, "ws", "p1", Some("chat-folder")).unwrap().unwrap();
    assert_eq!(found["group_id"], text("f2"));
    assert!(task_group::find_membership(&database, "ws", "p2", Some("chat-folder"))
        .unwrap()
        .is_none());
    let pairs = task_group::list_memberships(&database, "ws", Some("chat-folder")).unwrap();
    assert_eq!(pairs, [("p1".to_owned(), "f1".to_owned()), ("p1".to_owned(), "f2".to_owned())]);
    assert_eq!(task_group::list_memberships(&database, "ws", None).unwrap().len(), 3);

    assert_eq!(task_group::unlink_child(&database, "ws", "f2", "p1").unwrap(), 1);
    assert_eq!(task_group::unlink_child(&database, "ws", "f2", "p1").unwrap(), 0);
    assert!(task_group::remove_group(&database, "ws", "f1").unwrap());
    assert!(!task_group::remove_group(&database, "ws", "f1").unwrap());
    assert!(task_group::get_member_rows(&database, "ws", "f1").unwrap().is_empty());
}
