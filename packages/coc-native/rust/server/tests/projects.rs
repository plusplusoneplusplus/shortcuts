//! `ProjectService` through the proxy with a fake Node server. That the answers
//! equal Node's is checked by coc's `test/conformance/rust-front-projects`,
//! `rust-front-project-changes`, `rust-front-repo-changes` and
//! `rust-front-saved-environments` tests.

mod common;

use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::insert_process_json;
use common::Front;
use serde_json::{json, Value};

const GET: &str = "ProjectService/GetProject";
const UPDATE: &str = "ProjectService/UpdateProject";
const USAGE: &str = "ProjectService/GetProjectUsage";
const LIST: &str = "ProjectService/ListRepos";
const CONTEXT: &str = "ProjectService/ListContextItems";

#[tokio::test]
async fn reads_projects_and_repos_once_the_chat_database_is_open() {
    let front = Front::start("PROJECT_SERVICE").await;
    let project = json!({ "id": "group-a" });
    assert_eq!(front.rpc(GET, project.clone()).await, "node");
    assert_eq!(front.rpc(LIST, json!({})).await, "node");

    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    front.node_got();
    assert_eq!(front.rpc(GET, project.clone()).await["code"], "not_found");
    assert_eq!(front.rpc(LIST, json!({})).await, json!({}));

    // As Node does: another connection to the file registers a repo and a project.
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    let repo = data.path().join("checkout");
    let folder = data.path().join("repos").join("group-a");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    let file = json!({ "name": "A", "members": ["ws", "gone"], "descriptions": { "ws": "Main" } });
    std::fs::write(folder.join("group.json"), file.to_string()).unwrap();
    for (id, name, root, is_virtual) in [("ws", "Repo", &repo, 0), ("group-a", "A", &folder, 1)] {
        let root = root.to_str().unwrap().replace('\'', "''");
        let row = format!("'{id}', '{name}', '{root}', {is_virtual}");
        let sql = format!("INSERT INTO workspaces (id, name, root_path, virtual) VALUES ({row})");
        node_side.exec(&sql).unwrap();
    }
    let read = front.rpc(GET, project).await["project"].take();
    assert_eq!((&read["name"], &read["repos"][0]["description"]), (&json!("A"), &json!("Main")));
    assert_eq!(read["repos"][1]["missingReason"], "workspace-removed");
    let ids = |list: Value| -> Vec<Value> {
        list["repos"].as_array().unwrap().iter().map(|repo| repo["id"].clone()).collect()
    };
    assert_eq!(ids(front.rpc(LIST, json!({})).await), ["ws"]);
    let all = front.rpc(LIST, json!({ "all": true, "ids": ["group-a", "ws"] })).await;
    assert_eq!(all["repos"][1]["isGitRepo"], true);
    assert_eq!(ids(all), ["group-a", "ws"]);
    assert_eq!(front.node_got(), [], "nothing was proxied");
}

#[tokio::test]
async fn node_answers_what_only_it_knows() {
    let front = Front::start("PROJECT_SERVICE").await;
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let pause = json!({ "project": { "id": "group-a" }, "updateMask": "pausedAt" });
    assert_eq!(front.rpc(UPDATE, pause).await, "node");
    // Node runs the clones; the other context changes are answered here.
    let item = json!({ "projectId": "group-a", "item": { "id": "x" }, "updateMask": "checkout" });
    assert_eq!(front.rpc("ProjectService/UpdateContextItem", item).await, "node");
    front.node_got();
    let project = json!({ "projectId": "group-a" });
    let note = json!({ "projectId": "group-a", "item": { "id": "x" }, "updateMask": "note" });
    for (method, body) in [
        ("ProjectService/CreateContextItems", project.clone()),
        ("ProjectService/UpdateContextItem", note),
        ("ProjectService/DeleteContextItem", project),
        ("ProjectService/GetChatList", json!({ "scopeId": "none" })),
        ("ProjectService/DeleteChatFolder", json!({ "scopeId": "none", "id": "x" })),
    ] {
        assert_eq!(front.rpc(method, body).await["code"], "not_found");
    }
    assert_eq!(front.node_got(), [], "nothing was proxied");
    // The fake Node server does not say which clones run: an error, not Node's
    // answer in its place.
    let failed = front.rpc(CONTEXT, json!({ "projectId": "group-a" })).await;
    assert_eq!(failed["code"], "internal");
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, ["/__coc_internal/v1/query/project-clones"]);
    // Nor does it answer what a change is checked against.
    let change = json!({ "project": { "id": "group-a", "name": "B" }, "updateMask": "name" });
    assert_eq!(front.rpc(UPDATE, change).await["code"], "internal");
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, ["/__coc_internal/v1/query/project-rules"]);
    // Nor whether one writer per repo is on.
    assert_eq!(front.rpc(LIST, json!({ "access": true })).await["code"], "internal");
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, ["/__coc_internal/v1/query/project-rules"]);
    // Nor the git status of repos, which it caches.
    assert_eq!(front.rpc(LIST, json!({ "git": true })).await["code"], "internal");
    let got = front.node_got();
    assert_eq!(got[0].0, "/__coc_internal/v1/query/repo-git-status");
    assert_eq!(got.len(), 1);
    // Nor this computer's name, which a new repo's id is made from.
    let create = json!({ "rootPath": data.path() });
    assert_eq!(front.rpc("ProjectService/CreateRepo", create).await["code"], "internal");
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, ["/__coc_internal/v1/query/project-clones"]);
}

#[tokio::test]
async fn counts_the_usage_of_a_project_s_threads_here_and_on_other_servers() {
    let tokens = |n: u32| {
        json!({
            "inputTokens": n, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0,
            "totalTokens": n, "turnCount": 1,
        })
    };
    let remote = json!({
        "total": tokens(300), "models": [{ "model": "m", "usage": tokens(300) }],
        "threads": [{ "chatId": "r1", "title": "Far", "model": "m", "usage": tokens(300), "startedAt": 1000 }],
    });
    let link = json!({ "serverId": "mac", "processId": "r1", "linkId": "l-2", "pullRequests": 1 });
    let threads = json!({
        "local": [{ "workspaceId": "box", "linkId": "l-1" }, { "workspaceId": "group-a" }],
        "servers": [
            { "label": "Mac", "usage": remote, "threads": [link] },
            { "label": "Off", "threads": [{ "serverId": "off", "processId": "r2" }] },
        ],
    });
    let merged = json!({ "t1": [{ "merged": true, "additions": 4, "deletions": 1 }] });
    let answers =
        [("project-usage-threads", threads.into()), ("chat-pull-request-states", merged.into())];
    let front = Front::start_answering("PROJECT_SERVICE", answers).await;
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let folder = data.path().join("repos").join("group-a");
    std::fs::create_dir_all(&folder).unwrap();
    let file = json!({ "name": "A", "members": [], "orchestratorProcessId": "main" });
    std::fs::write(folder.join("group.json"), file.to_string()).unwrap();
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    for (id, workspace, total) in [("main", "group-a", 10), ("t1", "box", 200), ("x", "other", 9)] {
        let process = json!({
            "id": id, "type": "chat", "promptPreview": id, "status": "completed",
            "startTime": "2026-01-01T00:00:00.000Z", "cumulativeTokenUsage": tokens(total),
            "metadata": { "type": "chat", "workspaceId": workspace },
        });
        insert_process_json(&database, &process.to_string(), "[]").unwrap();
    }

    let usage = front.rpc(USAGE, json!({ "projectId": "group-a" })).await;
    assert!(usage["threads"].is_array(), "{usage}");
    let rows: Vec<Value> = usage["threads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            json!([row["chatId"], row["serverLabel"], row["linkId"], row["mergedPullRequests"]])
        })
        .collect();
    let rows = Value::Array(rows);
    let shown = [["r1", "Mac", "l-2"], ["t1", "", "l-1"], ["main", "", ""]];
    for (row, shown) in rows.as_array().unwrap().iter().zip(shown) {
        assert_eq!([0, 1, 2].map(|at| row[at].as_str().unwrap_or_default()), shown, "{rows}");
    }
    assert_eq!(rows[1][3], 1);
    assert_eq!(usage["total"]["totalTokens"], "510");
    assert_eq!((&usage["threadCount"], &usage["pullRequests"]), (&json!(2), &json!(2)));
    assert_eq!(usage["uncountedServers"], json!(["Off"]));
    // Only the asked chats of this server, whatever project they are in.
    let usage = front.rpc(USAGE, json!({ "chatIds": ["x", "none"] })).await;
    assert_eq!(usage["total"]["totalTokens"], "9");
    // Node not saying which threads there are is an error, not fewer threads.
    front.set_node_down(true);
    let failed = front.rpc(USAGE, json!({ "projectId": "group-a" })).await;
    assert_eq!(failed["code"], "unavailable", "{failed}");
}

#[tokio::test]
async fn keeps_saved_environments_without_showing_a_secret() {
    let front = Front::start("PROJECT_SERVICE").await;
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    front.node_got();
    let input = json!({ "environment": { "name": "Web" }, "secrets": { "TOKEN": "s3cret" } });
    let made = front.rpc("ProjectService/CreateSavedEnvironment", input).await;
    let id = &made["environment"]["id"];
    assert_eq!(made["environment"]["secretNames"], json!(["TOKEN"]));
    let secrets = data.path().join("environments-secrets.json");
    assert!(std::fs::read_to_string(&secrets).unwrap().contains("s3cret"));
    let listed = front.rpc("ProjectService/ListSavedEnvironments", json!({})).await;
    assert_eq!(listed["environments"][0], made["environment"]);
    assert!(!listed.to_string().contains("s3cret"));

    // A damaged file is an error that does not quote it, and it stays.
    std::fs::write(&secrets, "{ s3cret").unwrap();
    let change = json!({ "environment": { "id": id }, "setSecrets": { "KEY": "k3y" } });
    let failed = front.rpc("ProjectService/UpdateSavedEnvironment", change).await;
    assert_eq!(failed["code"], "internal");
    assert!(!failed.to_string().contains("s3cret") && !failed.to_string().contains("k3y"));
    assert_eq!(std::fs::read_to_string(&secrets).unwrap(), "{ s3cret");
    assert_eq!(front.node_got(), [], "nothing was proxied");
}
