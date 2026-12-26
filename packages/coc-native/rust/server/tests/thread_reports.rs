//! The threads of a project on another server: listed over the event channel
//! for `ListSandboxThreads`, and their finished runs handed back to the chat
//! that started them, when this server starts the threads.

mod common;

use std::sync::{Arc, Mutex, OnceLock};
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
use coc_server::services::sandbox_thread_reports::{Parts as ReportParts, ThreadReports};
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use common::remote::Remote;
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};

/// The end of the runs: one minute before the test run began, so the runs stay
/// recent for the ledger's limit. All other times are given as a distance to it.
fn ended() -> &'static str {
    static END: OnceLock<String> = OnceLock::new();
    END.get_or_init(|| time_text(chrono::Utc::now() - chrono::Duration::minutes(1)))
}

fn time_text(at: chrono::DateTime<chrono::Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The end of the runs, `ms` milliseconds earlier.
fn before_end(ms: i64) -> String {
    let end = chrono::DateTime::parse_from_rfc3339(ended()).unwrap().with_timezone(&chrono::Utc);
    time_text(end - chrono::Duration::milliseconds(ms))
}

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
                let chat = json!({ "chatId": "c1", "status": "failed", "title": "Fix", "endTime": ended() });
                let sandbox = json!({
                    "id": "sb1", "title": "Fix", "state": "SANDBOX_STATE_READY", "workspaceId": "sandbox-sb1",
                    "branch": "coc/fix", "chats": [chat], "createdAt": before_end(3600000),
                    "origin": { "server": "here", "project": "group-p" },
                });
                json!({ "sandboxes": [sandbox] })
            }
            "GetChat" => {
                let detail = json!({ "status": "failed", "error": "boom", "endedAt": ended() });
                json!({ "chat": { "id": body["id"], "detail": detail } })
            }
            "ListMessages" => {
                // As a server stores them: the run's message, then its reply just before it ended.
                let asked = json!({
                    "role": "TURN_ROLE_USER", "content": "Fix it", "timestamp": before_end(60000),
                });
                let reply = json!({
                    "role": "TURN_ROLE_ASSISTANT", "content": "It broke.", "timestamp": before_end(10),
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
    parts: ReportParts,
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
    let parts =
        ReportParts { chats: chats.clone(), servers: servers.clone(), links: links.clone() };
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
        "createdAt": before_end(3600000), "updatedAt": before_end(3600000),
    });
    threads.put("group-p", "rt1", &link.to_string(), 0).unwrap();
    Server { front, threads, starts, parts, there, _other: other, _remote: remote, _data: data }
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
    let chat = json!({ "processId": "c1", "status": "failed", "endTime": ended(), "title": "Fix" });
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

fn ended_payload(at: &str, reply: &str) -> coc_native_core::ralph::json::Js {
    coc_native_core::ralph::json::Js::from_value(&json!({
        "sandbox": { "id": "sb1", "workspaceId": "sandbox-sb1", "chats": [{
            "processId": "c1", "status": "failed", "endTime": at, "title": "Fix",
        }] },
        "result": { "reply": reply, "error": "boom" },
    }))
}

async fn offered(server: &Server, count: usize) -> Vec<Value> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut reports = vec![];
        loop {
            reports.extend(
                server
                    .front
                    .node_got()
                    .into_iter()
                    .filter(|(path, _)| path.ends_with("/query/sandbox-thread-report"))
                    .map(|(_, body)| {
                        let body: Value = serde_json::from_str(&body).unwrap();
                        serde_json::from_str::<Value>(body["report"].as_str().unwrap()).unwrap()
                    }),
            );
            let link: Value =
                serde_json::from_str(&server.threads.get("group-p", "rt1").unwrap().unwrap())
                    .unwrap();
            let empty = link["reportPendingRuns"].as_array().is_none_or(Vec::is_empty);
            if reports.len() >= count && empty {
                return reports;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the project should get the committed runs within seconds")
}

/// The ledger is committed before the reporter runs. Recreate the receiver
/// between that commit and its report, replay both events, and also list the
/// same run. Only one report for each run may leave the ledger, oldest first.
#[tokio::test]
async fn events_and_listings_share_the_durable_ledger_across_a_receiver_restart() {
    let server = start().await;
    server.listed().await;
    server.front.node_got();
    let receiver = ThreadReports::new(server.parts.clone());
    let first = ended_payload(&before_end(60000), "One");
    let second = ended_payload(ended(), "Two");
    receiver.run_ended("group-p", first.clone(), "there").await.unwrap();
    receiver.run_ended("group-p", second.clone(), "there").await.unwrap();
    drop(receiver);

    let reopened = ChatDatabase::default();
    reopened.open(server._data.path().to_str().unwrap()).unwrap();
    let recovered = ThreadReports::new(ReportParts { chats: reopened, ..server.parts.clone() });
    recovered.run_ended("group-p", first.clone(), "there").await.unwrap();
    recovered.run_ended("group-p", second.clone(), "there").await.unwrap();
    let read = || -> Value {
        serde_json::from_str(&server.threads.get("group-p", "rt1").unwrap().unwrap()).unwrap()
    };
    assert_eq!(read()["reportPendingRuns"].as_array().unwrap().len(), 2);
    // This report pass lists c1 too. Its listed end must not add a third run.
    server.starts.reports().report().await;
    let reports = offered(&server, 2).await;
    assert_eq!(
        reports.iter().map(|report| report["summary"].clone()).collect::<Vec<_>>(),
        vec![json!("One"), json!("Two")]
    );
    // A crash after reporting, and a lost event acknowledgement, also replay safely.
    let restarted = ThreadReports::new(server.parts.clone());
    restarted.run_ended("group-p", first, "there").await.unwrap();
    restarted.run_ended("group-p", second, "there").await.unwrap();
    server.starts.reports().report().await;
    assert!(server
        .front
        .node_got()
        .iter()
        .all(|(path, _)| !path.ends_with("/query/sandbox-thread-report")));
}

#[tokio::test]
async fn local_listings_cannot_pass_two_runs_still_in_the_senders_outbox() {
    let server = start().await;
    let group = server._data.path().join("repos/group-p");
    std::fs::create_dir_all(&group).unwrap();
    std::fs::write(group.join("group.json"), "{}").unwrap();
    let database = server.parts.chats.get().unwrap();
    let mut link: Value =
        serde_json::from_str(&server.threads.get("group-p", "rt1").unwrap().unwrap()).unwrap();
    link["serverId"] = json!("local");
    server.threads.put("group-p", "rt1", &link.to_string(), 0).unwrap();
    let record = json!({
        "id": "sb1", "status": "ready", "workspaceId": "sandbox-sb1", "repos": [],
        "local": true, "origin": { "server": "here", "project": "group-p" },
    });
    Documents::new(database.clone(), "sandboxes")
        .unwrap()
        .put("_server", "sb1", &record.to_string(), 0)
        .unwrap();
    let process = json!({
        "id": "c1", "type": "chat", "status": "failed", "endTime": before_end(60000), "error": "boom",
        "startTime": before_end(3600000), "promptPreview": "Fix",
        "metadata": { "workspaceId": "sandbox-sb1" },
    });
    let turns = json!([
        { "role": "user", "content": "Fix", "timestamp": before_end(120000), "turnIndex": 0 },
        { "role": "assistant", "content": "First local answer", "timestamp": before_end(60000), "turnIndex": 1 },
    ]);
    coc_native_core::store::process_ops::insert_process_json(
        &database,
        &process.to_string(),
        &turns.to_string(),
    )
    .unwrap();
    database.transaction(|| coc_server::thread_runs::capture(&database, "c1")).unwrap();
    use coc_native_core::store::process_ops::{insert_turn_json, update_process_json};
    database
        .transaction(|| {
            insert_turn_json(&database, "c1", &json!({
            "role": "user", "content": "Again", "timestamp": before_end(59000), "turnIndex": 2,
        }).to_string())?;
            insert_turn_json(&database, "c1", &json!({
            "role": "assistant", "content": "Local answer", "timestamp": ended(), "turnIndex": 3,
        }).to_string())?;
            update_process_json(
                &database,
                "c1",
                &json!({ "endTime": ended() }).to_string(),
                &["endTime".into()],
            )?;
            coc_server::thread_runs::capture(&database, "c1")
        })
        .unwrap();
    let stores = Stores {
        chats: Some(server.parts.chats.clone()),
        thread_starts: Some(server.starts.clone()),
        ..Stores::default()
    };
    // Let the listing win the race against the sender. It sees only run two.
    server.starts.reports().report().await;
    let reports = offered(&server, 2).await;
    // The sender and another listing find the same runs after reporting.
    coc_server::thread_runs::Sender::new(stores).drain().await.unwrap();
    server.starts.reports().report().await;
    assert_eq!(reports.len(), 2, "{reports:?}");
    assert_eq!(reports[0]["summary"], "First local answer");
    assert_eq!(reports[1]["summary"], "Local answer");
    assert_eq!(reports[0]["serverIdentity"], "here");
    assert!(server
        .front
        .node_got()
        .iter()
        .all(|(path, _)| !path.ends_with("/query/sandbox-thread-report")));
}

#[tokio::test]
async fn an_event_after_the_listing_reported_the_run_cannot_report_it_again() {
    let server = start().await;
    server.listed().await;
    server.front.node_got();
    server.starts.reports().report().await;
    let reports = offered(&server, 1).await;
    assert_eq!(reports.len(), 1);
    let receiver = ThreadReports::new(server.parts.clone());
    receiver.run_ended("group-p", ended_payload(ended(), "It broke."), "there").await.unwrap();
    server.starts.reports().report().await;
    let link: Value =
        serde_json::from_str(&server.threads.get("group-p", "rt1").unwrap().unwrap()).unwrap();
    assert!(link["reportPendingRuns"].as_array().is_none_or(Vec::is_empty));
    assert!(server
        .front
        .node_got()
        .iter()
        .all(|(path, _)| !path.ends_with("/query/sandbox-thread-report")));
}

/// Node still observes an end with no reply turn, then sees the next run start.
/// Use its actual runSeen rule to make that delayed duplicate, whose reply is
/// empty. It must neither overwrite Rust's reply nor enter the ledger again.
#[tokio::test]
async fn rust_results_and_nodes_late_duplicates_are_reported_once_in_order() {
    use coc_native_core::ralph::json::Js;
    use coc_server::services::sandbox_reads::rule;

    fn node_duplicate(at: &str) -> Js {
        let chat = Js::from_value(&json!({ "processId": "c1", "status": "failed", "endTime": at }));
        let process =
            Js::from_value(&json!({ "status": "failed", "endTime": at, "error": "boom" }));
        let ended =
            rule("threads.runSeen", Js::obj(vec![("chat", chat.clone()), ("process", process)]))
                .unwrap();
        assert!(!ended.prop("send").truthy(), "Node waits without a reply turn");
        let running = Js::from_value(&json!({ "processId": "c1", "status": "running" }));
        let next = rule(
            "threads.runSeen",
            Js::obj(vec![
                ("kept", ended.prop("kept")),
                ("chat", running.clone()),
                ("process", running),
            ]),
        )
        .unwrap();
        let sent = next.prop("send");
        assert!(sent.truthy(), "the next start sends the old run");
        assert_eq!(sent.prop("result").prop("reply"), Js::str(""));
        let sandbox =
            Js::obj(vec![("id", Js::str("sb1")), ("chats", Js::Arr(vec![sent.prop("chat")]))]);
        Js::obj(vec![("sandbox", sandbox), ("result", sent.prop("result"))])
    }

    let server = start().await;
    server.listed().await;
    server.front.node_got();
    let receiver = ThreadReports::new(server.parts.clone());
    let first = before_end(60000);
    receiver.run_ended("group-p", ended_payload(&first, "One"), "there").await.unwrap();
    receiver.run_ended("group-p", node_duplicate(&first), "there").await.unwrap();
    receiver.run_ended("group-p", ended_payload(ended(), "Two"), "there").await.unwrap();
    receiver.run_ended("group-p", node_duplicate(ended()), "there").await.unwrap();
    server.starts.reports().report().await;
    let reports = offered(&server, 2).await;
    assert_eq!(
        reports.iter().map(|report| report["summary"].clone()).collect::<Vec<_>>(),
        vec![json!("One"), json!("Two")]
    );
    receiver.run_ended("group-p", node_duplicate(&first), "there").await.unwrap();
    receiver.run_ended("group-p", node_duplicate(ended()), "there").await.unwrap();
    server.starts.reports().report().await;
    assert!(server
        .front
        .node_got()
        .iter()
        .all(|(path, _)| !path.ends_with("/query/sandbox-thread-report")));
}
