//! Schedules started by this process: what Node is asked to queue, what the
//! pages hear, and what the run rows and files say when the work ended.

mod common;

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use coc_native_core::schedules::store_service::RepoSchedules;
use coc_native_core::sqlite::Database;
use coc_native_core::store::schedule_run::{load_runs, upsert_run, ScheduleRunRow};
use coc_native_core::transcripts::json::Json;
use coc_server::chat_database::ChatDatabase;
use coc_server::file_store::FileStore;
use coc_server::schedule_runs::ScheduleRuns;
use coc_server::services::automation_service::automation_id;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};

struct Server {
    front: Front,
    chats: ChatDatabase,
    /// What Node got so far.
    got: Mutex<Vec<(String, String)>>,
    /// The changes sent to the task queue.
    changes: Mutex<u64>,
    data: tempfile::TempDir,
}

fn answers() -> Answers {
    let queued = |body: &str| {
        let body: Value = serde_json::from_str(body).unwrap();
        let task: Value = serde_json::from_str(body["task"].as_str().unwrap()).unwrap();
        json!({ "result": { "id": task["id"] } }).to_string()
    };
    Answers::from([
        ("schedule-task", NodeAnswer::reply(queued)),
        ("schedule-ralph", json!({ "id": "loop" }).into()),
    ])
}

async fn start(answers: Answers, now: fn() -> f64) -> Server {
    start_after(answers, now, |_, _| {}).await
}

/// `before` writes what an earlier run of the server left.
async fn start_after(
    answers: Answers,
    now: fn() -> f64,
    before: impl FnOnce(&Database, &RepoSchedules),
) -> Server {
    let data = tempfile::tempdir().unwrap();
    let data_dir = data.path().to_str().unwrap();
    let (chats, files) = (ChatDatabase::default(), FileStore::schedules());
    chats.open(data_dir).unwrap();
    assert!(files.open(data_dir));
    before(&chats.get().unwrap(), &RepoSchedules::new(data.path(), "ws", None));
    let queue = TaskQueues::new(chats.clone());
    let runs = ScheduleRuns::with_clock(chats.clone(), files.clone(), queue.clone(), now);
    let stores = Stores {
        chats: Some(chats.clone()),
        schedules: Some(files),
        queue: Some(queue),
        schedule_runs: Some(runs),
        ..Stores::default()
    };
    let front = Front::start_with("AUTOMATION_SERVICE", stores, answers, None).await;
    let server = Server { front, chats, got: Mutex::default(), changes: Mutex::default(), data };
    server.queue("open", json!([100])).await;
    server.queue("startProcessing", json!([0, 2, 1])).await;
    server
}

impl Server {
    fn files(&self) -> RepoSchedules {
        RepoSchedules::new(self.data.path(), "ws", None)
    }

    /// Add an active schedule and say so, as Node does.
    async fn schedule(&self, over: Value) -> String {
        let mut entry = json!({
            "name": "Daily", "target": "/repo/do.md", "params": {}, "onFailure": "notify",
            "status": "active",
        });
        entry.as_object_mut().unwrap().extend(over.as_object().unwrap().clone());
        let entry = Json::parse(&entry.to_string()).unwrap();
        let entry = self.files().create(&entry, now_ms()).unwrap();
        self.changed().await;
        entry.get("id").and_then(Json::as_str).unwrap().to_owned()
    }

    async fn changed(&self) {
        self.call("schedule_runs/changed", json!({ "workspaceId": "ws", "timeZone": "UTC" })).await;
    }

    async fn call(&self, op: &str, body: Value) -> Value {
        let answer = self.front.store(op, body).await;
        assert!(answer.get("result").is_some(), "{op}: {answer}");
        answer["result"].clone()
    }

    async fn fire(&self, id: &str, name: &str, fire: Value) -> Value {
        let body = json!({ "workspaceId": "ws", "scheduleId": id, "fire": fire, "name": name });
        self.call("schedule_runs/fire", body).await
    }

    /// A change of the task queue, as Node sends it.
    async fn queue(&self, op: &str, args: Value) {
        let seq = {
            let mut changes = self.changes.lock().unwrap();
            *changes += 1;
            *changes
        };
        let op = json!({
            "queue": 1, "seq": seq, "repoId": "ws", "rootPath": "/repo", "op": op,
            "args": args.to_string(), "made": "made", "now": now_ms(),
        });
        self.call("queue/apply", json!({ "ops": [op] })).await;
    }

    /// Run the task to `end`, the queue's operation.
    async fn end(&self, task: &Value, end: &str, args: Value) {
        self.queue("enqueue", json!([task])).await;
        self.queue("markStarted", json!([task["id"]])).await;
        self.queue(end, args).await;
    }

    /// The bodies Node got for one query or event.
    fn asked(&self, what: &str) -> Vec<Value> {
        let mut got = self.got.lock().unwrap();
        got.extend(self.front.node_got());
        got.iter()
            .filter(|(path, _)| path.ends_with(what))
            .map(|(_, body)| serde_json::from_str(body).unwrap())
            .collect()
    }

    fn tasks(&self) -> Vec<Value> {
        let task = |body: Value| serde_json::from_str(body["task"].as_str().unwrap()).unwrap();
        self.asked("query/schedule-task").into_iter().map(task).collect()
    }

    /// What the pages heard: the event and the run's status and error.
    fn told(&self) -> Vec<String> {
        let words = |event: Value| {
            let run: Value = serde_json::from_str(event["run"].as_str().unwrap()).unwrap();
            let error = run["error"].as_str().unwrap_or_default();
            let kind = event["type"].as_str().unwrap();
            format!("{kind} {} {error}", run["status"].as_str().unwrap()).trim().to_owned()
        };
        let told = self.asked("event/schedule-run").into_iter().map(words);
        // Node only takes down the task then.
        told.filter(|told| told != "schedule-run-queued running").collect()
    }

    fn settled(&self) -> Vec<String> {
        let name = |event: Value| event["name"].as_str().unwrap().to_owned();
        self.asked("event/schedule-settled").into_iter().map(name).collect()
    }

    fn runs(&self, id: &str) -> Vec<ScheduleRunRow> {
        load_runs(&self.chats.get().unwrap(), "ws", id).unwrap()
    }

    async fn until(&self, what: &str, ok: impl Fn() -> bool) {
        for _ in 0..500 {
            if ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never happened: {what}; Node got {:?}", self.got.lock().unwrap());
    }
}

/// A time of day that starts half a second before 10:00 UTC, so that a clock
/// that follows every minute comes due.
fn before_ten() -> f64 {
    static START: OnceLock<Instant> = OnceLock::new();
    1_767_261_600_000.0 - 500.0 + START.get_or_init(Instant::now).elapsed().as_millis() as f64
}

#[tokio::test]
async fn a_clock_starts_a_run_once_and_follows_it_to_its_end() {
    let server = start(answers(), before_ten).await;
    let once = json!({ "cron": "0 10 * * *", "provider": "claude", "model": "opus" });
    let id = server.schedule(once).await;
    let paused = json!({ "cron": "0 10 * * *", "status": "paused" });
    server.schedule(paused).await;
    server.until("a task", || !server.tasks().is_empty()).await;
    let task = server.tasks().remove(0);
    assert_eq!(task["displayName"], "[Schedule] Daily");
    assert_eq!(task["repoId"], "ws");
    assert_eq!(task["config"], json!({ "model": "opus" }));
    assert_eq!(task["payload"]["provider"], "claude");
    assert_eq!(task["payload"]["mode"], "autopilot");
    assert_eq!(task["payload"]["context"]["scheduleId"], id);
    server.until("the task on the run", || server.runs(&id)[0].task_id.is_some()).await;
    let run = server.runs(&id).remove(0);
    let name = task["id"].as_str().unwrap();
    assert_eq!((run.status.as_str(), run.trigger.as_str()), ("running", "cron"));
    assert_eq!(run.started_at.get(..16), Some("2026-01-01T10:00"));
    assert_eq!(run.process_id, Some(format!("queue_{name}")));

    server.end(&task, "markCompleted", json!([name, null])).await;
    server.until("the end", || server.told().len() == 2).await;
    assert_eq!(server.told(), ["schedule-triggered running", "schedule-run-complete completed"]);
    let run = server.runs(&id).remove(0);
    assert_eq!((run.status.as_str(), run.error), ("completed", None));
    assert!(run.completed_at.is_some() && run.duration_ms.is_some());
    assert_eq!(server.tasks().len(), 1);
}

/// The seconds that `minutes_passing` skipped.
static SKIPPED: AtomicU32 = AtomicU32::new(0);

/// `before_ten`, with the time that was skipped.
fn minutes_passing() -> f64 {
    before_ten() + f64::from(SKIPPED.load(Ordering::SeqCst)) * 1000.0
}

/// Go to 300 ms before the next minute.
fn skip_to_next_minute() {
    let ahead = 60_000.0 - minutes_passing().rem_euclid(60_000.0) - 300.0;
    SKIPPED.fetch_add((ahead / 1000.0).max(0.0) as u32, Ordering::SeqCst);
}

#[tokio::test]
async fn a_clock_that_comes_due_during_a_run_is_missed() {
    let server = start(answers(), minutes_passing).await;
    let id = server.schedule(json!({ "cron": "* * * * *" })).await;
    server.until("a run", || !server.tasks().is_empty()).await;
    // Any change sets the clock again, as in Node.
    skip_to_next_minute();
    server.changed().await;
    server.until("a missed one", || server.runs(&id).len() == 2).await;
    let missed = server.runs(&id).remove(0);
    assert_eq!((missed.status.as_str(), missed.duration_ms), ("missed", Some(0.0)));
    assert_eq!(missed.error.as_deref(), Some("Previous schedule run still active"));
    assert_eq!(server.tasks().len(), 1);
    let task = server.tasks().remove(0);
    skip_to_next_minute();
    server.end(&task, "markCompleted", json!([task["id"], null])).await;
    server.until("the next run", || server.tasks().len() == 2).await;
}

#[tokio::test]
async fn fires_wait_their_turn_and_node_hears_when_each_is_over() {
    let server = start(answers(), now_ms).await;
    let api = json!({ "api": { "tokenHash": "x", "createdAt": "2026-01-01T00:00:00.000Z" } });
    let id = server.schedule(api).await;
    let fire = |text: &str| json!({ "trigger": "api", "text": text });
    let first = server.fire(&id, "one", fire("one\nmore")).await;
    assert_eq!(first["run"]["status"], "running");
    assert_eq!(first["run"]["summary"], "one");
    assert_eq!(server.fire(&id, "two", fire("two")).await, json!({ "position": 1 }));
    assert_eq!(server.fire(&id, "three", fire("three")).await, json!({ "position": 2 }));
    assert_eq!(server.fire(&id, "four", fire("four")).await, json!({ "position": 3 }));
    let refused = server.fire(&id, "five", fire("five")).await;
    assert_eq!(refused["refused"]["code"], "queue-full");
    let event = server.fire(&id, "event", json!({ "trigger": "event" })).await;
    assert_eq!(event["refused"]["code"], "not-found", "it has no event trigger");

    let task = server.tasks().remove(0);
    assert!(task["payload"]["prompt"].as_str().unwrap().contains("untrusted data"));
    server.end(&task, "markFailed", json!([task["id"], "no luck"])).await;
    server.until("the second", || server.tasks().len() == 2).await;
    assert_eq!(server.settled(), ["one"]);
    // Newest first; the first run failed and the schedule goes on.
    let failed = server.runs(&id).into_iter().find(|run| run.status == "failed").unwrap();
    assert_eq!(failed.error.as_deref(), Some("no luck"));

    // The schedule goes away, and with it those that wait.
    server.files().remove(&id).unwrap();
    server.changed().await;
    server.until("the rest", || server.settled().len() == 3).await;
    assert_eq!(server.settled(), ["one", "three", "four"]);
    let task = server.tasks().remove(1);
    server.end(&task, "cancelTask", json!([task["id"]])).await;
    server.until("the last", || server.settled().len() == 4).await;
    assert_eq!(server.told().last().unwrap(), "schedule-run-complete cancelled");
}

#[tokio::test]
async fn the_hourly_limit_and_the_state_refuse_a_fire() {
    let server = start(answers(), now_ms).await;
    let events = json!({ "events": [{ "event": "issues" }], "targetType": "other" });
    let id = server.schedule(events).await;
    // A target type nobody knows is over at once.
    for fires in 1..=20 {
        let fired = server.fire(&id, "e", json!({ "trigger": "event" })).await;
        assert!(fired.get("refused").is_none(), "{fired}");
        // Runs that have not ended yet could fill the queue.
        server.until("the end", || server.settled().len() == fires).await;
    }
    let refused = server.fire(&id, "e", json!({ "trigger": "event" })).await;
    assert_eq!(refused["refused"]["code"], "rate-limited");
    let paused = ("status".to_owned(), Some(Json::Str("paused".to_owned())));
    server.files().update(&id, &[paused], now_ms()).unwrap();
    let refused = server.fire(&id, "e", json!({ "trigger": "event" })).await;
    let inactive = json!({ "code": "inactive", "message": "Schedule is paused" });
    assert_eq!(refused["refused"], inactive);
    assert_eq!(
        server.fire("gone", "m", json!({ "trigger": "manual" })).await["refused"]["code"],
        "not-found"
    );
    assert_eq!(
        server.fire(&id, "m", json!({ "trigger": "manual" })).await["run"]["trigger"],
        "manual"
    );
}

#[tokio::test]
async fn a_failure_stops_a_schedule_that_asks_for_it() {
    let refusing = Answers::from([("schedule-task", json!({ "error": "no room" }).into())]);
    let server = start(refusing, now_ms).await;
    let id = server.schedule(json!({ "onFailure": "stop", "targetType": "script" })).await;
    server.fire(&id, "hand", json!({ "trigger": "manual" })).await;
    server.until("the end", || server.settled() == ["hand"]).await;
    let task = server.tasks().remove(0);
    assert_eq!(task["payload"]["kind"], "run-script");
    let run = server.runs(&id).remove(0);
    assert_eq!((run.error.as_deref(), run.task_id), (Some("no room"), None));
    let entry = server.files().get(&id, now_ms()).unwrap().unwrap();
    assert_eq!(entry.get("status").and_then(Json::as_str), Some("stopped"));
    let changed = json!({ "workspaceId": "ws", "scheduleId": id });
    assert_eq!(server.asked("event/schedule-changed"), [changed]);
}

#[tokio::test]
async fn a_script_timeout_fails_the_run_and_stops_its_schedule() {
    let server = start(answers(), now_ms).await;
    let id = server.schedule(json!({ "onFailure": "stop", "targetType": "script" })).await;
    server.fire(&id, "hand", json!({ "trigger": "manual" })).await;
    server.until("the task", || !server.tasks().is_empty()).await;
    let task = server.tasks().remove(0);
    server.end(&task, "markFailed", json!([task["id"], "Timed out after 60 s"])).await;
    server.until("the end", || server.settled() == ["hand"]).await;
    let run = server.runs(&id).remove(0);
    assert_eq!(
        (run.status.as_str(), run.error.as_deref()),
        ("failed", Some("Timed out after 60 s"))
    );
    let entry = server.files().get(&id, now_ms()).unwrap().unwrap();
    assert_eq!(entry.get("status").and_then(Json::as_str), Some("stopped"));
}

#[tokio::test]
async fn cancelling_a_run_does_not_stop_its_schedule() {
    let server = start(answers(), now_ms).await;
    let id = server.schedule(json!({ "onFailure": "stop", "targetType": "script" })).await;
    server.fire(&id, "hand", json!({ "trigger": "manual" })).await;
    server.until("the task", || !server.tasks().is_empty()).await;
    let task = server.tasks().remove(0);
    server.end(&task, "cancelTask", json!([task["id"]])).await;
    server.until("the end", || server.settled() == ["hand"]).await;
    let run = server.runs(&id).remove(0);
    assert_eq!((run.status.as_str(), run.error), ("cancelled", None));
    let entry = server.files().get(&id, now_ms()).unwrap().unwrap();
    assert_eq!(entry.get("status").and_then(Json::as_str), Some("active"));
}

#[tokio::test]
async fn runs_an_earlier_server_left_going_end() {
    let ids = Mutex::new(Vec::new());
    let server = start_after(answers(), now_ms, |database, schedules| {
        let tasks = [
            ("lost", None),
            ("cut", Some(("failed", "Task interrupted by server restart"))),
            ("done", Some(("completed", ""))),
            ("broke", Some(("failed", "no luck"))),
            ("waits", Some(("queued", ""))),
        ];
        for (task, stored) in tasks {
            let entry = json!({
                "name": task, "target": "/repo/do.md", "params": {}, "onFailure": "stop",
                "status": "active",
            });
            let entry = Json::parse(&entry.to_string()).unwrap();
            let entry = schedules.create(&entry, now_ms()).unwrap();
            let id = entry.get("id").and_then(Json::as_str).unwrap().to_owned();
            let run = ScheduleRunRow {
                id: format!("run_{task}"),
                schedule_id: id.clone(),
                repo_id: "ws".into(),
                started_at: "2026-01-01T10:00:00.000Z".into(),
                completed_at: None,
                status: "running".into(),
                trigger: "cron".into(),
                summary: None,
                error: None,
                duration_ms: None,
                process_id: Some(format!("queue_{task}")),
                task_id: Some(task.into()),
            };
            upsert_run(database, &run).unwrap();
            ids.lock().unwrap().push(id);
            let Some((status, error)) = stored else { continue };
            let row = format!(
                "INSERT INTO queue_tasks (id, repo_id, type, priority, status, created_at, payload, config, error)
                 VALUES ('{task}', 'ws', 'chat', 'normal', '{status}', 1, '{{}}', '{{}}', NULLIF('{error}', ''))"
            );
            database.exec(&row).unwrap();
        }
    })
    .await;
    let ids = ids.into_inner().unwrap();
    let run = |at: usize| {
        let run = server.runs(&ids[at]).remove(0);
        (run.status, run.error.unwrap_or_default())
    };
    let is = |status: &str, error: &str| (status.to_owned(), error.to_owned());
    server.until("the ends", || (0..4).all(|at| run(at).0 != "running")).await;
    assert_eq!(run(0), is("failed", "The server restarted during this run"));
    assert_eq!(run(1), is("failed", "The server restarted during this run"));
    assert_eq!(run(2), is("completed", ""));
    assert_eq!(run(3), is("failed", "no luck"));
    assert_eq!(run(4), is("running", ""));
    assert!(server.runs(&ids[0])[0].completed_at.is_some());
    // A restart does not stop a schedule; a failure of its own does.
    let status = |at: usize| {
        let entry = server.files().get(&ids[at], now_ms()).unwrap().unwrap();
        entry.get("status").and_then(Json::as_str).unwrap().to_owned()
    };
    server.until("the stop", || status(3) == "stopped").await;
    assert_eq!([status(0), status(1), status(2)], ["active", "active", "active"]);

    // The one that still waited is followed to its end.
    let task = json!({
        "id": "waits", "type": "chat", "priority": "normal", "config": {}, "payload": {},
    });
    server.end(&task, "markCompleted", json!(["waits", null])).await;
    server.until("the last end", || run(4).0 == "completed").await;
}

#[tokio::test]
async fn a_ralph_run_ends_with_its_session() {
    let server = start(answers(), now_ms).await;
    let id = server.schedule(json!({ "mode": "ralph" })).await;
    let manual = json!({ "trigger": "manual" });
    let first = server.fire(&id, "a", manual.clone()).await["run"].clone();
    assert_eq!((&first["taskId"], &first["processId"]), (&json!("loop"), &json!("queue_loop")));
    let asked = server.asked("query/schedule-ralph").remove(0);
    assert_eq!(asked["sessionId"], first["ralphSessionId"]);
    assert!(asked["goal"].as_str().unwrap().contains("Follow the instruction /repo/do.md."));
    let iteration = |session: &Value, id: &str| {
        json!({
            "id": id, "type": "chat", "priority": "normal", "config": {},
            "payload": { "kind": "chat", "context": { "ralph": { "sessionId": session } } },
        })
    };
    // An iteration that ends well leaves the session going.
    let done = iteration(&asked["sessionId"], "loop");
    server.end(&done, "markCompleted", json!(["loop", null])).await;
    assert_eq!(server.settled(), [] as [&str; 0]);
    let ended = json!({ "sessionId": asked["sessionId"], "reason": "complete" });
    server.call("schedule_runs/ralph_ended", ended).await;
    server.until("the end", || server.settled() == ["a"]).await;
    assert_eq!(server.runs(&id)[0].status, "completed");

    server.fire(&id, "b", manual.clone()).await;
    let session = server.asked("query/schedule-ralph").remove(1)["sessionId"].clone();
    let broken = iteration(&session, "two");
    server.end(&broken, "markFailed", json!(["two", "no luck"])).await;
    server.until("the failure", || server.settled() == ["a", "b"]).await;

    server.fire(&id, "c", manual).await;
    let session = server.asked("query/schedule-ralph").remove(2)["sessionId"].clone();
    let ended = json!({ "sessionId": session, "reason": "no-signal" });
    server.call("schedule_runs/ralph_ended", ended).await;
    server.until("the last", || server.settled() == ["a", "b", "c"]).await;
    let told = server.told();
    assert_eq!(told[3], "schedule-run-complete failed no luck");
    assert_eq!(told[5], "schedule-run-complete failed no-signal");
}

#[tokio::test]
async fn runs_on_the_same_item_go_on_in_one_chat() {
    let server = start(answers(), now_ms).await;
    let schedule = json!({ "events": [{ "event": "pull_request" }], "chatPolicy": "one-per-item" });
    let id = server.schedule(schedule).await;
    let fire = |number: u32| {
        json!({ "trigger": "event", "event": {
            "event": "pull_request", "action": "opened", "repo": "o/r", "number": number, "url": "u",
        } })
    };
    let first = server.fire(&id, "1", fire(7)).await["run"]["processId"].clone();
    let task = server.tasks().remove(0);
    server.end(&task, "markCompleted", json!([task["id"], null])).await;
    server.until("the end", || server.settled().len() == 1).await;
    // The chat is not stored yet, so nothing can go on in it.
    assert_ne!(server.fire(&id, "2", fire(7)).await["run"]["processId"], first);
    let task = server.tasks().remove(1);
    server.end(&task, "markCompleted", json!([task["id"], null])).await;
    server.until("the second end", || server.settled().len() == 2).await;
    let chat = format!("queue_{}", task["id"].as_str().unwrap());
    let row = format!(
        "INSERT INTO processes (id, type, prompt_preview, full_prompt, status, start_time, workspace_id, metadata) \
         VALUES ('{chat}', 'chat', '', '', 'completed', '2026-01-01T00:00:00.000Z', 'ws', '{{}}')"
    );
    server.chats.get().unwrap().exec(&row).unwrap();
    assert_eq!(server.fire(&id, "3", fire(7)).await["run"]["processId"], chat);
    let task = server.tasks().remove(2);
    assert_eq!((&task["processId"], &task["payload"]["processId"]), (&json!(chat), &json!(chat)));
    assert_ne!(task["id"], json!(chat));
}

#[tokio::test]
async fn a_person_runs_a_schedule_and_reads_its_events() {
    let server = start(answers(), now_ms).await;
    let schedule = server.schedule(json!({})).await;
    let id = automation_id("ws", &schedule);
    let run = json!({ "id": id, "text": "only the docs" });
    let run = server.front.rpc("AutomationService/RunAutomation", run);
    let work = async {
        server.until("a task", || !server.tasks().is_empty()).await;
        let task = server.tasks().remove(0);
        assert_eq!(task["repoId"], "ws");
        let got = server.front.rpc("AutomationService/GetAutomation", json!({ "id": id })).await;
        assert_eq!(got["automation"]["running"], true);
        assert_eq!(got["automation"]["lastRun"]["status"], "AUTOMATION_RUN_STATUS_RUNNING");
        server.end(&task, "markCompleted", json!([task["id"], null])).await;
    };
    let (ran, ()) = tokio::join!(run, work);
    assert_eq!(ran["automation"]["id"], json!(id), "{ran}");
    let summary = json!([ran["run"]["trigger"], ran["run"]["status"], ran["run"]["summary"]]);
    assert_eq!(summary, json!(["manual", "AUTOMATION_RUN_STATUS_SUCCEEDED", "only the docs"]));
    assert_eq!(server.runs(&schedule).len(), 1);
    assert_eq!(ran["automation"]["running"], Value::Null);
    assert_eq!(ran["automation"]["lastRun"], ran["run"]);
    let list = json!({ "repoId": "ws", "skipLastRun": true });
    let listed = server.front.rpc("AutomationService/ListAutomations", list).await;
    assert_eq!(listed["automations"][0]["id"], json!(id));
    assert_eq!(listed["automations"][0]["lastRun"], Value::Null);
    assert!(server.asked("query/schedule-context").is_empty());

    let get = json!({ "id": id, "includeEvents": true });
    let got = server.front.rpc("AutomationService/GetAutomation", get).await;
    assert_eq!(got["eventSource"], json!({ "state": "idle" }), "{got}");
    let missing = json!({ "id": automation_id("ws", "sch_none") });
    let missing = server.front.rpc("AutomationService/RunAutomation", missing).await;
    assert_eq!(missing["code"], "not_found");
    let chat = json!({ "id": automation_id("ws", "chat-cron:x") });
    // Node has the chats' timers here.
    assert_eq!(server.front.rpc("AutomationService/RunAutomation", chat).await, "node");
    // Ralph and dreams start in Node.
    let dreams = json!({ "id": automation_id("ws", "dreams") });
    assert_eq!(server.front.rpc("AutomationService/RunAutomation", dreams).await, "node");
}
