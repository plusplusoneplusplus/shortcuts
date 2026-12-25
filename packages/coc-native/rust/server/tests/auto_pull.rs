//! With `COC_STORE_OWNER_GIT_OPS=server` the front pulls the repos whose
//! `autoPull` preference is on. The (fake) Node server only lists the repos,
//! says which account they use (none) and hears of the change. That coc hands
//! the timers over is checked by its `test/server/auto-pull-service.test.ts`.

use std::convert::Infallible;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use coc_base::store_owner::StoreOwners;
use coc_native_core::server_git::auto_pull_state::date_parse;
use coc_server::rpc::Upstream;
use coc_server::stores::Stores;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::HeaderValue;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

/// The bodies of the `git-changed` events.
type Events = Arc<Mutex<Vec<Value>>>;

async fn fake_node(data_dir: &Path, repos: Arc<Mutex<Value>>) -> (Upstream, Events) {
    let (node, events, _) = fake_node_failing(data_dir, repos, 0).await;
    (node, events)
}

async fn fake_node_failing(
    data_dir: &Path,
    repos: Arc<Mutex<Value>>,
    failures: usize,
) -> (Upstream, Events, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let events = Events::default();
    let (record, data_dir) = (events.clone(), data_dir.to_owned());
    let attempts = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&attempts);
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (record, repos, data_dir) = (record.clone(), repos.clone(), data_dir.clone());
            let count = Arc::clone(&count);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let (record, repos, data_dir) = (record.clone(), repos.clone(), data_dir.clone());
                let count = Arc::clone(&count);
                async move {
                    let path = req.uri().path().to_owned();
                    let body = req.into_body().collect().await.unwrap().to_bytes();
                    let result = match path.trim_start_matches("/__coc_internal/v1/") {
                        "query/auto-pull-repos" => {
                            if count.fetch_add(1, Ordering::SeqCst) < failures {
                                return Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::SERVICE_UNAVAILABLE)
                                        .body(Full::default())
                                        .unwrap(),
                                );
                            }
                            json!({"dataDir": data_dir, "repos": *repos.lock().unwrap()})
                        }
                        "query/account-context" => json!({"dataDir": "", "context": null,
                            "tokenStore": {"namespace": "", "file": "", "coordinationDirectory": "", "osStore": false}}),
                        "event/git-changed" => {
                            record.lock().unwrap().push(serde_json::from_slice(&body).unwrap());
                            Value::Null
                        }
                        _ => {
                            let refused = Response::builder().status(StatusCode::NOT_FOUND);
                            return Ok(refused.body(Full::default()).unwrap());
                        }
                    };
                    let answer = json!({ "result": result }).to_string();
                    Ok::<_, Infallible>(Response::new(Full::new(Bytes::from(answer))))
                }
            });
            tokio::spawn(
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service),
            );
        }
    });
    (Upstream { addr, secret: HeaderValue::from_static("s") }, events, attempts)
}

#[tokio::test]
async fn startup_retries_until_the_third_answer_and_arms_every_repo() {
    let dir = tempfile::tempdir().unwrap();
    for id in ["one", "two"] {
        write(
            &dir.path().join("repos").join(id).join("preferences.json"),
            json!({"autoPull": {"enabled": true, "intervalMinutes": 30}}),
        );
    }
    let repos = Arc::new(Mutex::new(json!([
        {"id": "one", "rootPath": "/one"},
        {"id": "two", "rootPath": "/two"}
    ])));
    let (node, _, attempts) = fake_node_failing(dir.path(), repos, 2).await;
    let owner = |key: &str| (key == "COC_STORE_OWNER_GIT_OPS").then(|| "server".to_owned());
    let stores = Stores::for_owners(&StoreOwners::from_env(owner).unwrap());
    tokio::time::timeout(
        Duration::from_secs(30),
        stores.auto_pull.as_ref().unwrap().start(node, tokio_util::sync::CancellationToken::new()),
    )
    .await
    .unwrap();
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
    for id in ["one", "two"] {
        assert!(call(&stores, "auto_pull_next_run", json!({"repoId": id})).await.is_string());
    }
}

#[tokio::test]
async fn changed_during_retry_keeps_the_existing_timer_and_stop_ends_retries() {
    let dir = tempfile::tempdir().unwrap();
    write(
        &dir.path().join("repos/one/preferences.json"),
        json!({"autoPull": {"enabled": true, "intervalMinutes": 30}}),
    );
    let repos = Arc::new(Mutex::new(json!([{"id": "one", "rootPath": "/one"}])));
    let (node, _, attempts) = fake_node_failing(dir.path(), repos, 1).await;
    let owner = |key: &str| (key == "COC_STORE_OWNER_GIT_OPS").then(|| "server".to_owned());
    let stores = Stores::for_owners(&StoreOwners::from_env(owner).unwrap());
    let pull = stores.auto_pull.as_ref().unwrap().clone();
    let stop = tokio_util::sync::CancellationToken::new();
    let start_stop = stop.clone();
    let task = tokio::spawn(async move { pull.start(node, start_stop).await });
    tokio::time::timeout(Duration::from_secs(2), async {
        while attempts.load(Ordering::SeqCst) < 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    call(&stores, "auto_pull_changed", json!({"repoId": "one"})).await;
    let before = call(&stores, "auto_pull_next_run", json!({"repoId": "one"})).await;
    assert!(before.is_string());
    tokio::time::timeout(Duration::from_secs(7), task).await.unwrap().unwrap();
    assert_eq!(call(&stores, "auto_pull_next_run", json!({"repoId": "one"})).await, before);
    assert_eq!(attempts.load(Ordering::SeqCst), 3);

    let repos = Arc::new(Mutex::new(json!([])));
    let (node, _, attempts) = fake_node_failing(dir.path(), repos, usize::MAX).await;
    let stores = Stores::for_owners(&StoreOwners::from_env(owner).unwrap());
    let pull = stores.auto_pull.as_ref().unwrap().clone();
    let stop = tokio_util::sync::CancellationToken::new();
    let start_stop = stop.clone();
    let task = tokio::spawn(async move { pull.start(node, start_stop).await });
    tokio::time::timeout(Duration::from_secs(2), async {
        while attempts.load(Ordering::SeqCst) < 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    stop.cancel();
    tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}

fn git(dir: &Path, args: &[&str]) -> String {
    let config = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    let done = Command::new("git").current_dir(dir).args(config).args(args).output().unwrap();
    assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
    String::from_utf8(done.stdout).unwrap().trim().to_owned()
}

fn write(file: &Path, content: Value) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, content.to_string()).unwrap();
}

fn read(file: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap()
}

/// `call`s `op` on the channel as Node does.
async fn call(stores: &Stores, op: &str, body: Value) -> Value {
    stores.channel().get("git_ops", op).unwrap()(body).await.unwrap()
}

#[tokio::test]
async fn pulls_the_repos_that_want_it_and_follows_their_preferences() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let folder = |id: &str| dir.path().join(id);
    let state = |id: &str| data.join("repos").join(id).join("auto-pull-state.json");
    let prefer = |id: &str, enabled: bool, minutes: u32| {
        let preference = json!({"autoPull": {"enabled": enabled, "intervalMinutes": minutes}});
        write(&data.join("repos").join(id).join("preferences.json"), preference);
    };

    // Two clones that are a commit behind, one of them with a change.
    git(dir.path(), &["init", "-q", "--bare", "-b", "main", "remote"]);
    git(dir.path(), &["clone", "-q", "remote", "work"]);
    git(&folder("work"), &["checkout", "-q", "-B", "main"]);
    std::fs::write(folder("work").join("a.txt"), "one\n").unwrap();
    git(&folder("work"), &["add", "-A"]);
    git(&folder("work"), &["commit", "-q", "-m", "first"]);
    git(&folder("work"), &["push", "-q", "-u", "origin", "main"]);
    git(dir.path(), &["clone", "-q", "remote", "clean"]);
    git(dir.path(), &["clone", "-q", "remote", "dirty"]);
    git(&folder("work"), &["commit", "-q", "--allow-empty", "-m", "second"]);
    git(&folder("work"), &["push", "-q"]);
    let (old, new) = (
        git(&folder("clean"), &["rev-parse", "HEAD"]),
        git(&folder("work"), &["rev-parse", "HEAD"]),
    );
    std::fs::write(folder("dirty").join("a.txt"), "changed\n").unwrap();

    // Both were due long ago; `off` and `new` never ran.
    for id in ["clean", "dirty"] {
        prefer(id, true, 30);
        write(&state(id), json!({"lastRunAt": "2026-01-01T00:00:00.000Z", "outcome": "success"}));
    }

    prefer("off", false, 30);
    prefer("new", true, 45);
    let listed = ["clean", "dirty", "off", "new"]
        .map(|id| json!({"id": id, "rootPath": folder(id).to_string_lossy()}));
    let repos = Arc::new(Mutex::new(json!(listed)));
    let (node, events) = fake_node(&data, repos.clone()).await;

    let owner = |key: &str| (key == "COC_STORE_OWNER_GIT_OPS").then(|| "server".to_owned());
    let stores = Stores::for_owners(&StoreOwners::from_env(owner).unwrap());
    let open = json!({"dataDir": data, "maxJobs": 10, "input": r#"{"now":""}"#});
    call(&stores, "mark_stale_running_jobs", open).await;
    let next = async |id: &str| call(&stores, "auto_pull_next_run", json!({"repoId": id})).await;
    // Minutes from now to a repo's next pull.
    let due = async |id: &str| {
        let next = date_parse(next(id).await.as_str().expect(id));
        let now = std::time::SystemTime::UNIX_EPOCH.elapsed().unwrap().as_millis() as f64;
        ((next - now) / 60_000.0).round()
    };
    let changed = async |id: &str| {
        call(&stores, "auto_pull_changed", json!({"repoId": id})).await;
    };

    // Before Node is healthy a change does nothing: the start reads them all.
    changed("clean").await;
    assert_eq!(next("clean").await, Value::Null);
    stores
        .auto_pull
        .as_ref()
        .unwrap()
        .start(node, tokio_util::sync::CancellationToken::new())
        .await;
    assert_eq!((due("clean").await, due("dirty").await, due("new").await), (0.0, 0.0, 45.0));
    assert_eq!(next("off").await, Value::Null);

    // The first pull after a start comes after 5 seconds, the second after 8.
    for _ in 0..600 {
        if read(&state("dirty"))["outcome"] != "success" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let pulled = read(&state("clean"));
    assert_eq!(pulled["outcome"], "success", "{pulled}");
    assert!(date_parse(pulled["lastRunAt"].as_str().unwrap()) > date_parse("2026-01-02"));
    assert_eq!(git(&folder("clean"), &["rev-parse", "HEAD"]), new);
    let skipped = read(&state("dirty"));
    assert_eq!(skipped["outcome"], "skipped-dirty", "{skipped}");
    assert!(skipped["message"].as_str().unwrap().contains("uncommitted changes"), "{skipped}");
    assert_eq!(git(&folder("dirty"), &["rev-parse", "HEAD"]), old);
    assert_eq!((due("clean").await, due("dirty").await), (30.0, 30.0));

    // Only the pull is a job, and Node heard of it.
    let store = stores.git_ops.as_ref().unwrap().store().unwrap();
    let latest =
        |id: &str| store.call("get_latest", &format!(r#"{{"workspaceId":"{id}"}}"#)).unwrap();
    let job = latest("clean");
    assert!(job.contains(r#""op":"pull""#) && job.contains(r#""status":"success""#), "{job}");
    assert!(!latest("dirty").contains("pull"));
    assert_eq!(*events.lock().unwrap(), [json!({"repoId": "clean", "trigger": "pull"})]);

    // Changed preferences: the same interval keeps the timer.
    let before = next("new").await;
    changed("new").await;
    assert_eq!(next("new").await, before);
    prefer("new", true, 10);
    prefer("off", true, 20);
    prefer("clean", false, 30);
    for id in ["new", "off", "clean"] {
        changed(id).await;
    }
    assert_eq!((due("new").await, due("off").await), (10.0, 20.0));
    assert_eq!(next("clean").await, Value::Null);
    // A repo Node no longer has.
    *repos.lock().unwrap() = json!([]);
    changed("new").await;
    assert_eq!(next("new").await, Value::Null);
}

#[tokio::test]
async fn auto_pull_updates_an_initialized_submodule() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let data = root.join("data");
    let sub_remote = root.join("sub-remote");
    let sub_source = root.join("sub-source");
    let source = root.join("source");
    let work = root.join("work");
    let offline = root.join("offline");
    let name = "libs/sdk";
    git(root, &["init", "-q", "--bare", "-b", "main", "sub-remote"]);
    git(root, &["clone", "-q", "sub-remote", "sub-source"]);
    std::fs::write(sub_source.join("tracked.txt"), "one").unwrap();
    git(&sub_source, &["add", "tracked.txt"]);
    git(&sub_source, &["-c", "commit.gpgsign=false", "commit", "-qm", "first"]);
    git(&sub_source, &["push", "-q", "-u", "origin", "main"]);

    git(root, &["init", "-q", "--bare", "-b", "main", "remote"]);
    git(root, &["clone", "-q", "remote", "source"]);
    git(
        &source,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            sub_remote.to_str().unwrap(),
            name,
        ],
    );
    git(&source, &["-c", "commit.gpgsign=false", "commit", "-qm", "add submodule"]);
    git(&source, &["push", "-q", "-u", "origin", "main"]);
    git(root, &["clone", "-q", "remote", "work"]);
    git(&work, &["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--", name]);
    git(root, &["clone", "-q", "remote", "offline"]);
    git(
        &offline,
        &["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--", name],
    );
    git(
        &offline.join(name),
        &["remote", "set-url", "origin", root.join("missing").to_str().unwrap()],
    );

    std::fs::write(sub_source.join("tracked.txt"), "two").unwrap();
    git(&sub_source, &["-c", "commit.gpgsign=false", "commit", "-qam", "second"]);
    git(&sub_source, &["push", "-q"]);
    let source_sub = source.join(name);
    git(&source_sub, &["fetch", "-q", "origin"]);
    git(&source_sub, &["merge", "--ff-only", "origin/main"]);
    git(&source, &["add", name]);
    git(&source, &["-c", "commit.gpgsign=false", "commit", "-qm", "move submodule"]);
    git(&source, &["push", "-q"]);
    git(&work.join(name), &["fetch", "-q", "origin"]);

    let state = data.join("repos/work/auto-pull-state.json");
    write(
        &data.join("repos/work/preferences.json"),
        json!({"autoPull": {"enabled": true, "intervalMinutes": 30}}),
    );
    write(&state, json!({"lastRunAt": "2026-01-01T00:00:00.000Z", "outcome": "success"}));
    let offline_state = data.join("repos/offline/auto-pull-state.json");
    write(
        &data.join("repos/offline/preferences.json"),
        json!({"autoPull": {"enabled": true, "intervalMinutes": 30}}),
    );
    write(&offline_state, json!({"lastRunAt": "2026-01-01T00:00:00.000Z", "outcome": "success"}));
    let repos = Arc::new(Mutex::new(json!([
        {"id": "work", "rootPath": work.to_string_lossy()},
        {"id": "offline", "rootPath": offline.to_string_lossy()}
    ])));
    let (node, _) = fake_node(&data, repos).await;
    let owner = |key: &str| (key == "COC_STORE_OWNER_GIT_OPS").then(|| "server".to_owned());
    let stores = Stores::for_owners(&StoreOwners::from_env(owner).unwrap());
    call(
        &stores,
        "mark_stale_running_jobs",
        json!({"dataDir": data.to_string_lossy(), "maxJobs": 10, "input": r#"{"now":""}"#}),
    )
    .await;
    stores
        .auto_pull
        .as_ref()
        .unwrap()
        .start(node, tokio_util::sync::CancellationToken::new())
        .await;
    for _ in 0..600 {
        if read(&state)["lastRunAt"] != "2026-01-01T00:00:00.000Z"
            && read(&offline_state)["lastRunAt"] != "2026-01-01T00:00:00.000Z"
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let result = read(&state);
    assert_eq!(result["outcome"], "success", "{result}");
    assert_ne!(result["lastRunAt"], "2026-01-01T00:00:00.000Z", "{result}");
    assert_eq!(
        git(&work.join(name), &["rev-parse", "HEAD"]),
        git(&sub_source, &["rev-parse", "HEAD"])
    );
    assert!(git(&work, &["status", "--porcelain"]).is_empty());
    let offline_result = read(&offline_state);
    assert_eq!(offline_result["outcome"], "success", "{offline_result}");
    assert_ne!(offline_result["lastRunAt"], "2026-01-01T00:00:00.000Z", "{offline_result}");
    assert!(offline_result["message"].as_str().unwrap().contains(name), "{offline_result}");
    let store = stores.git_ops.as_ref().unwrap().store().unwrap();
    let job = store.call("get_latest", r#"{"workspaceId":"offline"}"#).unwrap();
    let job: Value = serde_json::from_str(&job).unwrap();
    assert_eq!(job["result"]["status"], "success", "{job}");
    assert!(job["result"]["output"].as_str().unwrap().contains(name), "{job}");
}
