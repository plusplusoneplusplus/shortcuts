//! Pull request watches with their timers in this process: every look at a pull
//! request in `fixtures/pr-watch-ticks.json`, recorded from the TypeScript
//! manager this replaced, leaves the same rows, and the calls Node makes.

mod common;

use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::insert_process_json;
use coc_native_core::store::trigger::{self, TriggerRecord};
use coc_native_core::triggers::evaluator::{
    evaluate_ci_failure, CiEvaluationStep, CiFailedJob, CiFailureLogs, CiRunRef,
};
use coc_server::chat_database::ChatDatabase;
use coc_server::pr_watches::{Judge, PrWatches};
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use coc_server::watch_checks::{evaluation_input, outcome_json, NotRead};
use common::{node_answering, Answers, Front, NodeAnswer};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};

/// 2026-01-01T00:00:00.000Z, when every recorded look happened.
const BASE: f64 = 1_767_225_600_000.0;
/// The recorded look at a paused watch that still owes a fix and whose pull
/// request can't be read: the TypeScript manager did not look again until a
/// restart, this one does after the usual interval.
const OWES_A_FIX: usize = 81;

fn open() -> (tempfile::TempDir, ChatDatabase, Database) {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    trigger::ensure_table(&database).unwrap();
    (data, chats, database)
}

fn text(value: &Value) -> Option<String> {
    value.as_str().filter(|text| !text.is_empty()).map(str::to_owned)
}

fn json_text(value: &Value) -> Option<String> {
    (!value.is_null()).then(|| value.to_string())
}

fn record(watch: &Value) -> TriggerRecord {
    TriggerRecord {
        id: text(&watch["id"]).unwrap(),
        workspace_id: text(&watch["workspaceId"]).unwrap(),
        process_id: text(&watch["processId"]).unwrap(),
        status: text(&watch["status"]).unwrap(),
        event: watch["event"].to_string(),
        action: watch["action"].to_string(),
        in_flight: watch["inFlight"] == true,
        created_at: text(&watch["createdAt"]).unwrap(),
        expires_at: text(&watch["expiresAt"]),
        last_tick_at: text(&watch["lastTickAt"]),
        next_tick_at: text(&watch["nextTickAt"]),
        revision: watch["revision"].as_f64().unwrap(),
        binding: json_text(&watch["binding"]),
        outcome: text(&watch["outcome"]),
        outcome_reason: text(&watch["outcomeReason"]),
        delivery: json_text(&watch["delivery"]),
    }
}

/// A row for comparing, without the ids made up on the way.
fn row(record: &TriggerRecord) -> Value {
    let parsed = |text: &Option<String>| {
        text.as_deref().map(|text| serde_json::from_str::<Value>(text).unwrap())
    };
    let mut event = parsed(&Some(record.event.clone())).unwrap();
    if let Some(id) = event.pointer_mut("/repairDelivery/id") {
        if id.as_str().is_some_and(|id| id.len() == 36) {
            *id = json!("<uuid>");
        }
    }
    json!({
        "id": record.id, "status": record.status, "event": event, "inFlight": record.in_flight,
        "lastTickAt": record.last_tick_at, "nextTickAt": record.next_tick_at,
        "revision": record.revision, "binding": parsed(&record.binding),
        "outcome": record.outcome, "outcomeReason": record.outcome_reason,
        "delivery": parsed(&record.delivery),
    })
}

fn rows(database: &Database) -> Vec<Value> {
    let mut rows: Vec<Value> = trigger::get_all(database).unwrap().iter().map(row).collect();
    rows.sort_by_key(|row| row["id"].to_string());
    rows
}

/// What happens to the watch while Node reads the pull request.
fn mutate(database: &Database, mutation: &str) {
    let mut watch = trigger::get_by_id(database, "trigger_1").unwrap().unwrap();
    match mutation {
        "delete" => {
            trigger::delete(database, "trigger_1").unwrap();
            return;
        }
        "revision" => watch.revision += 1.0,
        "lastTickAt" => watch.last_tick_at = Some("2025-12-31T23:59:30.000Z".to_owned()),
        "status" => watch.status = "paused".to_owned(),
        "inFlight" => watch.in_flight = true,
        other => panic!("{other}"),
    }
    trigger::update(database, &watch).unwrap();
}

/// The answer to `name` as the scenario on the table has it.
fn scripted(
    scenario: &Arc<Mutex<Value>>,
    answer: impl Fn(&Value) -> Value + Send + Sync + 'static,
) -> NodeAnswer {
    let scenario = Arc::clone(scenario);
    NodeAnswer::reply(move |_| json!({ "result": answer(&scenario.lock().unwrap()) }).to_string())
}

#[tokio::test]
async fn every_recorded_look_leaves_the_same_rows() {
    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/pr-watch-ticks.json");
    let scenarios: Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(fixture).unwrap()).unwrap();
    let (_data, chats, database) = open();
    let now = Arc::new(Mutex::new(Value::Null));
    let writes = Mutex::new(database.clone());
    let note =
        |name: &'static str| scripted(&now, move |scenario| json!(scenario["deps"][name] == true));
    let scenario = Arc::clone(&now);
    // What the pull request says is in the scenario.
    let judge: Judge = Arc::new(move |watch, _, _| {
        let scenario = scenario.lock().unwrap();
        if let Some(mutation) = scenario["mutation"].as_str() {
            mutate(&writes.lock().unwrap(), mutation);
        }
        let outcome = match &scenario["outcome"] {
            Value::String(_) => Err(NotRead::Provider("evaluator boom".into())),
            Value::Null => {
                Ok(Js::obj(vec![("fire", Js::Bool(false)), ("event", watch.prop("event"))]))
            }
            outcome => Ok(Js::parse(&outcome.to_string()).unwrap()),
        };
        Box::pin(async move { outcome })
    });
    let (node, seen) = node_answering([
        (
            "queue-context",
            json!({ "queue": 1, "global": {}, "commands": [], "botControl": false }).into(),
        ),
        ("queue-change", json!({ "results": ["id"] }).into()),
        ("pr-watch-steer", note("steer")),
        ("pr-watch-settled", json!({}).into()),
    ])
    .await;
    let watches = PrWatches::with_clock(chats.clone(), common::delivery(&chats), || BASE);
    watches.clone().start_with(node, judge).await;

    let (mut looked, mut different) = (0, Vec::new());
    for (index, scenario) in scenarios.iter().enumerate() {
        let seed: Vec<Value> = (scenario["seed"].as_array().unwrap().iter())
            .map(|watch| serde_json::from_str(watch.as_str().unwrap()).unwrap())
            .collect();
        let recorded = scenario["log"].as_array().unwrap();
        // Only what a watch of another kind does, which none is any more.
        if scenario["deps"]["noEvaluator"] == true {
            continue;
        }
        database.exec("DELETE FROM triggers").unwrap();
        for watch in &seed {
            trigger::insert(&database, &record(watch)).unwrap();
        }
        // A chat takes a fix unless it is gone, and a note unless it is busy.
        let notes = recorded.iter().any(|entry| entry["op"] == "notify");
        let (there, busy) = match notes {
            true => (true, scenario["deps"]["notify"] != true),
            false => (scenario["deps"]["execute"] != "throw", false),
        };
        Documents::new(database.clone(), "chat-message-receipts").unwrap();
        database.exec("DELETE FROM processes; DELETE FROM documents").unwrap();
        if there {
            let status = if busy { "running" } else { "completed" };
            let chat = json!({
                "id": "proc_a", "type": "chat", "status": status, "promptPreview": "",
                "startTime": "2026-01-01T00:00:00.000Z", "metadata": { "type": "chat", "workspaceId": "ws_a" },
            });
            insert_process_json(&database, &chat.to_string(), "[]").unwrap();
            let bound = "INSERT OR REPLACE INTO pull_request_chat_bindings (workspace_id, pr_id, task_id, created_at) \
                         VALUES ('origin_1', '42', 'proc_a', '2026-01-01T00:00:00.000Z')";
            database.exec(bound).unwrap();
        }
        *now.lock().unwrap() = scenario.clone();
        seen.lock().unwrap().clear();

        let error = watches.tick("trigger_1".to_owned(), scenario["manualCi"] == true).await.err();
        let actual = rows(&database);

        // The recorded rows: every write in order, over the seed.
        database.exec("DELETE FROM triggers").unwrap();
        for watch in &seed {
            trigger::insert(&database, &record(watch)).unwrap();
        }
        for entry in recorded {
            match entry["op"].as_str().unwrap() {
                "update" => {
                    let watch: Value =
                        serde_json::from_str(entry["trigger"].as_str().unwrap()).unwrap();
                    trigger::update(&database, &record(&watch)).unwrap();
                }
                "delete" => mutate(&database, "delete"),
                _ => {}
            }
        }
        let told: Vec<Value> = (seen.lock().unwrap().iter())
            .filter(|(path, _)| path.ends_with("event/pr-watch-changed"))
            .map(|(_, body)| serde_json::from_str::<Value>(body).unwrap()["type"].clone())
            .collect();
        let emitted: Vec<Value> = (recorded.iter())
            .filter(|entry| entry["op"] == "emit")
            .map(|entry| entry["type"].clone())
            .collect();
        let actual = json!([error, actual, told]);
        let mut expected = json!([scenario["error"], rows(&database), emitted]);
        if expected[0] == "No permission" {
            expected[0] = json!("PR repair owner workspace is missing or changed");
        }
        if index == OWES_A_FIX {
            expected[1][1]["nextTickAt"] = json!("2026-01-01T00:01:00.000Z");
        }
        if scenario["outcome"].is_string() {
            let rows = expected[1].as_array_mut().unwrap();
            if let Some(event) = rows.iter_mut().find(|row| row["id"] == "trigger_1") {
                let event = &mut event["event"];
                if event["repairStatus"].as_str().is_some_and(|s| s.starts_with("Provider read")) {
                    event["repairStatus"] =
                        json!("Could not read the pull request: evaluator boom");
                    event["readFailures"] = json!(1);
                }
            }
        }
        if actual != expected {
            different.push(format!("{index}: {actual}\nrecorded: {expected}"));
        }
        looked += 1;
    }
    assert!(different.is_empty(), "{} differ, first {}", different.len(), different[0]);
    assert!(looked > 500, "{looked}");
}

/// A watch due `due` milliseconds from now.
fn watch(id: &str, due: f64, over: Value) -> TriggerRecord {
    let iso = |ms: f64| coc_native_core::schedules::iso_from_ms(ms).unwrap();
    let mut watch = json!({
        "id": id, "workspaceId": "ws", "processId": format!("chat-{id}"), "status": "active",
        "event": {
            "type": "condition-monitor", "monitor": "ci-failure", "originId": id, "prId": id,
            "pollIntervalMs": 60_000, "lastSeenChecks": {},
        },
        "action": { "type": "send-message", "processId": format!("chat-{id}"), "prompt": "Fix it", "mode": "autopilot" },
        "inFlight": false, "createdAt": iso(now_ms()), "expiresAt": iso(now_ms() + 3_600_000.0),
        "nextTickAt": iso(now_ms() + due), "revision": 1,
    });
    watch.as_object_mut().unwrap().extend(over.as_object().unwrap().clone());
    record(&watch)
}

struct Server {
    front: Front,
    database: Database,
    got: Mutex<Vec<(String, String)>>,
    _data: tempfile::TempDir,
}

impl Server {
    async fn start(answers: Answers, rows: &[TriggerRecord]) -> Self {
        let (data, chats, database) = open();
        for row in rows {
            trigger::insert(&database, row).unwrap();
        }
        let watches = PrWatches::new(chats.clone(), common::delivery(&chats));
        let stores = Stores { chats: Some(chats), pr_watches: Some(watches), ..Stores::default() };
        let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
        Self { front, database, got: Mutex::default(), _data: data }
    }

    /// The ids of the watches whose repo Node was asked for, to look at them.
    fn looked_at(&self) -> Vec<String> {
        let mut got = self.got.lock().unwrap();
        got.extend(self.front.node_got());
        let mut ids: Vec<String> = (got.iter())
            .filter(|(path, _)| path.ends_with("query/pr-watch-repo"))
            .map(|(_, body)| {
                let body: Value = serde_json::from_str(body).unwrap();
                body["originId"].as_str().unwrap().to_owned()
            })
            .collect();
        ids.sort();
        ids
    }

    async fn until_looked_at(&self, ids: &[&str]) {
        for _ in 0..500 {
            if self.looked_at() == ids {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(self.looked_at(), ids);
    }

    fn row(&self, id: &str) -> TriggerRecord {
        trigger::get_by_id(&self.database, id).unwrap().unwrap()
    }

    async fn call(&self, op: &str, body: Value) -> Value {
        self.front.store(&format!("pr_watches/{op}"), body).await["result"].clone()
    }
}

fn unreadable() -> Answers {
    Answers::from([("pr-watch-repo", json!({ "error": "not signed in" }).into())])
}

#[tokio::test]
async fn clocks_follow_the_rows() {
    let rows = [
        watch("late", -300_000.0, json!({})),
        watch("later", 600_000.0, json!({})),
        watch("off", -1000.0, json!({ "status": "paused" })),
        watch("soon", 200.0, json!({})),
    ];
    let server = Server::start(unreadable(), &rows).await;
    server.until_looked_at(&["late", "soon"]).await;

    // Node changes a row, then names it.
    trigger::insert(&server.database, &watch("new", 100.0, json!({}))).unwrap();
    server.call("changed", json!({ "id": "new" })).await;
    trigger::update(&server.database, &watch("later", 0.0, json!({ "status": "paused" }))).unwrap();
    server.call("changed", json!({ "id": "later" })).await;
    server.until_looked_at(&["late", "new", "soon"]).await;
    let late = server.row("late");
    assert!(
        late.event.contains("Could not read the pull request: not signed in"),
        "{}",
        late.event
    );
    assert!(date_parse(late.next_tick_at.as_deref().unwrap()) > now_ms() + 50_000.0);

    trigger::insert(&server.database, &watch("last", 100.0, json!({}))).unwrap();
    server.call("stop", json!({})).await;
    server.call("changed", json!({ "id": "last" })).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(server.looked_at(), ["late", "new", "soon"]);
}

#[tokio::test]
async fn a_fix_a_restart_kept_from_its_chat_goes_out_at_once() {
    let held = |id: &str, receipt: Value| {
        let mut watch = watch(id, 600_000.0, json!({ "inFlight": true }));
        let mut event: Value = serde_json::from_str(&watch.event).unwrap();
        event["repairDelivery"] = receipt;
        watch.event = event.to_string();
        watch
    };
    let receipt = |state: &str, attempts: u8| json!({ "id": "r", "prompt": "Fix", "state": state, "attempts": attempts });
    let mut failed = receipt("pending", 2);
    failed["retryAt"] = json!(now_ms() - 1000.0);
    let mut waits = receipt("pending", 1);
    waits["retryAt"] = json!(now_ms() + 600_000.0);
    let rows = [
        held("cut-off", receipt("pending", 2)),
        held("failed-once", failed),
        held("backs-off", waits),
        held("runs", receipt("admitted", 1)),
        watch("holds-none", 600_000.0, json!({})),
    ];
    let server = Server::start(unreadable(), &rows).await;
    server.until_looked_at(&["cut-off", "failed-once"]).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(server.looked_at(), ["cut-off", "failed-once"]);
    let attempts = |id: &str| {
        let event: Value = serde_json::from_str(&server.row(id).event).unwrap();
        event["repairDelivery"]["attempts"].clone()
    };
    // Only a try that failed counts.
    assert_eq!([attempts("cut-off"), attempts("failed-once")], [json!(0), json!(1)]);
}

#[tokio::test]
async fn answers_the_end_of_a_fix() {
    let mut fixing = watch("fixing", 600_000.0, json!({ "inFlight": true }));
    fixing.event = json!({
        "type": "condition-monitor", "monitor": "ci-failure", "originId": "o", "prId": "1", "pollIntervalMs": 60_000,
        "lastSeenChecks": {}, "repairDelivery": { "id": "r1", "prompt": "Fix", "state": "admitted", "attempts": 1 },
    })
    .to_string();
    let server = Server::start(unreadable(), &[fixing]).await;

    server.call("done", json!({ "id": "fixing", "success": true, "deliveryId": "other" })).await;
    assert!(server.row("fixing").in_flight);
    server.call("done", json!({ "id": "fixing", "success": true, "deliveryId": "r1" })).await;
    let fixed = server.row("fixing");
    assert_eq!((fixed.in_flight, fixed.revision), (false, 2.0));
    assert!(fixed.event.contains("Repair completed"), "{}", fixed.event);

    let waiting = json!({ "id": "r2", "prompt": "Fix", "state": "pending", "attempts": 1 });
    let mut again = fixed;
    let mut event: Value = serde_json::from_str(&again.event).unwrap();
    event["repairDelivery"] = waiting;
    (again.in_flight, again.event) = (true, event.to_string());
    trigger::update(&server.database, &again).unwrap();
    let release = json!({ "id": "fixing", "deliveryId": "r2", "reason": "the PR is merged" });
    server.call("release", release).await;
    let released = server.row("fixing");
    assert!(!released.in_flight);
    assert!(released.event.contains("outdated fix request: the PR is merged"));
}

/// Pull requests the TypeScript manager judged, with the logs and re-runs it
/// asked for.
#[test]
fn judges_a_pull_request_as_recorded() {
    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/pr-watch-judgements.json");
    let recorded = std::fs::read_to_string(fixture).unwrap();
    let Some(Js::Arr(recorded)) = Js::parse(&recorded) else { panic!("{recorded}") };
    assert!(recorded.len() > 10);
    for case in recorded {
        let name = case.prop("name").js_string();
        let (watch, snapshot) = (case.prop("trigger"), case.prop("snapshot"));
        let (manual, now) = (case.prop("manualCi").truthy(), case.prop("now").to_number());
        let mut input = evaluation_input(&watch, &snapshot, manual, now);
        let outcome = loop {
            match evaluate_ci_failure(&input) {
                CiEvaluationStep::Outcome(outcome) => break *outcome,
                CiEvaluationStep::FetchLogs(_) => input.logs = Some(logs(&case.prop("logs"))),
                CiEvaluationStep::Rerun(runs) => {
                    input.reruns = Some(vec![case.prop("rerun").truthy(); runs.len()]);
                }
            }
        };
        let judged = outcome_json(&watch.prop("event"), &input.snapshot, outcome);
        assert_eq!(judged.stringify(), case.prop("outcome").stringify(), "{name}");
    }
}

fn logs(logs: &Js) -> Option<CiFailureLogs> {
    let jobs = match logs.prop("jobs") {
        Js::Arr(jobs) => jobs,
        _ => return None,
    };
    let text = |of: &Js, key: &str| of.get(key).map(Js::js_string);
    let job = |job: &Js| {
        let run = job.prop("run");
        CiFailedJob {
            name: job.prop("name").js_string(),
            job_id: text(job, "jobId"),
            run: CiRunRef {
                host: run.prop("host").js_string(),
                owner: run.prop("owner").js_string(),
                repo: run.prop("repo").js_string(),
                run_id: run.prop("runId").js_string(),
                attempt: run.get("attempt").map(Js::to_number),
                completed: run.get("completed").map(Js::truthy),
            },
            infra_reason: text(job, "infraReason"),
        }
    };
    Some(CiFailureLogs { excerpt: text(logs, "excerpt"), jobs: jobs.iter().map(job).collect() })
}

/// A GitHub with one open pull request whose build failed, and what it was
/// asked for.
async fn github() -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let calls = Arc::<Mutex<Vec<String>>>::default();
    let record = Arc::clone(&calls);
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let record = Arc::clone(&record);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                assert!(req.headers()["authorization"].to_str().unwrap().ends_with(" fake-token"));
                let path = req.uri().path().to_owned();
                let link = "https://github.com/acme/app/actions/runs/7/job/70";
                let job = json!({
                    "id": 70, "name": "build", "status": "completed", "conclusion": "failure",
                    "details_url": link, "html_url": link, "run_attempt": 1, "steps": [],
                });
                let body = match path.trim_start_matches("/repos/acme/app") {
                    "/pulls/7" => json!({
                        "id": 1, "number": 7, "title": "Seven", "state": "open", "mergeable": true,
                        "user": { "id": 1, "login": "me" }, "html_url": "https://github.com/acme/app/pull/7",
                        "head": { "sha": "bbb", "ref": "topic" }, "base": { "sha": "aaa", "ref": "main" },
                        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
                    })
                    .to_string(),
                    "/commits/bbb/check-runs" => {
                        json!({ "total_count": 1, "check_runs": [job] }).to_string()
                    }
                    "/commits/bbb/status" => json!({ "statuses": [] }).to_string(),
                    "/actions/runs/7/jobs" => json!({ "jobs": [job] }).to_string(),
                    "/actions/jobs/70/logs" => "npm error code ECONNRESET".to_owned(),
                    _ => "{}".to_owned(),
                };
                record.lock().unwrap().push(format!("{} {path}", req.method()));
                async move {
                    let response = Response::builder().header("content-type", "application/json");
                    Ok::<_, Infallible>(response.body(Full::new(Bytes::from(body))).unwrap())
                }
            });
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let _ =
                    hyper::server::conn::http1::Builder::new().serve_connection(io, service).await;
            });
        }
    });
    (url, calls)
}

#[tokio::test]
async fn reads_the_pull_request_here_and_runs_jobs_the_network_broke_again() {
    let (url, calls) = github().await;
    std::env::set_var("COC_TEST_GITHUB_API", url);
    let data = tempfile::tempdir().unwrap();
    let providers = json!({ "providers": { "github": { "token": "fake-token" } } }).to_string();
    std::fs::write(data.path().join("providers.json"), providers).unwrap();
    let scope = json!({
        "dataDir": data.path(), "localPath": "", "storageOriginId": "o",
        "tokenStore": {
            "namespace": "test", "file": data.path().join("tokens.json"),
            "coordinationDirectory": data.path(), "osStore": false,
        },
        "context": { "remoteUrl": "https://github.com/acme/app.git", "repoId": "ws" },
    });
    let repo = json!({ "repoId": "ws", "scope": scope });
    let answers = Answers::from([("pr-watch-repo", repo.into())]);
    let server = Server::start(answers, &[watch("7", 0.0, json!({}))]).await;
    for _ in 0..500 {
        if server.row("7").last_tick_at.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let event = server.row("7").event;
    assert!(event.contains("Re-ran 1 job"), "{event}");
    let rerun = "POST /repos/acme/app/actions/runs/7/rerun-failed-jobs".to_owned();
    assert!(calls.lock().unwrap().contains(&rerun));
    // Node only names the repo, never reads the pull request.
    server.looked_at();
    let asked: Vec<Value> = (server.got.lock().unwrap().iter())
        .filter(|(path, _)| path.contains("/query/"))
        .map(|(_, body)| serde_json::from_str(body).unwrap())
        .collect();
    assert_eq!(asked, [json!({ "workspaceId": "ws", "originId": "7" })]);
}

#[tokio::test]
async fn failed_looks_wait_longer_each_time_up_to_an_hour() {
    let event = |id: &str, failures: u32| {
        json!({ "event": {
            "type": "condition-monitor", "monitor": "ci-failure", "originId": id, "prId": id,
            "pollIntervalMs": 60_000, "lastSeenChecks": {}, "readFailures": failures,
        } })
    };
    let rows = [
        watch("first", -1000.0, json!({})),
        watch("third", -1000.0, event("third", 2)),
        watch("tenth", -1000.0, event("tenth", 9)),
    ];
    let server = Server::start(unreadable(), &rows).await;
    server.until_looked_at(&["first", "tenth", "third"]).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let wait = |id: &str| date_parse(server.row(id).next_tick_at.as_deref().unwrap()) - now_ms();
    assert!((50_000.0..70_000.0).contains(&wait("first")), "{}", wait("first"));
    assert!((230_000.0..250_000.0).contains(&wait("third")), "{}", wait("third"));
    assert!((3_500_000.0..3_600_000.0).contains(&wait("tenth")), "{}", wait("tenth"));
    assert!(server.row("tenth").event.contains("\"readFailures\":10"));
}

#[tokio::test]
async fn a_watch_ends_at_its_next_look_when_its_sandbox_is_gone() {
    let rows = [watch("gone", -1000.0, json!({ "workspaceId": "sandbox-gone" }))];
    let server = Server::start(unreadable(), &rows).await;
    for _ in 0..500 {
        if server.row("gone").status == "disarmed" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let ended = server.row("gone");
    assert_eq!(ended.status, "disarmed");
    assert!(ended.event.contains("Its sandbox was deleted"), "{}", ended.event);
    assert!(ended.next_tick_at.is_none());
    assert!(server.looked_at().is_empty());
}

#[tokio::test]
async fn a_deleted_sandbox_ends_the_live_watches_of_its_workspace() {
    let of = |id: &str, workspace: &str, status: &str| {
        watch(id, 60_000.0, json!({ "workspaceId": workspace, "status": status }))
    };
    let rows = [
        of("active", "sandbox-1", "active"),
        of("paused", "sandbox-1", "paused"),
        of("expired", "sandbox-1", "expired"),
        of("other", "ws", "active"),
    ];
    let server = Server::start(unreadable(), &rows).await;
    server.call("end_workspace", json!({ "workspace": "sandbox-1" })).await;
    for (id, status) in [
        ("active", "disarmed"),
        ("paused", "disarmed"),
        ("expired", "expired"),
        ("other", "active"),
    ] {
        let row = server.row(id);
        assert_eq!(row.status, status, "{id}");
        assert_eq!(row.event.contains("Its sandbox was deleted"), status == "disarmed", "{id}");
    }
}
