//! The threads of a project on another server: listed over the event channel
//! for `ListSandboxThreads`, and their finished runs handed back to the chat
//! that started them, when this server starts the threads.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::v1::PeerEvent;
use coc_native_core::peer_channel::{HandleFuture, Inbound, Options, Peer, PeerChannel};
use coc_native_core::store::documents::Documents;
use coc_server::chat_database::ChatDatabase;
use coc_server::peer_links::PeerLinks;
use coc_server::remote_servers::RemoteServers;
use coc_server::sandboxes::Sandboxes;
use coc_server::services::sandbox_thread_asks::{Parts, ThreadStarts};
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use common::remote::Remote;
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};

const ENDED: &str = "2026-12-24T08:00:00.000Z";

/// The other server: one sandbox of the project, whose chat `c1` failed.
#[derive(Clone, Default)]
struct There {
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

impl Inbound for There {
    fn handle(&self, _: &str, event: PeerEvent) -> HandleFuture {
        let call: Value = serde_json::from_str(&event.payload_json).unwrap();
        let body = BASE64_STANDARD.decode(call["body"].as_str().unwrap_or_default()).unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap_or_default();
        let method =
            call["path"].as_str().unwrap_or_default().rsplit('/').next().unwrap().to_owned();
        self.calls.lock().unwrap().push((method.clone(), body.clone()));
        let answer = match method.as_str() {
            "ListSandboxes" => {
                let chat =
                    json!({ "chatId": "c1", "status": "failed", "title": "Fix", "endTime": ENDED });
                let sandbox = json!({
                    "id": "sb1", "title": "Fix", "state": "SANDBOX_STATE_READY", "workspaceId": "sandbox-sb1",
                    "branch": "coc/fix", "chats": [chat], "createdAt": "2026-12-24T07:00:00Z",
                    "origin": { "server": "here", "project": "group-p" },
                });
                json!({ "sandboxes": [sandbox] })
            }
            "GetChat" => {
                let detail = json!({ "status": "failed", "error": "boom", "endedAt": ENDED });
                json!({ "chat": { "id": body["id"], "detail": detail } })
            }
            "ListMessages" => {
                // As a server stores them: the run's message, then its reply just before it ended.
                let asked = json!({
                    "role": "TURN_ROLE_USER", "content": "Fix it", "timestamp": "2026-12-24T07:59:00.000Z",
                });
                let reply = json!({
                    "role": "TURN_ROLE_ASSISTANT", "content": "It broke.", "timestamp": "2026-12-24T07:59:59.990Z",
                });
                json!({ "messages": [{ "id": "m0", "turn": asked }, { "id": "m1", "turn": reply }] })
            }
            "DeleteSandbox" => json!({}),
            _ => {
                let why = format!("{method} cannot be called from another server");
                return Box::pin(async move { Err(why) });
            }
        };
        let body = BASE64_STANDARD.encode(answer.to_string());
        let answer = json!({ "status": 200, "header": {}, "trailer": {}, "body": body });
        Box::pin(async move { Ok(Some(answer.to_string())) })
    }
}

struct Server {
    front: Front,
    threads: Documents,
    starts: ThreadStarts,
    there: There,
    _other: PeerChannel,
    _remote: Remote,
    _data: tempfile::TempDir,
}

/// A server that knows `Far box`, is linked to it, and started thread `rt1` there.
async fn start() -> Server {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let threads = Documents::new(chats.get().unwrap(), "remote-project-chats").unwrap();
    let links = PeerLinks::default();
    links.open_at("here", None, Some(Duration::from_millis(200))).unwrap();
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
        chats: Some(chats),
        sandboxes: Some(sandboxes),
        remote_servers: Some(servers),
        peer_channel: Some(links),
        thread_starts: Some(starts.clone()),
        ..Stores::default()
    };
    let reported = json!({ "state": "reported" }).to_string();
    let answers = Answers::from([
        ("sandbox-context", json!({ "host": true, "enabled": false }).into()),
        ("sandbox-thread-host", json!({ "threads": true, "machine": "Near" }).into()),
        ("sandbox-thread-report", NodeAnswer::from(json!({ "outcome": reported }))),
        ("sandbox-thread-reports-end", json!({}).into()),
        ("sandbox-threads-listed", json!({}).into()),
    ]);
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
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    let link = json!({
        "id": "rt1", "projectId": "group-p", "serverId": far, "sandboxId": "sb1",
        "workspaceId": "sandbox-sb1", "title": "Fix", "state": "started", "processId": "c1",
        "parentProcessId": "p1", "report": { "state": "watching" },
        "createdAt": "2026-12-24T07:00:00.000Z", "updatedAt": "2026-12-24T07:00:00.000Z",
    });
    threads.put("group-p", "rt1", &link.to_string(), 0).unwrap();
    Server { front, threads, starts, there, _other: other, _remote: remote, _data: data }
}

impl Server {
    fn asked(&self, method: &str) -> Vec<Value> {
        let calls = self.there.calls.lock().unwrap();
        calls.iter().filter(|(name, _)| name == method).map(|(_, body)| body.clone()).collect()
    }

    /// The project's threads, once its server's sandboxes are listed.
    async fn listed(&self) -> Value {
        for _ in 0..300 {
            let listed = self
                .front
                .rpc("SandboxService/ListSandboxThreads", json!({ "projectId": "group-p" }))
                .await;
            if listed["threads"][0]["online"] == true {
                return listed;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let last = self
            .front
            .rpc("SandboxService/ListSandboxThreads", json!({ "projectId": "group-p" }))
            .await;
        panic!("never listed: {last} {:?}", self.front.node_got());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_threads_on_another_server_are_listed_over_the_channel_and_removed_there() {
    let server = start().await;
    let listed = server.listed().await;
    let thread = &listed["threads"][0];
    assert_eq!(thread["id"], "rt1", "{listed}");
    assert_eq!(thread["chatId"], "c1", "{listed}");
    let origin = server.asked("ListSandboxes").last().cloned().unwrap();
    assert_eq!(origin, json!({ "origin": "here:group-p" }));
    let got = server.front.node_got();
    assert!(
        !got.iter().any(|(path, _)| path.ends_with("/query/sandbox-threads")),
        "read here, not by Node"
    );

    let removed = json!({ "projectId": "group-p", "id": "rt1" });
    server.front.rpc("SandboxService/DeleteSandboxThread", removed).await;
    assert_eq!(server.threads.get("group-p", "rt1").unwrap(), None);
    assert_eq!(server.asked("DeleteSandbox"), vec![json!({ "id": "sb1", "purge": true })]);
    let got = server.front.node_got();
    assert!(
        got.iter().any(|(path, _)| path.ends_with("/event/sandbox-thread-changed")),
        "Node forgets it"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_that_ended_on_another_server_goes_back_to_its_chat_once() {
    let server = start().await;
    server.listed().await;
    server.front.node_got();
    server.front.store("sandboxes/host-changed", json!({ "from": "there" })).await;
    let mut offered = vec![];
    for _ in 0..200 {
        let got = server.front.node_got();
        offered.extend(
            got.into_iter().filter(|(path, _)| path.ends_with("/query/sandbox-thread-report")),
        );
        if !offered.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(offered.len(), 1, "{offered:?}");
    let body: Value = serde_json::from_str(&offered[0].1).unwrap();
    let report: Value = serde_json::from_str(body["report"].as_str().unwrap()).unwrap();
    assert_eq!(report["parentProcessId"], "p1", "{report}");
    assert_eq!(
        (&report["outcome"], &report["reason"]),
        (&json!("failed"), &json!("boom")),
        "{report}"
    );
    assert_eq!(report["summary"], "It broke.", "{report}");
    assert_eq!(server.asked("ListMessages").len(), 1, "its final reply is read");

    // Delivered: a later pass offers it no more.
    server.front.store("sandboxes/host-changed", json!({ "from": "there" })).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let again = server.front.node_got();
    assert!(
        !again.iter().any(|(path, _)| path.ends_with("/query/sandbox-thread-report")),
        "{again:?}"
    );
    let link: Value =
        serde_json::from_str(&server.threads.get("group-p", "rt1").unwrap().unwrap()).unwrap();
    assert_eq!(link["reportKey"], report["key"], "{link}");
}

/// `thread.run` without Node: the run goes into its thread's ledger, only from
/// the server that runs the thread, and the report pass hands it back.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_told_by_its_server_is_kept_and_handed_back() {
    let server = start().await;
    server.listed().await;
    server.front.node_got();
    let reports = server.starts.reports();
    let link = || -> Value {
        serde_json::from_str(&server.threads.get("group-p", "rt1").unwrap().unwrap()).unwrap()
    };
    let chat = json!({ "processId": "c1", "status": "failed", "endTime": ENDED, "title": "Fix" });
    let run = coc_native_core::ralph::json::Js::from_value(&json!({
        "sandbox": { "id": "sb1", "chats": [chat] },
        "result": { "reply": "It broke.", "error": "boom" },
    }));
    let before = link();
    // Another server can't tell this one's run.
    assert_eq!(reports.run_ended("group-p", run.clone(), "elsewhere").await, Ok(true));
    assert_eq!(link(), before);
    assert_eq!(reports.run_ended("group-p", run.clone(), "there").await, Ok(true));
    assert_ne!(link(), before, "the run is in the thread's ledger");
    let mut offered = vec![];
    for _ in 0..200 {
        let got = server.front.node_got();
        offered.extend(
            got.into_iter().filter(|(path, _)| path.ends_with("/query/sandbox-thread-report")),
        );
        if !offered.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(offered.len(), 1, "{offered:?}");
    let body: Value = serde_json::from_str(&offered[0].1).unwrap();
    let report: Value = serde_json::from_str(body["report"].as_str().unwrap()).unwrap();
    assert_eq!(report["parentProcessId"], "p1", "{report}");

    // A thread still starting here waits for its run.
    let mut starting = before.clone();
    starting["state"] = json!("preparing");
    starting["processId"] = Value::Null;
    server.threads.put("group-p", "rt1", &starting.to_string(), 0).unwrap();
    assert_eq!(reports.run_ended("group-p", run, "there").await, Ok(false));
}
