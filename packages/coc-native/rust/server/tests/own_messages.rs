//! What a chat starts and sends when no Node server runs, with another CoC
//! server at the other end of the event channel.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common::remote::Remote;
use crate::common::{Answers, Front};
use coc_api::v1::PeerEvent;
use coc_native_core::chat_tools::image_ids_block;
use coc_native_core::peer_channel::{HandleFuture, Inbound, Options, Peer, PeerChannel};
use coc_native_core::remote_servers::identity::get_or_create;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::insert_process_json;
use coc_server::chat_database::ChatDatabase;
use coc_server::own_answers::OwnAnswers;
use coc_server::peer_links::PeerLinks;
use coc_server::remote_servers::RemoteServers;
use coc_server::sandboxes::Sandboxes;
use coc_server::services::sandbox_thread_asks::{Parts, ThreadStarts};
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use serde_json::{json, Value};

const LEAD: &str = "queue_lead";
const BOXED: &str = "queue_boxed";
const PROJECT: &str = "group-p";
const IMAGE: &str = "data:image/png;base64,iVBORw0KGgo=";

/// The other server: its answers by event type, and what it got.
#[derive(Clone, Default)]
struct There {
    answers: Arc<Mutex<HashMap<String, Value>>>,
    got: Arc<Mutex<Vec<(String, String, Value)>>>,
}

impl Inbound for There {
    fn handle(&self, _: &str, event: PeerEvent) -> HandleFuture {
        let payload = serde_json::from_str(&event.payload_json).unwrap();
        self.got.lock().unwrap().push((event.r#type.clone(), event.id, payload));
        let answer = self.answers.lock().unwrap().get(&event.r#type).map(Value::to_string);
        Box::pin(async move { Ok(answer) })
    }
}

impl There {
    fn says(&self, kind: &str, answer: Value) {
        self.answers.lock().unwrap().insert(kind.to_owned(), answer);
    }

    /// The first event of `kind`, once it came.
    async fn event(&self, kind: &str) -> (String, Value) {
        for _ in 0..500 {
            let got = self.got.lock().unwrap().iter().find(|got| got.0 == kind).cloned();
            if let Some((_, id, payload)) = got {
                return (id, payload);
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("no {kind} came");
    }
}

struct Server {
    own: OwnAnswers,
    chats: ChatDatabase,
    far: String,
    there: There,
    identity: String,
    _parts: (Front, PeerChannel, tempfile::TempDir),
}

/// A server with the project's own chat and the chat of a sandbox that the
/// server `there` asked for.
async fn start() -> Server {
    let data = tempfile::tempdir().unwrap();
    let folder = data.path().to_str().unwrap().to_owned();
    let config = data.path().join("config.yaml");
    std::fs::write(&config, "{}").unwrap();
    let identity = get_or_create(&folder).unwrap();
    let chats = ChatDatabase::default();
    chats.open(&folder).unwrap();
    let database = chats.get().unwrap();
    for (id, workspace, leads) in [(LEAD, PROJECT, true), (BOXED, "sandbox-s1", false)] {
        let chat = json!({
            "id": id, "type": "chat", "status": "running", "promptPreview": "Hi", "title": id,
            "startTime": "2026-01-01T00:00:00.000Z", "workingDirectory": folder,
            "metadata": { "type": "chat", "workspaceId": workspace, "orchestrator": leads, "timeZone": "America/Phoenix" },
        });
        let turn = json!([{
            "role": "user", "content": "Look", "timestamp": "2026-01-01T00:00:00.000Z",
            "turnIndex": 0, "timeline": [], "images": [IMAGE],
        }]);
        insert_process_json(&database, &chat.to_string(), &turn.to_string()).unwrap();
    }
    let project = data.path().join("repos").join(PROJECT);
    std::fs::create_dir_all(&project).unwrap();
    let group = json!({
        "name": "P", "members": [], "orchestratorProcessId": LEAD,
        "repos": [{ "url": "https://github.com/acme/app" }],
    });
    std::fs::write(project.join("group.json"), group.to_string()).unwrap();
    let boxed = json!({
        "id": "s1", "workspaceId": "sandbox-s1", "status": "ready", "local": false, "repos": [],
        "origin": { "server": "there", "project": "group-theirs" },
        "createdAt": "2026-01-01T00:00:00.000Z",
    });
    let sandboxes = Documents::new(database, "sandboxes").unwrap();
    sandboxes.put("_server", "s1", &boxed.to_string(), 0).unwrap();

    let links = PeerLinks::default();
    links.open_at(&identity, None, Some(Duration::from_millis(200))).unwrap();
    let sandboxes = Sandboxes::new(chats.clone());
    let servers = RemoteServers::new(chats.clone(), Default::default());
    let starts = ThreadStarts::new(Parts {
        chats: chats.clone(),
        sandboxes: sandboxes.clone(),
        queues: TaskQueues::new(chats.clone()),
        transforms: None,
        servers: servers.clone(),
        links: links.clone(),
    });
    let stores = Stores {
        chats: Some(chats.clone()),
        sandboxes: Some(sandboxes),
        remote_servers: Some(servers),
        peer_channel: Some(links),
        thread_starts: Some(starts),
        settings: Some(Default::default()),
        ..Stores::default()
    };
    let settings = stores.settings.as_ref().unwrap();
    settings.open(config.to_str().unwrap(), None).unwrap();
    let host = json!({
        "label": "Far box", "reachable": true, "firstChatOnHost": true, "identity": "there",
        "origin": identity, "reports": true,
    });
    let answers = Answers::from([
        ("sandbox-context", json!({ "host": true, "enabled": false }).into()),
        (
            "sandbox-thread-host",
            json!({ "threads": true, "machine": "Lab", "host": host.to_string() }).into(),
        ),
        ("sandbox-thread-extras", json!({ "extras": "{}" }).into()),
    ]);
    let own = OwnAnswers::new(
        stores.clone(),
        Arc::default(),
        (folder, config.to_str().unwrap().to_owned()),
        "127.0.0.1".to_owned(),
        data.path(),
        Default::default(),
    )
    .unwrap();
    let front = Front::start_with("SANDBOX_SERVICE", stores, answers, None).await;

    let remote = Remote::start("there").await;
    front.store("remote_servers/open", json!({})).await;
    let address = format!("http://127.0.0.1:{}", remote.port);
    let input = json!({ "input": { "kind": "url", "label": "Far box", "url": address } });
    let added = front.store("remote_servers/create", input).await;
    let far = added["result"]["value"]["id"].as_str().unwrap().to_owned();
    let mut options = Options::new("there", None);
    options.retry_max = Duration::from_millis(200);
    let there = There::default();
    let other = PeerChannel::open(options, Arc::new(there.clone())).unwrap();
    other.set_peers(vec![Peer { identity: identity.clone(), url: front.url() }]);
    let server = Server { own, chats, far, there, identity, _parts: (front, other, data) };
    for (turn, chat) in [("lead", LEAD), ("boxed", BOXED)] {
        let request = json!({ "chatId": chat, "first": false, "mode": "ask", "payload": {} });
        let body = json!({ "turn": turn, "request": request });
        let opened = server.own.answer("turn-tools", &body).await.unwrap().unwrap();
        assert!(opened["error"].is_null(), "{opened}");
    }
    server
}

impl Server {
    async fn operation(&self, turn: &str, op: &str, args: Value) -> Value {
        let request = json!({ "op": op, "args": args }).to_string();
        let call = json!({ "turn": turn, "tool": "send_message", "request": request });
        let answer = self.own.answer("agent-tool-op", &call).await.unwrap().unwrap();
        serde_json::from_str(answer.as_str().unwrap()).unwrap()
    }

    fn rows(&self, collection: &'static str, id: &str) -> Value {
        let rows = Documents::new(self.chats.get().unwrap(), collection).unwrap();
        let row = rows.get(PROJECT, id).unwrap();
        row.map_or(Value::Null, |row| serde_json::from_str(&row).unwrap())
    }

    /// Messages the other server's project, once it is linked.
    async fn message_far(&self) -> Value {
        let message = json!({
            "serverId": self.far, "projectId": "group-far", "title": "Ask", "content": "Hello",
            "parent": { "workspaceId": PROJECT, "processId": LEAD },
        });
        let mut last = Value::Null;
        for _ in 0..500 {
            last = self.operation("lead", "projects.sendRemote", json!([message])).await;
            let why = last["ok"]["failed"]["message"].as_str().unwrap_or_default();
            if !why.contains("has not connected yet") && !why.contains("Could not reach") {
                return last;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never linked: {last}");
    }
}

fn image_id() -> String {
    let block = image_ids_block(&[IMAGE.to_owned()]);
    block.split('"').nth(1).unwrap().to_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_to_a_project_on_another_server_is_sent_once_and_its_reply_awaited() {
    let server = start().await;
    let failed = |message: &str| json!({ "ok": { "failed": { "message": message, "dispatchState": "not-started" } } });
    let older = "\"Far box\" runs an older CoC that cannot take messages from other projects. Update CoC on \"Far box\", then send the message again. Nothing was sent.";
    assert_eq!(server.message_far().await, failed(older));
    server.there.says("project.message.check", json!({ "refused": "It is closed." }));
    assert_eq!(server.message_far().await, failed("It is closed. Nothing was sent."));
    assert_eq!(server.rows("delegated-jobs", "ledger"), Value::Null);

    server.there.says("project.message.check", json!({ "chatId": "queue_far" }));
    let sent = server.message_far().await;
    let job = sent["ok"]["jobId"].as_str().unwrap();
    assert_eq!(
        sent["ok"],
        json!({ "serverIdentity": "there", "processId": "queue_far", "jobId": job })
    );
    let (id, message) = server.there.event("project.message").await;
    let expected = json!({ "project": "group-far", "content": "Hello", "workspaceId": PROJECT });
    assert_eq!((id.as_str(), message), (job, expected));
    let kept = &server.rows("delegated-jobs", "ledger")[0];
    let child = json!({
        "workspaceId": "group-far", "processId": "queue_far", "serverId": server.far,
        "requestId": job,
    });
    assert_eq!((&kept["id"], &kept["child"]), (&json!(job), &child), "{kept}");
    assert_eq!(kept["parent"], json!({ "workspaceId": PROJECT, "processId": LEAD }));
    let remote = &kept["remote"];
    assert_eq!(remote["originServerIdentity"], json!(server.identity), "{kept}");
    assert_eq!((&remote["serverIdentity"], &remote["requestId"]), (&json!("there"), &json!(job)));
    assert!(kept.get("terminal").is_none(), "{kept}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_that_its_chat_never_got_is_not_awaited() {
    let server = start().await;
    let job = json!({
        "id": "project-message-1", "kind": "project-message", "title": "Ask",
        "parent": { "workspaceId": PROJECT, "processId": LEAD },
        "child": {
            "workspaceId": "group-other", "processId": "queue_o", "requestId": "project-message-1",
        },
    });
    let done = server.operation("lead", "projects.register", json!([job])).await;
    assert_eq!(done, json!({}));
    assert!(server.rows("delegated-jobs", "ledger")[0].get("terminal").is_none());
    let args = json!([PROJECT, "project-message-1", "it is gone"]);
    assert_eq!(server.operation("lead", "projects.abandon", args).await, json!({}));
    let kept = server.rows("delegated-jobs", "ledger")[0].clone();
    let result = &kept["terminal"]["result"];
    assert_eq!((&result["outcome"], &result["reason"]), (&json!("failed"), &json!("it is gone")));
    assert_eq!(kept["terminal"]["delivery"]["state"], "failed", "{kept}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_of_another_server_writes_to_its_project() {
    let server = start().await;
    let sent = server.operation("boxed", "origin.send", json!(["project", "Done?"])).await;
    assert_eq!(sent, json!({}));
    let (_, message) = server.there.event("thread.message").await;
    let expected = json!({
        "project": "group-theirs", "sandboxId": "s1", "target": "project", "content": "Done?",
        "from": { "chatId": BOXED, "title": BOXED },
    });
    assert_eq!(message, expected);
    // The project's own chat has no such server.
    let refused = server.operation("lead", "origin.send", json!(["project", "Done?"])).await;
    assert_eq!(refused["error"]["message"], "the chat is not in a sandbox");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_starts_on_another_server_with_the_chats_images() {
    let server = start().await;
    server.there.says("project.message.check", json!({ "refused": "no" }));
    server.message_far().await;
    let sandbox = json!({ "id": "sb1", "workspaceId": "sandbox-sb1", "status": "preparing" });
    server.there.says("thread.start", json!({ "sandbox": sandbox }));
    let start = |images: Value| {
        json!([{
            "projectId": PROJECT, "parentProcessId": LEAD, "requireSandbox": true,
            "content": "Fix it", "mode": "autopilot", "title": "Fix", "serverId": server.far,
            "repos": [{ "url": "https://github.com/acme/app" }], "imageIds": images,
        }])
    };
    let refused = server.operation("lead", "threads.start", start(json!(["img_0"]))).await;
    let why = refused["error"]["message"].as_str().unwrap();
    assert!(why.contains("attachment id: img_0"), "{refused}");
    assert!(!server.there.got.lock().unwrap().iter().any(|got| got.0 == "thread.start"));

    let started = server.operation("lead", "threads.start", start(json!([image_id()]))).await;
    let thread = &started["ok"];
    assert_eq!(
        (&thread["title"], &thread["sandboxId"]),
        (&json!("Fix"), &json!("sb1")),
        "{started}"
    );
    let (_, asked) = server.there.event("thread.start").await;
    assert_eq!(asked["firstChat"]["timeZone"], "America/Phoenix", "{asked}");
    let files = &asked["firstChat"]["attachments"];
    assert_eq!(files[0]["dataUrl"], IMAGE, "{asked}");
    assert_eq!(files.as_array().unwrap().len(), 1);
    let link = server.rows("remote-project-chats", thread["id"].as_str().unwrap());
    assert_eq!((&link["state"], &link["parentProcessId"]), (&json!("preparing"), &json!(LEAD)));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ralph_session_that_cannot_start_says_why() {
    let server = start().await;
    let asked = json!([{ "goalSpec": "Go", "workspaceId": "ws", "aiSelection": {} }]);
    let launched = server.operation("lead", "ralph.launch", asked).await;
    assert_eq!(launched["ok"]["ok"], false, "{launched}");
    let why = launched["ok"]["error"].as_str().unwrap();
    assert!(why.contains("runs without Node, which starting a Ralph session"), "{why}");
}
