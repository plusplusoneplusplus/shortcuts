//! Schedules started by what happens in a GitHub repo: a fake GitHub, a fake
//! Node server and the real records. The rules (what counts as new, filters,
//! Azure DevOps requests) are tested in core.

mod common;

use std::convert::Infallible;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::schedules::repo_event_store::RepoEventStore;
use coc_native_core::schedules::store_service::RepoSchedules;
use coc_native_core::store::schedule_run::load_runs;
use coc_native_core::transcripts::json::Json;
use coc_server::chat_database::ChatDatabase;
use coc_server::file_store::FileStore;
use coc_server::schedule_runs::ScheduleRuns;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use common::{Answers, Front, NodeAnswer};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

const MINUTE: i64 = 60_000;

/// 2026-01-01T10:00:00Z, until a test moves it.
static NOW: AtomicI64 = AtomicI64::new(1_767_261_600_000);

fn now() -> f64 {
    NOW.load(Ordering::SeqCst) as f64
}

/// The next answers of the fake GitHub, and what it was asked.
#[derive(Default)]
struct GitHub {
    pulls: Vec<Value>,
    version: u32,
    /// Answered once instead, with a header.
    instead: Option<(u16, &'static str, &'static str)>,
    asked: Vec<String>,
}

impl GitHub {
    fn answer(&mut self, req: &Request<Incoming>) -> Response<Full<Bytes>> {
        let header = |name: &str| req.headers().get(name).map(|value| value.to_str().unwrap());
        assert_eq!(header("authorization"), Some("Bearer fake-token"));
        let etag = format!("W/\"{}\"", self.version);
        let known = header("if-none-match") == Some(&etag);
        self.asked.push(format!("{} {known}", req.uri().path()));
        let answer = Response::builder();
        if let Some((status, name, value)) = self.instead.take() {
            return answer.status(status).header(name, value).body(Full::default()).unwrap();
        }
        if known {
            return answer.status(304).body(Full::default()).unwrap();
        }
        let pulls = Value::from(self.pulls.clone()).to_string();
        answer.header("etag", etag).body(Full::new(Bytes::from(pulls))).unwrap()
    }
}

async fn github() -> (String, Arc<Mutex<GitHub>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let github = Arc::new(Mutex::new(GitHub::default()));
    let shared = Arc::clone(&github);
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let shared = Arc::clone(&shared);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let answer = shared.lock().unwrap().answer(&req);
                async move { Ok::<_, Infallible>(answer) }
            });
            tokio::spawn(async move {
                let http = hyper::server::conn::http1::Builder::new();
                let _ = http.serve_connection(TokioIo::new(stream), service).await;
            });
        }
    });
    (url, github)
}

fn pull(number: u32, sha: &str) -> Value {
    let at = iso_from_ms(now()).unwrap();
    json!({
        "number": number, "html_url": format!("https://github.com/octo/app/pull/{number}"),
        "created_at": at, "updated_at": at, "state": "open", "draft": false, "merged_at": null,
        "title": format!("PR {number}"), "body": "body", "user": { "login": "alice" },
        "labels": [], "base": { "ref": "main" }, "head": { "ref": "topic", "sha": sha },
    })
}

struct Server {
    front: Front,
    chats: ChatDatabase,
    runs: ScheduleRuns,
    github: Arc<Mutex<GitHub>>,
    remote: Arc<Mutex<Option<&'static str>>>,
    got: Mutex<Vec<(String, String)>>,
    data: tempfile::TempDir,
}

async fn start() -> Server {
    let (url, github) = github().await;
    std::env::set_var("COC_TEST_GITHUB_API", url);
    let data = tempfile::tempdir().unwrap();
    let dir = data.path().to_str().unwrap().to_owned();
    let remote = Arc::new(Mutex::new(None));
    let (scope_dir, scope_remote) = (dir.clone(), Arc::clone(&remote));
    let scope = NodeAnswer::reply(move |body| {
        assert_eq!(serde_json::from_str::<Value>(body).unwrap(), json!({ "root": "/repo" }));
        let context = scope_remote.lock().unwrap().map(|url: &str| json!({ "remoteUrl": url }));
        let tokens = json!({
            "namespace": "test", "file": format!("{scope_dir}/tokens.json"),
            "coordinationDirectory": scope_dir, "osStore": false,
        });
        let scope = json!({ "dataDir": scope_dir, "tokenStore": tokens, "context": context });
        json!({ "result": scope }).to_string()
    });
    let task = json!({ "id": "queued" }).into();
    let answers = Answers::from([("account-context", scope), ("schedule-task", task)]);
    let (chats, files) = (ChatDatabase::default(), FileStore::schedules());
    chats.open(&dir).unwrap();
    assert!(files.open(&dir));
    let queue = TaskQueues::new(chats.clone());
    let runs = ScheduleRuns::with_clock(chats.clone(), files.clone(), queue.clone(), now);
    let stores = Stores {
        chats: Some(chats.clone()),
        schedules: Some(files),
        queue: Some(queue),
        schedule_runs: Some(runs.clone()),
        ..Stores::default()
    };
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    Server { front, chats, runs, github, remote, got: Mutex::default(), data }
}

impl Server {
    fn files(&self) -> RepoSchedules {
        RepoSchedules::new(self.data.path(), "ws", None)
    }

    /// A schedule for new and changed pull requests. With `targetType` `other`
    /// its runs are over at once.
    async fn schedule(&self, over: Value) -> String {
        let mut entry = json!({
            "name": "On a PR", "target": "/repo/do.md", "params": {}, "onFailure": "notify",
            "status": "active", "events": [{ "event": "pull_request", "actions": ["opened", "synchronize"] }],
        });
        entry.as_object_mut().unwrap().extend(over.as_object().unwrap().clone());
        let entry = Json::parse(&entry.to_string()).unwrap();
        let entry = self.files().create(&entry, now()).unwrap();
        self.changed("/repo").await;
        entry.get("id").and_then(Json::as_str).unwrap().to_owned()
    }

    /// The repo's folder is `root` now, and its schedules changed.
    async fn changed(&self, root: &str) {
        let repo = format!(
            "INSERT INTO workspaces (id, name, root_path) VALUES ('ws', 'ws', '{root}') \
             ON CONFLICT (id) DO UPDATE SET root_path = excluded.root_path"
        );
        self.chats.get().unwrap().exec(&repo).unwrap();
        let answer = self.front.store("schedule_runs/repos", Value::Null).await;
        assert!(answer.get("result").is_some(), "{answer}");
        self.runs.changed("ws", "").await;
    }

    /// Let `minutes` pass and look once; answers the status Node got.
    async fn poll(&self, minutes: i64) -> Value {
        NOW.fetch_add(minutes * MINUTE, Ordering::SeqCst);
        let seen = self.statuses().len();
        self.runs.poll_repo_events().await;
        let mut said = self.statuses().split_off(seen);
        assert_eq!(said.len(), 1, "{said:?}");
        said.remove(0)
    }

    fn statuses(&self) -> Vec<Value> {
        let mut got = self.got.lock().unwrap();
        got.extend(self.front.node_got());
        assert!(!got.iter().any(|(_, body)| body.contains("fake-token")), "no token for Node");
        let events = got.iter().filter(|(path, _)| path.ends_with("event/repo-event-status"));
        let status = events.map(|(_, body)| {
            let body: Value = serde_json::from_str(body).unwrap();
            assert_eq!(body["workspaceId"], "ws");
            serde_json::from_str(body["status"].as_str().unwrap()).unwrap()
        });
        status.collect()
    }

    fn pulls(&self, pulls: Vec<Value>) {
        let mut github = self.github.lock().unwrap();
        github.pulls = pulls;
        github.version += 1;
    }

    fn asked(&self) -> Vec<String> {
        std::mem::take(&mut self.github.lock().unwrap().asked)
    }

    /// The summaries of the schedule's runs, oldest first.
    fn summaries(&self, id: &str) -> Vec<String> {
        let runs = load_runs(&self.chats.get().unwrap(), "ws", id).unwrap();
        runs.into_iter().rev().filter_map(|run| run.summary).collect()
    }

    fn skips(&self, id: &str) -> Vec<String> {
        let store = RepoEventStore::new(self.chats.get().unwrap()).unwrap();
        let skips = store.list_skips("ws", id).unwrap();
        let skips: Value = serde_json::from_str(&Json::Arr(skips).stringify()).unwrap();
        let reasons = skips.as_array().unwrap().iter();
        reasons.map(|skip| skip["reason"].as_str().unwrap().to_owned()).collect()
    }
}

/// One test, as the clock and GitHub's address are this process's.
#[tokio::test]
async fn new_events_start_schedules_once_and_node_hears_how_it_goes() {
    let server = start().await;
    let id = server.schedule(json!({ "targetType": "other" })).await;

    // Where the repo can't be watched, and why.
    server.changed("").await;
    let status = server.poll(0).await;
    assert_eq!(
        status,
        json!({ "state": "unavailable", "reason": "Workspace folder is not known yet" })
    );
    server.changed("/repo").await;
    let unavailable = |status: Value| {
        assert_eq!(status["state"], "unavailable", "{status}");
        status["reason"].as_str().unwrap().to_owned()
    };
    assert_eq!(unavailable(server.poll(1).await), "This repo has no origin remote");
    *server.remote.lock().unwrap() = Some("https://gitlab.com/octo/app.git");
    assert!(unavailable(server.poll(1).await).contains("github.com or Azure DevOps"));
    *server.remote.lock().unwrap() = Some("https://dev.azure.com/acme/web/_git/app");
    unavailable(server.poll(1).await);
    *server.remote.lock().unwrap() = Some("https://github.com/octo/app.git");
    assert!(unavailable(server.poll(1).await).contains("No GitHub account is connected"));
    assert_eq!(server.asked(), [] as [&str; 0]);
    let token = json!({ "providers": { "github": { "token": "fake-token" } } }).to_string();
    std::fs::write(server.data.path().join("providers.json"), token).unwrap();

    // What is there at first starts nothing, and an unchanged list is not sent.
    server.pulls(vec![pull(1, "a")]);
    let status = server.poll(1).await;
    assert_eq!((&status["state"], &status["repo"]), (&json!("ok"), &json!("octo/app")));
    assert_eq!(status["lastPolledAt"], iso_from_ms(now()).unwrap());
    server.poll(1).await;
    assert_eq!(server.asked(), ["/repos/octo/app/pulls false", "/repos/octo/app/pulls true"]);
    assert_eq!(server.summaries(&id), [] as [&str; 0]);

    // A new one starts the schedule, once.
    let first = pull(1, "a");
    server.pulls(vec![pull(2, "a"), first.clone()]);
    server.poll(1).await;
    assert_eq!(server.summaries(&id), ["PR #2 opened by alice: PR 2"]);
    server.pulls(vec![pull(2, "a"), first]);
    server.poll(1).await;
    assert_eq!(server.summaries(&id).len(), 1);
    // Its own changes start nothing until shortly after the run's end.
    server.pulls(vec![pull(2, "b")]);
    server.poll(0).await;
    assert_eq!(server.skips(&id), ["loop-guard"]);
    NOW.fetch_add(3 * MINUTE, Ordering::SeqCst);
    server.pulls(vec![pull(2, "c")]);
    server.poll(0).await;
    assert_eq!(server.summaries(&id).len(), 2);

    // GitHub asks to wait: nothing is read until then.
    server.asked();
    server.github.lock().unwrap().instead = Some((429, "retry-after", "600"));
    let limited = server.poll(1).await;
    assert_eq!(limited["state"], "error");
    assert!(limited["reason"].as_str().unwrap().contains("rate limit"), "{limited}");
    assert_eq!(server.asked().len(), 1);
    NOW.fetch_add(MINUTE, Ordering::SeqCst);
    server.runs.poll_repo_events().await;
    assert_eq!(server.asked(), [] as [&str; 0]);
    // The list is read afresh after that long, and other errors are told.
    server.pulls(vec![pull(3, "a")]);
    assert_eq!(server.poll(10).await["state"], "ok");
    assert_eq!(server.summaries(&id).len(), 2);
    server.github.lock().unwrap().instead = Some((401, "x", "y"));
    assert!(server.poll(1).await["reason"].as_str().unwrap().contains("HTTP 401"));
    // A redirect is not followed.
    server.asked();
    server.github.lock().unwrap().instead = Some((302, "location", "/elsewhere"));
    assert_eq!(server.poll(1).await["state"], "error");
    assert_eq!(server.asked(), ["/repos/octo/app/pulls true"]);

    // Without a schedule that waits, the repo is left alone.
    server.files().remove(&id).unwrap();
    server.changed("/repo").await;
    // What was stored of its events goes with it.
    assert_eq!(server.skips(&id), [] as [&str; 0]);
    assert_eq!(server.poll(1).await, json!({ "state": "idle" }));
    assert_eq!(server.asked(), [] as [&str; 0]);

    // While a run is going, its own PR starts no other.
    let id = server.schedule(json!({ "onFailure": "notify" })).await;
    server.poll(1).await;
    server.pulls(vec![pull(4, "a")]);
    server.poll(1).await;
    assert_eq!(server.summaries(&id).len(), 1);
    server.pulls(vec![pull(4, "b")]);
    server.poll(1).await;
    assert_eq!(server.skips(&id), ["loop-guard"]);
    // More than may wait: the rest are logged and leave no receipt.
    server.pulls((5..=9).map(|number| pull(number, "a")).collect());
    server.poll(1).await;
    assert_eq!(server.skips(&id), ["queue-full", "queue-full", "loop-guard"]);
}
