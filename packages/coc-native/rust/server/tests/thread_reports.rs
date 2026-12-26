//! The threads of a project on another server: listed over the event channel
//! for `ListSandboxThreads`, and their finished runs handed back to the chat
//! that started them, when this server starts the threads.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use crate::common::remote::Remote;
use crate::common::{Answers, Front, NodeAnswer};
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

/// What the other server has: one sandbox of the project with chat `c1`.
struct Far {
    /// As `ListSandboxes` gives it; null once it is deleted.
    sandbox: Value,
    /// `c1` as `GetChat` gives it.
    chat: Value,
    messages: Vec<Value>,
    /// The methods it does not answer now.
    silent: Vec<&'static str>,
}

/// The other server, whose chat `c1` failed.
#[derive(Clone)]
struct There {
    calls: Arc<Mutex<Vec<(String, Value)>>>,
    far: Arc<Mutex<Far>>,
}

impl There {
    fn new() -> Self {
        let sandbox = json!({
            "id": "sb1", "title": "Fix", "state": "SANDBOX_STATE_READY", "workspaceId": "sandbox-sb1",
            "branch": "coc/fix", "createdAt": before_end(3600000),
            "origin": { "server": "here", "project": "group-p" },
        });
        let far = Far { sandbox, chat: Value::Null, messages: vec![], silent: vec![] };
        let there = Self { calls: Arc::default(), far: Arc::new(Mutex::new(far)) };
        there.ran(ended(), "failed", Some("It broke."), "boom");
        there
    }

    /// Changes `c1` as the sandbox lists it.
    fn lists(&self, fields: Value) {
        let mut far = self.far.lock().unwrap();
        for (key, value) in fields.as_object().unwrap() {
            far.sandbox["chats"][0][key] = value.clone();
        }
    }

    /// A run of `c1` that ended, listed and stored.
    fn ran(&self, at: &str, status: &str, reply: Option<&str>, error: &str) {
        let mut far = self.far.lock().unwrap();
        far.sandbox["chats"] =
            json!([{ "chatId": "c1", "status": status, "title": "Fix", "endTime": at }]);
        far.chat = json!({ "status": status, "error": error, "endedAt": at });
        // As a server stores them: the run's message, then its reply just before it ended.
        let end = chrono::DateTime::parse_from_rfc3339(at).unwrap().with_timezone(&chrono::Utc);
        let before = |ms| time_text(end - chrono::Duration::milliseconds(ms));
        let mut turns = vec![
            json!({ "role": "TURN_ROLE_USER", "content": "Fix it", "timestamp": before(30000) }),
        ];
        turns.extend(reply.map(
            |reply| json!({ "role": "TURN_ROLE_ASSISTANT", "content": reply, "timestamp": before(10) }),
        ));
        let first = far.messages.len();
        far.messages.extend(
            turns
                .into_iter()
                .enumerate()
                .map(|(i, turn)| json!({ "id": format!("m{}", first + i), "turn": turn })),
        );
    }

    /// The state of the sandbox's pull request.
    fn pull_request(&self, state: &str) {
        let pr = json!({ "url": PR, "number": 12, "state": format!("SANDBOX_PULL_REQUEST_STATE_{state}") });
        self.far.lock().unwrap().sandbox["repoDetails"] =
            json!([{ "url": "https://github.com/acme/app", "name": "app", "pullRequest": pr }]);
    }

    fn silent(&self, methods: &[&'static str]) {
        self.far.lock().unwrap().silent = methods.to_vec();
    }
}

const PR: &str = "https://github.com/acme/app/pull/12";

impl Inbound for There {
    fn handle(&self, _: &str, event: PeerEvent) -> HandleFuture {
        let call: Value = serde_json::from_str(&event.payload_json).unwrap();
        let body = BASE64_STANDARD.decode(call["body"].as_str().unwrap_or_default()).unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap_or_default();
        let method =
            call["path"].as_str().unwrap_or_default().rsplit('/').next().unwrap().to_owned();
        self.calls.lock().unwrap().push((method.clone(), body.clone()));
        let far = self.far.lock().unwrap();
        if far.silent.contains(&method.as_str()) {
            return Box::pin(async { Err("not now".to_owned()) });
        }
        let answer = match method.as_str() {
            "ListSandboxes" if far.sandbox.is_null() => json!({ "sandboxes": [] }),
            "ListSandboxes" => json!({ "sandboxes": [far.sandbox] }),
            "GetChat" => json!({ "chat": { "id": body["id"], "detail": far.chat } }),
            "ListMessages" => json!({ "messages": far.messages }),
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
    /// What the chat that started the thread says to the next results; then it takes each.
    outcomes: Arc<Mutex<VecDeque<Value>>>,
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
    let outcomes = Arc::<Mutex<VecDeque<Value>>>::default();
    let next = outcomes.clone();
    let reporter = NodeAnswer::reply(move |_| {
        let outcome = next.lock().unwrap().pop_front();
        let outcome = outcome.unwrap_or_else(|| json!({ "state": "reported" })).to_string();
        json!({ "result": { "outcome": outcome } }).to_string()
    });
    let answers = Answers::from([
        ("sandbox-context", json!({ "host": true, "enabled": false }).into()),
        ("sandbox-thread-host", json!({ "threads": true, "machine": "Near" }).into()),
        ("sandbox-thread-report", reporter),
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
    let there = There::new();
    let other = PeerChannel::open(options, Arc::new(there.clone())).unwrap();
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    let link = json!({
        "id": "rt1", "projectId": "group-p", "serverId": far, "sandboxId": "sb1",
        "workspaceId": "sandbox-sb1", "title": "Fix", "state": "started", "processId": "c1",
        "parentProcessId": "p1", "report": { "state": "watching" },
        "createdAt": before_end(3600000), "updatedAt": before_end(3600000),
    });
    threads.put("group-p", "rt1", &link.to_string(), 0).unwrap();
    Server {
        front,
        threads,
        starts,
        parts,
        there,
        outcomes,
        _other: other,
        _remote: remote,
        _data: data,
    }
}

impl Server {
    fn link(&self) -> Value {
        serde_json::from_str(&self.threads.get("group-p", "rt1").unwrap().unwrap()).unwrap()
    }

    /// Stores the thread with these fields; null removes one.
    fn patch(&self, fields: Value) {
        let mut link = self.link();
        for (key, value) in fields.as_object().unwrap() {
            match value {
                Value::Null => link.as_object_mut().unwrap().remove(key),
                value => link.as_object_mut().unwrap().insert(key.clone(), value.clone()),
            };
        }
        self.threads.put("group-p", "rt1", &link.to_string(), 0).unwrap();
    }

    /// One look at the threads: the results it offered.
    async fn pass(&self) -> Vec<Value> {
        self.front.node_got();
        self.starts.reports().report().await;
        reports_in(&self.front.node_got())
    }

    /// The other server tells of a run that completed, and lists it.
    async fn completed(&self, at: &str, reply: &str) {
        self.there.ran(at, "completed", Some(reply), "");
        let run = coc_native_core::ralph::json::Js::from_value(&json!({
            "sandbox": { "id": "sb1", "workspaceId": "sandbox-sb1", "chats": [{
                "processId": "c1", "status": "completed", "endTime": at, "title": "Fix",
            }] },
            "result": { "reply": reply },
        }));
        // Its own receiver, so that only `pass` offers the run.
        let receiver = ThreadReports::new(self.parts.clone());
        assert_eq!(receiver.run_ended("group-p", run, "there").await, Ok(true));
    }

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

/// The results Node was offered.
fn reports_in(got: &[(String, String)]) -> Vec<Value> {
    got.iter()
        .filter(|(path, _)| path.ends_with("/query/sandbox-thread-report"))
        .map(|(_, body)| {
            let body: Value = serde_json::from_str(body).unwrap();
            serde_json::from_str(body["report"].as_str().unwrap()).unwrap()
        })
        .collect()
}

fn each<'a>(reports: &'a [Value], field: &str) -> Vec<&'a str> {
    reports.iter().map(|report| report[field].as_str().unwrap_or_default()).collect()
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

/// `start()` with the other server connected and nothing offered yet.
async fn watching() -> Server {
    let server = start().await;
    server.listed().await;
    server
}

#[tokio::test]
async fn a_thread_wrongly_taken_for_removed_goes_on_when_its_sandbox_is_listed_again() {
    let server = watching().await;
    let stopped = json!({ "state": "stopped", "reason": "The sandbox was removed." });
    let removed = json!({ "sandboxStatus": "removed", "removedAt": ended(), "report": stopped });
    server.patch(removed.clone());
    server.there.silent(&["ListSandboxes"]);
    assert_eq!(server.pass().await, Vec::<Value>::new());
    assert_eq!(server.link()["removedAt"], ended(), "nothing new is known");

    server.there.silent(&[]);
    let reports = server.pass().await;
    assert_eq!(each(&reports, "summary"), ["It broke."]);
    assert_eq!(reports[0]["initial"], true);
    assert_eq!(server.link()["report"]["state"], "reported");
    assert!(server.link().get("removedAt").is_none());
    // The same mark again: the run was told.
    server.patch(removed.clone());
    assert!(server.pass().await.is_empty());

    // Resolved since: it is no longer watched.
    server.there.lists(json!({ "resolvedAt": ended() }));
    server.patch(removed);
    server.patch(json!({ "reportKey": null, "reportedRuns": null }));
    assert!(server.pass().await.is_empty());
    assert_eq!(server.link()["report"]["reason"], "The thread was resolved.");
}

#[tokio::test]
async fn a_removed_sandbox_is_checked_once() {
    let server = watching().await;
    server.there.far.lock().unwrap().sandbox = Value::Null;
    let stopped = json!({ "state": "stopped", "reason": "The sandbox was removed." });
    server.patch(json!({ "sandboxStatus": "removed", "removedAt": ended(), "report": stopped }));
    let before = server.asked("ListSandboxes").len();
    assert!(server.pass().await.is_empty());
    assert_eq!(server.link()["removalVerified"], true);
    assert!(server.pass().await.is_empty());
    assert_eq!(server.asked("ListSandboxes").len(), before + 1);
}

#[tokio::test]
async fn a_run_that_ended_before_its_sandbox_was_deleted_is_still_handed_back() {
    let server = watching().await;
    server.patch(json!({ "attachmentWarning": "Optional attachments omitted (missing: 1)." }));
    server.there.far.lock().unwrap().sandbox = Value::Null;
    // Still watched until its server has said whether the chat ended a run first.
    server.there.silent(&["GetChat"]);
    assert!(server.pass().await.is_empty());
    let link = server.link();
    assert_eq!(
        (&link["sandboxStatus"], &link["report"]["state"]),
        (&json!("removed"), &json!("watching"))
    );

    server.there.silent(&[]);
    let reports = server.pass().await;
    assert_eq!(each(&reports, "summary"), ["It broke."]);
    assert_eq!(reports[0]["reason"], "Optional attachments omitted (missing: 1).\nboom");
    assert!(server.pass().await.is_empty());
    assert_eq!(server.link()["report"]["reason"], "The sandbox was removed.");
}

#[tokio::test]
async fn a_run_that_ended_before_its_thread_was_resolved_is_still_handed_back() {
    let server = watching().await;
    server.there.lists(json!({ "resolvedAt": time_text(chrono::Utc::now()) }));
    assert_eq!(each(&server.pass().await, "summary"), ["It broke."]);
    assert!(server.pass().await.is_empty());
    assert_eq!(server.link()["report"]["reason"], "The thread was resolved.");
}

#[tokio::test]
async fn a_thread_reopened_by_a_message_is_watched_past_its_old_resolve_mark() {
    let server = watching().await;
    server.pass().await;
    server.there.lists(json!({ "resolvedAt": before_end(10000) }));
    server.patch(json!({ "reopenedAt": before_end(5000), "report": { "state": "watching" } }));
    assert!(server.pass().await.is_empty());
    assert_eq!(server.link()["report"]["state"], "watching");
    server.there.lists(json!({ "resolvedAt": time_text(chrono::Utc::now()) }));
    server.pass().await;
    assert_eq!(server.link()["report"]["state"], "stopped");
}

#[tokio::test]
async fn a_question_is_told_once_and_the_run_after_its_answer_too() {
    let server = watching().await;
    let asked = json!({ "pendingQuestions": 1, "pendingQuestionBatch": "b1" });
    server.there.lists(json!({ "status": "running", "endTime": null }));
    server.there.lists(asked.clone());
    let reports = server.pass().await;
    assert_eq!(
        (each(&reports, "outcome"), each(&reports, "key")),
        (vec!["waiting"], vec!["ask:b1"])
    );
    assert!(reports[0]["reason"].as_str().unwrap().contains("a question"), "{reports:?}");
    // The run that asked ends with the question open, then it is answered: no news.
    server.there.ran(&before_end(60000), "completed", Some("Asked which branch."), "");
    server.there.lists(asked.clone());
    assert!(server.pass().await.is_empty());
    server.there.lists(json!({ "pendingQuestions": 0, "pendingQuestionBatch": "" }));
    assert!(server.pass().await.is_empty());

    // A later run is news, also while an older question stays open.
    server.there.ran(ended(), "failed", Some("Did the rest."), "boom");
    server.there.lists(asked);
    assert_eq!(each(&server.pass().await, "summary"), ["Did the rest."]);
    assert!(server.pass().await.is_empty());
}

#[tokio::test]
async fn a_run_its_server_retries_is_not_its_result_yet() {
    let server = watching().await;
    // A server restart cut it off.
    server.there.lists(json!({ "restartResumeAt": time_text(chrono::Utc::now()) }));
    assert!(server.pass().await.is_empty());
    // It waits for the provider's usage limit: told once per wait.
    let later = time_text(chrono::Utc::now() + chrono::Duration::hours(5));
    server.there.lists(json!({
        "restartResumeAt": null, "usageLimitRetryAt": later, "usageLimitProvider": "copilot",
    }));
    let reports = server.pass().await;
    assert_eq!(each(&reports, "outcome"), ["waiting"]);
    assert_eq!(reports[0]["usageLimitRetry"], json!({ "firesAt": later, "provider": "copilot" }));
    assert!(server.pass().await.is_empty());

    server.completed(&time_text(chrono::Utc::now()), "Done after the retry.").await;
    let reports = server.pass().await;
    assert_eq!(
        (each(&reports, "outcome"), each(&reports, "summary")),
        (vec!["completed"], vec!["Done after the retry."])
    );
    assert!(reports[0].get("usageLimitRetry").is_none());
}

#[tokio::test]
async fn an_empty_follow_up_is_told_only_when_it_adds_a_pull_request() {
    let server = watching().await;
    server.completed(&before_end(60000), "").await;
    let reports = server.pass().await;
    assert_eq!((each(&reports, "summary"), &reports[0]["initial"]), (vec![""], &json!(true)));

    server.completed(&before_end(30000), "").await;
    assert!(server.pass().await.is_empty());
    server.there.pull_request("OPEN");
    server.there.ran(ended(), "failed", Some(""), "Tool failed");
    let reports = server.pass().await;
    assert_eq!(
        (each(&reports, "summary"), each(&reports, "reason")),
        (vec![""], vec!["Tool failed"])
    );
    assert_eq!(reports[0]["link"]["pullRequests"][0]["url"], PR);
}

#[tokio::test]
async fn a_pull_request_is_told_when_it_opens_and_merges_once_each() {
    let server = watching().await;
    server.there.lists(json!({ "status": "running", "endTime": null }));
    assert!(server.pass().await.is_empty());
    server.there.pull_request("OPEN");
    let reports = server.pass().await;
    assert_eq!(
        (each(&reports, "outcome"), each(&reports, "key")),
        (vec!["running"], vec![&*format!("pr:{PR}@open")])
    );
    assert!(reports[0]["summary"].as_str().unwrap().starts_with("Opened pull request"));
    assert!(server.pass().await.is_empty());

    // The run's own result marks it as told.
    server.there.ran(ended(), "failed", Some("Opened it."), "boom");
    let reports = server.pass().await;
    assert_eq!(each(&reports, "summary"), ["Opened it."]);
    assert_eq!(reports[0]["knownPullRequests"], json!([{ "url": PR, "state": "open" }]));

    server.there.pull_request("MERGED");
    // Busy, then failing: offered again, and counted only when it failed.
    let outcomes =
        [json!({ "state": "wait", "reason": "busy" }), json!({ "state": "retry", "reason": "no" })];
    server.outcomes.lock().unwrap().extend(outcomes);
    let merged = format!("pr:{PR}@merged");
    assert_eq!(each(&server.pass().await, "key"), [&*merged]);
    assert!(server.link().get("reportRetry").is_none());
    assert_eq!(each(&server.pass().await, "key"), [&*merged]);
    assert_eq!(server.link()["reportRetry"], json!({ "key": merged, "attempts": 1 }));
    assert_eq!(server.link()["reportPullRequests"][0]["state"], "open");
    assert_eq!(each(&server.pass().await, "key"), [&*merged]);
    // A server that still lists it open tells nothing new.
    server.there.pull_request("OPEN");
    assert!(server.pass().await.is_empty());
    server.there.pull_request("MERGED");
    assert!(server.pass().await.is_empty());
}

#[tokio::test]
async fn a_resolved_thread_still_tells_the_merge_of_a_pull_request_it_told() {
    let server = watching().await;
    server.there.pull_request("OPEN");
    server.pass().await;
    // Resolved by the merge, which its server's listing does not show yet.
    server.there.lists(json!({ "resolvedAt": time_text(chrono::Utc::now()) }));
    assert!(server.pass().await.is_empty());
    assert_ne!(server.link()["report"]["state"], "stopped");
    server.there.pull_request("MERGED");
    let failing = json!({ "state": "retry", "reason": "Queue unavailable." });
    server.outcomes.lock().unwrap().extend(vec![failing; 30]);
    for _ in 0..29 {
        assert_eq!(server.pass().await.len(), 1);
    }
    assert_ne!(server.link()["report"]["state"], "stopped");
    // Given up on with the last attempt.
    assert_eq!(server.pass().await.len(), 1);
    assert_eq!(server.link()["report"]["reason"], "The thread was resolved.");
    server.outcomes.lock().unwrap().clear();
    assert!(server.pass().await.is_empty());
}

#[tokio::test]
async fn a_resolved_thread_tells_no_new_pull_request_and_waits_five_minutes_for_a_told_one() {
    let server = watching().await;
    server.pass().await;
    server.there.pull_request("OPEN");
    server.there.lists(json!({ "resolvedAt": time_text(chrono::Utc::now()) }));
    assert!(server.pass().await.is_empty());
    assert_eq!(server.link()["report"]["state"], "stopped");

    let server = watching().await;
    server.there.pull_request("OPEN");
    server.pass().await;
    server.there.lists(
        json!({ "resolvedAt": time_text(chrono::Utc::now() - chrono::Duration::minutes(5)) }),
    );
    assert!(server.pass().await.is_empty());
    assert_eq!(server.link()["report"]["state"], "stopped");
}

#[tokio::test]
async fn results_wait_for_a_busy_chat_oldest_first_and_past_the_threads_end() {
    let server = watching().await;
    server.completed(&before_end(60000), "First").await;
    server.completed(ended(), "Second").await;
    let busy = json!({ "state": "wait", "reason": "busy" });
    server.outcomes.lock().unwrap().extend([busy.clone(), busy]);
    assert_eq!(each(&server.pass().await, "summary"), ["First"], "the second waits behind it");
    assert_eq!(server.link()["reportPendingRuns"][0]["attempts"], 0, "waiting costs no attempt");
    server.there.lists(json!({ "resolvedAt": time_text(chrono::Utc::now()) }));
    assert_eq!(each(&server.pass().await, "summary"), ["First"]);
    server.there.far.lock().unwrap().sandbox = Value::Null;
    assert_eq!(each(&server.pass().await, "summary"), ["First", "Second"]);
    assert!(server.pass().await.is_empty());
}

#[tokio::test]
async fn a_result_that_cant_be_delivered_is_given_up_and_the_next_one_told() {
    let server = watching().await;
    let failing = json!({ "state": "retry", "reason": "database busy" });
    server.outcomes.lock().unwrap().extend(vec![failing; 30]);
    for _ in 0..29 {
        assert_eq!(server.pass().await.len(), 1);
    }
    assert_eq!(server.link()["report"]["state"], "watching");
    assert_eq!(server.pass().await.len(), 1);
    let report = server.link()["report"].clone();
    assert_eq!((&report["state"], &report["reason"]), (&json!("failed"), &json!("database busy")));
    assert!(server.pass().await.is_empty());
    server.completed(&time_text(chrono::Utc::now()), "Again").await;
    assert_eq!(each(&server.pass().await, "summary"), ["Again"]);
    assert_eq!(server.link()["report"]["state"], "reported");
}

#[tokio::test]
async fn a_reply_that_cant_be_read_is_tried_three_times_for_each_run() {
    let server = watching().await;
    server.there.silent(&["ListMessages"]);
    assert!(server.pass().await.is_empty());
    assert!(server.pass().await.is_empty());
    server.there.ran(&time_text(chrono::Utc::now()), "failed", Some("Newer"), "boom");
    assert!(server.pass().await.is_empty());
    assert!(server.pass().await.is_empty());
    let reports = server.pass().await;
    assert_eq!((each(&reports, "outcome"), each(&reports, "summary")), (vec!["failed"], vec![""]));
    assert!(
        reports[0]["reason"].as_str().unwrap().contains("reply couldn't be read"),
        "{reports:?}"
    );
    assert!(server.pass().await.is_empty());
    assert!(server.link().get("reportReadRetry").is_none());

    // One failed read costs nothing.
    let server = watching().await;
    server.there.silent(&["ListMessages"]);
    assert!(server.pass().await.is_empty());
    server.there.silent(&[]);
    assert_eq!(each(&server.pass().await, "summary"), ["It broke."]);
}

#[tokio::test]
async fn a_thread_that_never_started_is_told_once() {
    let server = watching().await;
    server.patch(json!({ "state": "failed", "error": "The remote refused the chat" }));
    let reports = server.pass().await;
    assert_eq!(
        (each(&reports, "key"), each(&reports, "summary")),
        (vec!["start:failed"], vec!["The remote refused the chat"])
    );
    assert!(server.pass().await.is_empty());
}

#[tokio::test]
async fn a_pass_ends_with_the_chats_whose_threads_still_run() {
    let server = watching().await;
    let running = |got: Vec<(String, String)>| -> Value {
        let (_, body) = got
            .into_iter()
            .rfind(|(path, _)| path.ends_with("/sandbox-thread-reports-end"))
            .unwrap();
        serde_json::from_str::<Value>(&body).unwrap()["running"].clone()
    };
    server.there.lists(json!({ "status": "running", "endTime": null }));
    server.starts.reports().report().await;
    assert_eq!(running(server.front.node_got()), json!(["group-p\u{0}p1"]));
    // One that waits for an answer does not hold back the others.
    server.there.lists(json!({ "pendingQuestions": 1, "pendingQuestionBatch": "b1" }));
    server.starts.reports().report().await;
    assert_eq!(running(server.front.node_got()), json!([]));
}
