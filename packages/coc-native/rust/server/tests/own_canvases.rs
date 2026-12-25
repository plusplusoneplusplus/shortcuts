//! What canvas extensions ask of the server when no Node server runs, and when
//! they stop.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use coc_base::store_owner::StoreOwners;
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::{
    insert_process_json, register_workspace_json, update_process_json,
};
use coc_server::own_answers::OwnAnswers;
use coc_server::rpc::{self, Lines, Upstream};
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

/// A server with the chat `c1` of the repo `ws`, whose extensions are on.
async fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap().to_owned();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let config = dir.path().join("config.yaml");
    let on = json!({ "canvasExtensions": { "enabled": true } });
    std::fs::write(&config, on.to_string()).unwrap();
    let stores = Stores::for_owners(&StoreOwners::from_env(|_| Some("server".to_owned())).unwrap());
    stores.settings.as_ref().unwrap().open(config.to_str().unwrap(), None).unwrap();
    let chats = stores.chats.as_ref().unwrap();
    chats.open(&data).unwrap();
    let database = chats.get().unwrap();
    let workspace = json!({ "id": "ws", "name": "Repo", "rootPath": repo });
    register_workspace_json(&database, &workspace.to_string()).unwrap();
    let chat = json!({
        "id": "c1", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "completed",
        "startTime": "2026-01-01T00:00:00.000Z", "workingDirectory": repo, "title": "Talk",
        "metadata": { "type": "chat", "mode": "autopilot", "workspaceId": "ws", "model": "m" },
    });
    let turn = |index: usize, role: &str, content: &str| {
        json!({
            "role": role, "content": content, "timestamp": "2026-01-01T00:00:00.000Z",
            "turnIndex": index, "timeline": [],
        })
    };
    let turns = [
        turn(0, "user", "Hi"),
        turn(1, "assistant", "Long ago"),
        turn(2, "user", "And?"),
        turn(3, "assistant", "Hello"),
    ];
    insert_process_json(&database, &chat.to_string(), &json!(turns).to_string()).unwrap();
    let place = (data, config.to_str().unwrap().to_owned());
    let (host, build) = ("127.0.0.1".to_owned(), Default::default());
    let own =
        OwnAnswers::new(stores.clone(), Arc::default(), place, host, dir.path(), build).unwrap();
    let own = Arc::new(own);
    let addr = stand_in(Arc::clone(&own)).await.unwrap();
    let node = Upstream { addr, secret: HeaderValue::from_static("s") };
    stores.canvas_extensions.as_ref().unwrap().connect(&node);
    Setup { dir, stores, own, node }
}

impl Setup {
    /// The output of the chat for the extension `h`, as its stream.
    async fn host(&self) -> Lines {
        let body = json!({
            "host": "h", "workspaceId": "ws", "chatId": "c1", "extensionKey": "project:x",
        });
        rpc::stream(&self.node, "canvas-extension-host", &body).await.unwrap()
    }

    /// The one line of a stream: what it answers, or its error.
    async fn ask(&self, stream: &str, body: Value) -> Result<Value, String> {
        let mut lines = rpc::stream(&self.node, stream, &body).await.unwrap();
        let line: Value = lines.next().await.unwrap();
        match line["error"].as_str() {
            Some(error) => Err(error.to_owned()),
            None => Ok(serde_json::from_str(line["result"].as_str().unwrap()).unwrap()),
        }
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let body = json!({ "host": "h", "method": method, "params": params.to_string() });
        self.ask("canvas-extension-call", body).await
    }

    fn change(&self, change: Value) {
        let database = self.stores.chats.as_ref().unwrap().get().unwrap();
        let keys: Vec<String> = change.as_object().unwrap().keys().cloned().collect();
        update_process_json(&database, "c1", &change.to_string(), &keys).unwrap();
    }
}

fn event(json: &str) -> Js {
    Js::parse(json).unwrap()
}

async fn next(lines: &mut Lines) -> (Value, Option<Value>) {
    let line: Value = lines.next().await.unwrap();
    let parsed = |text: &Value| text.as_str().map(|text| serde_json::from_str(text).unwrap());
    (parsed(&line["event"]).unwrap(), parsed(&line["snapshot"]))
}

#[tokio::test]
async fn an_extension_hears_each_turn_of_its_chat() {
    let setup = setup().await;
    let mut lines = setup.host().await;
    let queued = json!([{ "kind": "message-queued", "turnIndex": 4 }]).to_string();
    let told = json!({ "chatId": "c1", "events": queued });
    // No turn runs yet.
    assert!(setup.own.hear("message-delivered", &told).await);
    let (heard, snapshot) = next(&mut lines).await;
    assert_eq!(heard["type"], "message-queued");
    let snapshot = snapshot.unwrap();
    assert_eq!([&snapshot["title"], &snapshot["model"]], ["Talk", "m"]);
    // Only the messages and the last reply come whole.
    let turns = snapshot["turns"].as_array().unwrap().iter();
    let texts: Vec<_> = turns.map(|turn| turn["content"].as_str()).collect();
    assert_eq!(texts, [Some("Hi"), None, Some("And?"), Some("Hello")]);

    let live = setup.stores.chats.as_ref().unwrap().live_turns();
    for text in ["one", "two"] {
        let turn = live.begin("c1");
        // It is followed once the extension's stream was told of it.
        tokio::time::sleep(Duration::from_millis(100)).await;
        turn.publish(event(&json!({ "type": "chunk", "content": text }).to_string()));
        turn.publish(event(r#"{"type":"suggestions"}"#));
        turn.publish(event(r#"{"type":"complete","status":"completed"}"#));
        live.end(&turn);
        let (heard, snapshot) = next(&mut lines).await;
        assert_eq!((heard["content"].as_str(), snapshot), (Some(text), None));
        let (heard, snapshot) = next(&mut lines).await;
        assert_eq!(heard["type"], "complete");
        assert_eq!(snapshot.unwrap()["status"], "completed");
    }
}

#[tokio::test]
async fn an_extension_may_ask_about_its_chat_while_it_runs() {
    let setup = setup().await;
    assert!(setup.call("read", json!({})).await.unwrap_err().contains("stopped"));
    let lines = setup.host().await;
    assert_eq!(setup.call("read", json!({})).await.unwrap()["mode"], "autopilot");
    let servers = json!({ "servers": { "files": { "command": "files" } } });
    let settings = setup.dir.path().join("repo").join(".vscode");
    std::fs::create_dir(&settings).unwrap();
    std::fs::write(settings.join("mcp.json"), servers.to_string()).unwrap();
    let listed = setup.call("listMcpServers", json!({})).await.unwrap();
    let files = json!({ "name": "files", "status": "pending", "source": "workspace" });
    assert!(listed["servers"].as_array().unwrap().contains(&files), "{listed}");
    let empty = setup.call("ephemeralQuery", json!({ "question": " " })).await.unwrap_err();
    assert!(empty.contains("non-empty prompt"), "{empty}");

    setup.change(json!({ "archived": true }));
    let gone = setup.call("listMcpServers", json!({})).await.unwrap_err();
    assert!(gone.contains("archived"), "{gone}");
    drop(lines);
    let stopped = async {
        while setup.call("read", json!({})).await.is_ok() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), stopped).await.unwrap();
}

#[tokio::test]
async fn an_extension_may_use_the_tools_of_its_chat_that_only_read() {
    let setup = setup().await;
    let _lines = setup.host().await;
    let listed = setup.call("getToolMetadata", json!({})).await.unwrap();
    let names: Vec<_> = listed["tools"].as_array().unwrap().iter().map(|t| &t["name"]).collect();
    assert!(names.contains(&&json!("get_conversation")), "{names:?}");
    assert!(!names.contains(&&json!("write_artifact")), "{names:?}");

    let read = json!({ "name": "get_conversation", "arguments": { "processId": "c1" } });
    let result = setup.call("executeTool", read.clone()).await.unwrap();
    assert_eq!(result["resultType"], "success", "{result}");
    assert!(result["textResultForLlm"].as_str().unwrap().contains("Long ago"), "{result}");
    let write = json!({ "name": "write_artifact", "arguments": {} });
    let refused = setup.call("executeTool", write).await.unwrap_err();
    assert_eq!(refused, "Extension tool is unavailable: write_artifact");
    let script = json!({ "code": "1", "tools": ["write_artifact"] });
    let refused = setup.call("runScript", script).await.unwrap();
    assert_eq!([&refused["ok"], &refused["code"]], [&json!(false), &json!("tool-not-allowed")]);

    // Nobody is there to say yes.
    let settings = setup.dir.path().join("repos").join("ws");
    std::fs::create_dir_all(&settings).unwrap();
    let asks = json!({ "approvalRequiredLlmTools": ["get_conversation"] });
    std::fs::write(settings.join("preferences.json"), asks.to_string()).unwrap();
    let denied = setup.call("executeTool", read).await.unwrap();
    assert_eq!(denied["resultType"], "denied", "{denied}");
}

#[tokio::test]
async fn a_canvas_comes_from_the_folders_of_a_chat_that_may_write() {
    let setup = setup().await;
    let repo = setup.dir.path().join("repo");
    let body = json!({ "workspaceId": "ws", "chatId": "c1" });
    let found = setup.ask("canvas-extension-source", body.clone()).await.unwrap();
    let real = |path: &Path| std::fs::canonicalize(path).unwrap();
    assert_eq!(real(Path::new(found["cwd"].as_str().unwrap())), real(&repo));
    assert_eq!(found["roots"][0], json!(repo));

    let repo_id = json!({ "repoId": "ws" });
    let folders = rpc::query(&setup.node, "canvas-extension-folders", &repo_id);
    let folders = folders.await.unwrap();
    assert_eq!(folders[0]["directory"], json!(repo.join(".github").join("extensions")));
    assert_eq!(folders[1]["ownerWorkspaceId"], "global");

    setup.change(json!({ "workingDirectory": setup.dir.path() }));
    let outside = setup.ask("canvas-extension-source", body.clone()).await.unwrap_err();
    assert!(outside.contains("working directory"), "{outside}");
    let metadata = json!({ "type": "chat", "mode": "ask", "workspaceId": "ws" });
    setup.change(json!({ "metadata": metadata }));
    let refused = setup.ask("canvas-extension-source", body).await.unwrap_err();
    assert!(refused.contains("write-capable"), "{refused}");
}

/// Touches `beat` as long as it lives, and never joins.
const BEATS: &str = "import { writeFileSync } from 'node:fs';
setInterval(() => writeFileSync('beat', String(Date.now())), 20);";

#[tokio::test]
async fn an_extension_stops_with_its_chat_and_with_the_setting() {
    if std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("skipped: node not found");
        return;
    }
    let setup = setup().await;
    // A resolver that changes nothing.
    let resolver = setup.dir.path().join("server").join("canvas-extensions");
    std::fs::create_dir_all(&resolver).unwrap();
    std::fs::write(resolver.join("coc-sdk-resolver.mjs"), "").unwrap();
    let extension = setup.dir.path().join("repo/.github/extensions/beats");
    std::fs::create_dir_all(&extension).unwrap();
    std::fs::write(extension.join("extension.mjs"), BEATS).unwrap();
    setup.own.start_extensions("node".as_ref(), false).await;
    let beats = || std::fs::read_to_string(setup.dir.path().join("repo").join("beat")).ok();
    let limit = Duration::from_secs(20);

    for by_setting in [false, true] {
        // Asking for a command starts the chat's extensions.
        let node = setup.node.clone();
        let command = tokio::spawn(async move {
            let body = json!({ "workspaceId": "ws", "chatId": "c1", "name": "x", "args": "" });
            let mut lines = rpc::stream(&node, "canvas-command", &body).await.unwrap();
            lines.next::<Value>().await
        });
        let before = beats();
        let started = async {
            while beats() == before {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(limit, started).await.expect("the extension starts");
        if by_setting {
            let settings = setup.stores.settings.as_ref().unwrap();
            let off = ("canvasExtensions.enabled".to_owned(), Js::Bool(false));
            settings.update(&[off], &[]).unwrap();
        } else {
            setup.change(json!({ "archived": true }));
            setup.own.hear("chat-changed", &json!({ "chatId": "c1" })).await;
        }
        let stopped = async {
            loop {
                let last = beats();
                tokio::time::sleep(Duration::from_millis(500)).await;
                if beats() == last {
                    return;
                }
            }
        };
        tokio::time::timeout(limit, stopped).await.expect("the extension stops");
        let _ = command.await.unwrap();
        setup.change(json!({ "archived": false }));
    }
}
