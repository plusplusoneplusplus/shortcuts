//! The pull request tools with `COC_STORE_OWNER_AGENT_TOOLS=server`: a real
//! checkout, a fake GitHub and a fake Node server. What Git and the provider
//! are asked in each case is tested in core.

mod common;

use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};

use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::{Json, Router};
use bytes::Bytes;
use common::{Front, NodeAnswer};
use serde_json::{json, Value};

const GITHUB: &str = "https://github.com/acme/app.git";

type Calls = Arc<Mutex<Vec<String>>>;

/// GitHub without a pull request. A new one becomes number 7, unless its title
/// is `Refused`.
async fn github() -> (String, Calls) {
    let calls = Calls::default();
    let record = Arc::clone(&calls);
    let app = Router::new().fallback(
        move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| async move {
            let token = headers["authorization"].to_str().unwrap().to_owned();
            assert!(token.ends_with("fake-token"), "signed in as the connected account");
            let call = format!("{method} {}", uri.path());
            let asked: Value = serde_json::from_slice(&body).unwrap_or_default();
            record.lock().unwrap().push(call.clone());
            let (status, answer) = match call.as_str() {
                "POST /repos/acme/app/pulls" if asked["title"] == "Refused" => (
                    StatusCode::FORBIDDEN,
                    json!({ "message": "Resource not accessible by integration" }),
                ),
                "POST /repos/acme/app/pulls" => {
                    let at = "2026-01-01T00:00:00Z";
                    let head = json!({ "sha": "bbb", "ref": asked["head"] });
                    (
                        StatusCode::CREATED,
                        json!({
                            "id": 1, "number": 7, "title": asked["title"], "state": "open",
                            "html_url": "https://github.com/acme/app/pull/7",
                            "user": { "id": 1, "login": "me" }, "head": head,
                            "base": { "sha": "aaa", "ref": asked["base"] },
                            "created_at": at, "updated_at": at,
                        }),
                    )
                }
                "POST /graphql" => {
                    let page = json!({ "hasNextPage": false, "endCursor": null });
                    let search = json!({ "pageInfo": page, "nodes": [] });
                    (StatusCode::OK, json!({ "data": { "search": search } }))
                }
                _ => (StatusCode::OK, json!([])),
            };
            (status, Json(answer))
        },
    );
    let url = format!("http://{}", common::serve(app).await);
    (url, calls)
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git").args(args).current_dir(cwd).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

/// `<dir>/app` on a branch `topic`, one commit ahead of `<dir>/remote.git`,
/// which Git reaches as [`GITHUB`].
fn checkout(dir: &Path) {
    git(dir, &["init", "-q", "--bare", "-b", "main", "remote.git"]);
    git(dir, &["init", "-q", "-b", "main", "app"]);
    let app = dir.join("app");
    let remote = dir.join("remote.git").to_string_lossy().replace('\\', "/");
    let instead = format!("url.{remote}.insteadOf");
    for (key, value) in [
        ("user.email", "t@example.com"),
        ("user.name", "T"),
        ("commit.gpgsign", "false"),
        (instead.as_str(), GITHUB),
    ] {
        git(&app, &["config", key, value]);
    }
    git(&app, &["remote", "add", "origin", GITHUB]);
    git(&app, &["commit", "-q", "--allow-empty", "-m", "base"]);
    git(&app, &["push", "-q", "origin", "main"]);
    git(&app, &["switch", "-q", "-c", "topic"]);
    git(&app, &["commit", "-q", "--allow-empty", "-m", "Topic"]);
}

/// The answers of Node, whose chat is in `app`.
fn node(dir: &Path) -> [(&'static str, NodeAnswer); 4] {
    let app = dir.join("app").to_string_lossy().into_owned();
    let data = dir.join("data").to_string_lossy().into_owned();
    let token_store = json!({
        "namespace": "test", "file": format!("{data}/tokens.json"),
        "coordinationDirectory": data, "osStore": false,
    });
    let answer = |value: Value| NodeAnswer::reply(move |_| json!({ "result": value }).to_string());
    let (data_dir, store) = (answer(json!({ "dataDir": data })), answer(token_store.clone()));
    let scope = NodeAnswer::reply(move |body| {
        let root = serde_json::from_str::<Value>(body).unwrap()["root"].clone();
        json!({ "result": {
            "dataDir": data,
            "tokenStore": token_store,
            "context": { "remoteUrl": git(Path::new(root.as_str().unwrap()), &["config", "remote.origin.url"]) },
        } })
        .to_string()
    });
    let op = NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        let request: Value = serde_json::from_str(body["request"].as_str().unwrap()).unwrap();
        let ok = match request["op"].as_str().unwrap() {
            "workspaces.list" => json!([{ "id": "ws", "rootPath": app }]),
            "pullRequests.bind" => json!({ "originId": "o", "prId": "7", "taskId": "chat" }),
            _ => Value::Null,
        };
        json!({ "result": json!({ "ok": ok }).to_string() }).to_string()
    });
    [
        ("account-context", scope),
        ("data-dir", data_dir),
        ("github-token-store", store),
        ("agent-tool-op", op),
    ]
}

/// The operations Node was asked for.
fn asked(front: &Front) -> Vec<String> {
    let got = front.node_got().into_iter().filter(|(path, _)| path.ends_with("agent-tool-op"));
    got.map(|(_, body)| {
        assert!(!body.contains("fake-token"), "no token crosses the channel");
        let body: Value = serde_json::from_str(&body).unwrap();
        let request: Value = serde_json::from_str(body["request"].as_str().unwrap()).unwrap();
        request["op"].as_str().unwrap().to_owned()
    })
    .collect()
}

#[tokio::test]
async fn an_agent_opens_and_looks_up_pull_requests() {
    let (url, calls) = github().await;
    // Only this test reads it.
    std::env::set_var("COC_TEST_GITHUB_API", url);
    #[cfg(unix)]
    let _signed_out = common::AzureCli::on_path();
    let taken = || std::mem::take(&mut *calls.lock().unwrap());
    let dir = tempfile::tempdir().unwrap();
    checkout(dir.path());
    let data = dir.path().join("data");
    std::fs::create_dir(&data).unwrap();
    let front = Front::with_agent_tools(node(dir.path())).await;
    let context = json!({ "workspaceId": "ws", "processId": "chat" });
    let tools = ["create_pull_request", "query_pull_request"].map(
        |name| json!({ "name": name, "description": "", "inputSchema": {}, "context": context }),
    );
    let body = json!({ "id": "r", "turn": "one", "tools": tools });
    let agent = front.store("agent_tools/register", body).await["result"].clone();
    let call = |name: &'static str, args: Value| {
        let agent = &agent;
        async move {
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let answer = client
                .post(format!("{}/call", agent["endpoint"].as_str().unwrap()))
                .bearer_auth(agent["token"].as_str().unwrap())
                .body(json!({ "name": name, "arguments": args }).to_string())
                .send()
                .await
                .unwrap();
            let answer: Value = serde_json::from_str(&answer.text().await.unwrap()).unwrap();
            serde_json::from_str::<Value>(answer["content"][0]["text"].as_str().unwrap()).unwrap()
        }
    };
    let create = |args: Value| call("create_pull_request", args);
    let query = |provider: &str, repository: &str| {
        call("query_pull_request", json!({ "provider": provider, "repository": repository }))
    };
    let app = dir.path().join("app");

    let refused = query("github", "acme/app").await;
    assert_eq!(refused["code"], "credentials-missing", "{refused}");
    assert_eq!(query("github", "acme").await["code"], "invalid-input");
    assert_eq!(asked(&front), Vec::<String>::new(), "and Node is not asked to look instead");
    let refused = create(json!({ "title": "T" })).await;
    assert_eq!(refused["code"], "not-logged-in", "{refused}");
    assert_eq!(asked(&front), ["workspaces.list"], "and Node is not asked to open it instead");
    assert_eq!(taken(), Vec::<String>::new());
    assert_eq!(git(&app, &["ls-remote", "origin", "topic"]), "", "nothing was pushed");

    let providers = json!({ "providers": { "github": { "token": "fake-token" } } }).to_string();
    std::fs::write(data.join("providers.json"), providers).unwrap();
    let opened = create(json!({ "title": "T", "body": "B" })).await;
    assert_eq!(
        opened,
        json!({
            "success": true, "url": "https://github.com/acme/app/pull/7", "id": 7,
            "provider": "github", "branch": "topic", "base": "main", "existing": false,
            "autoMerge": { "requested": false, "enabled": false }, "bound": true,
            "autoFix": { "requested": false, "enabled": false },
        })
    );
    assert_eq!(asked(&front), ["workspaces.list", "authRefusal.clear", "pullRequests.bind"]);
    assert_eq!(taken(), ["GET /repos/acme/app/pulls", "POST /repos/acme/app/pulls"]);
    let head = git(&app, &["rev-parse", "HEAD"]);
    assert!(git(&app, &["ls-remote", "origin", "topic"]).starts_with(&head));

    let found = query("github", "acme/app").await;
    assert_eq!((&found["success"], &found["items"]), (&json!(true), &json!([])), "{found}");
    assert_eq!(asked(&front), Vec::<String>::new());
    assert_eq!(taken(), ["GET /repos/acme/app", "POST /graphql"]);

    let refused = create(json!({ "title": "Refused" })).await;
    assert_eq!(refused["code"], "not-authorized", "{refused}");
    assert_eq!(asked(&front), ["workspaces.list", "authRefusal.post"]);
    taken();

    // No Azure DevOps account is connected, and the Azure CLI has none either.
    #[cfg(unix)]
    {
        git(&app, &["remote", "set-url", "origin", "https://dev.azure.com/acme/web/_git/app"]);
        let refused = create(json!({ "title": "T" })).await;
        assert_eq!(refused["code"], "not-logged-in", "{refused}");
        assert_eq!(asked(&front)[0], "workspaces.list");
        assert_eq!(query("ado", "acme/web/app").await["code"], "credentials-missing");
        assert_eq!(asked(&front), Vec::<String>::new());
        assert_eq!(taken(), Vec::<String>::new());
    }
}
