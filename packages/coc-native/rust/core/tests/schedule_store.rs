//! Replays `fixtures/schedule_store/golden.json`, recorded from coc's
//! pre-port TypeScript: js-yaml's `dump`, ScheduleYamlPersistence's writes,
//! the `.github/schedules/` writer and the snapshot repository's schedule
//! files and `schedule_runs` rows.

#[path = "support/chat_database.rs"]
mod chat_database;

use std::path::Path;

use coc_native_core::js_yaml;
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    let text = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/schedule_store/golden.json"),
    )
    .unwrap();
    Json::parse(&text).unwrap()
}

fn items<'a>(json: &'a Json, key: &str) -> &'a [Json] {
    json.get(key).and_then(Json::as_array).unwrap()
}

fn num(json: &Json, key: &str) -> f64 {
    match json.get(key) {
        Some(Json::Num(n)) => *n,
        _ => panic!("missing number {key}"),
    }
}

#[test]
fn dump_matches_js_yaml() {
    let golden = golden();
    let mut failures = Vec::new();
    for case in items(&golden, "dump") {
        let value = case.get("value").unwrap();
        let width = num(case, "lineWidth") as i64;
        let expected = case.get("output").and_then(Json::as_str).unwrap();
        let actual = js_yaml::dump(value, width);
        if actual != expected {
            failures.push(format!(
                "{} @{width}\n  expected {expected:?}\n  actual   {actual:?}",
                value.stringify()
            ));
        }
    }
    assert!(failures.is_empty(), "{} mismatches:\n{}", failures.len(), failures.join("\n"));
}

// ---------------------------------------------------------------------------
// File trees
// ---------------------------------------------------------------------------

use std::collections::HashSet;
use std::path::PathBuf;

use coc_native_core::schedules::yaml_store;
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::store::schedule_run;

fn temp_root() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let root = PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
    (dir, root)
}

fn rel(root: &Path, text: &str) -> String {
    text.replace(&*root.to_string_lossy(), "<root>").replace('\\', "/")
}

fn setup(root: &Path, files: Option<&Json>) {
    let Some(Json::Obj(files)) = files else { return };
    for (path, content) in files {
        let full = root.join(path);
        match content {
            Json::Null => std::fs::create_dir_all(&full).unwrap(),
            Json::Str(text) => {
                std::fs::create_dir_all(full.parent().unwrap()).unwrap();
                std::fs::write(&full, text).unwrap();
            }
            _ => panic!("bad setup"),
        }
    }
}

fn tree(root: &Path) -> Json {
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<Json>) {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        for name in names {
            let full = dir.join(&name);
            let path = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            if full.is_dir() {
                out.push(Json::Obj(vec![
                    ("path".into(), Json::Str(path.clone())),
                    ("dir".into(), Json::Bool(true)),
                ]));
                walk(&full, &path, out);
            } else {
                let content = std::fs::read_to_string(&full).unwrap();
                out.push(Json::Obj(vec![
                    ("path".into(), Json::Str(path)),
                    ("content".into(), Json::Str(content)),
                ]));
            }
        }
    }
    let mut out = Vec::new();
    walk(root, "", &mut out);
    Json::Arr(out)
}

/// Node and Rust both report the OS error; golden texts are Linux's.
fn check_error(name: &str, expected: Option<&str>, actual: Option<String>) {
    match (expected, actual) {
        (None, None) => {}
        (Some(expected), Some(actual)) => {
            if cfg!(target_os = "linux") {
                assert_eq!(actual, expected, "{name}");
            }
        }
        (expected, actual) => panic!("{name}: expected {expected:?}, got {actual:?}"),
    }
}

fn s<'a>(json: &'a Json, key: &str) -> &'a str {
    json.get(key).and_then(Json::as_str).unwrap()
}

#[test]
fn persistence_writes_match_typescript() {
    let golden = golden();
    for scenario in items(&golden, "persistence") {
        let name = s(scenario, "name");
        let ops = items(scenario, "ops");
        // The legacy JSON migration stays in coc (JSON.parse error texts);
        // coc's schedule-store parity test replays it.
        if ops.iter().any(|op| op.as_array().unwrap()[0].as_str() == Some("migrateAllFromJson")) {
            continue;
        }
        let (_guard, root) = temp_root();
        setup(&root, scenario.get("setup"));
        for (op, expected) in ops.iter().zip(items(scenario, "results")) {
            let args = op.as_array().unwrap();
            let dir = root.join("repos").join(args[1].as_str().unwrap()).join("schedules");
            let result = match args[0].as_str().unwrap() {
                "saveSchedule" => yaml_store::save_schedule(&dir, &args[2]),
                "saveRepo" => yaml_store::save_repo(&dir, args[2].as_array().unwrap()),
                "deleteSchedule" => yaml_store::delete_schedule(&dir, args[2].as_str().unwrap()),
                "deleteRepo" => yaml_store::delete_repo_files(&dir),
                other => panic!("unknown op {other}"),
            };
            check_error(
                name,
                expected.get("error").and_then(Json::as_str),
                result.err().map(|e| rel(&root, &e)),
            );
        }
        assert_eq!(tree(&root), *scenario.get("tree").unwrap(), "{name}");
    }
}

#[test]
fn repo_schedule_writer_matches_typescript() {
    let golden = golden();
    for case in items(&golden, "repoYaml") {
        let (_guard, root) = temp_root();
        let dir = root.join(".github").join("schedules");
        let result = yaml_store::write_repo_schedule(
            &dir,
            "stem",
            case.get("entry").unwrap(),
            s(case, "repoId"),
        );
        let expected = case.get("error").and_then(Json::as_str);
        assert_eq!(result.err().as_deref(), expected);
        assert_eq!(tree(&root), *case.get("tree").unwrap());
    }
}

// ---------------------------------------------------------------------------
// Snapshot repository
// ---------------------------------------------------------------------------

const SCHEDULE_RUNS_SQL: &str = "CREATE TABLE IF NOT EXISTS schedule_runs (
    id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, repo_id TEXT NOT NULL, started_at TEXT NOT NULL,
    completed_at TEXT, status TEXT NOT NULL, trigger TEXT NOT NULL DEFAULT 'cron', summary TEXT,
    error TEXT, duration_ms INTEGER, process_id TEXT, task_id TEXT)";

fn to_value(json: Option<&Json>) -> Value {
    match json {
        Some(Json::Str(text)) => Value::Text(text.clone()),
        Some(Json::Num(n)) if n.fract() == 0.0 => Value::Integer(*n as i64),
        Some(Json::Num(n)) => Value::Real(*n),
        _ => Value::Null,
    }
}

fn insert_row(db: &Database, row: &Json) {
    let get = |key: &str| row.get(key);
    let or = |key: &str, default: &str| {
        to_value(Some(get(key).unwrap_or(&Json::Str(default.to_owned()))))
    };
    db.prepare(
        "INSERT INTO schedule_runs (id, schedule_id, repo_id, started_at, completed_at, status, trigger, summary, error, duration_ms, process_id, task_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(&Parameters::Positional(vec![
        to_value(get("id")),
        to_value(get("scheduleId")),
        to_value(get("repoId")),
        to_value(get("startedAt")),
        to_value(get("completedAt")),
        to_value(get("status")),
        or("trigger", "cron"),
        to_value(get("summary")),
        to_value(get("error")),
        to_value(get("durationMs")),
        to_value(get("processId")),
        to_value(get("taskId")),
    ]))
    .unwrap();
}

#[test]
fn cancelled_runs_are_trimmed_like_other_finished_runs() {
    let db = Database::open(":memory:", false).unwrap();
    db.exec(SCHEDULE_RUNS_SQL).unwrap();
    for (id, status, time) in [
        ("old-cancelled", "cancelled", "2026-01-01"),
        ("new-cancelled", "cancelled", "2026-01-02"),
        ("running", "running", "2026-01-03"),
    ] {
        let row = Json::parse(&format!(
            r#"{{"id":"{id}","scheduleId":"s","repoId":"r","startedAt":"{time}","status":"{status}"}}"#
        ))
        .unwrap();
        insert_row(&db, &row);
    }
    schedule_run::trim_runs(&db, "r", 2).unwrap();
    let runs = schedule_run::load_runs(&db, "r", "s").unwrap();
    assert_eq!(
        runs.iter().map(|run| run.id.as_str()).collect::<Vec<_>>(),
        ["running", "new-cancelled"]
    );
}

fn value_json(value: &Value) -> Json {
    match value {
        Value::Null => Json::Null,
        Value::Integer(n) => Json::Num(*n as f64),
        Value::Real(n) => Json::Num(*n),
        Value::Text(text) => Json::Str(text.clone()),
        other => panic!("unexpected {other:?}"),
    }
}

fn sorted_object(json: &Json) -> Vec<(String, Json)> {
    let Json::Obj(entries) = json else { panic!("not an object") };
    let mut entries = entries.clone();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    entries
}

/// Expected JSON with its numbers as the database gives them back.
fn read_back(json: &Json) -> Json {
    match json {
        Json::Num(number) => Json::Num(chat_database::read_back(*number)),
        Json::Arr(items) => Json::Arr(items.iter().map(read_back).collect()),
        Json::Obj(entries) => {
            Json::Obj(entries.iter().map(|(key, value)| (key.clone(), read_back(value))).collect())
        }
        other => other.clone(),
    }
}

/// Test-only stand-in for coc's js-yaml read of existing schedule ids: the
/// fixtures' files hold `id:` on its own line or are unparseable.
fn existing_ids(dir: &Path) -> HashSet<String> {
    let mut ids = HashSet::new();
    let Ok(entries) = std::fs::read_dir(dir) else { return ids };
    for entry in entries {
        let path = entry.unwrap().path();
        if !path.to_string_lossy().ends_with(".yaml") || path.is_dir() {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        for line in text.lines() {
            if let Some(id) = line.strip_prefix("id: ") {
                if !id.starts_with('[') {
                    ids.insert(id.to_owned());
                }
            }
        }
    }
    ids
}

#[test]
fn snapshot_repository_matches_typescript() {
    let golden = golden();
    for scenario in items(&golden, "snapshot") {
        let name = s(scenario, "name");
        let (_guard, root) = temp_root();
        let db = chat_database::open();
        db.exec(SCHEDULE_RUNS_SQL).unwrap();
        for row in scenario.get("rows").and_then(Json::as_array).unwrap_or(&[]) {
            insert_row(&db, row);
        }
        setup(&root, scenario.get("setup"));
        let mode = scenario.get("mode").and_then(Json::as_str);
        let mut errors = Vec::new();
        let mut written = 0.0;
        for snap in items(scenario, "snapshots") {
            let repo_id = s(snap, "repoId");
            if repo_id.is_empty() {
                continue;
            }
            let dir = root.join("repos").join(repo_id).join("schedules");
            let mut existing = existing_ids(&dir);
            let merge = mode == Some("writeMerge");
            let result = yaml_store::write_snapshot_schedules(
                &dir,
                items(snap, "schedules"),
                if merge { Some(&mut existing) } else { None },
            )
            .and_then(|()| {
                schedule_run::import_snapshot_runs(&db, repo_id, items(snap, "scheduleRuns"))
                    .map_err(|e| e.to_string())
            });
            match result {
                Ok(()) => written += 1.0,
                Err(e) => errors.push(Json::Str(format!(
                    "Failed to {} schedule files for {repo_id}: {}",
                    if merge { "merge" } else { "write" },
                    rel(&root, &e)
                ))),
            }
        }
        if mode.is_some() {
            assert_eq!(written, num(scenario, "written"), "{name}");
        }
        if cfg!(target_os = "linux") {
            assert_eq!(Json::Arr(errors), *scenario.get("errors").unwrap(), "{name}");
        } else {
            assert_eq!(errors.len(), items(scenario, "errors").len(), "{name}");
        }
        assert_eq!(tree(&root), *scenario.get("tree").unwrap(), "{name}");

        let rows =
            db.prepare("SELECT * FROM schedule_runs ORDER BY id").all(&Parameters::None).unwrap();
        let rows: Vec<Vec<(String, Json)>> = rows
            .iter()
            .map(|row| row.iter().map(|(k, v)| (k.clone(), value_json(v))).collect())
            .collect();
        let expected: Vec<Vec<(String, Json)>> =
            items(scenario, "dbRows").iter().map(|row| sorted_object(&read_back(row))).collect();
        assert_eq!(rows, expected, "{name}");

        let groups = schedule_run::snapshot_runs_by_repo(&db).unwrap();
        let mut groups: Vec<Json> = groups
            .into_iter()
            .map(|(repo, runs)| {
                Json::Obj(vec![
                    ("repoId".into(), Json::Str(repo)),
                    ("scheduleRuns".into(), Json::Arr(runs)),
                ])
            })
            .collect();
        groups.sort_by(|a, b| s(a, "repoId").cmp(s(b, "repoId")));
        let expected: Vec<Json> = items(scenario, "collectedRuns")
            .iter()
            .filter(|group| !items(group, "scheduleRuns").is_empty())
            .map(read_back)
            .collect();
        assert_eq!(groups, expected, "{name}");
        assert_eq!(schedule_run::count_runs(&db).unwrap(), num(scenario, "count"), "{name}");
        schedule_run::delete_all_runs(&db).unwrap();
        assert_eq!(schedule_run::count_runs(&db).unwrap(), 0.0);
    }
    let db = chat_database::open();
    assert!(schedule_run::count_runs(&db).is_err());
    assert!(schedule_run::snapshot_runs_by_repo(&db).is_err());
}
