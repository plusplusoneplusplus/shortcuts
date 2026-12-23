//! With `COC_SERVICE_OWNER_CHAT_SERVICE=server` the front reads chats and
//! their messages from the chat database it owns, and leaves to Node what is not
//! there. That the answers equal Node's is checked by coc's
//! `test/conformance/rust-front-chat*.conformance.test.ts`.

mod common;

use bytes::Bytes;
use coc_base::service_owner::ServiceOwners;
use coc_base::store_owner::StoreOwners;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::insert_process_json;
use coc_server::rpc::Upstream;
use coc_server::services::{self, Answer, Codec, Registry};
use coc_server::stores::Stores;
use common::Front;
use hyper::header::HeaderValue;
use serde_json::{json, Value};

const LIST: &str = "coc.v1.ChatService/ListMessages";

async fn list(registry: &Registry, request: Value) -> Answer {
    registry.handler(LIST).unwrap()(Codec::Json, Bytes::from(request.to_string())).await
}

async fn messages(registry: &Registry, request: Value) -> Value {
    match list(registry, request).await {
        Answer::Message(bytes) => serde_json::from_slice(&bytes).unwrap(),
        other => panic!("{other:?}"),
    }
}

fn front(stores: &Stores) -> Registry {
    let owners = [("COC_SERVICE_OWNER_CHAT_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    // Nothing here asks the Node server.
    let node =
        Upstream { addr: "127.0.0.1:1".parse().unwrap(), secret: HeaderValue::from_static("s") };
    Registry::for_owners(&owners, &node, stores)
}

#[tokio::test]
async fn reads_messages_once_the_chat_database_is_open() {
    let owned = |key: &str| (key == "COC_STORE_OWNER_SQLITE").then(|| "server".to_owned());
    let stores = Stores::for_owners(&StoreOwners::from_env(owned).unwrap());
    let registry = front(&stores);
    assert_eq!(list(&registry, json!({ "chatId": "c" })).await, Answer::Decline);

    let data = tempfile::tempdir().unwrap();
    let channel = stores.channel();
    channel.get("sqlite", "open").unwrap()(json!({ "dataDir": data.path() })).await.unwrap();
    // Not in the database: it may still wait in Node's queue.
    assert_eq!(list(&registry, json!({ "chatId": "c" })).await, Answer::Decline);

    // As Node does: another connection to the file writes the chat.
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    let time = |second: u32| format!("2026-01-01T00:00:{second:02}.000Z");
    let call = json!({
        "id": "x", "name": "Bash", "status": "completed", "startTime": time(2),
        "args": "ARGS", "result": "a.txt",
    });
    let turns = json!([
        { "role": "user", "content": "Hi", "timestamp": time(1), "turnIndex": 0, "timeline": [] },
        { "role": "assistant", "content": "Yes", "timestamp": time(4), "turnIndex": 1, "timeline": [
            { "type": "tool-complete", "timestamp": time(2), "toolCall": call },
            { "type": "content", "timestamp": time(3), "content": "Yes" },
        ] },
    ]);
    // `json!` sorts keys; the store keeps the order they came in.
    let turns = turns.to_string().replace(r#""ARGS""#, r#"{"z":1,"command":"ls"}"#);
    let mut chat = json!({
        "id": "c", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "completed",
        "startTime": time(0), "metadata": { "workspaceId": "w" },
    });
    insert_process_json(&node_side, &chat.to_string(), &turns).unwrap();

    let answer = messages(&registry, json!({ "chatId": "c", "workspaceId": "w" })).await;
    let shown = &answer["messages"];
    assert_eq!(shown[0]["parts"][0]["text"], "Hi");
    assert_eq!(shown[1]["createdAt"], "2026-01-01T00:00:02Z");
    assert_eq!(shown[1]["parts"][0]["toolCall"]["inputJson"], r#"{"z":1,"command":"ls"}"#);
    assert_eq!(shown[1]["parts"][1]["text"], "Yes");
    let page = messages(&registry, json!({ "chatId": "c", "pageSize": 1 })).await;
    assert_eq!(page["messages"].as_array().unwrap().len(), 2, "a page starts with the prompt");
    let full = json!({ "chatId": "queue_c", "view": "MESSAGE_VIEW_FULL" });
    let Answer::Message(full) = list(&registry, full).await else { panic!("not answered") };
    let full = String::from_utf8(full.to_vec()).unwrap();
    assert!(full.contains(r#""args":{"z":1,"command":"ls"}"#), "{full}");
    assert!(full.contains(r#""totalTurns":2"#), "{full}");

    for elsewhere in [
        json!({ "chatId": "c", "workspaceId": "other" }),
        json!({ "chatId": "c", "pageToken": "x" }),
        json!({ "chatId": "c", "workspaceId": "w", "sideNotesOnly": true }),
    ] {
        assert_eq!(list(&registry, elsewhere).await, Answer::Decline);
    }

    // A value the store never writes is Node's to read.
    chat["id"] = json!("odd");
    chat["metadata"] = json!({ "workspaceId": "w" });
    chat["pendingAskUser"] = json!([{ "questionId": 5, "turnIndex": 1, "question": "?" }]);
    insert_process_json(&node_side, &chat.to_string(), &turns).unwrap();
    assert_eq!(list(&registry, json!({ "chatId": "odd" })).await, Answer::Decline);
}

#[tokio::test]
async fn reads_chats_with_the_part_node_knows() {
    let data = tempfile::tempdir().unwrap();
    let front = Front::start("CHAT_SERVICE").await;
    let get = async |id: &str| front.rpc("ChatService/GetChat", json!({ "id": id })).await;
    let list = async |request: Value| front.rpc("ChatService/ListChats", request).await;
    // The proxied answer of the fake Node server.
    assert_eq!(get("idle").await, "node", "the database is not open yet");
    assert_eq!(list(json!({})).await, "node");

    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    for (second, id) in ["idle", "busy", "live"].into_iter().enumerate() {
        let chat = json!({
            "id": id, "type": "chat", "promptPreview": id, "fullPrompt": id, "status": "completed",
            "startTime": format!("2026-01-01T00:00:0{second}.000Z"),
            "metadata": { "workspaceId": "global-workspace-00" },
        });
        insert_process_json(&node_side, &chat.to_string(), "[]").unwrap();
    }
    let idle = get("idle").await;
    assert_eq!(idle["chat"]["title"], "idle");
    assert_eq!(idle["chat"]["state"], "CHAT_STATE_IDLE");
    assert_eq!(idle["chat"]["folderId"], "folder");
    let busy = get("busy").await;
    assert_eq!(busy["chat"]["state"], "CHAT_STATE_WORKING");
    assert_eq!(busy["chat"]["backgroundCommands"][0]["id"], "b");
    assert_eq!(get("live").await, "node", "its newest text is only in Node");
    assert_eq!(get("none").await, "node");

    let ids = |answer: &Value| -> Vec<String> {
        let chats = answer["chats"].as_array().unwrap().iter();
        chats.map(|chat| chat["id"].as_str().unwrap().to_owned()).collect()
    };
    let all = list(json!({})).await;
    assert_eq!(ids(&all), ["live", "busy", "idle"]);
    let working = json!({ "states": ["CHAT_STATE_WORKING"] });
    assert_eq!(ids(&list(working).await), ["busy"]);
    let page = list(json!({ "pageSize": 2, "pageToken": "1" })).await;
    assert_eq!(ids(&page), ["busy", "idle"]);
    assert_eq!(list(json!({ "repoId": "r" })).await, "node");
}
