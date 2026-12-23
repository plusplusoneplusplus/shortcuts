//! `GetServer` answered here: what comes from this process and what Node is
//! asked for. That the answer equals Node's is checked by coc's
//! `test/conformance/rust-front-server-info.conformance.test.ts`.

mod common;

use coc_native_core::ralph::json::Js;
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
    assert_eq!(asked(&front), [json!({ "dataStats": true, "voice": true, "chatCount": false })]);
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
