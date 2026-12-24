//! What agents change with their own tools outside the chat database's chats: a
//! review comment on a commit, and what they learn of a project whose chat only
//! Node knows. That both owners answer an agent the same is coc's
//! `test/conformance/rust-front-agent-tools.conformance.test.ts`.

mod common;

use std::path::Path;
use std::process::Command;

use coc_native_core::comments::stored::{diff_storage_key, StoredComments, StoredKind};
use coc_server::agent_tools::AgentTools;
use coc_server::chat_database::ChatDatabase;
use coc_server::stores::Stores;
use common::{Answers, Front};
use serde_json::{json, Value};

struct Server {
    front: Front,
    chats: ChatDatabase,
    data: tempfile::TempDir,
}

async fn start() -> Server {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let tools = AgentTools::new(
        chats.clone(),
        Default::default(),
        None,
        Default::default(),
        Default::default(),
    );
    let stores =
        Stores { chats: Some(chats.clone()), agent_tools: Some(tools), ..Stores::default() };
    let node = json!(json!({ "ok": "from Node" }).to_string());
    let answers = Answers::from([("agent-tool-op", node.into())]);
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    front.node_got();
    Server { front, chats, data }
}

impl Server {
    async fn call(&self, name: &str, context: Value, args: Value) -> Value {
        let tool = json!({
            "name": name, "description": name, "inputSchema": { "type": "object" },
            "context": context,
        });
        let body = json!({ "id": "c", "turn": "t", "tools": [tool] });
        let made = self.front.store("agent_tools/register", body).await["result"].clone();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let sent = client
            .post(format!("{}/call", made["endpoint"].as_str().unwrap()))
            .bearer_auth(made["token"].as_str().unwrap())
            .body(json!({ "name": name, "arguments": args }).to_string())
            .send()
            .await
            .unwrap();
        let answer: Value = serde_json::from_str(&sent.text().await.unwrap()).unwrap();
        let text = answer["content"][0]["text"].as_str().unwrap();
        serde_json::from_str(text).unwrap_or_else(|_| json!(text))
    }

    /// The bodies of what Node was asked and told since the last call.
    fn node_got(&self) -> Vec<Value> {
        let bodies = self.front.node_got().into_iter();
        bodies.map(|(_, body)| serde_json::from_str(&body).unwrap_or_default()).collect()
    }
}

fn git(folder: &Path, args: &[&str]) -> String {
    let identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
    let config = ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
    let mut git = Command::new("git");
    let done = git.args(identity).args(config).args(args).current_dir(folder).output().unwrap();
    assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
    String::from_utf8(done.stdout).unwrap().trim().to_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_review_comment_is_stored_on_its_lines_and_node_shows_it() {
    let server = start().await;
    let repo = tempfile::tempdir().unwrap();
    git(repo.path(), &["init", "-q"]);
    std::fs::write(repo.path().join("a.txt"), "one\ntwo\n").unwrap();
    git(repo.path(), &["add", "."]);
    git(repo.path(), &["commit", "-qm", "First"]);
    let first = git(repo.path(), &["rev-parse", "HEAD"]);
    std::fs::write(repo.path().join("a.txt"), "one\nthree\n").unwrap();
    git(repo.path(), &["commit", "-qam", "Second"]);
    let second = git(repo.path(), &["rev-parse", "HEAD"]);

    let on = |commit: &str, parent: &str| {
        json!({
            "workspaceId": "ws", "commitHash": commit, "parentHash": parent,
            "workingDirectory": repo.path(),
        })
    };
    let args = json!({ "filePath": "a.txt", "lineStart": 2, "side": "added", "comment": "Why?" });
    let added = server.call("add_diff_comment", on(&second, &first), args.clone()).await;
    assert_eq!(added["success"], true, "{added}");

    let key = diff_storage_key("ws", &format!("{second}^"), &second, "a.txt");
    let store = StoredComments::new(server.chats.get().unwrap(), StoredKind::Diff).unwrap();
    let stored: Vec<Value> = store
        .read("ws", &key)
        .unwrap()
        .iter()
        .map(|comment| serde_json::from_str(&comment.stringify()).unwrap())
        .collect();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0]["id"], added["commentId"]);
    assert_eq!(stored[0]["selectedText"], "three");
    assert_eq!(stored[0]["selection"]["newLineStart"], 2);
    assert!(stored[0]["selection"].get("oldLineStart").is_none());
    let told = server.node_got();
    assert!(told.iter().any(|body| body.to_string().contains(&key)), "{told:?}");

    // The first commit has no parent to compare with.
    let initial = server.call("add_diff_comment", on(&first, "none"), args).await;
    assert_eq!(initial["success"], true, "{initial}");
    let gone = json!({ "filePath": "b.txt", "lineStart": 1, "side": "added", "comment": "?" });
    let gone = server.call("add_diff_comment", on(&second, &first), gone).await;
    assert_eq!(gone["success"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn node_is_asked_only_for_a_project_chat_without_a_record() {
    let server = start().await;
    let project = server.data.path().join("repos").join("group-p");
    std::fs::create_dir_all(&project).unwrap();
    let file = |chat: &str| {
        json!({ "members": [], "name": "P", "orchestratorProcessId": chat }).to_string()
    };
    let context = json!({ "projectId": "group-a", "orchestratorProcessId": "a", "can": { "summaries": true } });
    let asked = |bodies: Vec<Value>| {
        bodies.iter().filter(|body| body.to_string().contains("projects.orchestrator")).count()
    };
    let database = server.chats.get().unwrap();
    for (id, workspace) in [("queue_known", "group-p"), ("queue_moved", "group-x")] {
        let metadata = json!({ "type": "chat", "workspaceId": workspace });
        database
            .exec(&format!(
                "INSERT INTO processes (id, type, prompt_preview, full_prompt, status, start_time, workspace_id, metadata) \
                 VALUES ('{id}', 'chat', '', '', 'completed', '2026-01-01T00:00:00.000Z', '{workspace}', '{metadata}')"
            ))
            .unwrap();
    }
    for (chat, times) in [("queue_known", 0), ("queue_moved", 0), ("queue_waiting", 1)] {
        std::fs::write(project.join("group.json"), file(chat)).unwrap();
        let args = json!({ "project": "group-p" });
        let listed = server.call("project_threads", context.clone(), args).await;
        assert!(listed["threads"].is_array(), "{listed}");
        // The project's own chat is not one of its threads.
        assert!(!listed.to_string().contains("queue_known") || chat != "queue_known", "{listed}");
        assert_eq!(asked(server.node_got()), times, "{chat}");
    }
}
