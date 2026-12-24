//! `GetServer` answered here: what comes from this process and what Node is
//! asked for. That the answer equals Node's is checked by coc's
//! `test/conformance/rust-front-server-info.conformance.test.ts`.

mod common;

use std::path::Path;

use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{insert_process_json, register_workspace_json};
use coc_server::live_config::LiveConfig;
use coc_server::stores::Stores;
use common::{Answers, Front};
use serde_json::{json, Value};

const GET: &str = "ServerService/GetServer";

/// A front with the chat database, which Node opens with `sqlite/open`.
async fn front(live: LiveConfig) -> Front {
    let stores = Stores { settings: Some(live), ..Stores::default() };
    let known = json!({ "version": "1.2.3", "methods": ["a/B"], "name": "x" });
    let answers = Answers::from([("server-info", known.into())]);
    Front::start_with("SERVER_SERVICE", stores, answers, None).await
}

fn asked(front: &Front) -> Vec<Value> {
    let got = front.node_got().into_iter();
    got.filter(|(path, _)| path.ends_with("/query/server-info"))
        .map(|(_, body)| serde_json::from_str(&body).unwrap())
        .collect()
}

fn config(dir: &std::path::Path, text: &str) -> LiveConfig {
    let path = dir.join("config.yaml");
    std::fs::write(&path, text).unwrap();
    let live = LiveConfig::default();
    live.open(path.to_str().unwrap(), None).unwrap();
    live
}

#[tokio::test]
async fn the_live_config_and_node_make_one_answer() {
    let dir = tempfile::tempdir().unwrap();
    let live = config(dir.path(), "serve:\n  serverName: Lab\n");
    let front = front(live.clone()).await;
    assert_eq!(front.rpc(GET, json!({})).await["code"], "unavailable", "the chats are not open");
    front.store("sqlite/open", json!({ "dataDir": dir.path() })).await;
    asked(&front);

    let server = front.rpc(GET, json!({})).await["server"].take();
    assert_eq!((&server["name"], &server["version"]), (&json!("Lab"), &json!("1.2.3")));
    assert_eq!((&server["chatCount"], &server["methods"]), (&Value::Null, &json!(["a/B"])));
    assert_eq!(server["configFilePath"], json!(dir.path().join("config.yaml")));
    assert_eq!(server["features"]["batchReadsGzip"], true);
    assert_eq!(asked(&front), [json!({ "dataStats": false, "voice": false, "chatCount": false })]);

    live.update(&[("serve.serverName".into(), Js::str("Den"))], &[]).unwrap();
    let mask = json!({ "readMask": "dataStats,voice" });
    let server = front.rpc(GET, mask).await["server"].take();
    assert_eq!((&server["name"], &server["configRevision"]), (&json!("Den"), &json!("1")));
    // What a wipe would delete is counted here (`a_wipe_is_counted_here`).
    assert_eq!(asked(&front), [json!({ "dataStats": false, "voice": true, "chatCount": false })]);
    assert_eq!(server["dataStats"]["backend"], "sqlite");
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// `Server.data_stats`, as coc's `readDataStats` counts the same folder; the
/// same answer as Node's is checked by `rust-front-server-info`.
#[tokio::test]
async fn a_wipe_is_counted_here() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let front = front(config(data, "")).await;
    front.store("sqlite/open", json!({ "dataDir": data })).await;
    let node_side = Database::open(data.join("processes.db"), false).unwrap();
    for id in ["c1", "c2"] {
        let chat = json!({ "id": id, "type": "chat", "promptPreview": id, "fullPrompt": id,
            "status": "completed", "startTime": "2026-01-02T03:04:05.000Z" });
        insert_process_json(&node_side, &chat.to_string(), "[]").unwrap();
    }
    let workspace = json!({ "id": "r1", "name": "R", "rootPath": "/work/r" });
    register_workspace_json(&node_side, &workspace.to_string()).unwrap();
    let repo = data.join("repos").join("r1");
    for name in ["queues.json", "preferences.json", "git-ops.json"] {
        write(&repo.join(name), "{}");
    }
    for name in ["b.yaml", "a.yaml", "notes.txt"] {
        write(&repo.join("schedules").join(name), "id: x\n");
    }
    write(&data.join("repos").join("r2").join("git-ops.json"), "{}");
    write(&data.join("repos").join("loose.json"), "{}");
    std::fs::create_dir_all(data.join("skills")).unwrap();
    std::fs::create_dir_all(data.join("sandbox-local-files")).unwrap();
    asked(&front);

    let mask = json!({ "readMask": "dataStats" });
    let server = front.rpc(GET, mask.clone()).await["server"].take();
    let path = |name: &str| data.join(name).to_string_lossy().into_owned();
    let expected = json!({
        "stats": {
            "processes": "2", "workspaces": "1", "queues": "1", "schedules": "2", "gitOps": "2",
            "repoPreferences": "1", "preferences": true,
            "preservedFiles": [path("config.yaml"), path("skills")],
        },
        "backend": "sqlite",
        "dbPath": path("processes.db"),
    });
    assert_eq!(server["dataStats"], expected);
    assert_eq!(asked(&front), [json!({ "dataStats": false, "voice": false, "chatCount": false })]);
    let plain = front.rpc(GET, json!({})).await["server"].take();
    assert_eq!(plain["dataStats"], Value::Null, "only when asked for");

    // A damaged database is counted as far as it goes, and said, as Node does.
    node_side.exec("DROP TABLE workspaces").unwrap();
    let server = front.rpc(GET, mask).await["server"].take();
    let stats = &server["dataStats"]["stats"];
    assert_eq!((&stats["processes"], &stats["workspaces"]), (&Value::Null, &Value::Null));
    assert_eq!(
        stats["errors"],
        json!([
            "Failed to count process store data: [sqlite:1] no such table: workspaces",
            "Failed to count workspaces: [sqlite:1] no such table: workspaces",
        ])
    );
}

#[tokio::test]
async fn an_error_names_what_is_missing() {
    let front = front(LiveConfig::default()).await;
    let answer = front.rpc(GET, json!({})).await;
    assert_eq!(answer["code"], "unavailable");
    assert_eq!(answer["message"], "the Node server has not opened the config yet");
    front.set_node_down(true);
    assert_eq!(front.rpc(GET, json!({})).await["code"], "unavailable");
}
