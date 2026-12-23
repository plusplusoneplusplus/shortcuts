//! Schedules served by the front: the `schedules` store over the internal
//! channel, and `AutomationService` calls through the proxy with a fake Node
//! server that records what it is asked and told. The answers' bytes are
//! compared with Node's in coc's `rust-front-automations.conformance.test.ts`.

mod common;

use serde_json::{json, Value};

use common::Front;

const CONTEXT: &str = "/__coc_internal/v1/query/schedule-context";
const CHANGED: &str = "/__coc_internal/v1/event/schedule-changed";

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
    let front = Front::start("AUTOMATION_SERVICE").await;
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
    let front = Front::start("AUTOMATION_SERVICE").await;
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
