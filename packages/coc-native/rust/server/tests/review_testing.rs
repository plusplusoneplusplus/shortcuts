//! `ReviewTestingService` over real repositories.

mod common;

use std::path::Path;
use std::process::Command;

use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_server::live_config::LiveConfig;
use coc_server::stores::Stores;
use common::Front;
use serde_json::{json, Value};

fn git(cwd: &Path, args: &[&str]) {
    let names = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
    let output = Command::new("git").current_dir(cwd).args(names).args(args).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

fn commit(cwd: &Path, title: &str, file: &str, text: &str) {
    std::fs::write(cwd.join(file), text).unwrap();
    git(cwd, &["add", "."]);
    git(cwd, &["commit", "-qm", title]);
}

struct Server {
    front: Front,
    data: tempfile::TempDir,
}

impl Server {
    /// The repo `app` with two past bugs and one clean pull request, and
    /// `other` without any.
    async fn start(switch: bool) -> Self {
        let data = tempfile::tempdir().unwrap();
        let settings = LiveConfig::default();
        let config = json!({ "features": { "reviewTesting": switch } }).to_string();
        let file = data.path().join("config.yaml");
        settings.open(file.to_str().unwrap(), Js::parse(&config)).unwrap();
        let stores = Stores { settings: Some(settings), ..Stores::default() };
        let front = Front::start_with("SETTING_SERVICE", stores, Default::default(), None).await;
        front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
        let database = Database::open(data.path().join("processes.db"), false).unwrap();
        for repo in ["app", "other"] {
            let root = data.path().join(repo);
            std::fs::create_dir(&root).unwrap();
            git(&root, &["init", "-q", "-b", "main"]);
            commit(&root, "Start", "README.md", "hi\n");
            let root = root.to_str().unwrap().replace('\'', "''");
            let add = format!("INSERT INTO workspaces (id, name, root_path, remote_url) VALUES ('{repo}', '{repo}', '{root}', 'https://github.com/acme/{repo}')");
            database.exec(&add).unwrap();
        }
        let app = data.path().join("app");
        commit(&app, "Add a (#1)", "a.ts", "bad();\n");
        commit(&app, "Add b (#2)", "b.ts", "worse();\n");
        commit(&app, "Add c (#3)", "c.ts", "fine();\n");
        commit(&app, "Fix a (#4)", "a.ts", "good();\n");
        commit(&app, "Fix nothing old (#5)", "d.ts", "new();\n");
        commit(&app, "Fix b (#6)", "b.ts", "better();\n");
        Self { front, data }
    }

    async fn rpc(&self, method: &str, body: Value) -> Value {
        self.front.rpc(&format!("ReviewTestingService/{method}"), body).await
    }
}

fn numbers(bugs: &Value) -> Vec<(i64, i64)> {
    let number = |bug: &Value, side: &str| bug[side]["number"].as_i64().unwrap();
    let bugs = bugs.as_array().into_iter().flatten();
    bugs.map(|bug| (number(bug, "cause"), number(bug, "fix"))).collect()
}

#[tokio::test]
async fn finds_past_bugs_page_by_page_and_keeps_the_picked_ones() {
    let server = Server::start(true).await;
    let first = server.rpc("ListPastBugs", json!({ "repoId": "app", "pageSize": 2 })).await;
    assert_eq!(numbers(&first["bugs"]), [(2, 6)], "{first}");
    assert_eq!((&first["checkedFixes"], &first["totalFixes"]), (&json!(2), &json!(3)));
    let bug = &first["bugs"][0];
    assert_eq!((&bug["cause"]["title"], &bug["confidence"]), (&json!("Add b"), &json!(1)));
    assert!(bug["cause"]["mergedAt"].is_string(), "{bug}");

    // A fix merged in between doesn't move the next page.
    commit(&server.data.path().join("app"), "Fix c (#7)", "e.ts", "more();\n");
    let next = json!({ "repoId": "app", "pageSize": 2, "pageToken": first["nextPageToken"] });
    let last = server.rpc("ListPastBugs", next).await;
    assert_eq!(numbers(&last["bugs"]), [(1, 4)]);
    assert_eq!(last["nextPageToken"], Value::Null);

    let fix = &last["bugs"][0]["fix"]["commitSha"];
    let pick = json!({ "repoId": "app", "fixCommitShas": [fix, fix] });
    let picked = server.rpc("SetReviewTestCases", pick).await;
    assert_eq!(numbers(&picked["cases"]["bugs"]), [(1, 4)]);
    assert_eq!(picked["cases"]["clean"][0]["number"], 3);
    assert_eq!(server.rpc("GetReviewTestCases", json!({ "repoId": "app" })).await, picked);
    let none = json!({ "cases": {} });
    assert_eq!(server.rpc("GetReviewTestCases", json!({ "repoId": "other" })).await, none);
    assert_eq!(server.rpc("SetReviewTestCases", json!({ "repoId": "app" })).await, none);
    assert_eq!(server.rpc("GetReviewTestCases", json!({ "repoId": "app" })).await, none);
}

#[tokio::test]
async fn refuses_what_it_cannot_do() {
    let off = Server::start(false).await;
    for method in ["ListPastBugs", "GetReviewTestCases", "SetReviewTestCases"] {
        let refused = off.rpc(method, json!({ "repoId": "app" })).await;
        assert_eq!(refused["code"], "failed_precondition", "{method}: {refused}");
    }

    let server = Server::start(true).await;
    let root = server.data.path().join("other");
    let head = Command::new("git").current_dir(&root).args(["rev-parse", "HEAD"]).output().unwrap();
    std::fs::write(root.join(".git/shallow"), head.stdout).unwrap();
    let many = vec!["x"; 51];
    for (method, body, code) in [
        ("ListPastBugs", json!({}), "invalid_argument"),
        ("ListPastBugs", json!({ "repoId": "nope" }), "not_found"),
        ("ListPastBugs", json!({ "repoId": "app", "pageToken": "x" }), "invalid_argument"),
        ("ListPastBugs", json!({ "repoId": "app", "pageSize": -1 }), "invalid_argument"),
        ("ListPastBugs", json!({ "repoId": "other" }), "failed_precondition"),
        (
            "SetReviewTestCases",
            json!({ "repoId": "app", "fixCommitShas": ["x"] }),
            "invalid_argument",
        ),
        (
            "SetReviewTestCases",
            json!({ "repoId": "app", "fixCommitShas": many }),
            "invalid_argument",
        ),
    ] {
        let refused = server.rpc(method, body.clone()).await;
        assert_eq!(refused["code"], code, "{method} {body}: {refused}");
    }
}
