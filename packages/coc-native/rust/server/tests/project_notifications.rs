//! Project notifications made from a fake Node server's `project-chat-changes`.
//! That they equal Node's own is checked by coc's
//! `test/conformance/rust-front-notifications` test.

mod common;

use std::path::Path;
use std::sync::{Arc, Mutex};

use coc_api::v1::ProjectNotification;
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::insert_process_json;
use coc_server::chat_database::ChatDatabase;
use coc_server::services::project_notifications::{ProjectNotifications, Subscription};
use common::{node_answering, NodeAnswer};
use serde_json::{json, Value};

/// A project with switches for everything, its chat `main`, a thread `t` in
/// the sandbox `box` and a chat `other` of no project.
fn project(data: &Path) -> (ChatDatabase, Database) {
    let chats = ChatDatabase::default();
    chats.open(data.to_str().unwrap()).unwrap();
    let folder = data.join("repos/group-a");
    std::fs::create_dir_all(&folder).unwrap();
    let file = json!({
        "name": "A", "members": [], "orchestratorProcessId": "main",
        "notifications": { "threads": true },
    });
    std::fs::write(folder.join("group.json"), file.to_string()).unwrap();
    let database = Database::open(data.join("processes.db"), false).unwrap();
    let put = |collection: &'static str, scope: &str, id: &str, value: Value| {
        let documents = Documents::new(database.clone(), collection).unwrap();
        documents.put(scope, id, &value.to_string(), 0).unwrap();
    };
    let origin = json!({ "project": "group-a" });
    let sandbox = json!({ "id": "b", "workspaceId": "box", "local": true, "status": "ready", "origin": origin });
    put("sandboxes", "_server", "b", sandbox);
    let link = json!({ "id": "L", "serverId": "local", "workspaceId": "box", "processId": "t" });
    put("remote-project-chats", "group-a", "L", link);
    (chats, database)
}

fn add_chat(database: &Database, workspace: &str, id: &str, more: Value) {
    let mut chat = json!({
        "id": id, "type": "chat", "promptPreview": format!("Chat {id}"), "status": "completed",
        "startTime": "2026-12-01T00:00:00.000Z",
        "metadata": { "type": "chat", "workspaceId": workspace },
    });
    chat.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    insert_process_json(database, &chat.to_string(), "[]").unwrap();
}

/// Follows a Node server whose stream says `lines`, then ends; again a second later.
async fn follow(chats: ChatDatabase, lines: &[Value]) -> (Subscription, Arc<Mutex<Vec<Value>>>) {
    let lines = Arc::new(Mutex::new(lines.to_vec()));
    let sent = Arc::clone(&lines);
    let answer = NodeAnswer::reply(move |_| {
        sent.lock().unwrap().drain(..).map(|line| format!("{line}\n")).collect()
    });
    let (node, _) = node_answering([("project-chat-changes", answer)]).await;
    (ProjectNotifications::follow(chats, node).subscribe(), lines)
}

/// The notifications up to the end of Node's next stream that said something.
async fn heard(from: &mut Subscription) -> Vec<ProjectNotification> {
    let mut heard = Vec::new();
    loop {
        match from.next().await {
            Some(notification) => heard.push(notification),
            None if heard.is_empty() => {}
            None => return heard,
        }
    }
}

fn told(heard: &[ProjectNotification]) -> Vec<[&str; 4]> {
    heard.iter().map(|n| [&*n.chat_id, &*n.kind, &*n.thread_id, &*n.body]).collect()
}

fn chat(id: &str, status: &str, asks: u32, decisions: &[&str]) -> Value {
    json!({ "kind": "chat", "id": id, "status": status, "asks": asks, "openDecisionIds": decisions })
}

#[tokio::test]
async fn tells_what_changed_in_the_chats_of_a_project() {
    let data = tempfile::tempdir().unwrap();
    let (chats, database) = project(data.path());
    let ask = json!([{ "batchId": "b", "questionId": "q", "question": "Which branch?" }]);
    let decision = |id: &str, state: &str| json!({ "id": id, "question": "Keep SQLite?", "options": [], "recommended": 0, "state": state, "createdAt": "" });
    let first = json!({ "response": "Opened PR 12.\nMore", "sessionId": "s" }).to_string();
    add_chat(&database, "group-a", "main", json!({ "result": first }));
    add_chat(&database, "box", "t", json!({ "status": "failed", "error": "Usage limit reached" }));
    add_chat(&database, "box", "asks", json!({ "status": "running", "pendingAskUser": ask }));
    add_chat(&database, "box", "answered", json!({ "status": "running" }));
    let cards = json!([decision("d1", "answered"), decision("d2", "open")]);
    add_chat(&database, "box", "decides", json!({ "status": "running", "decisions": cards }));
    add_chat(&database, "elsewhere", "other", json!({ "result": "Done" }));

    let ids = ["main", "t", "asks", "answered", "decides", "other", "gone"];
    let mut lines: Vec<Value> = ids.iter().map(|id| chat(id, "running", 0, &[])).collect();
    lines.extend([
        chat("main", "completed", 0, &[]),
        chat("t", "failed", 0, &[]),
        chat("asks", "running", 1, &[]),
        chat("answered", "running", 1, &[]),
        chat("decides", "running", 0, &["d1"]),
        chat("decides", "running", 0, &["d1", "d2"]),
        chat("other", "completed", 0, &[]),
        chat("gone", "completed", 0, &[]),
    ]);
    let (mut from, _) = follow(chats, &lines).await;
    let heard = heard(&mut from).await;
    assert_eq!(
        told(&heard),
        [
            ["main", "project_chat", "main", "Opened PR 12."],
            ["t", "needs_input", "sandbox:L", "Usage limit reached"],
            ["asks", "needs_input", "sandbox:L:asks", "Which branch?"],
            ["decides", "needs_input", "sandbox:L:decides", "Decision: Keep SQLite?"],
        ]
    );
    let main = &heard[0];
    assert_eq!(
        (&*main.project_id, &*main.project_name, &*main.title),
        ("group-a", "A", "Chat main")
    );
    assert!(main.project_chat && !heard[1].project_chat && main.at.is_some());
}

#[tokio::test]
async fn tells_of_threads_on_other_servers_and_of_reminders_after_a_lost_stream() {
    let data = tempfile::tempdir().unwrap();
    let (chats, database) = project(data.path());
    add_chat(&database, "group-a", "mine", json!({}));
    add_chat(&database, "elsewhere", "other", json!({}));
    let remote = |status: &str| {
        let chat = json!({
            "projectId": "group-a", "linkId": "R", "chatId": "r1", "linkChat": true, "title": "Far",
            "status": status, "asks": 0, "openDecisions": 0, "lastReplyPreview": "All done",
        });
        json!({ "kind": "remote", "chat": chat })
    };
    let (mut from, lines) = follow(chats, &[remote("running")]).await;
    assert!(from.next().await.is_none(), "the first listing is only the baseline");

    // What was seen before Node's stream broke still counts.
    let threads = json!(["mine", "sandbox:L", "other", "gone"]);
    let due = json!({ "kind": "reminders", "projectId": "group-a", "threadIds": threads });
    *lines.lock().unwrap() = vec![remote("completed"), due];
    let heard = heard(&mut from).await;
    assert_eq!(heard.len(), 2, "{heard:?}");
    let far = ["r1", "thread", "sandbox:R", "All done"];
    assert_eq!((told(&heard)[0], &*heard[0].title), (far, "Far"));
    assert_eq!((&*heard[1].chat_id, &*heard[1].kind), ("mine", "needs_input"));
}

#[tokio::test]
async fn tells_each_question_decision_and_end_of_a_thread_on_another_server_once() {
    let data = tempfile::tempdir().unwrap();
    let (chats, _) = project(data.path());
    let remote = |status: &str, ended: &str, asks: u32, decisions: u32, reply: &str| {
        let chat = json!({
            "projectId": "group-a", "linkId": "R", "chatId": "r1", "linkChat": true, "title": "Far",
            "status": status, "endTime": ended, "asks": asks, "openDecisions": decisions,
            "lastReplyPreview": reply,
        });
        json!({ "kind": "remote", "chat": chat })
    };
    let lines = [
        remote("running", "", 0, 0, ""),
        remote("running", "", 1, 0, ""),
        remote("running", "", 1, 0, ""),
        remote("running", "", 0, 1, ""),
        remote("completed", "t1", 0, 1, "Opened PR 7"),
        // A turn that ran and ended between two listings.
        remote("completed", "t2", 0, 1, "Merged"),
        remote("failed", "t3", 0, 1, ""),
    ];
    let (mut from, _) = follow(chats, &lines).await;
    let heard = heard(&mut from).await;
    assert_eq!(
        told(&heard),
        [
            ["r1", "needs_input", "sandbox:R", "Waiting for your answer"],
            ["r1", "needs_input", "sandbox:R", "A decision card is waiting for you"],
            ["r1", "thread", "sandbox:R", "Opened PR 7"],
            ["r1", "thread", "sandbox:R", "Merged"],
            ["r1", "needs_input", "sandbox:R", "The turn failed"],
        ]
    );
}
