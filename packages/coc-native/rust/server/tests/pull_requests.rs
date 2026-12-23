//! `PullRequestService` in this process, with a fake Node server and a fake
//! GitHub: which calls each request makes to either. That the answers are
//! Node's is checked in coc's `test/conformance`.

mod common;

use std::convert::Infallible;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use common::{Front, NodeAnswer};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

const SCOPE: &str = "/__coc_internal/v1/query/pull-request-scope";

type Calls = Arc<Mutex<Vec<String>>>;

/// Node's `pull-request-scope`: the repo `github` or `ado`; no other id is
/// registered.
fn pull_request_scope(body: &str, data_dir: &str) -> Value {
    let id = serde_json::from_str::<Value>(body).unwrap()["repoId"].as_str().unwrap().to_owned();
    let remote = match id.as_str() {
        "github" => "https://github.com/acme/app.git",
        "ado" => "https://dev.azure.com/acme/web/_git/app",
        // A query that fails.
        "broken" => return serde_json::json!({ "error": { "code": "internal" } }),
        _ => return serde_json::json!({ "result": null }),
    };
    serde_json::json!({ "result": {
        "dataDir": data_dir,
        "tokenStore": {
            "namespace": "test", "file": format!("{data_dir}/tokens.json"),
            "coordinationDirectory": data_dir, "osStore": false,
        },
        "context": { "remoteUrl": remote, "repoId": id },
        "localPath": "", "storageOriginId": id,
    } })
}

/// A front whose Node server keeps its data in `data_dir`.
async fn front(data_dir: &str) -> Front {
    let owned = data_dir.to_owned();
    let scope = NodeAnswer::reply(move |body| pull_request_scope(body, &owned).to_string());
    let answers =
        [("data-dir", json!({ "dataDir": data_dir }).into()), ("pull-request-scope", scope)];
    Front::start_answering("PULL_REQUEST_SERVICE", answers).await
}

/// GitHub with one open pull request; answers its address and its calls.
async fn github() -> (String, Calls) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let calls = Calls::default();
    let record = Arc::clone(&calls);
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let record = Arc::clone(&record);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let accept = req.headers().get("accept").map(|v| v.to_str().unwrap().to_owned());
                let wants_diff = accept.unwrap_or_default().contains("diff");
                let path = req.uri().path().to_owned();
                let signed_in = req
                    .headers()
                    .get("authorization")
                    .is_some_and(|value| value.to_str().unwrap().ends_with("fake-token"));
                assert!(signed_in);
                let pull = json!({
                    "id": 1, "number": 7, "title": "Seven", "state": "open", "user": { "id": 1, "login": "me" },
                    "head": { "sha": "bbb", "ref": "topic" }, "base": { "sha": "aaa", "ref": "main" },
                    "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
                });
                let body = match path.as_str() {
                    "/user" => json!({ "id": 1, "login": "me" }).to_string(),
                    "/repos/acme/app/pulls" => json!([pull]).to_string(),
                    "/repos/acme/app/pulls/7" if wants_diff => {
                        "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-1\n+2\n".to_owned()
                    }
                    "/repos/acme/app/pulls/7" => pull.to_string(),
                    _ => "[]".to_owned(),
                };
                record
                    .lock()
                    .unwrap()
                    .push(format!("{path}{}", if wants_diff { ".diff" } else { "" }));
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

fn taken(calls: &Calls) -> Vec<String> {
    let mut calls = std::mem::take(&mut *calls.lock().unwrap());
    calls.sort();
    calls
}

/// What the front asked Node, by path.
fn asked(front: &Front) -> Vec<String> {
    front.node_got().into_iter().map(|(path, _)| path).collect()
}

// One test: the fake GitHub's address is this process's environment.
#[tokio::test]
async fn reads_and_writes_go_to_the_provider_and_only_the_repo_is_nodes() {
    let (url, calls) = github().await;
    std::env::set_var("COC_TEST_GITHUB_API", url);
    let data_dir = tempfile::tempdir().unwrap();
    let providers = json!({ "providers": { "github": { "token": "fake-token" } } }).to_string();
    std::fs::write(data_dir.path().join("providers.json"), providers).unwrap();
    let front = front(data_dir.path().to_str().unwrap()).await;
    let rpc = |method: &'static str, body: Value| {
        let front = &front;
        async move { front.rpc(&format!("PullRequestService/{method}"), body).await }
    };
    let seven = json!({ "repoId": "github", "number": 7 });

    let list = rpc("ListPullRequests", json!({ "repoId": "github" })).await;
    let listed = &list["pullRequests"][0];
    assert_eq!((&listed["number"], &listed["diffStats"]["additions"]), (&json!(7), &json!(1)));
    assert_eq!(taken(&calls), ["/repos/acme/app/pulls", "/repos/acme/app/pulls/7.diff"]);
    assert_eq!(asked(&front), [SCOPE]);

    // The diff is the one the list read; only the detail is new.
    let diff = rpc("GetPullRequestDiff", seven.clone()).await;
    assert!(diff["diff"].as_str().unwrap().contains("+2"));
    assert_eq!(taken(&calls), ["/repos/acme/app/pulls/7"]);
    let pull = rpc("GetPullRequest", seven.clone()).await;
    assert_eq!(pull["pullRequest"]["viewerIsAuthor"], true);
    assert_eq!(taken(&calls), ["/user"]);
    rpc("GetPullRequest", seven.clone()).await;
    assert_eq!(taken(&calls), Vec::<String>::new());
    assert_eq!(asked(&front), [SCOPE; 3]);

    // A list that Node wants fresh is read again; the diff of the same commits
    // is not.
    let refresh = json!({ "repoId": "github" });
    let refreshed = front.store("pull_requests/refresh-list", refresh).await;
    assert_eq!(refreshed["result"], true);
    assert_eq!(taken(&calls), ["/repos/acme/app/pulls"]);
    front.node_got();

    // Node answers for an Azure DevOps repo without a connected account, and
    // for what its database keeps.
    let ado = json!({ "repoId": "ado", "number": 7, "enabled": true });
    assert_eq!(rpc("SetAutoMerge", ado.clone()).await, "node");
    assert_eq!(asked(&front), [SCOPE, "/rpc/coc.v1.PullRequestService/SetAutoMerge"]);
    assert_eq!(front.store("pull_requests/refresh-list", ado).await["result"], false);
    front.node_got();
    assert_eq!(rpc("ListPullRequestChats", seven).await, "node");
    assert_eq!(asked(&front), ["/rpc/coc.v1.PullRequestService/ListPullRequestChats"]);
    let gone = rpc("GetPullRequest", json!({ "repoId": "gone", "number": 1 })).await;
    assert_eq!(gone["message"], "Repo gone not found");
    // A failed query is an error, not a call for Node to answer.
    front.node_got();
    let broken = rpc("GetPullRequest", json!({ "repoId": "broken", "number": 1 })).await;
    assert_eq!(broken["code"], "internal");
    assert_eq!(asked(&front), [SCOPE]);
    assert_eq!(taken(&calls), Vec::<String>::new());
}
