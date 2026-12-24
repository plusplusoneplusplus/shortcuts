//! A plan's pull request on GitHub, read by this process for the plan's queue:
//! what holds the repo, and what a merge does. (The rules and the rest of the
//! timer are tested in `plan_pr_watches.rs` itself.)

mod common;

use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{get_process_head_json, insert_process_json};
use coc_server::chat_database::ChatDatabase;
use coc_server::plan_pr_watches::PlanPrWatches;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use common::{node_answering, Answers, Front, NodeAnswer};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

const URL: &str = "https://github.com/acme/app/pull/7";

/// GitHub, whose pull request 7 is as `pull` says; without one it is gone.
async fn github(pull: Arc<Mutex<Value>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let pull = Arc::clone(&pull);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let pull = pull.lock().unwrap().clone();
                let (status, body) = match req.uri().path() {
                    "/repos/acme/app/pulls/7" if pull.is_null() => {
                        (404, json!({ "message": "Not Found" }))
                    }
                    "/repos/acme/app/pulls/7" => (200, pull),
                    path if path.ends_with("/status") => {
                        (200, json!({ "state": "success", "statuses": [] }))
                    }
                    path if path.ends_with("/check-runs") => {
                        let run = json!({ "id": 1, "name": "build", "status": "completed",
                            "conclusion": "failure" });
                        (200, json!({ "total_count": 1, "check_runs": [run] }))
                    }
                    _ => (200, json!([])),
                };
                async move {
                    let response = Response::builder()
                        .status(status)
                        .header("content-type", "application/json");
                    let body = Full::new(Bytes::from(body.to_string()));
                    Ok::<_, Infallible>(response.body(body).unwrap())
                }
            });
            tokio::spawn(
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service),
            );
        }
    });
    url
}

fn pull(over: Value) -> Value {
    let mut pull = json!({
        "id": 1, "number": 7, "title": "Seven", "state": "open", "user": { "id": 1, "login": "me" },
        "head": { "sha": "bbb", "ref": "topic" }, "base": { "sha": "aaa", "ref": "main" },
        "mergeable": true, "mergeable_state": "blocked", "auto_merge": { "merge_method": "squash" },
        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
    });
    pull.as_object_mut().unwrap().extend(over.as_object().unwrap().clone());
    pull
}

// One test: the fake GitHub's address is this process's environment.
#[tokio::test]
async fn a_plan_waits_for_its_pull_request_on_github() {
    let shown = Arc::new(Mutex::new(pull(json!({ "auto_merge": null }))));
    std::env::set_var("COC_TEST_GITHUB_API", github(Arc::clone(&shown)).await);
    let data = tempfile::tempdir().unwrap();
    let dir = data.path().to_str().unwrap().to_owned();
    let providers = json!({ "providers": { "github": { "token": "fake-token" } } }).to_string();
    std::fs::write(data.path().join("providers.json"), providers).unwrap();

    let chats = ChatDatabase::default();
    chats.open(&dir).unwrap();
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    let chat = json!({ "id": "made-it", "type": "chat", "status": "completed",
        "promptPreview": "go", "startTime": "2026-01-01T00:00:00.000Z",
        "metadata": { "type": "chat" } });
    insert_process_json(&database, &chat.to_string(), "[]").unwrap();
    let queues = TaskQueues::new(chats.clone());
    let stores =
        Stores { queue: Some(queues.clone()), chats: Some(chats.clone()), ..Stores::default() };
    let front = Front::start_with("CHAT_SERVICE", stores, Answers::default(), None).await;
    let seq = Mutex::new(0);
    let change = |op: &str, args: Value| {
        let seq = {
            let mut seq = seq.lock().unwrap();
            *seq += 1;
            *seq
        };
        let op = json!({ "queue": 1, "seq": seq, "repoId": "app", "rootPath": "/app", "op": op,
            "args": args.to_string(), "made": "made", "now": now_ms() });
        front.store("queue/apply", json!({ "ops": [op] }))
    };
    change("open", json!([100])).await;
    let gate = json!({ "chainId": "chain-1", "implementTaskId": "implement-1",
        "implementProcessId": "made-it", "submissionStatus": "submitted", "prUrl": URL,
        "prNumber": 7 });
    change("restoreRepoGate", json!(["app", gate])).await;

    let registered = Arc::new(Mutex::new(true));
    let known = Arc::clone(&registered);
    let scope = json!({ "result": {
        "dataDir": dir, "localPath": "", "storageOriginId": "o",
        "tokenStore": { "namespace": "test", "file": format!("{dir}/tokens.json"),
            "coordinationDirectory": dir, "osStore": false },
        "context": { "remoteUrl": "https://github.com/acme/app.git", "repoId": "app" },
    } });
    let scope = NodeAnswer::reply(move |_| match *known.lock().unwrap() {
        true => scope.to_string(),
        false => json!({ "result": null }).to_string(),
    });
    let changed = json!({ "results": [null] });
    let (node, seen) =
        node_answering([("pull-request-scope", scope), ("queue-change", changed.into())]).await;
    let pace = Duration::from_millis(20);
    tokio::spawn(PlanPrWatches::with_pace(queues, chats, pace, pace).run(node));

    // The next change of the queue that Node was asked for.
    let next = || async {
        for _ in 0..500 {
            let got = std::mem::take(&mut *seen.lock().unwrap());
            assert!(got.iter().all(|(path, _)| !path.ends_with("plan-pr-checks")), "{got:?}");
            let mut asked = got.iter().filter(|(path, _)| path.ends_with("/queue-change"));
            if let Some((_, body)) = asked.next_back() {
                let body: Value = serde_json::from_str(body).unwrap();
                let args: Value = serde_json::from_str(body["args"].as_str().unwrap()).unwrap();
                return (body["op"].as_str().unwrap().to_owned(), args);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("Node was not asked for a change");
    };
    let held = |why: &'static str| {
        let next = &next;
        async move {
            let mut last = Value::Null;
            for _ in 0..20 {
                let (op, args) = next().await;
                assert_eq!((op.as_str(), &args[0]), ("pauseRepo", &json!("app")));
                last = args[1]["displayName"].clone();
                if last == format!("Holding for PR #7: {why}") {
                    return;
                }
            }
            panic!("never held for {why}, but {last}");
        }
    };
    held("auto-merge is not enabled").await;
    *shown.lock().unwrap() = pull(json!({}));
    held("auto-merge blocked (pending-review)").await;
    *shown.lock().unwrap() = pull(json!({ "mergeable_state": "clean" }));
    held("failing checks").await;
    *shown.lock().unwrap() = pull(json!({ "state": "closed" }));
    held("closed without merging").await;
    *registered.lock().unwrap() = false;
    held("status unavailable (Workspace app not found)").await;
    *registered.lock().unwrap() = true;
    *shown.lock().unwrap() = Value::Null;
    held("status unavailable (Not Found)").await;

    let merged = json!({ "state": "closed", "merged": true, "merged_at": "2026-01-02T00:00:00Z" });
    *shown.lock().unwrap() = pull(merged);
    let resumed = loop {
        let (op, args) = next().await;
        if op != "pauseRepo" {
            break (op, args);
        }
    };
    // This Node never sends the changes back, so both are asked for each time.
    assert!(
        [
            ("releaseRepoGate".to_owned(), json!(["app", "chain-1"])),
            ("resumeRepo".to_owned(), json!(["app"]))
        ]
        .contains(&resumed),
        "{resumed:?}"
    );
    let head = get_process_head_json(&database, "made-it", true).unwrap().unwrap();
    let head: Value = serde_json::from_str(&head).unwrap();
    assert_eq!(
        head["metadata"]["implementationPr"],
        json!({ "chainId": "chain-1", "prUrl": URL, "prNumber": 7, "prState": "merged" })
    );
    change("releaseRepoGate", json!(["app", "chain-1"])).await;
}
