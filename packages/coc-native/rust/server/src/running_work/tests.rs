use std::process::{Command as Program, Stdio};
use std::time::Instant;

use async_trait::async_trait;
use coc_native_core::store::process_ops::{get_process_json, insert_process_json};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use super::*;
use crate::task_queues::tests::{serve, until, Node};
use crate::turns::{Outcome, Runner, Turn};

const LINE: &str = "Reply finished \u{b7} still running: ";

type Nodes = Arc<Mutex<Node>>;

/// Runs a task until it is stopped, or for `Notify` when it can't be.
struct Hangs {
    end: Option<Arc<Notify>>,
    runs: Arc<AtomicBool>,
}

#[async_trait]
impl Runner for Hangs {
    fn takes(&self, _turn: &Turn) -> bool {
        true
    }

    async fn run(&self, _turn: Turn, cancel: CancellationToken) -> Outcome {
        self.runs.store(true, Ordering::SeqCst);
        match &self.end {
            Some(end) => end.notified().await,
            None => cancel.cancelled().await,
        }
        Outcome::Cancelled
    }
}

/// Servers whose tasks run until `end`; without it, until they are stopped.
async fn start(end: Option<Arc<Notify>>) -> (Nodes, RunningWork, Arc<AtomicBool>) {
    let runs = Arc::<AtomicBool>::default();
    let runner = Hangs { end, runs: Arc::clone(&runs) };
    let node = Arc::new(Mutex::new(Node::new()));
    let (queues, chats) = {
        let node = node.lock().unwrap();
        (node.queues.clone(), node.chats().clone())
    };
    let upstream = serve(Arc::clone(&node)).await;
    queues.start(upstream.clone(), vec![Arc::new(runner)]);
    let work = RunningWork::new(chats, queues);
    work.0.node.get_or_init(|| upstream);
    (node, work, runs)
}

fn add_chat(work: &RunningWork, id: &str, status: &str, line: Option<&str>, turns: Value) {
    let mut metadata = json!({ "type": "chat", "workspaceId": "repo" });
    if let Some(line) = line {
        metadata["liveStatus"] = json!({ "text": line, "at": "2026-01-01T00:00:00.000Z" });
    }
    let chat = json!({
        "id": id, "type": "chat", "status": status, "promptPreview": "hi", "fullPrompt": "hi",
        "startTime": "2026-01-01T00:00:00.000Z", "metadata": metadata,
    });
    let database = work.0.chats.get().unwrap();
    insert_process_json(&database, &chat.to_string(), &turns.to_string()).unwrap();
}

fn chat(work: &RunningWork, id: &str) -> Value {
    let database = work.0.chats.get().unwrap();
    serde_json::from_str(&get_process_json(&database, id).unwrap().unwrap()).unwrap()
}

fn line(work: &RunningWork, id: &str) -> Option<String> {
    chat(work, id)["metadata"]["liveStatus"]["text"].as_str().map(str::to_owned)
}

fn told(node: &Nodes, name: &str) -> Vec<Value> {
    let node = node.lock().unwrap();
    node.asked.iter().filter(|(asked, _)| asked == name).map(|(_, body)| body.clone()).collect()
}

/// A program that runs for a minute, and is taken off the process list once it ends.
fn program() -> u32 {
    let mut program = match cfg!(windows) {
        true => Program::new("ping"),
        false => Program::new("sleep"),
    };
    let args: &[&str] = if cfg!(windows) { &["-n", "60", "127.0.0.1"] } else { &["60"] };
    let mut child = program.args(args).stdout(Stdio::null()).spawn().unwrap();
    let pid = child.id();
    std::thread::spawn(move || child.wait());
    pid
}

fn named(id: &str, pid: u32) -> Named {
    Named { id: id.into(), description: Some(format!("run {id}")), pid }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_idle_chat_names_what_it_left_running_until_that_is_stopped() {
    let (node, work, _) = start(None).await;
    let old = format!("{LINE}run a, run b");
    add_chat(&work, "idle", "completed", Some(&old), json!([]));
    add_chat(&work, "other", "completed", Some("Reading files"), json!([]));
    let (a, b, c) = (program(), program(), program());
    work.set("idle", vec![named("a", a), named("b", b), named("gone", 2_147_483_646)]);
    work.set("other", vec![named("c", c)]);
    until(|| told(&node, "background-commands").len() == 2).await;
    assert_eq!(line(&work, "idle"), Some(old));

    background_commands::stop(&background_commands::capture(a, &SystemHost), &SystemHost).unwrap();
    work.sweep().await;
    assert_eq!(line(&work, "idle"), Some(format!("{LINE}run b")));
    let last = told(&node, "background-commands").pop().unwrap();
    let left: Value = serde_json::from_str(last["commands"].as_str().unwrap()).unwrap();
    assert_eq!((&last["chatId"], left), (&json!("idle"), json!([named("b", b)])));
    assert_eq!(work.chats(), ["idle", "other"]);
    assert_eq!(work.of_chat("idle"), [("b".to_owned(), Some("run b".to_owned()), b)]);
    assert!(work.of_chat("none").is_empty());

    assert_eq!(work.stop("idle").await, Ok(true));
    assert!(!SystemHost.is_running(b));
    assert_eq!(line(&work, "idle"), None);
    assert_eq!(work.stop("idle").await, Ok(false));
    assert!(SystemHost.is_running(c), "another chat's command goes on");
    assert_eq!(work.stop("other").await, Ok(true));
    assert_eq!(line(&work, "other").as_deref(), Some("Reading files"));
    let changed = told(&node, "chat-changed");
    assert!(changed.len() == 2 && changed.iter().all(|change| change["chatId"] == "idle"));
}

fn half_a_reply() -> Value {
    json!([
        { "role": "user", "content": "hi", "turnIndex": 0, "timestamp": "2026-01-01T00:00:00.000Z", "timeline": [] },
        { "role": "assistant", "content": "Half", "streaming": true, "turnIndex": 1,
          "timestamp": "2026-01-01T00:00:01.000Z", "timeline": [] },
    ])
}

/// Have a task run in chat `queue_t`, and give the time from which it hangs.
async fn run_task(node: &Nodes, work: &RunningWork, runs: &AtomicBool, config: Value) -> f64 {
    add_chat(work, "queue_t", "running", None, half_a_reply());
    let task = json!({ "id": "t", "type": "chat", "priority": "normal", "repoId": "repo",
        "processId": "queue_t", "payload": { "kind": "chat", "mode": "ask" }, "config": config });
    node.lock().unwrap().send("enqueue", json!([task]));
    let started = || {
        let started = |task: &Js| task.prop("startedAt").to_number();
        let read = |queue: crate::task_queues::RepoQueue| queue.tasks.running().map(started).next();
        work.0.queues.read(None, read).into_iter().flatten().next()
    };
    until(|| runs.load(Ordering::SeqCst)).await;
    started().unwrap() + 60_000.0 + GRACE_MS
}

fn status_of_task(work: &RunningWork) -> String {
    let status = |task: &Js| task.prop("status").js_string();
    let read = work.0.queues.read(None, |queue| queue.tasks.task("t").map(status));
    read.into_iter().flatten().next().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_that_hangs_is_stopped_and_its_chat_says_so() {
    let (node, work, runs) = start(None).await;
    let limit = run_task(&node, &work, &runs, json!({ "timeoutMs": 60_000 })).await;
    let command = program();
    work.set("queue_t", vec![named("a", command)]);
    work.fail_hanging(limit).await;
    assert_eq!(status_of_task(&work), "running", "not yet over the limit");
    work.fail_hanging(limit + 1000.0).await;
    assert_eq!(status_of_task(&work), "failed");
    until(|| chat(&work, "queue_t")["conversationTurns"][1]["interrupted"] == true).await;
    let chat = chat(&work, "queue_t");
    let error =
        "Task stale \u{2014} running for 6m 1s, exceeded timeout (1m 0s) + grace period (5m 0s)";
    assert_eq!((&chat["status"], &chat["error"]), (&json!("failed"), &json!(error)));
    assert!(chat["endTime"].is_string());
    let turns = chat["conversationTurns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);
    assert_eq!((&turns[1]["content"], &turns[1]["turnIndex"]), (&json!("Half"), &json!(1)));
    assert_eq!(turns[1]["interruptionReason"], error);
    assert!(turns[1]["streaming"].is_null() || turns[1]["streaming"] == false);
    assert!(!SystemHost.is_running(command));
    assert_eq!(told(&node, "queue-stop-work"), [json!({ "task": "t" })]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_says_that_its_work_goes_on_until_it_ends() {
    let end = Arc::new(Notify::new());
    let (node, work, runs) = start(Some(Arc::clone(&end))).await;
    run_task(&node, &work, &runs, json!({})).await;
    node.lock().unwrap().send("forceFailTask", json!(["t", "Lost."]));
    work.end_failed("t", "Lost.", Duration::from_millis(50)).await;
    let error = || chat(&work, "queue_t")["error"].as_str().map(str::to_owned);
    assert_eq!(error(), Some(format!("Lost. {STILL_RUNNING}")));
    end.notify_one();
    until(|| error().as_deref() == Some("Lost.")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn work_that_must_not_be_stopped_is_left_and_a_chat_that_moved_on_too() {
    let end = Arc::new(Notify::new());
    let (node, work, runs) = start(Some(Arc::clone(&end))).await;
    run_task(&node, &work, &runs, json!({ "cancelRunning": false })).await;
    node.lock().unwrap().send("forceFailTask", json!(["t", "Lost"]));
    let began = Instant::now();
    work.end_failed("t", "Lost", Duration::from_secs(60)).await;
    assert!(began.elapsed() < Duration::from_secs(30), "it waits only for what it stopped");
    assert!(told(&node, "queue-stop-work").is_empty());
    assert_eq!(chat(&work, "queue_t")["error"], format!("Lost. {STILL_RUNNING}"));

    let database = work.0.chats.get().unwrap();
    update(&database, "queue_t", vec![("status", Js::str("running"))]).unwrap();
    let over = work.0.queues.work_of("t").unwrap().runs.unwrap().1;
    end.notify_one();
    over.cancelled().await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(chat(&work, "queue_t")["status"], "running");
    // Nothing runs for it any more.
    work.end_failed("t", "Lost again", Duration::from_secs(60)).await;
    let chat = chat(&work, "queue_t");
    assert_eq!((&chat["status"], &chat["error"]), (&json!("failed"), &json!("Lost again")));
}
