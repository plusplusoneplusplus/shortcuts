//! What the sandboxes ask when no Node server runs (`own_sandboxes.rs`). That
//! a server without Node makes, closes, restores and purges them as Node does
//! is coc's `test/conformance/rust-front-sandbox-owner.conformance.test.ts`;
//! here is what keeps a sandbox that is in use from closing, and what an ended
//! turn leaves on its record.

use std::sync::Arc;
use std::time::Duration;

use coc_api::v1::peer_service_stream_response::Item;
use coc_api::v1::PeerServiceStreamRequest;
use coc_base::store_owner::StoreOwners;
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{get_process_head_json, insert_process_json};
use coc_server::own_answers::OwnAnswers;
use coc_server::rpc::Upstream;
use coc_server::stores::Stores;
use hyper::header::HeaderValue;
use serde_json::{json, Value};

const AT: &str = "2026-01-01T00:00:00.000Z";

struct Setup {
    own: Arc<OwnAnswers>,
    stores: Stores,
    dir: tempfile::TempDir,
}

/// A server with the sandbox `sb1` and nothing else.
fn setup(config: Value) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap().to_owned();
    let config_file = dir.path().join("config.yaml");
    std::fs::write(&config_file, config.to_string()).unwrap();
    let config_file = config_file.to_str().unwrap().to_owned();
    let stores = Stores::for_owners(&StoreOwners::from_env(|_| Some("server".to_owned())).unwrap());
    stores.settings.as_ref().unwrap().open(&config_file, None).unwrap();
    stores.chats.as_ref().unwrap().open(&data).unwrap();
    let own = OwnAnswers::new(
        stores.clone(),
        Arc::default(),
        (data, config_file),
        "127.0.0.1".to_owned(),
        dir.path(),
        Default::default(),
    );
    let server = Setup { own: Arc::new(own.unwrap()), stores, dir };
    server.put(&server.record("ready"));
    server
}

impl Setup {
    fn database(&self) -> Database {
        self.stores.chats.as_ref().unwrap().get().unwrap()
    }

    fn records(&self) -> Documents {
        Documents::new(self.database(), "sandboxes").unwrap()
    }

    fn record(&self, status: &str) -> Value {
        let root = self.dir.path().join("sandboxes").join("sb1");
        json!({
            "id": "sb1", "title": "Mine", "status": status, "branch": "coc/sb1",
            "workspaceId": "sandbox-sb1", "rootPath": root, "createdAt": AT, "updatedAt": AT,
            "repos": [{
                "name": "app", "url": "https://github.com/acme/app", "path": root.join("app"),
                "readOnly": false,
            }],
        })
    }

    fn put(&self, record: &Value) {
        self.records().put("_server", "sb1", &record.to_string(), 0).unwrap();
    }

    fn chat(&self, id: &str, workspace: &str, status: &str, timeline: Value) {
        let chat = json!({
            "id": id, "type": "chat", "status": status, "promptPreview": "Do it",
            "fullPrompt": "Do it", "startTime": AT,
            "endTime": (status != "running").then_some(AT),
            "metadata": { "type": "chat", "workspaceId": workspace },
        });
        let turn = json!({
            "role": "assistant", "content": "Done", "turnIndex": 0, "timestamp": AT,
            "timeline": timeline,
        });
        insert_process_json(&self.database(), &chat.to_string(), &json!([turn]).to_string())
            .unwrap();
    }

    fn is_kept(&self, chat: &str) -> bool {
        get_process_head_json(&self.database(), chat, true).unwrap().is_some()
    }

    fn status(&self, chat: &str) -> Value {
        let head = get_process_head_json(&self.database(), chat, true).unwrap().unwrap();
        serde_json::from_str::<Value>(&head).unwrap()["status"].take()
    }

    async fn ask(&self, name: &str, body: Value) -> Result<Value, String> {
        self.own.answer(name, &body).await.expect("answered without Node")
    }

    /// One operation of the engine: `{ok?}` or `{error}`.
    async fn engine(&self, op: &str, args: Value) -> Value {
        let request = json!({ "op": op, "args": args }).to_string();
        let answer = self.ask("sandbox-host", json!({ "request": request })).await.unwrap();
        serde_json::from_str(answer.as_str().unwrap()).unwrap()
    }
}

#[tokio::test]
async fn recovery_can_be_asked_again_without_changing_a_ready_sandbox() {
    let server = setup(json!({}));
    let nobody = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let node = Upstream { addr: nobody, secret: HeaderValue::from_static("s") };
    server.stores.sandboxes.as_ref().unwrap().connect(node);
    for _ in 0..2 {
        assert_eq!(
            server.ask("sandbox-recovered", json!({})).await.unwrap(),
            json!({"host": true})
        );
    }
    let record = server.records().get("_server", "sb1").unwrap().unwrap();
    let record: Value = serde_json::from_str(&record).unwrap();
    assert_eq!(record["status"], "ready");
}

#[tokio::test]
async fn a_sandbox_in_use_is_busy_and_one_that_cannot_be_read_is_an_error() {
    let server = setup(json!({ "terminal": { "enabled": false } }));
    let record = server.record("ready");
    let ask = |op: &'static str| server.engine(op, json!([record]));
    server.chat("elsewhere", "ws", "running", json!([]));
    server.chat("done", "sandbox-sb1", "completed", json!([]));
    assert_eq!(ask("isBusy").await, json!({ "ok": false }));
    assert_eq!(ask("isAutoBusy").await, json!({ "ok": false }));

    // A command that an ended chat left running keeps it from closing on its own.
    let work = server.stores.running_work.as_ref().unwrap();
    let this = json!([{ "id": "1", "command": "npm start", "pid": std::process::id() }]);
    work.left("done", &this);
    assert_eq!(work.chats(), ["done"]);
    assert_eq!(ask("isBusy").await, json!({ "ok": false }));
    assert_eq!(ask("isAutoBusy").await, json!({ "ok": true }));

    server.chat("going", "sandbox-sb1", "running", json!([]));
    assert_eq!(ask("isBusy").await, json!({ "ok": true }));

    // Its chats are unknown: every chat of the server, or none, would be wrong.
    for workspace in [Value::Null, json!("ws"), json!("sandbox-")] {
        let mut odd = record.clone();
        odd["workspaceId"] = workspace;
        for op in ["isBusy", "isAutoBusy", "lastActivity", "isResolved"] {
            let answer = server.engine(op, json!([odd])).await;
            assert!(answer["error"]["message"].is_string(), "{op}: {answer}");
        }
    }
    let unknown = server.engine("somethingNew", json!([])).await;
    let message = unknown["error"]["message"].as_str().unwrap();
    assert!(message.contains("somethingNew of a sandbox still needs"), "{message}");
}

#[tokio::test]
async fn only_the_chats_of_a_deleted_sandbox_are_purged() {
    let server = setup(json!({}));
    server.chat("mine", "sandbox-sb1", "completed", json!([]));
    server.chat("other", "ws", "completed", json!([]));
    let purge = |id: &'static str| server.ask("sandbox-purge-chats", json!({ "id": id }));
    let refused = purge("sb1").await.unwrap_err();
    assert_eq!(refused, "Only a deleted sandbox's chats can be purged");
    assert!(purge("none").await.is_err());
    assert!(purge("").await.is_err());
    // A record that names another repo must not delete that one's chats.
    for workspace in [Value::Null, json!("ws")] {
        let mut odd = server.record("removed");
        odd["workspaceId"] = workspace;
        server.put(&odd);
        assert_eq!(purge("sb1").await.unwrap_err(), "Sandbox \"sb1\" not found");
    }
    assert!(server.is_kept("mine") && server.is_kept("other"));
}

#[tokio::test]
async fn the_chats_of_a_sandbox_are_stopped() {
    let server = setup(json!({}));
    let stop = || server.ask("sandbox-stop-chats", json!({ "id": "sb1" }));
    server.chat("done", "sandbox-sb1", "completed", json!([]));
    server.chat("elsewhere", "ws", "running", json!([]));
    assert_eq!(stop().await.unwrap(), json!({}));
    server.chat("going", "sandbox-sb1", "running", json!([]));
    assert_eq!(stop().await.unwrap(), json!({}));
    assert_eq!(server.status("going"), "cancelled");
    assert_eq!(server.status("elsewhere"), "running");
}

#[tokio::test]
async fn setup_commands_run_in_the_checkout() {
    let server = setup(json!({}));
    let folder = server.dir.path().join("checkout");
    std::fs::create_dir(&folder).unwrap();
    let record = server.record("preparing");
    let run = |command: &'static str| server.engine("runSetup", json!([command, folder, record]));
    assert_eq!(run("echo made> made.txt").await["ok"]["ok"], true);
    assert!(folder.join("made.txt").exists());
    let failed = run("echo no luck&& exit 3").await;
    assert_eq!(failed["ok"]["ok"], false, "{failed}");
    assert!(failed["ok"]["output"].as_str().unwrap().contains("no luck"), "{failed}");
}

#[tokio::test]
async fn an_ended_turn_leaves_its_pull_request_on_the_sandbox() {
    let server = setup(json!({}));
    // The engine asks nothing here, and no Node server is there to hear of it.
    let nobody = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let node = Upstream { addr: nobody, secret: HeaderValue::from_static("s") };
    server.stores.sandboxes.as_ref().unwrap().connect(node);
    let recovered = server.ask("sandbox-recovered", json!({})).await.unwrap();
    assert_eq!(recovered, json!({ "host": true }));
    server.own.begin().await;

    let url = "https://github.com/acme/app/pull/7";
    let opened = json!([{ "type": "tool-complete", "timestamp": AT, "toolCall": {
        "id": "t1", "name": "bash", "args": { "command": "gh pr create --fill" },
        "result": url, "status": "completed", "startTime": AT,
    }}]);
    let stored = || {
        let record = server.records().get("_server", "sb1").unwrap().unwrap();
        serde_json::from_str::<Value>(&record).unwrap()["repos"][0]["pullRequest"].clone()
    };
    server.chat("going", "sandbox-sb1", "running", opened.clone());
    server.own.hear("chat-changed", &json!({ "chatId": "going" })).await;
    server.chat("elsewhere", "ws", "completed", opened.clone());
    server.own.hear("chat-changed", &json!({ "chatId": "elsewhere" })).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(stored(), Value::Null);

    server.chat("done", "sandbox-sb1", "completed", opened);
    server.own.hear("chat-changed", &json!({ "chatId": "done" })).await;
    let noted = async {
        while stored().is_null() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), noted).await.expect("noted");
    assert_eq!(stored()["url"], url);
}

#[tokio::test]
async fn the_server_that_a_sandbox_was_made_for_hears_of_its_chats() {
    let server = setup(json!({}));
    let links = server.stores.peer_channel.clone().unwrap();
    links.open_at("here", None, None).unwrap();
    let mut record = server.record("ready");
    record["origin"] = json!({ "server": "there", "project": "group-1" });
    server.put(&record);
    // A sandbox of a project here.
    record["id"] = json!("sb2");
    record["workspaceId"] = json!("sandbox-sb2");
    record["local"] = json!(true);
    server.records().put("_server", "sb2", &record.to_string(), 0).unwrap();
    server.own.begin().await;

    let (to, mut items) = tokio::sync::mpsc::channel(16);
    let request = PeerServiceStreamRequest { peer: "there".into(), ..Default::default() };
    tokio::spawn(async move { links.stream(request, to).await });
    let mut told = async || loop {
        let item = tokio::time::timeout(Duration::from_secs(3), items.recv()).await.ok()?;
        if let Some(Item::Event(event)) = item?.item {
            return Some(event.r#type);
        }
    };
    server.chat("mine", "sandbox-sb2", "running", json!([]));
    server.chat("elsewhere", "ws", "running", json!([]));
    for chat in ["mine", "elsewhere"] {
        server.own.hear("chat-changed", &json!({ "chatId": chat })).await;
    }
    assert_eq!(told().await, None);

    server.chat("theirs", "sandbox-sb1", "running", json!([]));
    for _ in 0..3 {
        server.own.hear("chat-changed", &json!({ "chatId": "theirs" })).await;
    }
    assert_eq!(told().await.as_deref(), Some("sandboxes.changed"));
    assert_eq!(told().await, None);
}

#[tokio::test]
async fn a_message_says_why_its_sandbox_cannot_come_back() {
    let server = setup(json!({}));
    let ask = |name: &'static str, id: &'static str| server.ask(name, json!({ "workspaceId": id }));
    // Any other repo has nothing to bring back.
    assert_eq!(ask("message-prepare", "ws").await.unwrap(), json!({}));
    let place = ask("queue-workspace", "ws").await.unwrap();
    assert!(place["cwd"].is_string() && place["sandbox"].is_null(), "{place}");

    let closed = "This thread's sandbox was closed. Start a new thread to continue.";
    let gone = json!({ "refused": closed, "status": 410, "code": "SANDBOX_CLOSED" });
    assert_eq!(ask("message-prepare", "sandbox-none").await.unwrap(), gone);
    let refused = json!({ "refused": closed });
    assert_eq!(ask("queue-workspace", "sandbox-none").await.unwrap(), refused);

    // Another server's sandbox, while hosting is off: its folder is not there.
    let off = ask("message-prepare", "sandbox-sb1").await.unwrap();
    let why = off["refused"].as_str().unwrap();
    assert!(why.starts_with("Could not restore this chat's sandbox: This server does not host"));
    assert_eq!((&off["status"], &off["code"]), (&json!(403), &json!("SANDBOX_RESTORE_FAILED")));
}

#[tokio::test]
async fn a_repo_is_not_cloned_with_another_sign_in_than_its_account() {
    let server = setup(json!({ "defaultProvider": "copilot" }));
    let account = json!({
        "id": "github:github.com:work", "provider": "github", "host": "github.com",
        "login": "work", "source": "pat", "addedAt": AT,
    });
    let accounts = json!({ "accounts": [account], "defaults": { "github.com": "work" } });
    std::fs::write(server.dir.path().join("accounts.json"), accounts.to_string()).unwrap();
    let project = server.dir.path().join("repos").join("group-p");
    std::fs::create_dir_all(&project).unwrap();
    let url = "https://github.com/acme/app";
    let file = json!({ "name": "P", "members": [], "remoteRepos": [{ "url": url }] });
    std::fs::write(project.join("group.json"), file.to_string()).unwrap();
    let body = json!({ "repoId": "group-p", "chatId": "c", "folder": project, "provider": "" });
    let context = server.ask("turn-context", body).await.unwrap();
    let failure = &context["cloneFailures"][0];
    let error = failure["error"].as_str().unwrap_or_else(|| panic!("{context}"));
    assert!(error.contains("\"work\"") && error.contains("not signed in"), "{error}");
    assert!(!server.dir.path().join("clones/github.com/acme").exists());
    let clones = server.ask("project-clones", json!({})).await.unwrap();
    let states: Vec<&Value> = clones["clones"].as_object().unwrap().values().collect();
    assert_eq!(states, [&json!({ "status": "failed", "error": error })]);
}
