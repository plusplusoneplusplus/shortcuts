//! `PullRequestService` in this process, with a fake Node server and a fake
//! GitHub: which calls each request makes to either. That the answers are
//! Node's is checked in coc's `test/conformance`.

mod common;

use std::convert::Infallible;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use coc_native_core::sqlite::{Database, Parameters, Value as SqlValue};
use coc_native_core::store::process_ops::insert_process_json;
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
                    path if path.ends_with("/status") => {
                        json!({ "state": "success", "statuses": [] }).to_string()
                    }
                    path if path.ends_with("/check-runs") => {
                        json!({ "total_count": 0, "check_runs": [] }).to_string()
                    }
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
    std::env::set_var("COC_TEST_GITHUB_API", &url);
    let provider_url = url;
    #[cfg(unix)]
    let azure_cli = common::AzureCli::on_path();
    let data_dir = tempfile::tempdir().unwrap();
    let providers =
        json!({ "github": { "token": "fake-token" }, "ado": { "orgUrl": provider_url } });
    let providers = json!({ "providers": providers }).to_string();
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

    // What waits for the checks gets them past the caches, with the pull request
    // read before and after them. Node names the repo, asked for nothing more.
    let ask = |id: &str| {
        let scope = pull_request_scope(
            &json!({ "repoId": id }).to_string(),
            data_dir.path().to_str().unwrap(),
        );
        json!({ "repoId": id, "scope": scope["result"], "number": "7" })
    };
    let answer = front.store("pull_requests/checks", ask("github")).await;
    let checks = &answer["result"];
    assert!(checks.is_object(), "{answer}");
    assert_eq!((&checks["prNumber"], &checks["checks"]), (&json!(7), &json!([])));
    assert_eq!((&checks["headRef"], &checks["checksHeadSha"]), (&json!("topic"), &json!("bbb")));
    let read = taken(&calls);
    assert_eq!(read.iter().filter(|path| *path == "/repos/acme/app/pulls/7").count(), 2);
    assert!(read.iter().any(|path| path.ends_with("/bbb/check-runs")), "{read:?}");
    assert_eq!(asked(&front), Vec::<String>::new());

    // Without a connected account an Azure DevOps repo uses the Azure CLI's
    // active one, and fails when there is none.
    #[cfg(unix)]
    {
        let ado = json!({ "repoId": "ado", "number": 7 });
        let refused = rpc("GetPullRequest", ado.clone()).await;
        assert_eq!(refused["code"], "unauthenticated", "{refused}");
        let refused = front.store("pull_requests/checks", ask("ado")).await;
        assert!(refused["error"]["message"].is_string(), "{refused}");
        assert_eq!(taken(&calls), Vec::<String>::new());
        azure_cli.sign_in("az-fake-token");
        // The fake GitHub takes only that token, and is no Azure DevOps.
        let read = rpc("GetPullRequest", ado.clone()).await;
        assert_ne!(read["code"], "unauthenticated", "{read}");
        assert_ne!(taken(&calls), Vec::<String>::new());
        front.store("pull_requests/refresh-list", ado).await;
        assert_ne!(taken(&calls), Vec::<String>::new());
        assert_eq!(asked(&front), [SCOPE; 3]);
    }
    // Node answers for what the chat database keeps while this front does not
    // have it open.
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

#[tokio::test]
async fn keeps_chats_progress_and_recents_by_origin() {
    let front = Front::start("PULL_REQUEST_SERVICE").await;
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    // `clone` is the same repo as `app`; its remote is only in its checkout.
    let checkout = data.path().join("clone");
    std::fs::create_dir_all(&checkout).unwrap();
    for args in [&["init", "-q"][..], &["remote", "add", "origin", "https://github.com/acme/app"]] {
        let git = std::process::Command::new("git").current_dir(&checkout).args(args).status();
        assert!(git.unwrap().success());
    }
    let root = checkout.to_str().unwrap().replace('\'', "''");
    node_side
        .exec(&format!(
            "INSERT INTO workspaces (id, name, root_path, remote_url) VALUES
             ('app', 'App', '/nowhere', 'https://github.com/acme/app.git'),
             ('clone', 'Clone', '{root}', NULL), ('other', 'Other', '/nowhere', NULL);
             INSERT INTO pull_request_chat_bindings (workspace_id, pr_id, task_id, created_at)
             VALUES ('clone', '12', 'old', '2026-01-01T00:00:00.000Z')"
        ))
        .unwrap();
    let chat = json!({
        "id": "queue_seven", "type": "chat", "status": "completed", "promptPreview": "x",
        "fullPrompt": "x", "startTime": "2026-01-01T00:00:00.000Z",
    });
    insert_process_json(&node_side, &chat.to_string(), "[]").unwrap();
    front.node_got();
    let rpc = |method: &'static str, body: Value| {
        let front = &front;
        async move { front.rpc(&format!("PullRequestService/{method}"), body).await }
    };

    let bind = |chat: &str| json!({ "repoId": "app", "number": 7, "chatId": chat });
    assert_eq!(rpc("UpdatePullRequestChat", bind("queue_seven")).await, json!({}));
    let chats = rpc("ListPullRequestChats", json!({ "repoId": "clone" })).await;
    let bound = |at: usize| (&chats["chats"][at]["number"], &chats["chats"][at]["chatId"]);
    assert_eq!(bound(0), (&json!(7), &json!("seven")));
    assert_eq!(bound(1), (&json!(12), &json!("old")), "a row kept under a clone's id moves in");
    assert_eq!(rpc("ListPullRequestChats", json!({ "repoId": "other" })).await, json!({}));
    let of_chat = json!({ "repoId": "app", "chatId": "queue_seven", "number": 12 });
    assert_eq!(rpc("ListPullRequestChats", of_chat).await, json!({}));
    let remote = node_side.prepare("SELECT remote_url FROM workspaces WHERE id = 'clone'");
    let remote = remote.get(&Parameters::Positional(vec![])).unwrap().unwrap();
    let found = SqlValue::Text("https://github.com/acme/app".into());
    assert_eq!(remote.get("remote_url"), Some(&found));

    let mine =
        json!({ "repoId": "app", "number": 7, "headSha": "h1", "reviewedFiles": ["a", "a"] });
    let saved = rpc("UpdateReviewProgress", json!({ "progress": mine })).await;
    assert_eq!(saved["progress"]["reviewedFiles"], json!(["a"]));
    let at = |head: &str| json!({ "repoId": "clone", "number": 7, "headSha": head });
    let read = rpc("GetReviewProgress", at("h1")).await;
    assert_eq!(read["progress"]["reviewedFiles"], json!(["a"]));
    assert_eq!(rpc("GetReviewProgress", at("h2")).await["progress"]["reviewedFiles"], Value::Null);

    let add = json!({ "repoId": "app", "add": { "number": 7, "title": " Seven " } });
    let added = rpc("UpdateRecentPullRequests", add).await;
    assert_eq!(added["pullRequests"][0]["title"], "Seven");
    let listed = rpc("ListRecentPullRequests", json!({ "repoId": "clone" })).await;
    assert_eq!(listed, added);
    let gone = rpc("ListRecentPullRequests", json!({ "repoId": "gone" })).await;
    assert_eq!(
        (&gone["code"], &gone["message"]),
        (&json!("not_found"), &json!("Repo gone not found"))
    );
    assert_eq!(asked(&front), Vec::<String>::new(), "Node was asked nothing");

    // Starting over archives the chat, which is stored with its queue prefix.
    let fresh = json!({ "repoId": "clone", "number": 7, "archiveBoundChat": true });
    let archived = rpc("UpdatePullRequestChat", fresh.clone()).await;
    assert_eq!(archived["archivedChatId"], "seven");
    let row = node_side.prepare("SELECT archived FROM processes WHERE id = 'queue_seven'");
    let row = row.get(&Parameters::Positional(vec![])).unwrap().unwrap();
    assert_eq!(row.get("archived"), Some(&SqlValue::Integer(1)));
    let told = front.node_got();
    assert!(told.len() == 1 && told[0].0.ends_with("/event/chat-changed"), "{told:?}");
    assert!(told[0].1.contains("queue_seven"));
    assert_eq!(rpc("UpdatePullRequestChat", fresh).await["message"], "Binding not found");
}
