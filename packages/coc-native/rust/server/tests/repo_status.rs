//! The kept git status with `COC_STORE_OWNER_GIT_STATUS=server`: real
//! checkouts and a fake Node server. When it is read again is tested in
//! `services/repo_status.rs`; that it equals Node's by coc's
//! `test/conformance/rust-front-repo-status`.

mod common;

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use coc_native_core::sqlite::Database;
use coc_server::chat_database::ChatDatabase;
use coc_server::services::repo_status::RepoStatus;
use coc_server::stores::Stores;
use common::{Front, NodeAnswer};
use serde_json::{json, Value};

const LIST: &str = "ProjectService/ListRepos";

fn git(cwd: &Path, args: &[&str]) {
    let done = Command::new("git").args(args).current_dir(cwd).output().unwrap();
    assert!(done.status.success(), "{args:?}: {}", String::from_utf8_lossy(&done.stderr));
}

async fn front(data: &Path) -> Front {
    let chats = ChatDatabase::default();
    let status = RepoStatus::new(chats.clone());
    let stores = Stores { chats: Some(chats), git_status: Some(status), ..Stores::default() };
    let taken = NodeAnswer::Result(Value::Null);
    let answers = [("git-info-refreshed", taken.clone()), ("open-repos-changed", taken)];
    let answers = answers.into_iter().collect();
    let front = Front::start_with("PROJECT_SERVICE", stores, answers, None).await;
    front.store("sqlite/open", json!({ "dataDir": data })).await;
    front
}

#[tokio::test]
async fn keeps_the_status_of_repos_and_tells_node_of_news() {
    let data = tempfile::tempdir().unwrap();
    let front = front(data.path()).await;
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    for id in ["repo", "folder", "broken"] {
        let root = data.path().join(id);
        std::fs::create_dir_all(&root).unwrap();
        let root = root.to_str().unwrap().replace('\'', "''");
        let sql = format!(
            "INSERT INTO workspaces (id, name, root_path, remote_url)
             VALUES ('{id}', '{id}', '{root}', 'https://example.com/{id}.git')"
        );
        database.exec(&sql).unwrap();
    }
    let repo = data.path().join("repo");
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(data.path().join("broken").join(".git"), "nonsense").unwrap();

    let ids = json!(["repo", "folder", "broken"]);
    let ask = json!({ "ids": ids, "git": true });
    let url = |id: &str| format!("https://example.com/{id}.git");
    let shown = |list: Value| -> Vec<Value> {
        list["repos"].as_array().unwrap().iter().map(|repo| repo["git"].clone()).collect()
    };
    let main = json!({ "isGitRepo": true, "branch": "main", "remoteUrl": url("repo") });
    let plain = |id: &str| json!({ "remoteUrl": url(id) });
    front.node_got();
    let first = shown(front.rpc(LIST, ask.clone()).await);
    assert_eq!(first, [main.clone(), plain("folder"), plain("broken")]);
    // Node, while it answers ListRepos, gets the same; a refresh says what failed.
    let read = front.store("git_status/read", json!({ "ids": ids, "refresh": true })).await;
    let error = json!({ "error": true });
    let all = json!({ "repo": main, "folder": plain("folder"), "broken": error });
    assert_eq!(read["result"], all);

    std::fs::write(repo.join("new.txt"), "new\n").unwrap();
    assert_eq!(shown(front.rpc(LIST, ask.clone()).await)[0], main, "read once");
    assert_eq!(front.node_got(), [], "nothing was asked or proxied");
    front.store("git_status/invalidate", json!({ "repoId": "repo" })).await;
    let mut told = Vec::new();
    for _ in 0..500 {
        told = front.node_got();
        if !told.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let news = ("/__coc_internal/v1/event/git-info-refreshed", r#"{"repoId":"repo"}"#);
    assert_eq!(told, [(news.0.to_owned(), news.1.to_owned())]);
    assert_eq!(shown(front.rpc(LIST, ask).await)[0]["dirty"], true);
    let bad = front.store("git_status/invalidate", json!({})).await;
    assert_eq!(bad["error"]["code"], "invalid_argument");
}

#[tokio::test]
async fn keeps_which_repos_are_open_and_tells_node_of_changes() {
    const REPORT: &str = "ProjectService/ReportActiveRepo";
    let data = tempfile::tempdir().unwrap();
    let front = front(data.path()).await;
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    for id in ["one", "two"] {
        let sql = format!(
            "INSERT INTO workspaces (id, name, root_path) VALUES ('{id}', '{id}', '/{id}')"
        );
        database.exec(&sql).unwrap();
    }
    front.node_got();
    let told = |ids: &str| {
        let body = json!({ "repoIds": ids }).to_string();
        ("/__coc_internal/v1/event/open-repos-changed".to_owned(), body)
    };
    let report = |page: &str, repo: &str| json!({ "clientId": page, "repoId": repo });

    let answer = front.rpc(REPORT, report("tab", " two ")).await;
    assert_eq!(answer, json!({ "activeRepoIds": ["two"] }));
    assert_eq!(front.node_got(), [told(r#"["two"]"#)]);
    front.rpc(REPORT, report("tab", "two")).await;
    front.rpc(REPORT, report("other", "two")).await;
    assert_eq!(front.node_got(), [], "no change");
    // One that Node got.
    let handed = front.store("git_status/open", report("phone", "one")).await;
    assert_eq!(handed["result"], json!(["one", "two"]));
    assert_eq!(front.node_got(), [told(r#"["one","two"]"#)]);
    front.store("git_status/open", report("phone", "")).await;
    assert_eq!(front.node_got(), [told(r#"["two"]"#)]);
    let bad = front.store("git_status/open", json!({ "clientId": "phone" })).await;
    assert_eq!(bad["error"]["code"], "invalid_argument");
}
