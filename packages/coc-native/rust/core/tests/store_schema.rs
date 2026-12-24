//! `store::schema` must build the database the TypeScript initializer it
//! replaced built. `test/fixtures/store/schema-golden.json` holds that
//! initializer's result for each scenario (fresh, idempotent, upgrades from
//! the supported floor, the WhatsApp mirror archive and its rollback, refused
//! old databases): the full `sqlite_master`, `user_version`, the migrated
//! tables' rows, and each initialization's error. The same file drives
//! `test/process-store-schema-parity.test.ts` through the addon.

use std::path::Path;

use coc_native_core::sqlite::{Database, Error, Parameters, Value};
use coc_native_core::store::schema::{self, MIN_SUPPORTED_SCHEMA_VERSION, SCHEMA_VERSION};
use serde_json::{json, Map, Value as Json};
use tempfile::tempdir;

const ROW_TABLES: [&str; 9] = [
    "sentinel_mirror_requests",
    "sentinel_mirror_deliveries",
    "sentinel_mirror_receipts",
    "sentinel_mirror_imports",
    "sentinel_mirror_migrations",
    "sentinel_mirror_requests_baileys_archive",
    "sentinel_mirror_deliveries_baileys_archive",
    "sentinel_mirror_receipts_baileys_archive",
    "wikis",
];

fn golden() -> Json {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/fixtures/store/schema-golden.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn json_value(value: Value) -> Json {
    match value {
        Value::Null => Json::Null,
        Value::Integer(value) => json!(value),
        Value::Real(value) => json!(value),
        Value::Text(value) => json!(value),
        Value::Blob(value) => json!(value),
    }
}

fn query(database: &Database, sql: &str, parameters: Parameters) -> Vec<Json> {
    database
        .prepare(sql)
        .all(&parameters)
        .unwrap()
        .into_iter()
        .map(|row| {
            Json::Object(row.into_iter().map(|(k, v)| (k, json_value(v))).collect::<Map<_, _>>())
        })
        .collect()
}

fn dump(database: &Database) -> Json {
    let master = query(
        database,
        "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name",
        Parameters::None,
    );
    let mut rows = Map::new();
    for table in ROW_TABLES {
        let exists = !query(
            database,
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            Parameters::Positional(vec![Value::Text(table.into())]),
        )
        .is_empty();
        if exists {
            let sql = format!("SELECT * FROM {table} ORDER BY rowid");
            rows.insert(table.to_owned(), Json::Array(query(database, &sql, Parameters::None)));
        }
    }
    json!({
        "userVersion": schema::schema_version(database).unwrap(),
        "master": master,
        "rows": rows,
    })
}

fn error_json(error: Error) -> Json {
    match error {
        Error::SchemaTooOld(version) => json!({ "tooOld": version }),
        other => json!({ "message": other.to_string() }),
    }
}

#[test]
fn matches_the_typescript_initializer_in_every_scenario() {
    let golden = golden();
    let scenarios = golden["scenarios"].as_array().unwrap();
    assert!(scenarios.len() >= 9);
    let directory = tempdir().unwrap();
    for (index, scenario) in scenarios.iter().enumerate() {
        let name = scenario["name"].as_str().unwrap();
        let database = Database::open(directory.path().join(format!("{index}.db")), false).unwrap();
        let mut errors = Vec::new();
        for step in scenario["steps"].as_array().unwrap() {
            match step.get("sql").and_then(Json::as_str) {
                Some(sql) => database.exec(sql).unwrap(),
                None => errors
                    .push(schema::initialize(&database).map_or_else(error_json, |()| Json::Null)),
            }
        }
        assert_eq!(Json::Array(errors), scenario["initErrors"], "{name}: initialization errors");
        let actual = dump(&database);
        let expected = &scenario["expected"];
        assert_eq!(actual["userVersion"], expected["userVersion"], "{name}: user_version");
        let (actual_master, expected_master) =
            (actual["master"].as_array().unwrap(), expected["master"].as_array().unwrap());
        for (actual, expected) in actual_master.iter().zip(expected_master) {
            assert_eq!(actual, expected, "{name}: sqlite_master entry");
        }
        assert_eq!(actual_master.len(), expected_master.len(), "{name}: sqlite_master size");
        assert_eq!(actual["rows"], expected["rows"], "{name}: migrated rows");
    }
}

#[test]
fn stamps_the_current_version_and_enables_foreign_keys() {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    assert_eq!(schema::schema_version(&database).unwrap(), SCHEMA_VERSION);
    let foreign_keys = database.pragma("foreign_keys").unwrap();
    assert_eq!(foreign_keys[0]["foreign_keys"], Value::Integer(1));
}

#[test]
fn upgrades_v48_with_attachment_provenance_and_file_storage() {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    database
        .exec(
            "DROP TRIGGER history_turn_update;
         ALTER TABLE conversation_turns DROP COLUMN attachment_context;
         DROP TABLE conversation_file_data;
         PRAGMA user_version = 48;",
        )
        .unwrap();
    schema::initialize(&database).unwrap();
    assert_eq!(schema::schema_version(&database).unwrap(), SCHEMA_VERSION);
    assert!(schema::table_columns(&database, "conversation_turns")
        .unwrap()
        .contains(&"attachment_context".to_owned()));
    assert!(!query(
        &database,
        "SELECT name FROM sqlite_master WHERE name = 'conversation_file_data'",
        Parameters::None
    )
    .is_empty());
}

#[test]
fn refuses_old_databases_before_writing_anything() {
    let database = Database::open(":memory:", false).unwrap();
    database.exec("CREATE TABLE processes (id TEXT PRIMARY KEY)").unwrap();
    database.pragma(&format!("user_version = {}", MIN_SUPPORTED_SCHEMA_VERSION - 1)).unwrap();
    let error = schema::initialize(&database).unwrap_err();
    assert!(
        matches!(error, Error::SchemaTooOld(version) if version == MIN_SUPPORTED_SCHEMA_VERSION - 1)
    );
    let tables = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all(&Parameters::None)
        .unwrap();
    assert_eq!(tables.len(), 1);
}

#[test]
fn history_trigger_skips_columns_an_old_table_lacks() {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    let trigger = database
        .prepare("SELECT sql FROM sqlite_master WHERE name = 'history_turn_update'")
        .get(&Parameters::None)
        .unwrap()
        .unwrap();
    let Value::Text(sql) = &trigger["sql"] else { panic!("trigger sql") };
    assert!(
        sql.contains("COALESCE(OLD.streaming, 0) = 0 AND (OLD.turn_index IS NOT NEW.turn_index OR")
    );
    assert!(sql
        .contains(" OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.archived IS NOT NEW.archived"));
}
