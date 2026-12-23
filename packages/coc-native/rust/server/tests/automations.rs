//! Schedules served by the front: the `schedules` store over the internal
//! channel, and `AutomationService` calls through the proxy with a fake Node
//! server that records what it is asked and told. The answers' bytes are
//! compared with Node's in coc's `rust-front-automations.conformance.test.ts`.

mod common;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use coc_native_core::sqlite::Database;
use coc_native_core::store::schedule_run::{upsert_run, ScheduleRunRow};
use serde_json::{json, Value};

use common::{Front, NodeAnswer};

const CONTEXT: &str = "/__coc_internal/v1/query/schedule-context";
const CHANGED: &str = "/__coc_internal/v1/event/schedule-changed";

/// One workspace, `ws`, with nothing running and no runs yet.
fn schedule_context() -> (&'static str, NodeAnswer) {
    let context = json!({
        "timeZone": "UTC", "workspaces": [{ "id": "ws", "running": [], "lastRuns": {} }],
    });
    ("schedule-context", context.into())
}

async fn front() -> Front {
    Front::start_answering("AUTOMATION_SERVICE", [schedule_context()]).await
}

fn paths(front: &Front) -> Vec<String> {
    front.node_got().into_iter().map(|(path, _)| path).collect()
}

fn wanted() -> Value {
    json!({
        "name": "Daily",
        "triggers": [{ "cron": { "expression": "0 9 * * *" } }],
        "action": { "prompt": "go" },
    })
}

#[tokio::test]
async fn schedules_are_answered_here_once_the_store_is_open() {
    let front = front().await;
    let list = json!({ "repoId": "ws" });
    // Until Node says where the store is, Node answers.
    assert_eq!(front.rpc("AutomationService/ListAutomations", list.clone()).await, "node");
    front.node_got();

    let dir = tempfile::tempdir().unwrap();
    front.store("schedules/open", json!({ "dataDir": dir.path().to_str().unwrap() })).await;
    assert_eq!(front.rpc("AutomationService/ListAutomations", list.clone()).await, json!({}));
    assert_eq!(paths(&front), [CONTEXT]);

    let create = json!({ "repoId": "ws", "automation": wanted() });
    let created = front.rpc("AutomationService/CreateAutomation", create).await;
    let id = created["automation"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["automation"]["triggers"][0]["cron"]["text"], "Every day at 09:00");
    assert!(created["automation"]["nextRunAt"].is_string());
    assert_eq!(paths(&front), [CONTEXT, CHANGED]);

    let update = json!({
        "automation": { "id": id, "state": "AUTOMATION_STATE_PAUSED" }, "updateMask": "state",
    });
    let updated = front.rpc("AutomationService/UpdateAutomation", update).await;
    assert_eq!(updated["automation"]["state"], "AUTOMATION_STATE_PAUSED");
    assert_eq!(updated["automation"]["nextRunAt"], Value::Null);
    assert_eq!(paths(&front), [CONTEXT, CHANGED]);
    let listed = front.rpc("AutomationService/ListAutomations", list.clone()).await;
    assert_eq!(listed["automations"][0], updated["automation"]);

    front.node_got();
    let gone = front.rpc("AutomationService/DeleteAutomation", json!({ "id": id })).await;
    assert_eq!(gone, json!({}));
    assert_eq!(paths(&front), [CONTEXT, CHANGED]);
    let missing = front.rpc("AutomationService/GetAutomation", json!({ "id": id })).await;
    assert_eq!(missing["code"], "not_found");
}

#[tokio::test]
async fn what_node_keeps_is_left_to_node_before_anything_changes() {
    let front = front().await;
    let dir = tempfile::tempdir().unwrap();
    front.store("schedules/open", json!({ "dataDir": dir.path().to_str().unwrap() })).await;
    let several = json!({
        "name": "n", "action": { "prompt": "p", "params": { "b": "1", "a": "2" } },
    });
    // `["ws","chat-cron:x"]`
    let chat = "WyJ3cyIsImNoYXQtY3Jvbjp4Il0";
    for (method, request) in [
        ("ListAutomations", json!({ "includeChats": true })),
        ("ListAutomations", json!({ "chatId": "c" })),
        ("ListAutomations", json!({ "ralph": true, "repoId": "ws" })),
        ("GetAutomation", json!({ "id": chat })),
        ("GetAutomation", json!({ "id": chat, "includeEvents": true })),
        ("CreateAutomation", json!({ "repoId": "ws", "chatId": "c", "automation": wanted() })),
        ("CreateAutomation", json!({ "repoId": "ws", "validateOnly": true, "automation": {} })),
        ("CreateAutomation", json!({ "repoId": "ws", "automation": several })),
        ("CreateAutomation", json!({ "repoId": "a/b", "automation": wanted() })),
        ("DeleteAutomation", json!({ "id": chat })),
        ("RunAutomation", json!({ "id": chat })),
    ] {
        let answer = front.rpc(&format!("AutomationService/{method}"), request.clone()).await;
        assert_eq!(answer, "node", "{method} {request}");
        assert_eq!(paths(&front), [format!("/rpc/coc.v1.AutomationService/{method}")]);
    }
    assert!(!dir.path().join("repos").exists());
}

fn run(id: &str, repo: &str, schedule: &str, started_at: &str) -> ScheduleRunRow {
    ScheduleRunRow {
        id: id.into(),
        schedule_id: schedule.into(),
        repo_id: repo.into(),
        started_at: started_at.into(),
        completed_at: None,
        status: "running".into(),
        trigger: "cron".into(),
        summary: None,
        error: None,
        duration_ms: None,
        process_id: None,
        task_id: None,
    }
}

#[tokio::test]
async fn the_runs_of_a_schedule_come_from_the_shared_chat_database() {
    const RUNS: &str = "AutomationService/ListAutomationRuns";
    let front = front().await;
    let dir = tempfile::tempdir().unwrap();
    let data_dir = json!({ "dataDir": dir.path().to_str().unwrap() });
    front.store("schedules/open", data_dir.clone()).await;
    let create = json!({ "repoId": "ws", "automation": wanted() });
    let created = front.rpc("AutomationService/CreateAutomation", create).await;
    let id = created["automation"]["id"].as_str().unwrap().to_owned();
    let entry = URL_SAFE_NO_PAD.decode(&id).unwrap();
    let (_, schedule): (String, String) = serde_json::from_slice(&entry).unwrap();
    front.node_got();

    // Until the database is open here, Node answers.
    assert_eq!(front.rpc(RUNS, json!({ "id": id })).await, "node");
    front.node_got();
    front.store("sqlite/open", data_dir).await;
    assert_eq!(front.rpc(RUNS, json!({ "id": id })).await, json!({}));

    // As Node does: another connection to the file writes the runs.
    let node = Database::open(dir.path().join("processes.db"), false).unwrap();
    let first = "2026-01-01T00:00:00.000Z";
    let second = "2026-01-02T00:00:00.000Z";
    upsert_run(&node, &run("other-repo", "ws2", &schedule, second)).unwrap();
    upsert_run(&node, &run("other-schedule", "ws", "sch_other", second)).unwrap();
    upsert_run(&node, &run("first", "ws", &schedule, first)).unwrap();
    upsert_run(&node, &run("second", "ws", &schedule, second)).unwrap();
    let finished = ScheduleRunRow {
        completed_at: Some(second.into()),
        status: "failed".into(),
        error: Some("no".into()),
        duration_ms: Some(1.5),
        process_id: Some("chat".into()),
        ..run("first", "ws", &schedule, first)
    };
    upsert_run(&node, &finished).unwrap();
    front.node_got();
    assert_eq!(
        front.rpc(RUNS, json!({ "id": id })).await["runs"],
        json!([
            {
                "id": "second", "status": "AUTOMATION_RUN_STATUS_RUNNING", "trigger": "cron",
                "startedAt": "2026-01-02T00:00:00Z",
            },
            {
                "id": "first", "status": "AUTOMATION_RUN_STATUS_FAILED", "trigger": "cron",
                "startedAt": "2026-01-01T00:00:00Z", "finishedAt": "2026-01-02T00:00:00Z",
                "chatId": "chat", "error": "no", "durationMs": "2",
            },
        ])
    );
    assert_eq!(paths(&front), [CONTEXT]);
}

#[tokio::test]
async fn dream_cards_are_answered_here_while_node_says_they_are_on() {
    let answers = [schedule_context(), ("dreams-enabled", json!(true).into())];
    let on = Front::start_answering("AUTOMATION_SERVICE", answers).await;
    let dir = tempfile::tempdir().unwrap();
    let list = json!({ "repoId": "ws" });
    // Node has the cards until it opened the chat database here.
    assert_eq!(on.rpc("AutomationService/ListDreamCards", list.clone()).await, "node");
    on.store("sqlite/open", json!({ "dataDir": dir.path() })).await;
    // The id that starts a run: ["ws","dreams"].
    let id = json!({ "automationId": "WyJ3cyIsImRyZWFtcyJd" });
    assert_eq!(on.rpc("AutomationService/ListDreamCards", list.clone()).await, id);

    // Without a clear answer from Node it is an error, not a guess.
    let silent = front().await;
    silent.store("sqlite/open", json!({ "dataDir": dir.path() })).await;
    let refused = silent.rpc("AutomationService/ListDreamCards", list).await;
    assert_eq!(refused["code"], "internal");
}
