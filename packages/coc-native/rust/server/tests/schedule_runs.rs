//! Schedules started by this process: what Node is asked to queue, what the
//! pages hear, and what the run rows and files say when the work ended.

mod common;

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::clock_marks::{ClockMark, ClockMarks};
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
use tokio::sync::oneshot;

struct Server {
    front: Front,
    chats: ChatDatabase,
    schedules: ScheduleRuns,
    /// The names of the fires that are over, in their order.
    over: Arc<Mutex<Vec<String>>>,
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
    start_in(tempfile::tempdir().unwrap(), answers, now, before).await
}

/// [`start_after`] in the data folder `data`, which may be an earlier server's.
async fn start_in(
    data: tempfile::TempDir,
    answers: Answers,
    now: fn() -> f64,
    before: impl FnOnce(&Database, &RepoSchedules),
) -> Server {
    let data_dir = data.path().to_str().unwrap();
    let (chats, files) = (ChatDatabase::default(), FileStore::schedules());
    chats.open(data_dir).unwrap();
    assert!(files.open(data_dir));
    // The clocks of the tests are set in this zone.
    std::env::set_var("TZ", "UTC");
    let repo =
        "INSERT OR IGNORE INTO workspaces (id, name, root_path) VALUES ('ws', 'ws', '/repo')";
    chats.get().unwrap().exec(repo).unwrap();
    before(&chats.get().unwrap(), &RepoSchedules::new(data.path(), "ws", None));
    let queue = TaskQueues::new(chats.clone());
    let runs = ScheduleRuns::with_clock(chats.clone(), files.clone(), queue.clone(), now);
    let stores = Stores {
        chats: Some(chats.clone()),
        schedules: Some(files),
        queue: Some(queue),
        schedule_runs: Some(runs.clone()),
        ..Stores::default()
    };
    let front = Front::start_with("AUTOMATION_SERVICE", stores, answers, None).await;
    let server = Server {
        front,
        chats,
        schedules: runs,
        over: Arc::default(),
        got: Mutex::default(),
        changes: Mutex::default(),
        data,
    };
    server.call("schedule_runs/repos", Value::Null).await;
    server.queue("open", json!([100])).await;
    server.queue("startProcessing", json!([0, 2, 1])).await;
    server
}

impl Server {
    fn files(&self) -> RepoSchedules {
        RepoSchedules::new(self.data.path(), "ws", None)
    }

    /// Add an active schedule and say so, as `AutomationService` does.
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
        self.schedules.changed("ws", "").await;
    }

    async fn call(&self, op: &str, body: Value) -> Value {
        let answer = self.front.store(op, body).await;
        assert!(answer.get("result").is_some(), "{op}: {answer}");
        answer["result"].clone()
    }

    /// Fire for a repo event; `name` is in [`Self::settled`] once it is over.
    async fn fire(&self, id: &str, name: &str, what: Value) -> Value {
        let (over, ended) = oneshot::channel();
        let (names, name) = (self.over.clone(), name.to_owned());
        tokio::spawn(async move {
            let _ = ended.await;
            names.lock().unwrap().push(name);
        });
        self.schedules.fire_event("ws", id, &Js::from_value(&what), over).await.unwrap()
    }

    /// Fire for a caller that has the token of the schedule's API trigger.
    async fn call_from_outside(&self, id: &str, text: &str) -> Value {
        self.schedules.fire_from_outside("ws", id, Js::str(text)).await.unwrap()
    }

    /// Have a person start a run; as for [`Self::fire`].
    fn by_hand(&self, id: &str, name: &str) {
        let (schedules, names) = (self.schedules.clone(), self.over.clone());
        let (id, name) = (id.to_owned(), name.to_owned());
        tokio::spawn(async move {
            assert!(schedules.run_by_hand("ws", None, &id, "").await.unwrap().is_some());
            names.lock().unwrap().push(name);
        });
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
        self.over.lock().unwrap().clone()
    }

    fn runs(&self, id: &str) -> Vec<ScheduleRunRow> {
        load_runs(&self.chats.get().unwrap(), "ws", id).unwrap()
    }

    /// What the schedules' clocks wait for.
    fn marks(&self) -> Vec<(String, ClockMark)> {
        ClockMarks::new(self.chats.get().unwrap()).unwrap().list("ws").unwrap()
    }

    fn mark(&self, id: &str) -> ClockMark {
        let marks = self.marks().into_iter().find(|(mark, _)| mark == id);
        marks.unwrap_or_else(|| panic!("no clock for {id}: {:?}", self.marks())).1
    }

    /// Stop this server and start another on its data, at `now`.
    async fn restart(self, now: fn() -> f64) -> Server {
        self.call("schedule_runs/stop", Value::Null).await;
        let Server { data, .. } = self;
        start_in(data, answers(), now, |_, _| {}).await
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

/// Half a second before 10:00 UTC. The time only passes from `start` on, which
/// a test sets once its schedule is there, however long that took.
fn before_ten(start: &OnceLock<Instant>) -> f64 {
    let passed = start.get().map_or(0, |start| start.elapsed().as_millis());
    1_767_261_600_000.0 - 500.0 + passed as f64
}

#[tokio::test]
async fn a_clock_starts_a_run_once_and_follows_it_to_its_end() {
    static START: OnceLock<Instant> = OnceLock::new();
    let server = start(answers(), || before_ten(&START)).await;
    let once = json!({ "cron": "0 10 * * *", "provider": "claude", "model": "opus" });
    let id = server.schedule(once).await;
    let paused = json!({ "cron": "0 10 * * *", "status": "paused" });
    server.schedule(paused).await;
    START.set(Instant::now()).unwrap();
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

static MINUTES_START: OnceLock<Instant> = OnceLock::new();

/// The seconds that `minutes_passing` skipped.
static SKIPPED: AtomicU32 = AtomicU32::new(0);

/// `before_ten`, with the time that was skipped.
fn minutes_passing() -> f64 {
    before_ten(&MINUTES_START) + f64::from(SKIPPED.load(Ordering::SeqCst)) * 1000.0
}

/// Go to a second or two before the next minute.
fn skip_to_next_minute() {
    let ahead = 60_000.0 - minutes_passing().rem_euclid(60_000.0) - 1000.0;
    SKIPPED.fetch_add((ahead / 1000.0).max(0.0) as u32, Ordering::SeqCst);
}

#[tokio::test]
async fn a_clock_that_comes_due_during_a_run_is_missed() {
    let server = start(answers(), minutes_passing).await;
    let id = server.schedule(json!({ "cron": "* * * * *" })).await;
    MINUTES_START.set(Instant::now()).unwrap();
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
async fn fires_wait_their_turn_and_say_when_each_is_over() {
    let server = start(answers(), now_ms).await;
    let id = server.schedule(json!({ "events": [{ "event": "issues" }] })).await;
    let first = server.fire(&id, "one", json!({ "text": "one\nmore" })).await;
    assert_eq!(first["run"]["status"], "running");
    assert_eq!(first["run"]["summary"], "one");
    let fire = |name: &'static str| server.fire(&id, name, json!({ "text": name }));
    assert_eq!(fire("two").await, json!({ "position": 1 }));
    assert_eq!(fire("three").await, json!({ "position": 2 }));
    assert_eq!(fire("four").await, json!({ "position": 3 }));
    assert_eq!(fire("five").await["refused"]["code"], "queue-full");
    let outside = server.call_from_outside(&id, "hi").await;
    assert_eq!(outside["refused"]["code"], "not-found", "it has no API trigger");
    server.until("the refused one", || server.settled() == ["five"]).await;

    let task = server.tasks().remove(0);
    assert!(task["payload"]["prompt"].as_str().unwrap().contains("untrusted data"));
    server.end(&task, "markFailed", json!([task["id"], "no luck"])).await;
    server.until("the second", || server.tasks().len() == 2).await;
    server.until("the first end", || server.settled() == ["five", "one"]).await;
    // Newest first; the first run failed and the schedule goes on.
    let failed = server.runs(&id).into_iter().find(|run| run.status == "failed").unwrap();
    assert_eq!(failed.error.as_deref(), Some("no luck"));

    // The schedule goes away, and with it those that wait.
    server.files().remove(&id).unwrap();
    server.changed().await;
    server.until("the rest", || server.settled().len() == 4).await;
    let mut dropped = server.settled().split_off(2);
    dropped.sort();
    assert_eq!(dropped, ["four", "three"]);
    let task = server.tasks().remove(1);
    server.end(&task, "cancelTask", json!([task["id"]])).await;
    server.until("the last", || server.settled().last().unwrap() == "two").await;
    assert_eq!(server.told().last().unwrap(), "schedule-run-complete cancelled");
}

#[tokio::test]
async fn the_hourly_limit_and_the_state_refuse_a_fire() {
    let server = start(answers(), now_ms).await;
    let api = json!({ "tokenHash": "x", "createdAt": "2026-01-01T00:00:00.000Z" });
    let both = json!({ "events": [{ "event": "issues" }], "api": api, "targetType": "other" });
    let id = server.schedule(both).await;
    // A target type nobody knows is over at once.
    for fires in 1..=20 {
        let fired = server.fire(&id, "e", json!({})).await;
        assert!(fired.get("refused").is_none(), "{fired}");
        // Runs that have not ended yet could fill the queue.
        server.until("the end", || server.settled().len() == fires).await;
    }
    assert_eq!(server.fire(&id, "e", json!({})).await["refused"]["code"], "rate-limited");
    // Callers from outside have a limit of their own.
    let outside = server.call_from_outside(&id, "hi").await;
    assert_eq!(
        (&outside["run"]["trigger"], &outside["run"]["summary"]),
        (&json!("api"), &json!("hi"))
    );
    let paused = ("status".to_owned(), Some(Json::Str("paused".to_owned())));
    server.files().update(&id, &[paused], now_ms()).unwrap();
    let inactive = json!({ "code": "inactive", "message": "Schedule is paused" });
    assert_eq!(server.fire(&id, "e", json!({})).await["refused"], inactive);
    let by_hand = async |id: &str| server.schedules.run_by_hand("ws", None, id, "").await.unwrap();
    assert_eq!(by_hand("gone").await, None);
    let run = by_hand(&id).await.unwrap();
    let run = server.runs(&id).into_iter().find(|row| row.id == run).unwrap();
    assert_eq!((run.trigger.as_str(), run.status.as_str()), ("manual", "completed"));
}

#[tokio::test]
async fn a_failure_stops_a_schedule_that_asks_for_it() {
    let refusing = Answers::from([("schedule-task", json!({ "error": "no room" }).into())]);
    let server = start(refusing, now_ms).await;
    let id = server.schedule(json!({ "onFailure": "stop", "targetType": "script" })).await;
    server.by_hand(&id, "hand");
    server.until("the end", || server.settled() == ["hand"]).await;
    let task = server.tasks().remove(0);
    assert_eq!(task["payload"]["kind"], "run-script");
    let run = server.runs(&id).remove(0);
    assert_eq!((run.error.as_deref(), run.task_id), (Some("no room"), None));
    let entry = server.files().get(&id, now_ms()).unwrap().unwrap();
    assert_eq!(entry.get("status").and_then(Json::as_str), Some("stopped"));
    let changed = json!({ "workspaceId": "ws", "scheduleId": id });
    assert_eq!(server.asked("event/schedule-changed").last(), Some(&changed));
}

#[tokio::test]
async fn a_script_timeout_fails_the_run_and_stops_its_schedule() {
    let server = start(answers(), now_ms).await;
    let id = server.schedule(json!({ "onFailure": "stop", "targetType": "script" })).await;
    server.by_hand(&id, "hand");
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
    server.by_hand(&id, "hand");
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
    let asked = async |at: usize| {
        server.until("a session", || server.asked("query/schedule-ralph").len() > at).await;
        server.asked("query/schedule-ralph").remove(at)
    };
    server.by_hand(&id, "a");
    let first = asked(0).await;
    server.until("its task", || server.runs(&id)[0].task_id.is_some()).await;
    let run = server.runs(&id).remove(0);
    assert_eq!(
        (run.task_id.as_deref(), run.process_id.as_deref()),
        (Some("loop"), Some("queue_loop"))
    );
    server.until("the pages", || !server.asked("event/schedule-run").is_empty()).await;
    let queued = server.asked("event/schedule-run").pop().unwrap();
    let queued: Value = serde_json::from_str(queued["run"].as_str().unwrap()).unwrap();
    assert_eq!(queued["ralphSessionId"], first["sessionId"]);
    assert!(first["goal"].as_str().unwrap().contains("Follow the instruction /repo/do.md."));
    let iteration = |session: &Value, id: &str| {
        json!({
            "id": id, "type": "chat", "priority": "normal", "config": {},
            "payload": { "kind": "chat", "context": { "ralph": { "sessionId": session } } },
        })
    };
    // An iteration that ends well leaves the session going.
    let done = iteration(&first["sessionId"], "loop");
    server.end(&done, "markCompleted", json!(["loop", null])).await;
    assert_eq!(server.settled(), [] as [&str; 0]);
    let ended = json!({ "sessionId": first["sessionId"], "reason": "complete" });
    server.call("schedule_runs/ralph_ended", ended).await;
    server.until("the end", || server.settled() == ["a"]).await;
    assert_eq!(server.runs(&id)[0].status, "completed");

    server.by_hand(&id, "b");
    let session = asked(1).await["sessionId"].clone();
    let broken = iteration(&session, "two");
    server.end(&broken, "markFailed", json!(["two", "no luck"])).await;
    server.until("the failure", || server.settled() == ["a", "b"]).await;

    server.by_hand(&id, "c");
    let session = asked(2).await["sessionId"].clone();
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
        json!({ "event": {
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

    let get = json!({ "id": id, "includeEvents": true });
    let got = server.front.rpc("AutomationService/GetAutomation", get).await;
    assert_eq!(got["eventSource"], json!({ "state": "idle" }), "{got}");
    let missing = json!({ "id": automation_id("ws", "sch_none") });
    let missing = server.front.rpc("AutomationService/RunAutomation", missing).await;
    assert_eq!(missing["code"], "not_found");
    let chat = json!({ "id": automation_id("ws", "chat-cron:x") });
    let refused = server.front.rpc("AutomationService/RunAutomation", chat).await;
    assert_eq!(refused["code"], "failed_precondition", "{refused}");
}

#[tokio::test]
async fn node_hands_on_the_fires_of_other_computers() {
    let server = start(answers(), now_ms).await;
    let api = |hash: &str| json!({ "tokenHash": hash, "createdAt": "2026-01-01T00:00:00.000Z" });
    let (token, hash) = ("coc_at_x", coc_native_core::schedules::fire::hash_api_token("coc_at_x"));
    let id = server.schedule(json!({ "api": api(&hash) })).await;
    let fire = async |schedule: &str, token: &str, body: &str| {
        let fire = json!({
            "path": format!("/api/workspaces/ws/schedules/{schedule}/fire"),
            "authorization": format!("Bearer {token}"), "body": body,
        });
        let answer = server.call("schedule_runs/fire", fire).await;
        let body: Value = serde_json::from_str(answer["body"].as_str().unwrap()).unwrap();
        (answer["status"].clone(), body)
    };
    let (status, started) = fire(&id, token, r#"{"text":"built"}"#).await;
    assert_eq!((status, &started["status"]), (json!(202), &json!("started")));
    let run = server.runs(&id).remove(0);
    assert_eq!((json!(run.id), run.summary.as_deref()), (started["runId"].clone(), Some("built")));
    assert_eq!(fire(&id, token, "").await.1, json!({ "status": "queued", "position": 1 }));
    for (schedule, token) in [(&*id, "wrong"), ("sch_none", token)] {
        assert_eq!(fire(schedule, token, "").await.0, 401);
    }
    assert_eq!(fire(&id, token, "{").await, (json!(400), json!({ "error": "Invalid JSON" })));
}

/// 2026-01-01 10:00 UTC.
const TEN: f64 = 1_767_261_600_000.0;
const MINUTE: f64 = 60_000.0;
const HOUR: f64 = 60.0 * MINUTE;
const DAY: f64 = 24.0 * HOUR;
const DAILY: &str = "0 10 * * *";
const TEN_MINUTES: &str = "*/10 * * * *";

/// A schedule with `cron`, created the day before.
fn create(schedules: &RepoSchedules, cron: &str, status: &str) -> String {
    let entry = json!({
        "name": "Daily", "target": "/repo/do.md", "params": {}, "onFailure": "notify",
        "status": status, "cron": cron,
    });
    let entry = schedules.create(&Json::parse(&entry.to_string()).unwrap(), TEN - DAY).unwrap();
    entry.get("id").and_then(Json::as_str).unwrap().to_owned()
}

/// [`create`], with a clock that waited for `due` when the server went down.
fn waiting(database: &Database, schedules: &RepoSchedules, cron: &str, due: f64) -> String {
    let id = create(schedules, cron, "active");
    ClockMarks::new(database.clone()).unwrap().armed("ws", &id, cron, "UTC", due, 0).unwrap();
    id
}

/// A run of an earlier server that was still going when it stopped.
fn cut_off(database: &Database, id: &str, at: f64) {
    let run = ScheduleRunRow {
        id: "run_cut".into(),
        schedule_id: id.to_owned(),
        repo_id: "ws".into(),
        started_at: coc_native_core::schedules::iso_from_ms(at).unwrap(),
        completed_at: None,
        status: "running".into(),
        trigger: "cron".into(),
        summary: None,
        error: None,
        duration_ms: None,
        process_id: Some("queue_cut".into()),
        task_id: Some("cut".into()),
    };
    upsert_run(database, &run).unwrap();
}

const LATE_AT_TEN: &str = "Late: due at 2026-01-01T10:00:00.000Z. CoC was not running";

#[tokio::test]
async fn a_time_that_passed_while_the_server_was_down_runs_late_once() {
    let id = Mutex::new(String::new());
    let server = start_after(
        answers(),
        || TEN + 2.0 * MINUTE,
        |database, schedules| {
            *id.lock().unwrap() = waiting(database, schedules, DAILY, TEN);
        },
    )
    .await;
    let id = id.into_inner().unwrap();
    server
        .until("the late run", || server.runs(&id).first().is_some_and(|r| r.task_id.is_some()))
        .await;
    let run = server.runs(&id).remove(0);
    assert_eq!((run.status.as_str(), run.trigger.as_str()), ("running", "cron"));
    assert_eq!(run.summary.as_deref(), Some(LATE_AT_TEN));
    assert_eq!(server.tasks().len(), 1);
    // Written down with the run: the time is handled, the clock waits for tomorrow.
    assert_eq!((server.mark(&id).handled, server.mark(&id).due), (Some(TEN), TEN + DAY));

    // Two restarts in a row: the run was cut off, and nothing starts again.
    let server = server.restart(|| TEN + 3.0 * MINUTE).await;
    server.until("the cut-off run", || server.runs(&id)[0].status == "failed").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let runs = server.runs(&id);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0].error.as_deref(), Some("The server restarted during this run"));
    assert!(server.tasks().is_empty());
    assert_eq!(server.mark(&id).handled, Some(TEN));
}

#[tokio::test]
async fn an_older_time_is_one_missed_entry() {
    let id = Mutex::new(String::new());
    // Down for two days and five hours: three times passed.
    let server = start_after(
        answers(),
        || TEN + 2.0 * DAY + 5.0 * HOUR,
        |database, schedules| {
            *id.lock().unwrap() = waiting(database, schedules, DAILY, TEN);
        },
    )
    .await;
    let id = id.into_inner().unwrap();
    server.until("the missed entry", || !server.told().is_empty()).await;
    assert_eq!(server.told(), ["schedule-run-complete missed CoC was not running"]);
    let runs = server.runs(&id);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!((runs[0].status.as_str(), runs[0].trigger.as_str()), ("missed", "cron"));
    assert_eq!(runs[0].started_at, "2026-01-03T10:00:00.000Z");
    assert!(server.tasks().is_empty());
    assert_eq!(server.mark(&id).handled, Some(TEN + 2.0 * DAY));
}

#[tokio::test]
async fn nothing_is_made_up_for_a_paused_new_changed_deleted_or_handled_schedule() {
    let ids = Mutex::new(Vec::new());
    let server = start_after(
        answers(),
        || TEN + 2.0 * MINUTE,
        |database, schedules| {
            let marks = ClockMarks::new(database.clone()).unwrap();
            let paused = create(schedules, DAILY, "paused");
            marks.armed("ws", &paused, DAILY, "UTC", TEN, 0).unwrap();
            // Created while the server was down: its clock was never set.
            let new = create(schedules, DAILY, "active");
            // Its time changed: the clock waited for another one.
            let changed = create(schedules, DAILY, "active");
            marks.armed("ws", &changed, "0 9 * * *", "UTC", TEN - HOUR, 0).unwrap();
            // Ran for that time already.
            let done = waiting(database, schedules, DAILY, TEN);
            marks.fired("ws", &done, TEN, None, 0).unwrap();
            // Deleted while the server was down.
            marks.armed("ws", "sch_gone", DAILY, "UTC", TEN, 0).unwrap();
            ids.lock().unwrap().extend([paused, new, changed, done]);
        },
    )
    .await;
    let ids = ids.into_inner().unwrap();
    let set = || {
        let marks = server.marks();
        marks.len() == 3 && marks.iter().all(|(_, mark)| mark.due == TEN + DAY)
    };
    server.until("the clocks", set).await;
    let mut kept: Vec<String> = server.marks().into_iter().map(|(id, _)| id).collect();
    let mut armed = ids[1..].to_vec();
    kept.sort();
    armed.sort();
    assert_eq!(kept, armed, "the paused and deleted ones keep nothing");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(ids.iter().all(|id| server.runs(id).is_empty()));
    assert!(server.tasks().is_empty() && server.told().is_empty());
}

#[tokio::test]
async fn a_run_cut_off_by_the_restart_is_not_run_again_but_a_later_time_is() {
    let id = Mutex::new(String::new());
    // Ran at 10:00, cut off at 10:05, back at 10:12: only 10:10 runs.
    let server = start_after(
        answers(),
        || TEN + 12.0 * MINUTE,
        |database, schedules| {
            let new = waiting(database, schedules, TEN_MINUTES, TEN);
            *id.lock().unwrap() = new.clone();
            let id = new;
            let marks = ClockMarks::new(database.clone()).unwrap();
            marks.fired("ws", &id, TEN, Some(TEN + 10.0 * MINUTE), 0).unwrap();
            cut_off(database, &id, TEN);
        },
    )
    .await;
    let id = id.into_inner().unwrap();
    server.until("the late run", || server.runs(&id).len() == 2).await;
    let runs = server.runs(&id);
    let late = runs.iter().find(|run| run.status == "running").unwrap();
    let late_at = "Late: due at 2026-01-01T10:10:00.000Z. CoC was not running";
    assert_eq!(late.summary.as_deref(), Some(late_at));
    let cut = runs.iter().find(|run| run.id == "run_cut").unwrap();
    assert_eq!(cut.error.as_deref(), Some("The server restarted during this run"));
    server.until("its task", || server.tasks().len() == 1).await;
}

#[tokio::test]
async fn a_schedule_every_ten_minutes_runs_once_for_an_hour_down() {
    let id = Mutex::new(String::new());
    let server = start_after(
        answers(),
        || TEN + 63.0 * MINUTE,
        |database, schedules| {
            *id.lock().unwrap() = waiting(database, schedules, TEN_MINUTES, TEN);
        },
    )
    .await;
    let id = id.into_inner().unwrap();
    server
        .until("the late run", || server.runs(&id).first().is_some_and(|r| r.task_id.is_some()))
        .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let runs = server.runs(&id);
    assert_eq!(runs.len(), 1, "{runs:?}");
    let late_at = "Late: due at 2026-01-01T11:00:00.000Z. CoC was not running";
    assert_eq!(runs[0].summary.as_deref(), Some(late_at));
    assert_eq!(server.tasks().len(), 1);
    let mark = server.mark(&id);
    assert_eq!((mark.handled, mark.due), (Some(TEN + HOUR), TEN + 70.0 * MINUTE));
}

static NAP_START: OnceLock<Instant> = OnceLock::new();
static NAP_MINUTES: AtomicU32 = AtomicU32::new(0);
static SLEEP_START: OnceLock<Instant> = OnceLock::new();
static SLEEP_MINUTES: AtomicU32 = AtomicU32::new(0);

fn after_a_nap() -> f64 {
    before_ten(&NAP_START) + f64::from(NAP_MINUTES.load(Ordering::SeqCst)) * MINUTE
}

fn after_a_sleep() -> f64 {
    before_ten(&SLEEP_START) + f64::from(SLEEP_MINUTES.load(Ordering::SeqCst)) * MINUTE
}

#[tokio::test]
async fn a_computer_that_slept_through_a_time_runs_it_late() {
    let server = start(answers(), after_a_nap).await;
    let id = server.schedule(json!({ "cron": DAILY })).await;
    // The clock waits for 10:00, and the computer sleeps for two minutes.
    server.until("the clock", || server.marks().iter().any(|(set, _)| *set == id)).await;
    NAP_MINUTES.store(2, Ordering::SeqCst);
    NAP_START.set(Instant::now()).unwrap();
    server
        .until("the late run", || server.runs(&id).first().is_some_and(|r| r.task_id.is_some()))
        .await;
    let run = server.runs(&id).remove(0);
    let late_at = "Late: due at 2026-01-01T10:00:00.000Z. The computer was asleep";
    assert_eq!(run.summary.as_deref(), Some(late_at));
    assert_eq!(server.tasks().len(), 1);
}

#[tokio::test]
async fn a_computer_that_slept_for_hours_writes_one_missed_entry() {
    let server = start(answers(), after_a_sleep).await;
    let id = server.schedule(json!({ "cron": DAILY })).await;
    server.until("the clock", || server.marks().iter().any(|(set, _)| *set == id)).await;
    SLEEP_MINUTES.store(5 * 60, Ordering::SeqCst);
    SLEEP_START.set(Instant::now()).unwrap();
    server.until("the missed entry", || !server.runs(&id).is_empty()).await;
    let runs = server.runs(&id);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0].status, "missed");
    assert_eq!(runs[0].error.as_deref(), Some("The computer was asleep"));
    assert_eq!(runs[0].started_at, "2026-01-01T10:00:00.000Z");
    assert!(server.tasks().is_empty());
}

/// Runs the schedule once, as a person would, and answers the task it queued.
async fn queued_task_of(server: &Server, schedule: &str) -> Value {
    let id = automation_id("ws", schedule);
    let run = server.front.rpc("AutomationService/RunAutomation", json!({ "id": id }));
    let work = async {
        server.until("a task", || !server.tasks().is_empty()).await;
        let task = server.tasks().remove(0);
        server.end(&task, "markCompleted", json!([task["id"], null])).await;
        task
    };
    tokio::join!(run, work).1
}

/// The schedule's own model is its choice: the stored task carries it without
/// the default marker, so the turn refuses it when the agent can't run it.
#[tokio::test]
async fn a_stored_schedule_queues_its_own_model_as_a_choice() {
    for (provider, model) in [
        ("claude", "no-such-model-xyz"),
        ("codex", "claude-sonnet-4.6"),
        ("copilot", "claude-provider-default"),
    ] {
        let server = start(answers(), now_ms).await;
        let schedule = server.schedule(json!({ "provider": provider, "model": model })).await;
        let task = queued_task_of(&server, &schedule).await;
        assert_eq!(task["config"], json!({ "model": model }), "{provider}");
        assert_eq!(task["payload"]["provider"], provider);
    }
}

/// The repo's default model is no choice of the schedule's agent.
#[tokio::test]
async fn the_repos_default_model_is_queued_as_a_default() {
    let server = start(answers(), now_ms).await;
    let folder = server.data.path().join("repos/ws");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("preferences.json"), r#"{"defaultModel":"claude-sonnet-4.6"}"#)
        .unwrap();
    let schedule = server.schedule(json!({ "provider": "codex" })).await;
    let task = queued_task_of(&server, &schedule).await;
    assert_eq!(task["config"]["model"], "claude-sonnet-4.6");
    assert_eq!(task["config"]["modelIsDefault"], true);
}
