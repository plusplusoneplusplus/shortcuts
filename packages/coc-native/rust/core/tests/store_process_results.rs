//! `result` and `structured_result` live in `process_results`, not in the
//! `processes` row, so list reads never walk a large result's overflow pages.

use coc_native_core::sqlite::process_reads::{self, ProcessFilter};
use coc_native_core::sqlite::{Database, Parameters, Row, Value};
use coc_native_core::store::{domain, process, schema};
use serde_json::json;
use tempfile::tempdir;

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn process_row(id: &str, result: Option<&str>) -> Row {
    let mut row = Row::new();
    for (column, value) in [
        ("id", id),
        ("workspace_id", "ws"),
        ("status", "completed"),
        ("start_time", "2026-01-01T00:00:00.000Z"),
        ("last_event_at", "2026-01-01T00:00:00.000Z"),
        ("type", "chat"),
    ] {
        row.insert(column.into(), text(value));
    }
    if let Some(result) = result {
        row.insert("result".into(), text(result));
    }
    row
}

fn scalar(database: &Database, sql: &str) -> Value {
    let row = database.prepare(sql).get(&Parameters::None).unwrap().unwrap();
    row.into_values().next().unwrap()
}

fn open() -> Database {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    database
}

#[test]
fn insert_and_read_keep_the_result_out_of_the_processes_row() {
    let database = open();
    process::insert_process(&database, &process_row("p1", Some("the answer")), &[]).unwrap();
    process::insert_process(&database, &process_row("p2", None), &[]).unwrap();
    assert_eq!(
        scalar(&database, "SELECT COUNT(*) FROM processes WHERE result IS NOT NULL"),
        Value::Integer(0)
    );
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM process_results"), Value::Integer(1));

    let row = process::get_process_row(&database, "p1").unwrap().unwrap();
    assert_eq!(row["result"], text("the answer"));
    assert_eq!(row["status"], text("completed"));
    let none = process::get_process_row(&database, "p2").unwrap().unwrap();
    assert_eq!(none["result"], Value::Null);

    let filter = ProcessFilter { workspace_id: Some("ws".into()), ..ProcessFilter::default() };
    let all = process_reads::get_all_processes(&database, &filter).unwrap();
    let p1 = all.iter().find(|p| p.process["id"] == text("p1")).unwrap();
    assert_eq!(p1.process["result"], text("the answer"));
    let json = process_reads::get_all_processes_json(&database, &filter).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    let first = parsed.as_array().unwrap().iter().find(|p| p["process"]["id"] == "p1").unwrap();
    assert_eq!(first["process"]["result"], "the answer");
    let paged = ProcessFilter { limit: Some(1), ..filter };
    assert_eq!(process_reads::get_all_processes(&database, &paged).unwrap().len(), 1);
}

#[test]
fn update_writes_results_and_delete_removes_them() {
    let database = open();
    process::insert_process(&database, &process_row("p1", None), &[]).unwrap();
    let changes = process::update_process(
        &database,
        "p1",
        &[("result".into(), text("v1")), ("status".into(), text("running"))],
        None,
    )
    .unwrap();
    assert_eq!(changes, 1);
    let changes =
        process::update_process(&database, "p1", &[("structured_result".into(), text("{}"))], None)
            .unwrap();
    assert_eq!(changes, 1);
    let row = process::get_process_row(&database, "p1").unwrap().unwrap();
    assert_eq!(
        (row["result"].clone(), row["structured_result"].clone(), row["status"].clone()),
        (text("v1"), text("{}"), text("running"))
    );
    assert_eq!(
        process::update_process(&database, "missing", &[("result".into(), text("x"))], None)
            .unwrap(),
        0
    );
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM process_results"), Value::Integer(1));
    process::delete_process(&database, "p1").unwrap();
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM process_results"), Value::Integer(0));
}

#[test]
fn upgrading_from_v42_moves_stored_results_once() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("p.db");
    {
        let database = Database::open(&path, false).unwrap();
        schema::initialize(&database).unwrap();
        process::insert_process(&database, &process_row("p1", None), &[]).unwrap();
        // What a v42 build left behind: the result in the row.
        database.exec("UPDATE processes SET result = 'old', structured_result = '{\"a\":1}' WHERE id = 'p1'; PRAGMA user_version = 42;").unwrap();
    }
    let database = Database::open(&path, false).unwrap();
    schema::initialize(&database).unwrap();
    assert_eq!(schema::schema_version(&database).unwrap(), schema::SCHEMA_VERSION);
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM processes WHERE result IS NOT NULL OR structured_result IS NOT NULL"), Value::Integer(0));
    let row = process::get_process_row(&database, "p1").unwrap().unwrap();
    assert_eq!(
        (row["result"].clone(), row["structured_result"].clone()),
        (text("old"), text("{\"a\":1}"))
    );
    schema::initialize(&database).unwrap();
    assert_eq!(scalar(&database, "SELECT COUNT(*) FROM process_results"), Value::Integer(1));
}

#[test]
fn summaries_and_list_reads_do_not_read_results() {
    let database = open();
    // A result too large to read back quickly if a summary touched it.
    let big = "r".repeat(4 << 20);
    for index in 0..20 {
        process::insert_process(&database, &process_row(&format!("p{index}"), Some(&big)), &[])
            .unwrap();
    }

    #[test]
    fn attachment_bytes_survive_cleanup_forks_and_are_removed_with_turns() {
        let database = open();
        let directory = tempdir().unwrap();
        let text_path = directory.path().join("note.txt");
        let binary_path = directory.path().join("data.bin");
        std::fs::write(&text_path, [0xff, 0x00, b'a']).unwrap();
        std::fs::write(&binary_path, [0x00, 0xff]).unwrap();
        let context = "\n\n<attached_file name=\"note.txt\" type=\"text/plain\" size=\"3\">\n\u{fffd}\0a\n</attached_file>\n\n<attached_file name=\"data.bin\" path=\"/tmp/data.bin\" type=\"application/octet-stream\" size=\"2\">\nBinary\n</attached_file>";
        let turn = json!({
            "turnIndex": 0, "role": "user", "content": format!("Look{context}"),
            "timestamp": "2026-01-01T00:00:00.000Z",
            "attachmentContext": context,
            "attachmentPaths": [text_path.to_str().unwrap(), binary_path.to_str().unwrap()],
        });
        process::insert_process(&database, &process_row("p1", None), &[]).unwrap();
        process::insert_turns(
            &database,
            &[domain::turn_insert_row(&turn.to_string(), "p1").unwrap()],
        )
        .unwrap();
        std::fs::remove_file(&text_path).unwrap();
        std::fs::remove_file(&binary_path).unwrap();
        let read = |id: &str| {
            database.prepare(
            "SELECT data FROM conversation_file_data WHERE process_id = ? ORDER BY file_index",
        ).all(&Parameters::Positional(vec![text(id)])).unwrap()
            .into_iter().map(|row| row["data"].clone()).collect::<Vec<_>>()
        };
        assert_eq!(
            read("p1"),
            vec![Value::Blob(vec![0xff, 0x00, b'a']), Value::Blob(vec![0, 0xff])]
        );

        process::insert_process(&database, &process_row("p2", None), &[]).unwrap();
        process::copy_turns(&database, "p2", "p1", None).unwrap();
        process::delete_process(&database, "p1").unwrap();
        assert_eq!(
            read("p2"),
            vec![Value::Blob(vec![0xff, 0x00, b'a']), Value::Blob(vec![0, 0xff])]
        );

        let data_dir = tempdir().unwrap();
        let dir = data_dir.path().to_str().unwrap();
        let exported = coc_native_core::storage_snapshot::export::export_json(
            &database,
            dir,
            None,
            "2026-01-01T00:00:00.000Z",
        )
        .unwrap();
        let snapshot = coc_native_core::storage_snapshot::json::JsJson::parse(&exported).unwrap();
        let restored = open();
        let mut result = coc_native_core::storage_snapshot::import::Imported::default();
        coc_native_core::storage_snapshot::import::restore(
            &restored,
            dir,
            &snapshot,
            coc_native_core::storage_snapshot::import::Mode::Replace,
            "2026-01-01T00:00:00.000Z",
            &mut result,
        )
        .unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(
            scalar(&restored, "SELECT COUNT(*) FROM conversation_file_data"),
            Value::Integer(2)
        );
        let saved = restored.prepare("SELECT data FROM conversation_file_data WHERE process_id = 'p2' ORDER BY file_index")
            .all(&Parameters::None).unwrap();
        assert_eq!(saved[0]["data"], Value::Blob(vec![0xff, 0x00, b'a']));
        assert_eq!(saved[1]["data"], Value::Blob(vec![0, 0xff]));

        process::delete_process(&database, "p2").unwrap();
        assert_eq!(
            scalar(&database, "SELECT COUNT(*) FROM conversation_file_data"),
            Value::Integer(0)
        );
    }

    #[test]
    fn missing_attachment_rolls_back_the_turn() {
        let database = open();
        process::insert_process(&database, &process_row("p1", None), &[]).unwrap();
        let context = "\n\n<attached_file name=\"missing.txt\" type=\"text/plain\" size=\"1\">\nx\n</attached_file>";
        let directory = tempdir().unwrap();
        let turn = json!({
            "turnIndex": 0, "role": "user", "content": format!("Hi{context}"),
            "timestamp": "2026-01-01T00:00:00.000Z",
            "attachmentContext": context,
            "attachmentPaths": [directory.path().join("missing.txt")],
        });
        let row = domain::turn_insert_row(&turn.to_string(), "p1").unwrap();
        assert!(process::insert_turns(&database, &[row]).is_err());
        assert_eq!(scalar(&database, "SELECT COUNT(*) FROM conversation_turns"), Value::Integer(0));
    }
    let filter = ProcessFilter { workspace_id: Some("ws".into()), ..ProcessFilter::default() };
    let page = process_reads::get_process_summaries(&database, &filter).unwrap();
    assert_eq!(page.rows.len(), 20);
    assert!(page.rows.iter().all(|row| !row.contains_key("result")));
    // Every later column of the processes row stays a short read.
    let bytes = scalar(&database, "SELECT SUM(pgsize) FROM dbstat WHERE name = 'processes'");
    if let Value::Integer(bytes) = bytes {
        assert!(bytes < 1 << 20, "processes table holds {bytes} bytes");
    }
}
