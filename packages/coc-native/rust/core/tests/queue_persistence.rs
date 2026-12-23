//! Replays `fixtures/queue_persistence/golden.json`, recorded from coc's
//! pre-port `SqliteQueuePersistence` (see `generate-golden.cjs`), for the
//! restore scenarios: each one is seeded into a fresh database and run
//! through the restore plans the way coc's glue runs them. The rows the
//! restore leaves (processes always; queue rows when nothing was re-enqueued
//! through a queue manager) and refusals must match. coc's
//! `queue-persistence-golden.test.ts` replays every scenario end to end.

use std::collections::{HashMap, HashSet};

use coc_native_core::sqlite::{Database, Parameters, Row, Value};
use coc_native_core::store::queue::{self, QueueControlState};
use coc_native_core::store::queue_domain;
use coc_native_core::store::queue_persistence::{
    change_kind, change_kind_table, ChangeKind, QueuePersistence, RestartPolicy, RunningRestore,
};
use coc_native_core::store::schema;
use coc_native_core::transcripts::json::Json as Ordered;
use serde_json::Value as Json;

fn golden() -> Json {
    serde_json::from_str(include_str!("fixtures/queue_persistence/golden.json")).expect("golden")
}

fn number(value: Option<&Json>) -> Value {
    match value.and_then(Json::as_f64) {
        Some(n) if n.fract() == 0.0 => Value::Integer(n as i64),
        Some(n) => Value::Real(n),
        None => Value::Null,
    }
}

fn params(values: Vec<Value>) -> Parameters {
    Parameters::Positional(values)
}

fn seed(database: &Database, seed: &Json, ordered: &Ordered) {
    let empty = Vec::new();
    // `JSON.stringify` of a seeded value, keys in their written order.
    let raw = |key: &str, index: usize, field: &str| -> String {
        ordered.get(key).and_then(Ordered::as_array).unwrap()[index].get(field).unwrap().stringify()
    };
    let list = |key: &str| seed.get(key).and_then(Json::as_array).unwrap_or(&empty).clone();
    for pair in list("repoPaths") {
        database
            .prepare("INSERT INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)")
            .run(&params(vec![
                Value::Text(pair[0].as_str().unwrap().into()),
                Value::Text(pair[1].as_str().unwrap().into()),
            ]))
            .unwrap();
    }
    for (index, state) in list("repoStates").into_iter().enumerate() {
        let repo = state["repoId"].as_str().unwrap();
        if let Some(paused) = state.get("isPaused").and_then(Json::as_bool) {
            let reason = state.get("pauseReason").map(|_| raw("repoStates", index, "pauseReason"));
            queue::set_queue_repo_state(database, repo, paused, reason.as_deref()).unwrap();
        }
        if let Some(control) = state.get("control") {
            queue::set_queue_control_state(
                database,
                repo,
                &QueueControlState {
                    queue_paused: control
                        .get("queuePaused")
                        .and_then(Json::as_bool)
                        .unwrap_or(false),
                    queue_paused_until: number(control.get("queuePausedUntil")),
                    autopilot_paused: control
                        .get("autopilotPaused")
                        .and_then(Json::as_bool)
                        .unwrap_or(false),
                    autopilot_paused_until: number(control.get("autopilotPausedUntil")),
                    task_delay_minutes: number(control.get("taskDelayMinutes")),
                    autopilot_task_delay_minutes: number(control.get("autopilotTaskDelayMinutes")),
                },
            )
            .unwrap();
        }
        if state.get("gate").is_some() {
            let gate = raw("repoStates", index, "gate");
            queue::set_repo_gate_state(database, repo, Some(&gate)).unwrap();
        }
    }
    for (index, process) in list("processes").into_iter().enumerate() {
        database
            .prepare("INSERT INTO processes (id, workspace_id, type, status, start_time, metadata) VALUES (?, ?, 'chat', ?, '2027-01-15T07:59:55.000Z', ?)")
            .run(&params(vec![
                Value::Text(process["id"].as_str().unwrap().into()),
                Value::Text(process["workspaceId"].as_str().unwrap().into()),
                Value::Text(process["status"].as_str().unwrap().into()),
                Value::Text(raw("processes", index, "metadata")),
            ]))
            .unwrap();
    }
    for turn in list("turns") {
        database
            .prepare("INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp) VALUES (?, ?, ?, 'x', '2027-01-15T07:59:56.000Z')")
            .run(&params(vec![
                Value::Text(turn["processId"].as_str().unwrap().into()),
                Value::Integer(turn["turnIndex"].as_i64().unwrap()),
                Value::Text(turn["role"].as_str().unwrap().into()),
            ]))
            .unwrap();
    }
    for (index, entry) in list("items").into_iter().enumerate() {
        let position = entry.get("position").and_then(Json::as_f64);
        let item = raw("items", index, "item");
        if entry["item"].get("kind").and_then(Json::as_str) == Some("pause-marker") {
            let repo = entry["repoId"].as_str().unwrap();
            queue_domain::upsert_queue_item_json(database, &item, repo, position).unwrap();
        } else {
            queue_domain::upsert_queue_task_json(database, &item, position).unwrap();
        }
    }
}

fn to_json(value: &Value) -> Json {
    match value {
        Value::Null => Json::Null,
        Value::Integer(n) => Json::from(*n),
        Value::Real(n) => serde_json::Number::from_f64(*n).map_or(Json::Null, Json::Number),
        Value::Text(text) => Json::String(text.clone()),
        Value::Blob(_) => Json::Null,
    }
}

fn rows(database: &Database, sql: &str) -> Json {
    let rows: Vec<Row> = database.prepare(sql).all(&Parameters::None).unwrap();
    Json::Array(
        rows.iter()
            .map(|row| {
                Json::Object(row.iter().map(|(key, value)| (key.clone(), to_json(value))).collect())
            })
            .collect(),
    )
}

/// What the scenario's retention callback answers for a workspace:
/// `None` when it throws.
fn retained_ids(scenario: &Json, workspace: &str) -> Option<HashSet<String>> {
    match scenario.get("retained").and_then(|r| r.get(workspace)) {
        Some(Json::String(text)) if text == "throw" => None,
        Some(Json::Array(ids)) => {
            Some(ids.iter().map(|id| id.as_str().unwrap().to_owned()).collect())
        }
        _ => Some(HashSet::new()),
    }
}

struct Outcome {
    error: Option<String>,
    requeued: bool,
}

fn restore(persistence: &mut QueuePersistence, scenario: &Json, now: f64) -> Outcome {
    let database = persistence.database().clone();
    let policy = scenario
        .get("policy")
        .and_then(Json::as_str)
        .map_or(RestartPolicy::RequeueIfRetriable, |name| RestartPolicy::parse(name).unwrap());
    persistence.load_repo_paths().unwrap();
    for plan in persistence.repo_control_plans(now).unwrap() {
        if let Some(fix) = plan.expired_fix {
            queue::set_queue_control_state(&database, &plan.repo_id, &fix).unwrap();
        }
    }
    persistence.queued_groups().unwrap();
    let mut requeued = false;
    for group in persistence.running_groups().unwrap() {
        if group.root_path.is_none() {
            continue;
        }
        let tasks: Vec<Json> = serde_json::from_str(&group.items_json).unwrap();
        for task in tasks {
            let text = task.to_string();
            let mut plan =
                persistence.plan_running_restore(&text, &group.repo_id, policy, None, now);
            if matches!(plan, Ok(RunningRestore::NeedRetention)) {
                let workspace = task.get("repoId").and_then(Json::as_str).unwrap_or("");
                let id = task["id"].as_str().unwrap();
                let retained = retained_ids(scenario, workspace).is_none_or(|ids| ids.contains(id));
                plan = persistence.plan_running_restore(
                    &text,
                    &group.repo_id,
                    policy,
                    Some(retained),
                    now,
                );
            }
            match plan {
                Err(error) => return Outcome { error: Some(error.to_string()), requeued },
                Ok(RunningRestore::Requeue { .. }) => requeued = true,
                Ok(RunningRestore::NeedRetention) => panic!("asked for retention twice"),
                Ok(_) => {}
            }
        }
    }
    let mut retained = HashMap::new();
    for workspace in persistence.terminal_workspaces().unwrap() {
        if let Some(ids) = retained_ids(scenario, &workspace) {
            retained.insert(workspace, ids);
        }
    }
    persistence.clean_terminal_tasks(&retained).unwrap();
    Outcome { error: None, requeued }
}

#[test]
fn restore_scenarios_match_golden() {
    let golden = golden();
    let ordered = Ordered::parse(include_str!("fixtures/queue_persistence/golden.json")).unwrap();
    let ordered_cases = ordered.get("cases").and_then(Ordered::as_array).unwrap();
    let now = golden["now"].as_f64().unwrap();
    let mut replayed = 0;
    for (index, case) in golden["cases"].as_array().unwrap().iter().enumerate() {
        let scenario = &case["scenario"];
        if scenario.get("restore").and_then(Json::as_bool) != Some(true) {
            continue;
        }
        let name = case["name"].as_str().unwrap();
        let database = Database::open(":memory:", false).unwrap();
        schema::initialize(&database).unwrap();
        let mut persistence = QueuePersistence::new(database.clone()).unwrap();
        let ordered_seed =
            ordered_cases[index].get("scenario").and_then(|s| s.get("seed")).unwrap();
        seed(&database, &scenario["seed"], ordered_seed);
        let outcome = restore(&mut persistence, scenario, now);
        let expected = &case["expected"];

        let expected_error = expected["steps"][0].get("message").and_then(Json::as_str);
        assert_eq!(outcome.error.as_deref(), expected_error, "{name}: refusal");
        assert_eq!(
            rows(&database, "SELECT id, workspace_id, status, metadata FROM processes ORDER BY id"),
            expected["db"]["processes"],
            "{name}: processes"
        );
        assert_eq!(
            rows(&database, "SELECT * FROM queue_repo_paths ORDER BY repo_id"),
            expected["db"]["repoPaths"],
            "{name}: repo paths"
        );
        if !outcome.requeued {
            assert_eq!(
                rows(&database, "SELECT * FROM queue_tasks ORDER BY id"),
                expected["db"]["queueTasks"],
                "{name}: queue rows"
            );
        }
        replayed += 1;
    }
    assert!(replayed >= 14, "replayed {replayed} restore scenarios");
}

#[test]
fn control_plans_drop_expired_pauses() {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    let mut persistence = QueuePersistence::new(database.clone()).unwrap();
    persistence.repo_path_changed("ws", "/repo").unwrap();
    queue::set_queue_control_state(
        &database,
        "ws",
        &QueueControlState {
            queue_paused: true,
            queue_paused_until: Value::Integer(100),
            autopilot_paused: true,
            autopilot_paused_until: Value::Null,
            task_delay_minutes: Value::Integer(5),
            autopilot_task_delay_minutes: Value::Null,
        },
    )
    .unwrap();
    queue::set_queue_control_state(
        &database,
        "unknown",
        &QueueControlState {
            queue_paused: true,
            queue_paused_until: Value::Integer(100),
            autopilot_paused: false,
            autopilot_paused_until: Value::Null,
            task_delay_minutes: Value::Null,
            autopilot_task_delay_minutes: Value::Null,
        },
    )
    .unwrap();
    let plans = persistence.repo_control_plans(200.0).unwrap();
    assert_eq!(plans.len(), 1, "repos without a root are skipped");
    let plan = &plans[0];
    assert!(plan.apply && !plan.queue_pause_active && plan.autopilot_pause_active);
    assert_eq!(plan.task_delay_minutes, Some(5.0));
    let fix = plan.expired_fix.as_ref().expect("expired queue pause is dropped");
    assert!(!fix.queue_paused && fix.autopilot_paused);
    assert_eq!(fix.queue_paused_until, Value::Null);
    assert_eq!(fix.task_delay_minutes, Value::Integer(5));
}

#[test]
fn change_events_persist_items_control_gate_and_repo_state() {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    let mut persistence = QueuePersistence::new(database.clone()).unwrap();
    let items = r#"[{"id":"a","type":"custom","priority":"normal","status":"queued","createdAt":1,"payload":{"z":1,"a":2},"config":{}},{"kind":"pause-marker","id":"m","createdAt":2,"repoId":"other"}]"#;
    let snapshot = coc_native_core::store::queue_persistence::ChangeSnapshot {
        has_manager: true,
        items_json: Some(items.into()),
        ..Default::default()
    };
    persistence
        .handle_change("ws", "/repo", r#"{"type":"added","task":{"id":"a","type":"custom","priority":"normal","status":"queued","createdAt":1,"payload":{"z":1,"a":2},"config":{}}}"#, &snapshot)
        .unwrap();
    let stored =
        rows(&database, "SELECT id, repo_id, queue_position, payload FROM queue_tasks ORDER BY id");
    assert_eq!(
        stored,
        serde_json::json!([
            {"id": "a", "repo_id": "ws", "queue_position": 0, "payload": "{\"z\":1,\"a\":2}"},
            {"id": "m", "repo_id": "ws", "queue_position": 1, "payload": "{}"},
        ])
    );
    assert_eq!(
        rows(&database, "SELECT * FROM queue_repo_paths"),
        serde_json::json!([{"repo_id": "ws", "root_path": "/repo"}])
    );
    assert_eq!(persistence.repo_path("ws"), Some("/repo"));

    // A gate event without a manager clears the stored gate.
    queue::set_repo_gate_state(&database, "ws", Some("{\"chainId\":\"c\"}")).unwrap();
    persistence
        .handle_change("ws", "/repo", r#"{"type":"repo-gate-released"}"#, &Default::default())
        .unwrap();
    assert_eq!(
        rows(&database, "SELECT pr_gate FROM queue_repo_state"),
        serde_json::json!([{"pr_gate": null}])
    );

    // A terminal removal keeps the row; any other removal drops it.
    persistence
        .handle_change("ws", "/repo", r#"{"type":"removed","taskId":"a","task":{"id":"a","type":"custom","priority":"normal","status":"completed","createdAt":1,"payload":{},"config":{}}}"#, &Default::default())
        .unwrap();
    persistence
        .handle_change("ws", "/repo", r#"{"type":"removed","taskId":"m"}"#, &Default::default())
        .unwrap();
    assert_eq!(
        rows(&database, "SELECT id, status FROM queue_tasks"),
        serde_json::json!([{"id": "a", "status": "completed"}])
    );

    persistence.handle_change("ws", "/repo", r#"{"type":"cleared"}"#, &Default::default()).unwrap();
    assert_eq!(rows(&database, "SELECT id FROM queue_tasks"), serde_json::json!([]));
}

#[test]
fn change_kinds_cover_every_event_type() {
    assert_eq!(change_kind("drain-started"), ChangeKind::Repo);
    assert_eq!(change_kind("task-delay-skipped"), ChangeKind::None);
    assert_eq!(change_kind("unknown"), ChangeKind::None);
    let table = change_kind_table();
    assert_eq!(table.len(), 24);
    assert!(table.contains(&("reordered", "items")));
    assert!(table.contains(&("repo-gate-updated", "gate")));
}
