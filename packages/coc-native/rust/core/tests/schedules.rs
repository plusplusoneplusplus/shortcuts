//! Replays `fixtures/schedules/golden.json`, recorded from coc's pre-port
//! TypeScript: the cron, wakeup and schedule-run stores, repo schedule
//! overrides, the `on:` block parser and the repo schedule loader.

#[path = "support/chat_database.rs"]
mod chat_database;

use std::path::Path;

use coc_native_core::schedules::repo_file::{repo_schedule_from_file, RepoScheduleFile};
use coc_native_core::schedules::repo_on::{parse_on_block, repo_on_block_error, to_on_block};
use coc_native_core::schedules::{cron_policy, repo_overrides};
use coc_native_core::sqlite::Error;
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use coc_native_core::store::schedule_run::{self, ScheduleRunRow, MAX_RUNS_DEFAULT};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Map, Value};

fn golden() -> Value {
    let text = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/schedules/golden.json"),
    )
    .unwrap();
    serde_json::from_str(&text).unwrap()
}

/// The golden read with `JSON.parse` key order, for key-order checks.
fn golden_ordered() -> Json {
    let text = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/schedules/golden.json"),
    )
    .unwrap();
    Json::parse(&text).unwrap()
}

fn items<'a>(json: &'a Json, key: &str) -> &'a [Json] {
    json.get(key).and_then(Json::as_array).unwrap()
}

fn to_json(value: &Value) -> Json {
    Json::parse(&value.to_string()).unwrap()
}

fn from_json(value: &Json) -> Value {
    serde_json::from_str(&value.stringify()).unwrap()
}

fn s(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_default().to_owned()
}

fn opt(value: &Value, key: &str) -> Option<String> {
    value[key].as_str().map(str::to_owned)
}

fn num(value: &Value, key: &str) -> f64 {
    value[key].as_f64().unwrap_or(0.0)
}

fn cron_from(value: &Value) -> CronRecord {
    CronRecord {
        id: s(value, "id"),
        process_id: s(value, "processId"),
        description: s(value, "description"),
        interval_ms: num(value, "intervalMs"),
        status: s(value, "status"),
        created_at: s(value, "createdAt"),
        last_tick_at: opt(value, "lastTickAt"),
        next_tick_at: opt(value, "nextTickAt"),
        tick_count: num(value, "tickCount"),
        consecutive_failures: num(value, "consecutiveFailures"),
        expires_at: s(value, "expiresAt"),
        paused_reason: opt(value, "pausedReason"),
        prompt: s(value, "prompt"),
        model: opt(value, "model"),
        workspace_id: opt(value, "workspaceId"),
    }
}

fn cron_to(cron: &CronRecord) -> Value {
    let mut value = json!({
        "id": cron.id, "processId": cron.process_id, "description": cron.description,
        "intervalMs": cron.interval_ms, "status": cron.status, "createdAt": cron.created_at,
        "lastTickAt": cron.last_tick_at, "nextTickAt": cron.next_tick_at, "tickCount": cron.tick_count,
        "consecutiveFailures": cron.consecutive_failures, "expiresAt": cron.expires_at,
        "pausedReason": cron.paused_reason, "prompt": cron.prompt, "model": cron.model,
    });
    if let Some(workspace) = &cron.workspace_id {
        value["workspaceId"] = json!(workspace);
    }
    value
}

fn wakeup_from(value: &Value) -> WakeupRecord {
    WakeupRecord {
        id: s(value, "id"),
        process_id: s(value, "processId"),
        prompt: s(value, "prompt"),
        model: opt(value, "model"),
        status: s(value, "status"),
        created_at: s(value, "createdAt"),
        fires_at: s(value, "firesAt"),
        fired_at: opt(value, "firedAt"),
        failure_reason: opt(value, "failureReason"),
        workspace_id: opt(value, "workspaceId"),
    }
}

fn wakeup_to(wakeup: &WakeupRecord) -> Value {
    let mut value = json!({
        "id": wakeup.id, "processId": wakeup.process_id, "prompt": wakeup.prompt, "model": wakeup.model,
        "status": wakeup.status, "createdAt": wakeup.created_at, "firesAt": wakeup.fires_at,
        "firedAt": wakeup.fired_at, "failureReason": wakeup.failure_reason,
    });
    if let Some(workspace) = &wakeup.workspace_id {
        value["workspaceId"] = json!(workspace);
    }
    value
}

fn run_from(value: &Value) -> ScheduleRunRow {
    ScheduleRunRow {
        id: s(value, "id"),
        schedule_id: s(value, "scheduleId"),
        repo_id: s(value, "repoId"),
        started_at: s(value, "startedAt"),
        completed_at: opt(value, "completedAt"),
        status: s(value, "status"),
        trigger: s(value, "trigger"),
        summary: opt(value, "summary"),
        error: opt(value, "error"),
        duration_ms: value["durationMs"].as_f64(),
        process_id: opt(value, "processId"),
        task_id: opt(value, "taskId"),
    }
}

fn run_to(run: &ScheduleRunRow) -> Value {
    let mut value = Map::new();
    for (key, field) in [
        ("id", Some(&run.id)),
        ("scheduleId", Some(&run.schedule_id)),
        ("repoId", Some(&run.repo_id)),
        ("startedAt", Some(&run.started_at)),
        ("status", Some(&run.status)),
        ("trigger", Some(&run.trigger)),
        ("summary", run.summary.as_ref()),
        ("completedAt", run.completed_at.as_ref()),
        ("error", run.error.as_ref()),
        ("processId", run.process_id.as_ref()),
        ("taskId", run.task_id.as_ref()),
    ] {
        if let Some(field) = field {
            value.insert(key.to_owned(), json!(field));
        }
    }
    if let Some(duration) = run.duration_ms {
        value.insert("durationMs".to_owned(), json!(duration));
    }
    Value::Object(value)
}

fn message(error: Error) -> String {
    match error.extended_code() {
        Some(code) => format!("[sqlite:{code}] {error}"),
        // Postgres names the same mistake in its own words.
        None if error.to_string().contains("duplicate key value") => {
            let table = if error.to_string().contains("crons") { "crons" } else { "wakeups" };
            format!("[sqlite:1555] UNIQUE constraint failed: {table}.id")
        }
        None => error.to_string(),
    }
}

fn outcome(result: Result<Value, Error>) -> Value {
    match result {
        Ok(value) => json!({ "ok": value }),
        Err(error) => json!({ "error": message(error) }),
    }
}

/// Numbers compare as f64 so `5000` and `5000.0` agree.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            x.as_f64() == y.as_f64() || x.as_f64() == y.as_f64().map(chat_database::read_back)
        }
        // Rows made at the same time come in any order from Postgres.
        (Value::Array(x), Value::Array(y)) if chat_database::is_postgres() => {
            x.len() == y.len() && x.iter().all(|x| y.iter().any(|y| same(x, y)))
        }
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter().all(|(key, value)| y.get(key).is_some_and(|other| same(value, other)))
        }
        _ => a == b,
    }
}

fn assert_same(actual: &Value, expected: &Value, context: &str) {
    assert!(same(actual, expected), "{context}\nexpected: {expected}\nactual:   {actual}");
}

#[test]
fn stores_match_typescript() {
    for scenario in golden()["stores"].as_array().unwrap() {
        let database = chat_database::open();
        let max_runs = scenario["maxRuns"].as_u64().map_or(MAX_RUNS_DEFAULT, |max| max as usize);
        let (mut crons_ready, mut wakeups_ready) = (false, false);
        let steps = scenario["steps"].as_array().unwrap();
        let results = scenario["results"].as_array().unwrap();
        for (step, expected) in steps.iter().zip(results) {
            let kind = step[0].as_str().unwrap();
            let method = step[1].as_str().unwrap();
            let arg = |index: usize| &step[2 + index];
            let db = &database;
            if kind == "cron" && !crons_ready {
                cron::ensure_crons_table(db).unwrap();
                crons_ready = true;
            }
            if kind == "wakeup" && !wakeups_ready {
                cron::ensure_wakeups_table(db).unwrap();
                wakeups_ready = true;
            }
            let crons = |list: Vec<CronRecord>| Value::Array(list.iter().map(cron_to).collect());
            let wakeups =
                |list: Vec<WakeupRecord>| Value::Array(list.iter().map(wakeup_to).collect());
            let result = match (kind, method) {
                ("exec", sql) => db.exec(sql).map(|()| Value::Null),
                ("cron", "insert") => {
                    cron::insert_cron(db, &cron_from(arg(0))).map(|()| Value::Null)
                }
                ("cron", "update") => {
                    cron::update_cron(db, &cron_from(arg(0))).map(|()| Value::Null)
                }
                ("cron", "getById") => cron::get_cron(db, arg(0).as_str().unwrap())
                    .map(|c| c.as_ref().map_or(Value::Null, cron_to)),
                ("cron", "getByProcess") => {
                    cron::crons_by_process(db, arg(0).as_str().unwrap()).map(crons)
                }
                ("cron", "getByWorkspace") => {
                    cron::crons_by_workspace(db, arg(0).as_str().unwrap()).map(crons)
                }
                ("cron", "getActive") => cron::active_crons(db).map(crons),
                ("cron", "getAll") => cron::all_crons(db).map(crons),
                ("wakeup", "insert") => {
                    cron::insert_wakeup(db, &wakeup_from(arg(0))).map(|()| Value::Null)
                }
                ("wakeup", "getById") => cron::get_wakeup(db, arg(0).as_str().unwrap())
                    .map(|w| w.as_ref().map_or(Value::Null, wakeup_to)),
                ("wakeup", "getByProcess") => {
                    cron::wakeups_by_process(db, arg(0).as_str().unwrap()).map(wakeups)
                }
                ("wakeup", "getByWorkspace") => {
                    cron::wakeups_by_workspace(db, arg(0).as_str().unwrap()).map(wakeups)
                }
                ("wakeup", "getPending") => cron::pending_wakeups(db).map(wakeups),
                ("wakeup", "getAll") => cron::all_wakeups(db).map(wakeups),
                ("wakeup", "markFired") => {
                    cron::mark_wakeup_fired(db, arg(0).as_str().unwrap(), arg(1).as_str().unwrap())
                        .map(Value::Bool)
                }
                ("wakeup", "markFailed") => cron::mark_wakeup_failed(
                    db,
                    arg(0).as_str().unwrap(),
                    arg(1).as_str().unwrap(),
                    arg(2).as_str().unwrap(),
                )
                .map(Value::Bool),
                ("wakeup", "cancel") => {
                    cron::cancel_wakeup(db, arg(0).as_str().unwrap()).map(Value::Bool)
                }
                ("wakeup", "pruneTerminalBefore") => {
                    cron::prune_terminal_wakeups(db, arg(0).as_str().unwrap()).map(|n| json!(n))
                }
                ("runs", "upsert") => {
                    schedule_run::upsert_run(db, &run_from(arg(0))).map(|()| Value::Null)
                }
                ("runs", "trim") => schedule_run::trim_runs(db, arg(0).as_str().unwrap(), max_runs)
                    .map(|()| Value::Null),
                ("runs", "loadAll") => schedule_run::load_all_runs(db).map(|groups| {
                    Value::Array(
                        groups
                            .iter()
                            .map(|group| {
                                json!({
                                    "repoId": group.repo_id,
                                    "scheduleId": group.schedule_id,
                                    "runs": group.runs.iter().map(run_to).collect::<Vec<_>>(),
                                })
                            })
                            .collect(),
                    )
                }),
                other => panic!("unknown step {other:?}"),
            };
            assert_same(&outcome(result), expected, &format!("{} / {step}", scenario["name"]));
        }
    }
}

#[test]
fn overrides_match_typescript() {
    let ordered = golden_ordered();
    let ordered = items(&ordered, "overrides");
    for (index, scenario) in golden()["overrides"].as_array().unwrap().iter().enumerate() {
        let ordered_results = items(&ordered[index], "results");
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("repos").join("repo1").join("repo-schedule-overrides.json");
        if let Some(raw) = scenario["raw"].as_str() {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, raw).unwrap();
        }
        let steps = scenario["steps"].as_array().unwrap();
        for (position, (step, expected)) in
            steps.iter().zip(scenario["results"].as_array().unwrap()).enumerate()
        {
            let id = step[1].as_str().unwrap_or_default();
            let value = items(&ordered[index], "steps")[position]
                .as_array()
                .unwrap()
                .get(2)
                .filter(|value| !matches!(value, Json::Null))
                .cloned();
            let ok = match step[0].as_str().unwrap() {
                "load" => from_json(&repo_overrides::load_overrides(&file)),
                "save" => {
                    let saved = &items(&ordered[index], "steps")[position].as_array().unwrap()[1];
                    repo_overrides::save_overrides(&file, saved).unwrap();
                    Value::Null
                }
                "setStatus" | "setApi" => {
                    let field = if step[0] == "setStatus" {
                        repo_overrides::OverrideField::Status
                    } else {
                        repo_overrides::OverrideField::Api
                    };
                    repo_overrides::patch_override(&file, id, field, value).unwrap();
                    Value::Null
                }
                "remove" => {
                    repo_overrides::remove_override(&file, id).unwrap();
                    Value::Null
                }
                other => panic!("unknown override step {other}"),
            };
            let text = std::fs::read_to_string(&file).ok();
            let context = format!("{} / {step}", scenario["name"]);
            assert_same(&ok, &expected["ok"], &context);
            assert_eq!(text.as_deref(), expected["file"].as_str(), "{context}");
            // Key order is part of the contract: compare the loaded text too.
            if step[0] == "load" {
                assert_eq!(
                    repo_overrides::load_overrides(&file).stringify(),
                    ordered_results[position].get("ok").unwrap().stringify(),
                    "{context}"
                );
            }
        }
    }
}

#[test]
fn on_blocks_match_typescript() {
    let golden = golden();
    let raws = golden_ordered();
    let raws = items(&raws, "onBlocks");
    for (index, case) in golden["onBlocks"].as_array().unwrap().iter().enumerate() {
        let actual = match parse_on_block(raws[index].get("raw").unwrap()) {
            Ok(triggers) => {
                let mut value =
                    json!({ "events": triggers.events.iter().map(from_json).collect::<Vec<_>>() });
                if let Some(cron) = triggers.cron {
                    value["cron"] = json!(cron);
                }
                json!({ "ok": true, "value": value })
            }
            Err(error) => json!({ "ok": false, "error": error }),
        };
        assert_same(&actual, &case["result"], &format!("on: {}", case["raw"]));
    }
    let ordered = golden_ordered();
    let ordered = items(&ordered, "toOnBlocks");
    for (index, case) in golden["toOnBlocks"].as_array().unwrap().iter().enumerate() {
        let entry = &case["entry"];
        let events: Vec<Json> = ordered[index]
            .get("entry")
            .and_then(|entry| entry.get("events"))
            .and_then(Json::as_array)
            .map(<[Json]>::to_vec)
            .unwrap_or_default();
        let block = to_on_block(entry["cron"].as_str(), &events);
        let actual = block.as_ref().map_or(Value::Null, from_json);
        assert_same(&actual, &case["block"], &format!("toOnBlock {entry}"));
        if let Some(block) = block {
            assert_eq!(
                block.stringify(),
                ordered[index].get("block").unwrap().stringify(),
                "key order of {entry}"
            );
        }
        assert_eq!(repo_on_block_error(&events).map_or(Value::Null, Value::from), case["error"]);
    }
}

#[test]
fn repo_files_match_typescript() {
    const NOW: f64 = 1_767_225_600_000.0;
    let ordered = golden_ordered();
    let ordered = items(&ordered, "repoFiles");
    for (index, case) in golden()["repoFiles"].as_array().unwrap().iter().enumerate() {
        let file = case["file"].as_str().unwrap();
        let status = to_json(&case["overrideStatus"]);
        let parsed = ordered[index].get("parsed").unwrap();
        let result = repo_schedule_from_file(file, parsed, &status, NOW).unwrap();
        match result {
            RepoScheduleFile::Entry(entry) => {
                let mut actual = from_json(&entry);
                assert_eq!(actual["createdAt"], "2026-01-01T00:00:00.000Z");
                actual["createdAt"] = json!("<now>");
                let mut expected = case["entry"].clone();
                expected.as_object_mut().unwrap().remove("api");
                assert_same(&actual, &expected, file);
                let keys: Vec<&str> = match &entry {
                    Json::Obj(entries) => entries.iter().map(|(key, _)| key.as_str()).collect(),
                    _ => unreachable!(),
                };
                let expected_keys: Vec<&str> = case["keys"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|key| expected.get(*key).is_some())
                    .collect();
                assert_eq!(keys, expected_keys, "{file}");
            }
            _ => assert!(case["entry"].is_null(), "{file} should load"),
        }
    }
}

#[test]
fn cron_ticks_follow_the_guard_order() {
    use cron_policy::{CronSkipReason, CronTickAction, CronTickInput};
    let base = CronTickInput {
        status: "active".into(),
        expires_at_ms: 2_000.0,
        now_ms: 1_000.0,
        wakeup_count: 0.0,
        inflight: false,
        process_status: Some("completed".into()),
    };
    let with = |change: &dyn Fn(&mut CronTickInput)| {
        let mut input = base.clone();
        change(&mut input);
        cron_policy::cron_tick_action(&input)
    };
    assert_eq!(cron_policy::cron_tick_action(&base), CronTickAction::Enqueue);
    assert_eq!(with(&|i| i.status = "paused".into()), CronTickAction::SkipInactive);
    assert_eq!(with(&|i| i.now_ms = 2_000.0), CronTickAction::Expire);
    assert_eq!(with(&|i| i.expires_at_ms = f64::NAN), CronTickAction::Enqueue);
    assert_eq!(
        with(&|i| {
            i.wakeup_count = 100.0;
            i.inflight = true;
        }),
        CronTickAction::Pause("auto-paused: 100 consecutive wakeups on process".into())
    );
    assert_eq!(
        with(&|i| {
            i.inflight = true;
            i.process_status = Some("failed".into());
        }),
        CronTickAction::Reschedule(CronSkipReason::Inflight)
    );
    assert_eq!(
        with(&|i| i.process_status = Some("cancelled".into())),
        CronTickAction::Pause("auto-paused: process cancelled".into())
    );
    assert_eq!(
        with(&|i| i.process_status = Some("running".into())),
        CronTickAction::Reschedule(CronSkipReason::ProcessRunning)
    );
    assert_eq!(with(&|i| i.process_status = None), CronTickAction::Enqueue);
}

#[test]
fn cron_lifecycle_changes() {
    use cron_policy::{CronResume, CronTickOutcome};
    let mut cron = cron_from(&json!({
        "id": "c", "processId": "p", "intervalMs": 60000, "status": "active", "createdAt": "x",
        "tickCount": 4, "consecutiveFailures": 1, "expiresAt": "y", "nextTickAt": "z",
    }));
    assert_eq!(
        cron_policy::complete_cron_tick(&mut cron, true, 0.0).unwrap(),
        CronTickOutcome::Reschedule
    );
    assert_eq!((cron.tick_count, cron.consecutive_failures), (5.0, 0.0));
    assert_eq!(cron.last_tick_at.as_deref(), Some("1970-01-01T00:00:00.000Z"));
    for _ in 0..2 {
        assert_eq!(
            cron_policy::complete_cron_tick(&mut cron, false, 0.0).unwrap(),
            CronTickOutcome::Reschedule
        );
    }
    assert_eq!(
        cron_policy::complete_cron_tick(&mut cron, false, 0.0).unwrap(),
        CronTickOutcome::Paused
    );
    assert_eq!(cron.paused_reason.as_deref(), Some("auto-paused: 3 consecutive failures"));
    assert_eq!(cron.next_tick_at, None);
    assert_eq!(
        cron_policy::complete_cron_tick(&mut cron, true, 0.0).unwrap(),
        CronTickOutcome::Ignored
    );
    assert_eq!(
        cron_policy::pause_active_cron(&mut cron, "user-paused"),
        Err("Cannot pause cron in status: paused".into())
    );

    let mut resumed = cron.clone();
    assert_eq!(
        cron_policy::resume_cron(&mut resumed, 1_000.0, 5_000.0).unwrap(),
        CronResume::Resumed
    );
    assert_eq!(resumed.status, "active");
    assert_eq!(resumed.paused_reason, None);
    assert_eq!(resumed.consecutive_failures, 0.0);
    assert_eq!(resumed.next_tick_at.as_deref(), Some("1970-01-01T00:01:01.000Z"));
    assert_eq!(
        cron_policy::resume_cron(&mut resumed, 0.0, 0.0).unwrap(),
        CronResume::Refused("Cannot resume cron in status: active".into())
    );
    let mut expired = cron.clone();
    assert_eq!(
        cron_policy::resume_cron(&mut expired, 5_000.0, 5_000.0).unwrap(),
        CronResume::Expired("Cron has expired and cannot be resumed".into())
    );
    assert_eq!((expired.status.as_str(), expired.next_tick_at.as_deref()), ("expired", None));
    let mut huge = cron.clone();
    huge.interval_ms = 9e15;
    assert_eq!(
        cron_policy::resume_cron(&mut huge, 0.0, f64::NAN),
        Err("Invalid time value".into())
    );

    assert_eq!(cron_policy::wakeup_delay_ms(f64::NAN, 5.0), 0.0);
    assert_eq!(cron_policy::wakeup_delay_ms(3.0, 5.0), 0.0);
    assert_eq!(cron_policy::wakeup_delay_ms(9.5, 5.0), 4.5);
    assert_eq!(
        cron_policy::wakeup_times(1_000.9, 1_000.0).unwrap(),
        ("1970-01-01T00:00:01.000Z".into(), "1970-01-01T00:00:02.000Z".into())
    );
}
