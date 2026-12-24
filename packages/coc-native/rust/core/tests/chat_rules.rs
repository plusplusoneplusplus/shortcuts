//! Replays what the TypeScript chat guards and changes answered before they
//! moved here (`fixtures/chat_rules/golden.json`).

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::processes::chat_rules;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Parameters, Value};
use coc_native_core::store::{queue, schema};

fn golden() -> Js {
    Js::parse(include_str!("fixtures/chat_rules/golden.json")).expect("golden")
}

fn list(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => panic!("a list, got {value:?}"),
    }
}

#[test]
fn answers_match_the_typescript() {
    let cases = list(golden().prop("cases"));
    assert!(cases.len() > 3000);
    for case in cases {
        let op = case.prop("op");
        let answer = chat_rules::run(&op).expect("a known rule");
        let expected = case.prop("value").to_json();
        assert_eq!(answer.to_json(), expected, "{}", op.to_json());
    }
    assert!(chat_rules::run(&Js::obj(vec![("op", Js::str("nope"))])).is_err());
}

#[test]
fn a_deleted_chat_takes_its_finished_tasks_along() {
    let optional = |value: Js| match value {
        Js::Str(text) => Value::Text(text),
        _ => Value::Null,
    };
    for run in list(golden().prop("deletes")) {
        let database = chat_database::open();
        schema::initialize(&database).expect("schema");
        for row in list(run.prop("rows")) {
            let values = vec![
                optional(row.prop("id")),
                optional(row.prop("status")),
                optional(row.prop("processId")),
                Value::Text(row.prop("payload").to_json()),
            ];
            database
                .prepare("INSERT INTO queue_tasks (id, status, process_id, payload, repo_id, type, priority, created_at) VALUES (?, ?, ?, ?, 'r', 'chat', 'normal', 1)")
                .run(&Parameters::Positional(values))
                .expect("row");
        }
        let chat = run.prop("processId").js_string();
        let left = list(run.prop("left"));
        let removed = queue::remove_finished_tasks_of(&database, &chat).expect("removed");
        assert_eq!(removed as usize, list(run.prop("rows")).len() - left.len(), "{chat}");
        let rows = queue::get_queue_task_rows(&database, None, &[], false).expect("rows");
        assert_eq!(rows.len(), left.len(), "{chat}");
    }
}
