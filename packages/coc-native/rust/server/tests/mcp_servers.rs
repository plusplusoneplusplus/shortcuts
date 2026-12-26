//! ExtensionService's MCP servers with a fake Node server. Real ones are
//! asked by coc's
//! `test/conformance/rust-front-mcp-servers.conformance.test.ts`.

mod common;

use coc_native_core::sqlite::Database;
use common::Front;
use serde_json::{json, Value};

const LIST: &str = "ExtensionService/ListExtensions";
const UPDATE: &str = "ExtensionService/UpdateExtension";
const KIND: &str = "EXTENSION_KIND_MCP_SERVER";

#[tokio::test]
async fn keeps_the_definitions_here_and_asks_node_for_their_state() {
    let data = tempfile::tempdir().unwrap();
    let context = json!({ "dataDir": data.path(), "home": data.path().join("home") });
    let state = json!({ "servers": { "docs": { "status": "ok", "authStatus": "not-required" } } });
    let answers = [("extension-context", context.into()), ("mcp-server-state", state.into())];
    let front = Front::start_answering("EXTENSION_SERVICE", answers).await;
    let list = json!({ "kinds": [KIND], "repoId": "r" });
    // The repos are in the chat database, which is not open yet.
    assert_eq!(front.rpc(LIST, list.clone()).await["code"], "unavailable");
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    assert_eq!(front.rpc(LIST, list.clone()).await["code"], "not_found");

    let repo = data.path().join("repo");
    let config = repo.join(".vscode").join("mcp.json");
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(&config, r#"{"servers":{"docs":{"command":"docs"},"new":{"command":"n"}}}"#)
        .unwrap();
    let root = repo.to_str().unwrap().replace('\'', "''");
    let sql = format!("INSERT INTO workspaces (id, name, root_path) VALUES ('r', 'R', '{root}')");
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    node_side.exec(&sql).unwrap();
    let listed = front.rpc(LIST, list).await;
    let status =
        |i: usize| (&listed["extensions"][i]["id"], &listed["extensions"][i]["mcp"]["status"]);
    assert_eq!(status(0), (&json!("mcp:docs"), &json!("ok")));
    // Added after Node read the file.
    assert_eq!(status(1), (&json!("mcp:new"), &json!("unknown")));

    front.node_got();
    let extension = json!({ "id": "mcp:docs", "mcp": { "source": "global" } });
    let update = json!({ "repoId": "r", "updateMask": "mcp.source", "extension": extension });
    assert_eq!(front.rpc(UPDATE, update).await["extension"]["id"], "mcp:docs");
    let global = data.path().join("home").join(".copilot").join("mcp-config.json");
    let read = |file| -> Value { serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap() };
    assert_eq!(read(&global), json!({ "mcpServers": { "docs": { "command": "docs" } } }));
    assert_eq!(read(&config), json!({ "servers": { "new": { "command": "n" } } }));
    // Node caches both files, so it hears of both.
    let got = front.node_got();
    let told = got.iter().filter(|(path, _)| path.ends_with("/event/mcp-config-changed"));
    let told: Vec<Value> = told.map(|(_, body)| serde_json::from_str(body).unwrap()).collect();
    assert_eq!(told, [json!({ "path": global }), json!({ "path": config })]);

    let policy = json!({ "kind": KIND, "mcpPolicy": { "toolsRestricted": true, "enabledTools": { "docs": { "names": ["a"] } } } });
    let tools =
        json!({ "repoId": "r", "updateMask": "mcpPolicy.enabledTools", "extension": policy });
    let saved = front.rpc(UPDATE, tools).await["extension"].take();
    assert_eq!(saved["mcpPolicy"], policy["mcpPolicy"]);
}
