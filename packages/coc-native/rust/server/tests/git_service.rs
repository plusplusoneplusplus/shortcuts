//! With `COC_SERVICE_OWNER_GIT_SERVICE=server` the front answers a repo's Git
//! reads itself: the only thing it asks the (fake) Node server for is the
//! repo's folder. That the answers equal Node's is checked by coc's
//! `test/conformance/rust-front-services.conformance.test.ts`.

use std::convert::Infallible;
use std::io::Write;
use std::net::SocketAddr;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use coc_api::v1::{AutoPullStatus, GetStatusRequest, GetStatusResponse};
use coc_api::Message;
use coc_base::service_owner::ServiceOwners;
use coc_base::store_owner::StoreOwners;
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::chat_bindings::{BoundTo, ChatBindings};
use coc_native_core::store::process_ops::{get_process_head_json, insert_process_json};
use coc_native_core::worktrees::Worktrees;
use coc_server::internal::ErrorCode;
use coc_server::rpc::Upstream;
use coc_server::services::{self, Answer, Code, Codec, Registry, Route};
use coc_server::stores::Stores;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::net::TcpListener;

/// The path of each request the fake Node server got; an event's trigger.
type Seen = Arc<Mutex<Vec<String>>>;

const EVENT: &str = "/__coc_internal/v1/event/git-changed";
const WORKTREES: &str = "/__coc_internal/v1/query/git-worktrees";
const ACCOUNT: &str = "/__coc_internal/v1/query/account-context";

fn upstream(addr: SocketAddr) -> Upstream {
    Upstream { addr, secret: HeaderValue::from_static("s") }
}

/// A Node server that knows one repo, `r`, at `root`.
async fn fake_node(root: String) -> (SocketAddr, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Seen::default();
    let record = seen.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (record, root) = (record.clone(), root.clone());
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let (record, root) = (record.clone(), root.clone());
                async move {
                    let path = req.uri().path().to_owned();
                    let secret = req.headers().get("x-coc-front").cloned();
                    let body = req.into_body().collect().await.unwrap().to_bytes();
                    if path == EVENT {
                        assert_eq!(secret.unwrap(), "s");
                        let event: serde_json::Value = serde_json::from_slice(&body).unwrap();
                        assert_eq!(event["repoId"], "r");
                        record.lock().unwrap().push(event["trigger"].as_str().unwrap().to_owned());
                        return Ok(Response::new(Full::new(Bytes::from_static(b"{}"))));
                    }
                    if path.ends_with("/event/chat-changed") {
                        record.lock().unwrap().push(path);
                        return Ok(Response::new(Full::new(Bytes::from_static(b"{}"))));
                    }
                    if path == WORKTREES {
                        let git = std::path::Path::new(&root).join(".git");
                        // On until the test turns the setting off.
                        let enabled = !git.join("worktrees-off").exists();
                        let answer = json!({"result": {"enabled": enabled, "dataDir": git}});
                        return Ok(Response::new(Full::new(Bytes::from(answer.to_string()))));
                    }
                    if path == ACCOUNT {
                        // What the test left there, or no account.
                        let file = std::path::Path::new(&root).join(".git/account-context.json");
                        let none = || {
                            json!({"result": {"dataDir": "", "tokenStore": {"namespace": "", "file": "", "coordinationDirectory": "", "osStore": false}, "context": null}}).to_string()
                        };
                        let answer = std::fs::read_to_string(file).unwrap_or_else(|_| none());
                        return Ok(Response::new(Full::new(Bytes::from(answer))));
                    }
                    record.lock().unwrap().push(path);
                    let known = GetStatusRequest::decode(body).unwrap().repo_id == "r";
                    let status = if known { StatusCode::OK } else { StatusCode::NOT_FOUND };
                    let auto_pull = Some(AutoPullStatus { enabled: true, ..Default::default() });
                    let reply =
                        GetStatusResponse { root_path: root, auto_pull, ..Default::default() };
                    let body = Full::new(Bytes::from(reply.encode_to_vec()));
                    Ok::<_, Infallible>(Response::builder().status(status).body(body).unwrap())
                }
            });
            tokio::spawn(
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service),
            );
        }
    });
    (addr, seen)
}

fn git(root: &std::path::Path, args: &[&str]) {
    let config =
        ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false"];
    let status = Command::new("git").current_dir(root).args(config).args(args).status().unwrap();
    assert!(status.success(), "git {args:?}");
}

async fn call(registry: &Registry, method: &str, body: &str) -> Answer {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(body.len()));
    let uri = format!("/rpc/coc.v1.GitService/{method}").parse().unwrap();
    let peer = "127.0.0.1:5000".parse().unwrap();
    let caller = coc_server::services::Caller { peer, gated: false };
    let route = registry.route(&Method::POST, &uri, &headers, caller);
    let Some(Route::Call(handler, codec)) = route else { panic!("not answered here") };
    assert_eq!(codec, Codec::Json);
    handler(codec, Bytes::copy_from_slice(body.as_bytes())).await
}

#[tokio::test]
async fn answers_a_repos_reads_without_asking_node_for_more_than_its_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "first"]);
    std::fs::write(root.join("a.txt"), "two\n").unwrap();

    let owners = [("COC_SERVICE_OWNER_GIT_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    let folder = root.to_string_lossy().trim_start_matches(r"\\?\").to_owned();
    let (node, seen) = fake_node(folder).await;
    let registry = Registry::for_owners(&owners, &upstream(node), &Stores::default());

    for (method, body, expected) in [
        ("Diff", r#"{"repoId":"r","path":"a.txt","stage":"CHANGE_STAGE_UNSTAGED"}"#, "+two"),
        ("ListCommits", r#"{"repoId":"r"}"#, r#""subject":"first""#),
        ("ListCommits", r#"{"repoId":"r","path":"a.txt"}"#, r#""status":"FILE_STATUS_ADDED""#),
        ("Compare", r#"{"repoId":"r"}"#, r#"{"onBase":true,"branch":"main""#),
        ("Blame", r#"{"repoId":"r","path":"a.txt"}"#, r#""text":"one""#),
        ("ListBranches", r#"{"repoId":"r"}"#, r#""name":"main","current":true"#),
        (
            "GetStatus",
            r#"{"repoId":"r"}"#,
            r#""changes":[{"path":"a.txt","status":"FILE_STATUS_MODIFIED""#,
        ),
        // Node's part of the answer.
        ("GetStatus", r#"{"repoId":"r","skipChanges":true}"#, r#""autoPull":{"enabled":true"#),
    ] {
        let Answer::Message(bytes) = call(&registry, method, body).await else {
            panic!("{method} {body} was not answered here")
        };
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(text.contains(expected), "{method}: {text}");
    }
    let asked = std::mem::take(&mut *seen.lock().unwrap());
    assert_eq!(asked, ["/rpc/coc.v1.GitService/GetStatus"; 8]);

    let no_commits = call(&registry, "Diff", r#"{"repoId":"r","formatPatch":{}}"#).await;
    let Answer::Error(error) = no_commits else { panic!("not refused: {no_commits:?}") };
    assert_eq!(error.message, "format_patch.shas is required");

    // Notes and unknown repos are Node's to answer.
    let notes = r#"{"repoId":"r","notes":true}"#;
    assert_eq!(call(&registry, "Diff", notes).await, Answer::Decline);
    for part in ["notes", "notesMirror"] {
        let body = format!(r#"{{"repoId":"r","{part}":true}}"#);
        assert_eq!(call(&registry, "GetStatus", &body).await, Answer::Decline);
    }
    assert_eq!(call(&registry, "Compare", r#"{"repoId":"x"}"#).await, Answer::Decline);
}

#[tokio::test]
async fn answers_the_operations_node_records_once_it_opened_the_store() {
    let owners = [("COC_SERVICE_OWNER_GIT_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    let stores = |owner: &str| {
        let value = |key: &str| (key == "COC_STORE_OWNER_GIT_OPS").then(|| owner.to_owned());
        Stores::for_owners(&StoreOwners::from_env(value).unwrap())
    };
    let (node, _) = fake_node("/repo".into()).await;
    let in_node = stores("node");
    assert!(in_node.channel().get("git_ops", "create").is_none());
    let methods = Registry::for_owners(&owners, &upstream(node), &in_node);
    assert!(!methods.methods().contains(&"coc.v1.GitService/GetOperation"));

    let stores = stores("server");
    let registry = Registry::for_owners(&owners, &upstream(node), &stores);
    let latest = r#"{"repoId":"r"}"#;
    assert_eq!(call(&registry, "GetOperation", latest).await, Answer::Decline);

    // What `GitOpsStore` in src/forge-git-repo.ts sends.
    let dir = tempfile::tempdir().unwrap();
    let channel = stores.channel();
    let send = |op: &str, data_dir: &std::path::Path, input: serde_json::Value| {
        let body = json!({"dataDir": data_dir, "maxJobs": 10, "input": input.to_string()});
        channel.get("git_ops", op).unwrap()(body)
    };
    let job = |id: &str, extra: serde_json::Value| {
        let mut job = json!({"id": id, "workspaceId": "r", "op": "pull", "status": "running", "startedAt": "2026-01-02T03:04:05.678Z"});
        job.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        json!({ "job": job })
    };
    let now = json!({"now": "2026-01-02T00:00:00.000Z"});
    let marked = send("mark_stale_running_jobs", dir.path(), now).await.unwrap();
    assert_eq!(marked, r#"{"result":0,"warnings":[]}"#);
    let answer = async |body: &str| match call(&registry, "GetOperation", body).await {
        Answer::Message(bytes) => String::from_utf8(bytes.to_vec()).unwrap(),
        other => format!("{other:?}"),
    };
    assert_eq!(answer(latest).await, "{}");

    send("create", dir.path(), job("a", json!({}))).await.unwrap();
    let set = json!({"workspaceId": "r", "jobId": "a", "set": {"status": "failed", "error": "no upstream"}, "unset": []});
    send("update", dir.path(), set).await.unwrap();
    let operation = r#"{"operation":{"id":"a","kind":"pull","status":"failed","startedAt":"2026-01-02T03:04:05.678Z","error":"no upstream"}}"#;
    assert_eq!(answer(latest).await, operation);
    assert_eq!(answer(r#"{"repoId":"r","id":"a"}"#).await, operation);
    assert_eq!(answer(r#"{"repoId":"r","kind":"push"}"#).await, "{}");
    let missing = answer(r#"{"repoId":"r","id":"b"}"#).await;
    assert!(missing.contains("NotFound") && missing.contains("git operation b not found"));

    // Metadata keeps its recorded key order.
    let recorded = r#"{"b":1,"a":2}"#;
    let input = job("c", json!({"metadata": "M"})).to_string().replace(r#""M""#, recorded);
    let body = json!({"dataDir": dir.path(), "maxJobs": 10, "input": input});
    channel.get("git_ops", "create").unwrap()(body).await.unwrap();
    let with_metadata = answer(r#"{"repoId":"r","id":"c"}"#).await;
    assert!(with_metadata.contains(r#""metadata":{"b":1,"a":2}"#), "{with_metadata}");

    let other = tempfile::tempdir().unwrap();
    let error = send("get_running", other.path(), json!({"workspaceId": "r"})).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidArgument);
}

/// A repo with one commit on `main` that tracks nothing, and the registry of a
/// front that owns Git and its jobs.
async fn writable(
    dir: &std::path::Path,
) -> (std::path::PathBuf, Registry, Stores, SocketAddr, Seen) {
    let root = dir.canonicalize().unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    for (key, value) in
        [("user.name", "T"), ("user.email", "t@example.com"), ("core.autocrlf", "false")]
    {
        git(&root, &["config", key, value]);
    }
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "first"]);
    let folder = root.to_string_lossy().trim_start_matches(r"\\?\").to_owned();
    let (node, seen) = fake_node(folder).await;
    let owners = [("COC_SERVICE_OWNER_GIT_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    let stores = Stores::for_owners(
        &StoreOwners::from_env(|key| (key == "COC_STORE_OWNER_GIT_OPS").then(|| "server".into()))
            .unwrap(),
    );
    let registry = Registry::for_owners(&owners, &upstream(node), &stores);
    (root, registry, stores, node, seen)
}

/// The triggers Node was told since the last call.
fn triggers(seen: &Seen) -> Vec<String> {
    let asked = std::mem::take(&mut *seen.lock().unwrap());
    asked.into_iter().filter(|path| !path.starts_with("/rpc/")).collect()
}

fn message(answer: Answer) -> String {
    match answer {
        Answer::Message(bytes) => String::from_utf8(bytes.to_vec()).unwrap(),
        other => format!("{other:?}"),
    }
}

#[tokio::test]
async fn runs_local_operations_and_tells_node_what_changed() {
    let dir = tempfile::tempdir().unwrap();
    let (root, registry, _, _, seen) = writable(dir.path()).await;
    std::fs::write(root.join("a.txt"), "two\n").unwrap();
    std::fs::write(root.join("b.txt"), "new\n").unwrap();
    for (op, expected, trigger) in [
        (r#""stage":{"paths":["a.txt"]}"#, r#"{"success":true}"#, "stage"),
        (r#""unstage":{"paths":["a.txt"]}"#, r#"{"success":true}"#, "unstage"),
        (
            r#""stage":{"paths":["a.txt","b.txt"]}"#,
            r#"{"success":true,"fileCount":2}"#,
            "stage-batch",
        ),
        (r#""stage":{"paths":["../x"]}"#, "Path is outside the workspace", ""),
        (r#""discard":{"paths":[]}"#, "paths must be non-empty", ""),
        (r#""commit":{"message":" "}"#, "message is required", ""),
        (r#""commit":{"message":"second"}"#, r#""fileCount":2,"commitMode":"staged""#, "commit"),
        (r#""branchCreate":{"name":"side"}"#, r#"{"success":true"#, "branch-create"),
        (
            r#""branchRename":{"oldName":"side","newName":"old"}"#,
            r#"{"success":true"#,
            "branch-rename",
        ),
        (r#""branchDelete":{"name":"old"}"#, r#"{"success":true"#, "branch-delete"),
        (r#""branchCreate":{"name":"topic"}"#, r#"{"success":true"#, "branch-create"),
        (
            r#""reset":{"sha":"nope"}"#,
            r#"{"message":"Failed to reset: git reset --hard nope failed"#,
            "",
        ),
        (r#""reset":{"sha":"HEAD~1"}"#, r#"{"success":true}"#, "reset"),
        (r#""merge":"gone""#, r#"{"message":"#, "merge"),
        (
            r#""cherryPick":{"shas":["topic"],"targetBranch":"gone"}"#,
            "Target branch must be a local branch",
            "",
        ),
    ] {
        let answer = call(&registry, "Run", &format!(r#"{{"repoId":"r",{op}}}"#)).await;
        let answer = message(answer);
        assert!(answer.contains(expected), "{op}: {answer}");
        let expected: Vec<&str> = Some(trigger).filter(|t| !t.is_empty()).into_iter().collect();
        assert_eq!(triggers(&seen), expected, "{op}");
    }
    assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "one\n");

    // Notes, chats, and jobs before Node opened their store.
    for op in [
        r#""notes":true,"commit":{"message":"x"}"#,
        r#""pull":{}"#,
        r#""branchSwitch":"topic""#,
        r#""reword":{"sha":"a","title":"b"}"#,
        r#""abortOperation":{}"#,
    ] {
        let answer = call(&registry, "Run", &format!(r#"{{"repoId":"r",{op}}}"#)).await;
        assert_eq!(answer, Answer::Decline, "{op}");
    }
    let two = r#"{"repoId":"r","discard":{},"stage":{}}"#;
    let Answer::Error(refusal) = call(&registry, "Run", two).await else { panic!("one operation") };
    assert!(refusal.message.contains("set multiple times"), "{}", refusal.message);
    assert!(triggers(&seen).is_empty());
}

#[tokio::test]
async fn background_operations_record_a_job_and_settle_it() {
    let dir = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let (_root, registry, stores, _, seen) = writable(dir.path()).await;
    let open = json!({"dataDir": data.path(), "maxJobs": 10, "input": r#"{"now":""}"#});
    stores.channel().get("git_ops", "mark_stale_running_jobs").unwrap()(open).await.unwrap();

    let none = message(call(&registry, "Run", r#"{"repoId":"r","continueOperation":{}}"#).await);
    assert!(
        none.contains("FailedPrecondition") && none.contains("No Git operation is in progress"),
        "{none}"
    );
    let store = stores.git_ops.as_ref().unwrap().store().unwrap();
    let running = r#"{"id":"old","workspaceId":"r","op":"rebase-autosquash","status":"running"}"#;
    store.call("create", &format!(r#"{{"job":{running}}}"#)).unwrap();
    let run = r#"{"repoId":"r","rebaseAutosquash":{}}"#;
    let busy = message(call(&registry, "Run", run).await);
    assert!(busy.contains("Aborted") && busy.contains("already running"), "{busy}");
    let done = r#"{"workspaceId":"r","jobId":"old","set":{"status":"success"}}"#;
    store.call("update", done).unwrap();
    assert!(triggers(&seen).is_empty());

    // `main` has no upstream, so git refuses the rebase.
    let started = message(call(&registry, "Run", run).await);
    let id = started.split('"').find(|part| part.starts_with("rebase-autosquash-")).unwrap();
    let status = format!(r#"{{"repoId":"r","id":"{id}"}}"#);
    let mut told = Vec::new();
    for _ in 0..200 {
        told.extend(triggers(&seen));
        if !told.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(told, ["rebase-autosquash"]);
    let job = message(call(&registry, "GetOperation", &status).await);
    assert!(job.contains(r#""status":"failed""#) && job.contains(r#""finishedAt""#), "{job}");
    assert!(job.contains("upstream"), "{job}");
}

fn git_output(root: &std::path::Path, args: &[&str], stdin: Option<&str>) -> std::process::Output {
    let mut command = Command::new("git");
    command.current_dir(root).args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin.is_some() {
        command.stdin(Stdio::piped());
    }
    let mut child = command.spawn().unwrap();
    if let Some(input) = stdin {
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
    }
    child.wait_with_output().unwrap()
}

fn git_text(root: &std::path::Path, args: &[&str], stdin: Option<&str>) -> String {
    let output = git_output(root, args, stdin);
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

/// A commit based on the first commit, without changing the current branch.
fn conflicting_commit(root: &std::path::Path) -> String {
    let blob = git_text(root, &["hash-object", "-w", "--stdin"], Some("other\n"));
    let tree = git_text(root, &["mktree"], Some(&format!("100644 blob {blob}\ta.txt\n")));
    git_text(root, &["commit-tree", &tree, "-p", "HEAD~1", "-m", "other"], None)
}

async fn job_result(registry: &Registry, started: &str) -> serde_json::Value {
    let started: serde_json::Value = serde_json::from_str(started).unwrap();
    let id = started["jobId"].as_str().expect("job id");
    let body = json!({"repoId": "r", "id": id}).to_string();
    for _ in 0..200 {
        let answer = message(call(registry, "GetOperation", &body).await);
        let answer: serde_json::Value = serde_json::from_str(&answer).unwrap();
        if answer["operation"]["status"] != "running" {
            return answer;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("job {id} did not finish")
}

#[tokio::test]
async fn stopped_am_is_reported_as_am_and_can_continue() {
    let dir = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let (root, registry, stores, _, _) = writable(dir.path()).await;
    let open = json!({"dataDir": data.path(), "maxJobs": 10, "input": r#"{"now":""}"#});
    stores.channel().get("git_ops", "mark_stale_running_jobs").unwrap()(open).await.unwrap();
    std::fs::write(root.join("a.txt"), "two\n").unwrap();
    git(&root, &["add", "a.txt"]);
    git(&root, &["commit", "-q", "-m", "second"]);
    let target = conflicting_commit(&root);
    let patch = git_output(&root, &["format-patch", "-1", "--stdout", &target], None);
    assert!(patch.status.success());
    let patch = String::from_utf8(patch.stdout).unwrap();
    assert!(!git_output(&root, &["am", "--3way"], Some(&patch)).status.success());

    let status = message(call(&registry, "GetStatus", r#"{"repoId":"r"}"#).await);
    assert!(status.contains(r#""operation":"am""#), "{status}");
    assert!(status.contains("a.txt"), "{status}");
    std::fs::write(root.join("a.txt"), "resolved\n").unwrap();
    git(&root, &["add", "a.txt"]);
    let start = message(call(&registry, "Run", r#"{"repoId":"r","continueOperation":{}}"#).await);
    let job = job_result(&registry, &start).await;
    assert_eq!(job["operation"]["status"], "success", "{job}");
    assert_eq!(git_text(&root, &["status", "--porcelain"], None), "");
}

#[tokio::test]
async fn stopped_cherry_pick_and_revert_can_continue_or_abort() {
    for operation in ["cherry-pick", "revert"] {
        for action in ["continue", "abort"] {
            let dir = tempfile::tempdir().unwrap();
            let data = tempfile::tempdir().unwrap();
            let (root, registry, stores, _, _) = writable(dir.path()).await;
            let open = json!({"dataDir": data.path(), "maxJobs": 10, "input": r#"{"now":""}"#});
            stores.channel().get("git_ops", "mark_stale_running_jobs").unwrap()(open)
                .await
                .unwrap();
            std::fs::write(root.join("a.txt"), "two\n").unwrap();
            git(&root, &["add", "a.txt"]);
            git(&root, &["commit", "-q", "-m", "second"]);
            let target = if operation == "cherry-pick" {
                conflicting_commit(&root)
            } else {
                let second = git_text(&root, &["rev-parse", "HEAD"], None);
                std::fs::write(root.join("a.txt"), "three\n").unwrap();
                git(&root, &["add", "a.txt"]);
                git(&root, &["commit", "-q", "-m", "third"]);
                second
            };
            let head = git_text(&root, &["rev-parse", "HEAD"], None);
            let original = std::fs::read(root.join("a.txt")).unwrap();
            assert!(!git_output(&root, &[operation, &target], None).status.success());
            let status = message(call(&registry, "GetStatus", r#"{"repoId":"r"}"#).await);
            assert!(status.contains(&format!(r#""operation":"{operation}""#)), "{status}");
            assert!(status.contains("a.txt"), "{status}");
            if action == "continue" {
                std::fs::write(root.join("a.txt"), "resolved\n").unwrap();
                git(&root, &["add", "a.txt"]);
                let start = message(
                    call(&registry, "Run", r#"{"repoId":"r","continueOperation":{}}"#).await,
                );
                let job = job_result(&registry, &start).await;
                assert_eq!(job["operation"]["status"], "success", "{job}");
                assert_ne!(git_text(&root, &["rev-parse", "HEAD"], None), head);
                assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), b"resolved\n");
            } else {
                let answer =
                    message(call(&registry, "Run", r#"{"repoId":"r","abortOperation":{}}"#).await);
                assert!(answer.contains(r#""success":true"#), "{answer}");
                assert_eq!(git_text(&root, &["rev-parse", "HEAD"], None), head);
                assert_eq!(std::fs::read(root.join("a.txt")).unwrap(), original);
            }
            assert_eq!(git_text(&root, &["status", "--porcelain"], None), "");
        }
    }
}

#[tokio::test]
async fn unsolved_rebase_reports_gits_reason() {
    let dir = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let (root, registry, stores, _, _) = writable(dir.path()).await;
    let open = json!({"dataDir": data.path(), "maxJobs": 10, "input": r#"{"now":""}"#});
    stores.channel().get("git_ops", "mark_stale_running_jobs").unwrap()(open).await.unwrap();
    std::fs::write(root.join("a.txt"), "two\n").unwrap();
    git(&root, &["add", "a.txt"]);
    git(&root, &["commit", "-q", "-m", "second"]);
    let other = conflicting_commit(&root);
    assert!(!git_output(&root, &["rebase", &other], None).status.success());
    let start = message(call(&registry, "Run", r#"{"repoId":"r","continueOperation":{}}"#).await);
    let job = job_result(&registry, &start).await;
    assert_eq!(job["operation"]["status"], "failed", "{job}");
    let error = job["operation"]["error"].as_str().unwrap();
    assert!(error.contains("a.txt: needs merge"), "{error}");
    assert!(error.contains("git add"), "{error}");
}

#[tokio::test]
async fn rewording_an_older_commit_preserves_its_complete_body() {
    for commit_message in [
        "line one\nline two\n\nFirst paragraph.\n\n# Keep this line\n\nAnother paragraph.\n\nCo-authored-by: Test <test@example.com>\n",
        "title without description",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let (root, registry, stores, _, _) = writable(dir.path()).await;
        let open = json!({"dataDir": data.path(), "maxJobs": 10, "input": r#"{"now":""}"#});
        stores.channel().get("git_ops", "mark_stale_running_jobs").unwrap()(open).await.unwrap();
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        git(&root, &["add", "a.txt"]);
        git_text(&root, &["-c", "commit.cleanup=verbatim", "commit", "-q", "-F", "-"], Some(commit_message));
        let old = git_text(&root, &["rev-parse", "HEAD"], None);
        std::fs::write(root.join("a.txt"), "three\n").unwrap();
        git(&root, &["add", "a.txt"]);
        git(&root, &["commit", "-q", "-m", "third"]);
        let title = "New \"title\" $x `quoted`";
        let request = json!({"repoId": "r", "reword": {"sha": old, "title": title}}).to_string();
        let start = message(call(&registry, "Run", &request).await);
        let job = job_result(&registry, &start).await;
        assert_eq!(job["operation"]["status"], "success", "{job}");
        let original = git_output(&root, &["cat-file", "commit", &old], None);
        let rewritten = git_output(&root, &["cat-file", "commit", "HEAD~1"], None);
        assert!(original.status.success() && rewritten.status.success());
        let original = std::str::from_utf8(&original.stdout).unwrap().split_once("\n\n").unwrap().1;
        let rewritten = std::str::from_utf8(&rewritten.stdout).unwrap().split_once("\n\n").unwrap().1;
        let expected = if let Some((_, body)) = original.split_once("\n\n") {
            format!("{title}\n\n{body}")
        } else {
            format!("{title}\n")
        };
        assert_eq!(rewritten, expected);
        assert_eq!(git_text(&root, &["log", "-1", "--format=%s"], None), "third");
    }
}

#[tokio::test]
async fn answers_a_commit_with_its_chat_once_the_chat_database_is_open() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "first"]);
    let head = Command::new("git").current_dir(&root).args(["rev-parse", "HEAD"]).output().unwrap();
    let sha = String::from_utf8(head.stdout).unwrap().trim().to_owned();

    let owners = [("COC_SERVICE_OWNER_GIT_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    let folder = root.to_string_lossy().trim_start_matches(r"\\?\").to_owned();
    let (node, seen) = fake_node(folder).await;
    let in_node = Registry::for_owners(&owners, &upstream(node), &Stores::default());
    assert!(!in_node.methods().contains(&"coc.v1.GitService/GetCommit"));

    let owned = |key: &str| (key == "COC_STORE_OWNER_SQLITE").then(|| "server".to_owned());
    let stores = Stores::for_owners(&StoreOwners::from_env(owned).unwrap());
    let registry = Registry::for_owners(&owners, &upstream(node), &stores);
    let body = format!(r#"{{"repoId":"r","sha":"{sha}"}}"#);
    assert_eq!(call(&registry, "GetCommit", &body).await, Answer::Decline);

    let data = tempfile::tempdir().unwrap();
    let open = stores.channel();
    open.get("sqlite", "open").unwrap()(json!({ "dataDir": data.path() })).await.unwrap();
    let answer = async || match call(&registry, "GetCommit", &body).await {
        Answer::Message(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
        other => panic!("{other:?}"),
    };
    let unbound = answer().await;
    assert_eq!(unbound["commit"]["subject"], "first");
    assert_eq!(unbound["commit"]["chatId"], serde_json::Value::Null);
    assert_eq!(unbound["files"][0]["path"], "a.txt");

    // As Node does: another connection to the file binds the chat.
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    let bindings = ChatBindings::new(node_side, BoundTo::Commit);
    bindings.bind("other", &sha, "chat-2", "2026-01-01T00:00:00.000Z").unwrap();
    bindings.bind("r", &sha, "chat-1", "2026-01-01T00:00:00.000Z").unwrap();
    assert_eq!(answer().await["commit"]["chatId"], "chat-1");

    // Its own operations: only the chat's change is told to Node.
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    let context = json!({ "commitHash": sha, "commitMessage": "first" });
    let metadata = json!({ "type": "chat", "workspaceId": "r", "commitChat": context, "kept": 1 });
    let chat = json!({
        "id": "queue_chat-3", "type": "chat", "promptPreview": "", "fullPrompt": "",
        "status": "completed", "startTime": "2026-01-01T00:00:00.000Z", "metadata": metadata,
    });
    insert_process_json(&node_side, &chat.to_string(), "[]").unwrap();
    seen.lock().unwrap().clear();
    let run = async |op: serde_json::Value| {
        let mut body = op;
        body["repoId"] = json!("r");
        match call(&registry, "Run", &body.to_string()).await {
            Answer::Message(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            Answer::Error(error) => json!(error.message),
            other => panic!("{other:?}"),
        }
    };
    let done = |chat: &str| json!({ "success": true, "chatId": chat });
    let moved = "b".repeat(40);
    let bind = json!({ "bindChat": { "sha": sha, "chatId": "chat-3" } });
    assert_eq!(run(bind).await, done("chat-3"));
    let rebind = json!({ "rebindChat": { "oldSha": sha, "newSha": moved } });
    assert_eq!(run(rebind.clone()).await, done("chat-3"));
    let head = || {
        let head = get_process_head_json(&node_side, "queue_chat-3", true).unwrap().unwrap();
        serde_json::from_str::<serde_json::Value>(&head).unwrap()
    };
    let shown = &head()["metadata"];
    assert_eq!(shown["commitChat"], json!({ "commitHash": moved, "commitMessage": "first" }));
    assert_eq!(shown["kept"], 1);
    assert_eq!(run(rebind).await, "Binding not found");
    assert_eq!(run(json!({ "freshChat": moved })).await, done("chat-3"));
    assert_eq!(head()["archived"], true);
    assert_eq!(run(json!({ "freshChat": moved })).await, "Binding not found");
    // A deleted chat is only unbound.
    run(json!({ "bindChat": { "sha": sha, "chatId": "gone" } })).await;
    assert_eq!(run(json!({ "freshChat": sha })).await, json!({ "success": true }));
    assert_eq!(answer().await["commit"].get("chatId"), None);
    run(json!({ "bindChat": { "sha": sha, "chatId": "gone" } })).await;
    assert_eq!(run(json!({ "unbindChat": sha })).await, json!({ "success": true }));
    let bad = json!({ "bindChat": { "sha": "HEAD", "chatId": "x" } });
    assert_eq!(run(bad).await, "Missing or invalid field: commitHash");
    let told = seen.lock().unwrap().clone();
    let changes = told.iter().filter(|path| path.ends_with("event/chat-changed")).count();
    assert_eq!(changes, 2, "{told:?}");
    assert!(!told.iter().any(|path| path.ends_with("GitService/Run")), "{told:?}");
}

#[tokio::test]
async fn lists_and_removes_the_worktrees_while_the_setting_is_on() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    git(&root, &["commit", "-q", "--allow-empty", "-m", "first"]);
    let folder = root.to_string_lossy().trim_start_matches(r"\\?\").to_owned();
    let (node, _) = fake_node(folder.clone()).await;
    let owners = [("COC_SERVICE_OWNER_GIT_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    let owned = |key: &str| (key == "COC_STORE_OWNER_SQLITE").then(|| "server".to_owned());
    let stores = Stores::for_owners(&StoreOwners::from_env(owned).unwrap());
    let registry = Registry::for_owners(&owners, &upstream(node), &stores);
    let data = tempfile::tempdir().unwrap();
    let open = stores.channel();
    open.get("sqlite", "open").unwrap()(json!({ "dataDir": data.path() })).await.unwrap();

    // As Node does: another connection to the file makes the worktree.
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    let made = Worktrees::new(node_side, data.path().to_string_lossy()).unwrap();
    let input = Js::parse(r#"{"workspaceId":"r","runId":"run-1","slug":"Fix it"}"#).unwrap();
    let made = made.create(&RepoGit::open(folder, None), &input).unwrap().prop("worktree");
    let checkout = std::path::PathBuf::from(made.prop("path").js_string());

    let list = r#"{"repoId":"r"}"#;
    let remove = |id: &str| format!(r#"{{"repoId":"r","removeWorktree":"{id}"}}"#);
    let answer = async |method: &str, body: &str| match call(&registry, method, body).await {
        Answer::Message(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
        other => panic!("{other:?}"),
    };
    let refusal = async |body: &str| match call(&registry, "Run", body).await {
        Answer::Error(error) => (error.code, error.message),
        other => panic!("{other:?}"),
    };
    let listed = answer("ListWorktrees", list).await;
    assert_eq!(listed["worktrees"][0]["id"], "run-1");
    assert_eq!(listed["worktrees"][0]["branch"], made.prop("branch").js_string());

    let (code, message) = refusal(&remove("nope")).await;
    assert_eq!((code, message.as_str()), (Code::NotFound, "Worktree \"nope\" not found"));
    assert_eq!(refusal(&remove("")).await.0, Code::InvalidArgument);
    let off = root.join(".git/worktrees-off");
    std::fs::write(&off, "").unwrap();
    assert_eq!(answer("ListWorktrees", list).await, json!({}));
    assert_eq!(refusal(&remove("run-1")).await.1, "Git worktree execution is not enabled");
    std::fs::remove_file(off).unwrap();

    // Git refuses a checkout with changes, and nothing is lost.
    std::fs::write(checkout.join("wip.txt"), "wip").unwrap();
    assert_eq!(refusal(&remove("run-1")).await.0, Code::Aborted);
    assert_eq!(answer("ListWorktrees", list).await["worktrees"][0]["status"], "active");
    std::fs::remove_file(checkout.join("wip.txt")).unwrap();

    let removed = answer("Run", &remove("run-1")).await;
    assert_eq!(
        (&removed["success"], &removed["worktree"]["status"]),
        (&json!(true), &json!("cleaned"))
    );
    assert!(!checkout.exists());
    assert_eq!(answer("Run", &remove("run-1")).await["alreadyRemoved"], true);
}

#[tokio::test]
async fn network_operations_use_the_repos_account_or_fail() {
    let dir = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let remote = data.path().join("remote.git");
    git(data.path(), &["init", "-q", "--bare", "-b", "main", remote.to_str().unwrap()]);
    let (root, registry, stores, _, seen) = writable(dir.path()).await;
    let open = json!({"dataDir": data.path(), "maxJobs": 10, "input": r#"{"now":""}"#});
    stores.channel().get("git_ops", "mark_stale_running_jobs").unwrap()(open).await.unwrap();
    git(&root, &["remote", "add", "origin", remote.to_str().unwrap()]);
    let run = async |op: &str| {
        message(call(&registry, "Run", &format!(r#"{{"repoId":"r",{op}}}"#)).await)
    };

    // No account: Git runs as the machine has it set up.
    assert_eq!(run(r#""push":{"setUpstream":true}"#).await, r#"{"success":true}"#);
    assert_eq!(triggers(&seen), ["push"]);

    // Node can't say which account the repo uses: Git does not run.
    let answers = root.join(".git/account-context.json");
    std::fs::write(&answers, "{}").unwrap();
    let answer = run(r#""fetch":{}"#).await;
    assert!(answer.contains("cannot tell which account this repo uses"), "{answer}");
    assert!(!answer.contains("success"), "{answer}");

    // Node says the repo uses `me`, whose token is not on this server yet. The
    // origin stays a folder, so an operation that ran Git would succeed.
    let locks = data.path().join("locks");
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut private = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut private, 0o700);
    private.create(&locks).unwrap();
    let secrets = data.path().join("secrets.json");
    let context = json!({ "result": {
        "dataDir": data.path(),
        "tokenStore": { "namespace": "test", "file": secrets, "coordinationDirectory": locks, "osStore": false },
        "context": { "remoteUrl": "https://github.com/acme/app.git", "repoId": "r" },
    } });
    std::fs::write(&answers, context.to_string()).unwrap();
    std::fs::write(
        data.path().join("accounts.json"),
        r#"{"version":1,"accounts":[{"id":"github:github.com:me","provider":"github","host":"github.com","login":"me","source":"pat","addedAt":""}],"defaults":{"github.com":"me"}}"#,
    )
    .unwrap();
    let operations = [
        r#""fetch":{}"#,
        r#""fetch":{"remote":"origin"}"#,
        r#""fetch":{"currentBranchOnly":true}"#,
        r#""push":{}"#,
        r#""push":{"upToSha":"HEAD"}"#,
    ];
    for op in operations {
        let answer = run(op).await;
        assert!(answer.contains("account \\\"me\\\""), "{op}: {answer}");
        assert!(answer.contains("not signed in on this server"), "{op}: {answer}");
        assert!(!answer.contains("success"), "{op}: {answer}");
    }
    let settled = async |op: &str| {
        let started = run(op).await;
        let id = started.split('"').find(|part| part.starts_with("pull-")).unwrap().to_owned();
        for _ in 0..200 {
            let status = format!(r#"{{"repoId":"r","id":"{id}"}}"#);
            let job = message(call(&registry, "GetOperation", &status).await);
            if !job.contains(r#""status":"running""#) {
                return job;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the pull never ended")
    };
    for op in [r#""pull":{}"#, r#""pull":{"rebase":true,"currentBranchOnly":true}"#] {
        let job = settled(op).await;
        assert!(job.contains(r#""status":"failed""#), "{op}: {job}");
        assert!(job.contains("not signed in on this server"), "{op}: {job}");
    }

    // With the token every operation's Git sends it: the hook runs inside.
    let store = auth::github::GitHubTokenStore::new(auth::github::GitHubTokenStoreOptions {
        namespace: "test".into(),
        file: secrets,
        coordination_dir: locks,
        os_store: false,
    })
    .unwrap();
    let token = auth::Secret::new("ghp_mine".into());
    let token = auth::github::GitHubToken::plain("github.com", token).unwrap();
    store.save("github:github.com:me", &token).await.unwrap();
    let sent = data.path().join("sent.txt");
    let hook = root.join(".git/hooks/reference-transaction");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    let log = sent.to_str().unwrap().replace('\\', "/");
    // What Git would ask after GitHub refused the token.
    let asked = data.path().join("asked.txt");
    let ask = format!(
        "!echo asked >> '{}'; echo password=other; echo username=other; :",
        asked.to_str().unwrap().replace('\\', "/")
    );
    git(&root, &["config", "credential.helper", &ask]);
    let script = format!(
        "#!/bin/sh\ngit config --get http.https://github.com/.extraheader >> '{log}' || echo none >> '{log}'\nprintf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill >/dev/null 2>&1\nexit 0\n"
    );
    std::fs::write(&hook, script).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let pair = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        "x-access-token:ghp_mine",
    );
    let header = format!("Authorization: Basic {pair}");
    let headers = || std::fs::read_to_string(&sent).unwrap_or_default();
    let other = data.path().join("other");
    git(data.path(), &["clone", "-q", remote.to_str().unwrap(), other.to_str().unwrap()]);
    let commit = |folder: &std::path::Path, name: &str| {
        std::fs::write(folder.join(name), name).unwrap();
        git(folder, &["add", "-A"]);
        git(folder, &["commit", "-q", "-m", name]);
    };
    let mut round = 0;
    for op in operations {
        round += 1;
        if op.contains("push") {
            git(&root, &["pull", "-q", "--rebase"]);
            commit(&root, &format!("mine-{round}"));
        } else {
            commit(&other, &format!("theirs-{round}"));
            git(&other, &["push", "-q"]);
        }
        let _ = std::fs::remove_file(&sent);
        let _ = std::fs::remove_file(&asked);
        assert_eq!(run(op).await, r#"{"success":true}"#, "{op}");
        assert!(!asked.exists(), "{op} asked the computer's own sign-in");
        assert!(!headers().is_empty(), "{op} changed no ref");
        assert!(headers().lines().all(|line| line == header), "{op}: {}", headers());
    }
    git(&other, &["pull", "-q", "--rebase"]);
    commit(&other, "last");
    git(&other, &["push", "-q"]);
    let _ = std::fs::remove_file(&sent);
    let _ = std::fs::remove_file(&asked);
    let job = settled(r#""pull":{"rebase":true}"#).await;
    assert!(job.contains(r#""status":"success""#), "{job}");
    assert!(headers().lines().next() == Some(header.as_str()), "{}", headers());
    assert!(!job.contains("ghp_mine") && !job.contains(&pair));
    assert!(!asked.exists(), "the pull asked the computer's own sign-in");

    // Without an account it is the computer's sign-in that Git uses.
    std::fs::remove_file(&answers).unwrap();
    commit(&other, "unsigned");
    git(&other, &["push", "-q"]);
    assert_eq!(run(r#""fetch":{}"#).await, r#"{"success":true}"#);
    assert!(asked.exists());
    assert!(root.join("last").exists());
}
