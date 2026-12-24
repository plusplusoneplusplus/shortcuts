//! `GetSettings` and `UpdateSettings` answered here, and what Node is told.
//! That the answers and files equal Node's is checked by coc's
//! `test/conformance/rust-front-settings.conformance.test.ts`.

mod common;

use common::Front;
use serde_json::{json, Value};

const GET: &str = "SettingService/GetSettings";
const UPDATE: &str = "SettingService/UpdateSettings";

fn context(dir: &std::path::Path) -> Value {
    json!({
        "dataDir": dir, "configPath": dir.join("config.yaml"), "revision": 4,
        "address": null, "repoRoot": null, "trustedDirs": [],
    })
}

/// What Node was asked and told, by name, with the body of the events.
fn node_got(front: &Front) -> Vec<String> {
    let named = |(path, body): (String, String)| {
        let name = path.rsplit('/').next().unwrap_or_default().to_owned();
        if path.contains("/event/") {
            format!("{name} {body}")
        } else {
            name
        }
    };
    front.node_got().into_iter().map(named).collect()
}

#[tokio::test]
async fn a_saved_config_is_live_and_reported_to_node() {
    let dir = tempfile::tempdir().unwrap();
    let front = Front::with_settings(context(dir.path())).await;
    let server = json!({ "kind": "SETTING_SCOPE_KIND_SERVER" });

    let saved = front.rpc(UPDATE, json!({ "scope": server, "values": { "timeout": 90 } })).await;
    assert_eq!((&saved["values"]["timeout"], &saved["revision"]), (&json!(90), &json!("1")));
    let got = node_got(&front);
    assert_eq!((got.len(), &*got[0]), (2, "settings-context"));
    let event: Value = serde_json::from_str(got[1].strip_prefix("config-saved ").unwrap()).unwrap();
    let live: Value = serde_json::from_str(event["snapshot"].as_str().unwrap()).unwrap();
    assert_eq!((&live["config"]["timeout"], &live["revision"]), (&json!(90), &json!(1)));
    assert_eq!(
        (&live["sources"]["timeout"], &live["sources"]["model"]),
        (&json!("file"), &json!("default"))
    );

    // An edit by hand waits for the next save.
    std::fs::write(dir.path().join("config.yaml"), "timeout: 5\n").unwrap();
    let read = front.rpc(GET, json!({ "scope": server, "keys": ["timeout"] })).await;
    assert_eq!((&read["values"], &read["revision"]), (&json!({ "timeout": 90 }), &json!("1")));
    assert_eq!(read["sources"]["timeout"], "SETTING_SOURCE_FILE");

    node_got(&front);
    let refused = front.rpc(UPDATE, json!({ "scope": server, "values": { "timeout": -1 } })).await;
    assert_eq!(refused["code"], "invalid_argument");
    assert_eq!(node_got(&front), ["settings-context"]);
}

#[tokio::test]
async fn saved_repo_settings_are_reported_to_node() {
    let dir = tempfile::tempdir().unwrap();
    let front = Front::with_settings(context(dir.path())).await;
    let repo = json!({ "kind": "SETTING_SCOPE_KIND_WORKSPACE", "id": "r" });
    let mut events = Vec::new();
    for change in [
        json!({ "scope": repo, "values": { "lastEffort": "high" } }),
        json!({ "scope": repo, "values": { "sync": { "gitRemote": "x" } } }),
        json!({ "scope": repo, "removeKeys": ["lastEffort"] }),
    ] {
        assert_eq!(front.rpc(UPDATE, change).await["code"], Value::Null);
        events.extend(node_got(&front).into_iter().filter(|got| got.contains(' ')));
    }
    let event =
        |sync: &str| format!("repo-settings-saved {}", json!({ "workspaceId": "r", "sync": sync }));
    assert_eq!(events, [event("same"), event("changed"), event("changed")]);
}

#[tokio::test]
async fn updates_are_nodes_until_the_store_is_here() {
    let front = Front::start("SETTING_SERVICE").await;
    let update =
        json!({ "scope": { "kind": "SETTING_SCOPE_KIND_USER" }, "values": { "theme": "dark" } });
    assert_eq!(front.rpc(UPDATE, update).await, "node");
}

#[tokio::test]
async fn node_out_of_reach_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let front = Front::with_settings(context(dir.path())).await;
    front.set_node_down(true);
    let read = json!({ "scope": { "kind": "SETTING_SCOPE_KIND_USER" } });
    assert_eq!(front.rpc(GET, read).await["code"], "unavailable");
}
