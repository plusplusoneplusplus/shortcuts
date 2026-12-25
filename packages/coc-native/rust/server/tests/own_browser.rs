//! What open pages and the server's browser hear when no Node server runs, and
//! what goes with a deleted chat.

use std::sync::Arc;

use coc_base::store_owner::StoreOwners;
use coc_native_core::comments::page_store::PageCommentStore;
use coc_native_core::ralph::json::Js;
use coc_native_core::store::chat_pads::ChatPads;
use coc_native_core::store::process_ops::{insert_process_json, update_process_json};
use coc_server::own_answers::OwnAnswers;
use coc_server::rpc::{self, Upstream};
use coc_server::stores::Stores;
use coc_server::without_node::stand_in;
use hyper::header::HeaderValue;
use serde_json::{json, Value};

struct Setup {
    dir: tempfile::TempDir,
    stores: Stores,
    own: Arc<OwnAnswers>,
    /// Where this process answers in Node's place.
    node: Upstream,
}

/// A server with the running chat `c1` of the repo `ws`.
async fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap().to_owned();
    let config = dir.path().join("config.yaml");
    let control = json!({ "browserControl": { "enabled": true, "serverBrowserEnabled": true } });
    std::fs::write(&config, control.to_string()).unwrap();
    let stores = Stores::for_owners(&StoreOwners::from_env(|_| Some("server".to_owned())).unwrap());
    stores.settings.as_ref().unwrap().open(config.to_str().unwrap(), None).unwrap();
    let chats = stores.chats.as_ref().unwrap();
    chats.open(&data).unwrap();
    let chat = json!({
        "id": "c1", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "running",
        "startTime": "2026-01-01T00:00:00.000Z", "workingDirectory": data,
        "metadata": { "type": "chat", "mode": "ask", "workspaceId": "ws" },
    });
    insert_process_json(&chats.get().unwrap(), &chat.to_string(), "[]").unwrap();
    let place = (data, config.to_str().unwrap().to_owned());
    let (host, build) = ("127.0.0.1".to_owned(), Default::default());
    let own =
        OwnAnswers::new(stores.clone(), Arc::default(), place, host, dir.path(), build).unwrap();
    let own = Arc::new(own);
    let addr = stand_in(Arc::clone(&own)).await.unwrap();
    Setup { dir, stores, own, node: Upstream { addr, secret: HeaderValue::from_static("s") } }
}

impl Setup {
    fn data(&self) -> &str {
        self.dir.path().to_str().unwrap()
    }

    /// Change the chat's record, and say so.
    async fn change(&self, change: Value) {
        let database = self.stores.chats.as_ref().unwrap().get().unwrap();
        let keys: Vec<String> = change.as_object().unwrap().keys().cloned().collect();
        update_process_json(&database, "c1", &change.to_string(), &keys).unwrap();
        assert!(self.own.hear("chat-changed", &json!({ "chatId": "c1" })).await);
    }

    fn set(&self, key: &str, value: bool) {
        let settings = self.stores.settings.as_ref().unwrap();
        settings.update(&[(key.to_owned(), Js::Bool(value))], &[]).unwrap();
    }

    async fn chat(&self, workspace: &str, chat: &str) -> Value {
        let body = json!({ "workspaceId": workspace, "processId": chat });
        rpc::query(&self.node, "browser-chat", &body).await.unwrap()
    }
}

#[tokio::test]
async fn pages_hear_the_rules_and_what_happens_to_chats() {
    let setup = setup().await;
    let mut lines = rpc::stream(&setup.node, "page-updates", &json!({})).await.unwrap();
    let rules = |on: bool| {
        json!({
            "policy": { "enabled": on, "takeover": false, "cursor": on, "approval": on },
            "dataDir": setup.data(),
        })
    };
    assert_eq!(lines.next::<Value>().await.unwrap(), rules(true));
    let process = |status: &str| {
        let process = json!({ "id": "c1", "workspaceId": "ws", "status": status });
        json!({ "type": "process-updated", "process": process })
    };
    let place = json!({ "workspaceId": "ws", "processId": "c1" });

    setup.change(json!({ "promptPreview": "Hello" })).await;
    let line: Value = lines.next().await.unwrap();
    let message: Value = serde_json::from_str(line["all"].as_str().unwrap()).unwrap();
    assert_eq!(message, process("running"));

    // What the turn did in a browser ends before the pages hear of it.
    setup.change(json!({ "status": "completed" })).await;
    assert_eq!(lines.next::<Value>().await.unwrap(), json!({ "finish": place }));
    let line: Value = lines.next().await.unwrap();
    let message: Value = serde_json::from_str(line["all"].as_str().unwrap()).unwrap();
    assert_eq!(message, process("completed"));

    setup.set("browserControl.enabled", false);
    assert_eq!(lines.next::<Value>().await.unwrap(), rules(false));
}

#[tokio::test]
async fn the_servers_browser_follows_the_settings() {
    let setup = setup().await;
    let mut lines = rpc::stream(&setup.node, "browser-updates", &json!({})).await.unwrap();
    let now = json!({ "enabled": true, "sharing": false, "apps": false });
    assert_eq!(lines.next::<Value>().await.unwrap(), now);
    setup.set("browserControl.serverBrowserEnabled", false);
    let now = json!({ "enabled": false, "sharing": false, "apps": false });
    assert_eq!(lines.next::<Value>().await.unwrap(), now);
}

#[tokio::test]
async fn a_chats_app_needs_its_workspace_and_its_folder() {
    let setup = setup().await;
    let data = setup.data();
    let settings = json!({ "enabled": true, "sharing": false, "apps": false });
    let unknown = json!({ "known": false, "settings": settings });
    let open = json!({
        "known": true, "done": false, "folder": data, "dataDir": data, "settings": settings,
    });
    assert_eq!(setup.chat("ws", "c1").await, open);
    assert_eq!(setup.chat("other", "c1").await, unknown);
    assert_eq!(setup.chat("ws", "gone").await, unknown);
    setup.change(json!({ "archived": true })).await;
    assert_eq!(setup.chat("ws", "c1").await["done"], true);
    // Saved, so known here at once.
    setup.set("browserControl.serverBrowserEnabled", false);
    assert_eq!(setup.chat("ws", "c1").await["settings"]["enabled"], false);
}

#[tokio::test]
async fn a_deleted_chat_takes_its_pad_and_comments_along() {
    let setup = setup().await;
    let database = setup.stores.chats.as_ref().unwrap().get().unwrap();
    let pads = ChatPads::new(database, setup.data()).unwrap();
    let edit = Js::parse(r#"{"rows":[],"note":"Later","expectedRevision":0}"#).unwrap();
    for chat in ["c1", "kept"] {
        assert!(pads.replace("ws", chat, &edit).is_ok());
    }
    let comments = PageCommentStore::new(setup.data());
    let files = ["c1", "kept"].map(|chat| comments.file("ws", chat));
    std::fs::create_dir_all(std::path::Path::new(&files[0]).parent().unwrap()).unwrap();
    for file in &files {
        std::fs::write(file, "{}").unwrap();
    }
    let mut lines = rpc::stream(&setup.node, "page-updates", &json!({})).await.unwrap();
    lines.next::<Value>().await.unwrap();

    let left = json!({ "id": "c1", "metadata": { "workspaceId": "ws" } });
    setup.own.hear("chat-deleted", &json!({ "chat": left.to_string() })).await;

    let place = json!({ "workspaceId": "ws", "processId": "c1" });
    // The pages may only now hear of the chat's record that the setup wrote.
    let mut line: Value = lines.next().await.unwrap();
    while line["all"].is_string() {
        line = lines.next().await.unwrap();
    }
    assert_eq!(line, json!({ "forget": place }));
    let note = |chat: &str| pads.get("ws", chat).ok().unwrap().prop("note").js_string();
    assert_eq!([note("c1"), note("kept")], ["", "Later"]);
    assert_eq!(files.map(|file| std::path::Path::new(&file).exists()), [false, true]);
}
