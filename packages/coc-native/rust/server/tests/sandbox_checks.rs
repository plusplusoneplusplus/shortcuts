//! What is looked at regularly while this process owns the sandboxes, once
//! Node recovered them. What closing finished sandboxes and disk warnings do
//! when Node asks is in `sandboxes.rs`.

#![cfg(unix)]

mod common;

use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use coc_native_core::store::documents::Documents;
use coc_server::chat_database::ChatDatabase;
use coc_server::sandboxes::Sandboxes;
use coc_server::stores::Stores;
use common::{Answers, Front, NodeAnswer};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

type Calls = Arc<Mutex<Vec<String>>>;

/// GitHub, where pull request 7 is merged and 8 can't be read.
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
                let token = req.headers()["authorization"].to_str().unwrap().to_owned();
                assert!(token.ends_with("fake-token"), "signed in as the connected account");
                let call = format!("{} {}", req.method(), req.uri().path());
                let at = "2026-01-01T00:00:00Z";
                let (status, answer) = if call.ends_with("/pulls/7") {
                    let pull = json!({
                        "id": 1, "number": 7, "title": "T", "state": "closed", "merged": true,
                        "merged_at": at, "html_url": "https://github.com/acme/app/pull/7",
                        "user": { "id": 1, "login": "me" }, "head": { "sha": "b", "ref": "topic" },
                        "base": { "sha": "a", "ref": "main" }, "created_at": at, "updated_at": at,
                    });
                    (200, pull)
                } else {
                    (404, json!({ "message": "Not Found" }))
                };
                record.lock().unwrap().push(call);
                let response = Response::builder()
                    .status(status)
                    .header("content-type", "application/json")
                    .body(Full::new(Bytes::from(answer.to_string())));
                async { Ok::<_, Infallible>(response.unwrap()) }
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

/// Node's side of the engine, with its sign-ins in `data`.
fn host(data: String) -> NodeAnswer {
    NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        let request: Value = serde_json::from_str(body["request"].as_str().unwrap()).unwrap();
        let answer = match request["op"].as_str().unwrap() {
            "settings" => json!({ "ok": { "maxSandboxes": 10 } }),
            "credentialScope" => json!({ "ok": {
                "dataDir": data, "context": null,
                "tokenStore": {
                    "namespace": "test", "file": format!("{data}/tokens.json"),
                    "coordinationDirectory": data, "osStore": false,
                },
            } }),
            op @ ("pullRequestState" | "branchMerged") => panic!("{op} is read here"),
            _ => json!({}),
        };
        json!({ "result": answer.to_string() }).to_string()
    })
}

#[tokio::test]
async fn once_recovered_merged_pull_requests_are_stored_and_sandboxes_measured() {
    let (url, calls) = github().await;
    // Only this test reads it.
    std::env::set_var("COC_TEST_GITHUB_API", url);
    let _signed_out = common::AzureCli::on_path();
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let providers = json!({ "providers": { "github": { "token": "fake-token" } } }).to_string();
    std::fs::write(data.join("providers.json"), providers).unwrap();

    let chats = ChatDatabase::default();
    chats.open(data.to_str().unwrap()).unwrap();
    let records = Documents::new(chats.get().unwrap(), "sandboxes").unwrap();
    let root = data.join("sandboxes").join("sb1");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("file"), vec![1; 100_000]).unwrap();
    let repo = |name: &str, number: u32, state: &str| {
        json!({
            "name": name, "url": "https://github.com/acme/app", "path": root.join(name),
            "readOnly": false,
            "pullRequest": {
                "url": format!("https://github.com/acme/app/pull/{number}"), "id": number,
                "state": state,
            },
        })
    };
    let at = "2026-01-01T00:00:00.000Z";
    let record = json!({
        "id": "sb1", "title": "Mine", "status": "ready", "branch": "coc/sb1",
        "workspaceId": "sandbox-sb1", "rootPath": root, "createdAt": at, "updatedAt": at,
        "repos": [repo("app", 7, "open"), repo("lib", 8, "open"), repo("old", 9, "closed")],
    });
    records.put("_server", "sb1", &record.to_string(), 0).unwrap();

    let sandboxes = Sandboxes::new(chats.clone());
    let stores =
        Stores { chats: Some(chats), sandboxes: Some(sandboxes.clone()), ..Stores::default() };
    let checks = json!({
        "idleDays": 0, "diskWarnings": true, "minFreeBytes": 0, "maxSandboxBytes": 50,
        "hostName": "box",
    });
    let context = json!({ "host": true, "enabled": true, "checks": checks });
    let answers = Answers::from([
        ("sandbox-context", NodeAnswer::from(context)),
        ("sandbox-recovered", NodeAnswer::from(json!({ "host": true }))),
        ("sandbox-host", host(data.to_string_lossy().into_owned())),
    ]);
    let front = Front::start_with("SANDBOX_SERVICE", stores, answers, None).await;
    // Node opens the engine before it recovers the sandboxes.
    let open = json!({ "dataDir": data, "op": "ensureReady", "args": r#"{"id":"none"}"# });
    front.store("sandboxes/call", open).await;
    tokio::spawn(sandboxes.check_regularly(tokio_util::sync::CancellationToken::new()));

    let done = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let stored = records.get("_server", "sb1").unwrap().unwrap();
            let stored: Value = serde_json::from_str(&stored).unwrap();
            let listed = front.rpc("SandboxService/ListSandboxes", json!({})).await;
            let size = listed["sandboxes"][0]["measuredSizeBytes"].clone();
            if stored["repos"][0]["pullRequest"]["state"] == "merged" && !size.is_null() {
                return (stored, size);
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
    let (stored, size) = done.await.unwrap();
    assert!(size.as_str().unwrap().parse::<u32>().unwrap() >= 100_000, "{size}");
    // One that can't be read stays as it was, and a closed one is not read again.
    assert_eq!(stored["repos"][1]["pullRequest"]["state"], "open");
    assert_eq!(stored["repos"][2]["pullRequest"]["state"], "closed");
    let mut calls = std::mem::take(&mut *calls.lock().unwrap());
    calls.sort();
    assert_eq!(calls, ["GET /repos/acme/app/pulls/7", "GET /repos/acme/app/pulls/8"]);
    assert!(front.node_got().iter().any(|(path, _)| path.ends_with("event/sandbox-saved")));
}
