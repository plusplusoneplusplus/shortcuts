//! `ProjectService` through the proxy with a fake Node server. That the answers
//! equal Node's is checked by coc's `test/conformance/rust-front-projects`,
//! `rust-front-project-changes`, `rust-front-repo-changes` and
//! `rust-front-saved-environments` tests.

mod common;

use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

use coc_native_core::canvas::{js, CanvasStore};
use coc_native_core::chat_tools::side_notes::file_name;
use coc_native_core::chat_tools::thread_resolve::ThreadResolveRequests;
use coc_native_core::sqlite::{Database, Value as SqlValue};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{
    get_process_head_json, insert_process_json, update_process_json,
};
use coc_server::chat_database::ChatDatabase;
use coc_server::services::project_upkeep::ProjectUpkeep;
use coc_server::services::thread_resolves::{ReadState, ThreadResolves};
use common::{node_answering, Front, NodeAnswer, Seen};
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
    assert_eq!(front.rpc(GET, project.clone()).await["code"], "unavailable");
    assert_eq!(front.rpc(LIST, json!({})).await["code"], "unavailable");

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
    // Nor does it start one, which only a project that is there asks for.
    let start = |project: &str| {
        let item = json!({ "id": "repo:x", "checkout": "CHECKOUT_STATE_CLONING" });
        json!({ "projectId": project, "item": item, "updateMask": "checkout" })
    };
    let update = "ProjectService/UpdateContextItem";
    assert_eq!(front.rpc(update, start("group-a")).await["code"], "not_found");
    let folder = data.path().join("repos").join("group-b");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("group.json"), r#"{"name":"B","members":[]}"#).unwrap();
    assert_eq!(front.rpc(update, start("group-b")).await["code"], "internal");
    let asked = json!({ "projectId": "group-b", "itemId": "repo:x" }).to_string();
    assert_eq!(front.node_got(), [("/__coc_internal/v1/query/project-clone".to_owned(), asked)]);
    // Nor does it answer what a change is checked against.
    let change = json!({ "project": { "id": "group-a", "name": "B" }, "updateMask": "name" });
    assert_eq!(front.rpc(UPDATE, change).await["code"], "internal");
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, ["/__coc_internal/v1/query/project-rules"]);
    // Nor whether one writer per repo is on.
    assert_eq!(front.rpc(LIST, json!({ "access": true })).await["code"], "internal");
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, ["/__coc_internal/v1/query/project-rules"]);
    // It only hears of a new repo.
    let create = json!({ "rootPath": data.path() });
    let created = front.rpc("ProjectService/CreateRepo", create).await;
    assert_eq!(created["repo"]["rootPath"], json!(data.path()), "{created}");
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, ["/__coc_internal/v1/event/repo-changed"]);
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

/// A front that owns project upkeep, with these chats queued in the project.
async fn upkeep(data: &std::path::Path, queued: Value) -> (ProjectUpkeep, Seen, Database) {
    upkeep_with(data, queued, json!({ "enabled": true, "days": 30 })).await
}

async fn upkeep_with(
    data: &std::path::Path,
    queued: Value,
    archive: Value,
) -> (ProjectUpkeep, Seen, Database) {
    let chats = ChatDatabase::default();
    chats.open(data.to_str().unwrap()).unwrap();
    let (node, seen) = node_answering([
        ("thread-archive-settings", archive.into()),
        ("active-chats", queued.into()),
    ])
    .await;
    let upkeep = ProjectUpkeep::new(chats);
    upkeep.start(&node);
    let node_side = Database::open(data.join("processes.db"), false).unwrap();
    for (id, is_virtual) in [("ws", 0), ("group-a", 1)] {
        let root = data.join(id).to_string_lossy().replace('\'', "''");
        let row = format!("'{id}', '{id}', '{root}', {is_virtual}");
        let sql = format!("INSERT INTO workspaces (id, name, root_path, virtual) VALUES ({row})");
        node_side.exec(&sql).unwrap();
    }
    (upkeep, seen, node_side)
}

fn save_project(data: &std::path::Path, file: Value) {
    let folder = data.join("repos/group-a");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("group.json"), file.to_string()).unwrap();
}

fn read_project(data: &std::path::Path) -> Value {
    let file = std::fs::read_to_string(data.join("repos/group-a/group.json")).unwrap();
    serde_json::from_str(&file).unwrap()
}

fn add_chat(database: &Database, workspace: &str, id: &str, status: &str, more: Value) {
    let mut metadata = json!({ "type": "chat", "workspaceId": workspace });
    if let Some(more) = more.as_object() {
        metadata.as_object_mut().unwrap().extend(more.clone());
    }
    let chat = json!({
        "id": id, "type": "chat", "status": status, "promptPreview": id, "fullPrompt": id,
        "startTime": "2026-10-01T00:00:00.000Z", "endTime": "2026-10-01T00:00:00.000Z",
        "lastEventAt": "2026-10-01T00:00:00.000Z", "metadata": metadata,
    });
    insert_process_json(database, &chat.to_string(), "[]").unwrap();
}

/// One column of every chat, by id.
fn column(database: &Database, column: &str) -> Vec<String> {
    let sql =
        format!("SELECT id || ' ' || COALESCE({column}, 'null') AS it FROM processes ORDER BY id");
    let rows = database.prepare(sql).all(&Default::default()).unwrap();
    rows.iter()
        .map(|row| match row.get("it") {
            Some(SqlValue::Text(it)) => it.clone(),
            other => panic!("{other:?}"),
        })
        .collect()
}

#[tokio::test]
async fn moves_idle_chats_into_their_project_with_their_files_and_back() {
    let data = tempfile::tempdir().unwrap();
    let (upkeep, _, node_side) = upkeep(data.path(), json!([])).await;
    save_project(data.path(), json!({ "name": "A", "members": ["ws"] }));
    add_chat(&node_side, "ws", "idle", "completed", json!({}));
    add_chat(&node_side, "ws", "busy", "running", json!({}));
    let notes = |ws: &str| {
        data.path().join("repos").join(ws).join("chat-sidenotes").join(file_name("idle"))
    };
    std::fs::create_dir_all(notes("ws").parent().unwrap()).unwrap();
    std::fs::write(notes("ws"), "[]").unwrap();

    assert_eq!(upkeep.reconcile_chats().await.ok(), Some((1, 0)));
    assert_eq!(column(&node_side, "workspace_id"), ["busy ws", "idle group-a"]);
    assert!(notes("group-a").exists() && !notes("ws").exists());
    assert_eq!(upkeep.reconcile_chats().await.ok(), Some((0, 0)), "nothing left to move");

    save_project(data.path(), json!({ "name": "A", "members": [] }));
    assert_eq!(upkeep.reconcile_chats().await.ok(), Some((0, 1)));
    assert_eq!(column(&node_side, "workspace_id"), ["busy ws", "idle ws"]);
    assert!(notes("ws").exists());
}

#[tokio::test]
async fn archives_threads_resolved_long_ago_and_tells_node() {
    let data = tempfile::tempdir().unwrap();
    let (upkeep, seen, node_side) = upkeep(data.path(), json!(["queued"])).await;
    save_project(
        data.path(),
        json!({ "name": "A", "members": [], "orchestratorProcessId": "main" }),
    );
    let chats = ["main", "open", "queued", "with-pr", "queue_with-pr2"];
    for id in chats {
        let resolved = json!({ "threadResolution": { "resolved": id != "open", "at": "2026-10-02T00:00:00.000Z" } });
        add_chat(&node_side, "group-a", id, "completed", resolved);
    }
    // More than a page, so what is kept above must not hide any.
    for n in 0..205 {
        add_chat(&node_side, "group-a", &format!("old-{n:03}"), "cancelled", json!({}));
    }
    add_chat(&node_side, "ws", "of-the-repo", "cancelled", json!({}));
    for (n, task) in ["with-pr", "with-pr2"].into_iter().enumerate() {
        let sql = format!(
            "INSERT INTO pull_request_chat_bindings (workspace_id, pr_id, task_id, created_at) VALUES ('o', '{n}', '{task}', 0)"
        );
        node_side.exec(&sql).unwrap();
    }

    // 2026-10-20: resolved for less than 30 days.
    assert_eq!(upkeep.archive_threads(1_792_454_400_000).await.ok(), Some(0));
    // 2026-12-14.
    assert_eq!(upkeep.archive_threads(1_797_206_400_000).await.ok(), Some(205));
    let archived = column(&node_side, "archived");
    let kept: Vec<_> = archived.iter().filter_map(|chat| chat.strip_suffix(" 0")).collect();
    assert_eq!(kept, ["main", "of-the-repo", "open", "queue_with-pr2", "queued", "with-pr"]);
    let events = seen
        .lock()
        .unwrap()
        .iter()
        .filter(|(path, _)| path.ends_with("/event/chat-changed"))
        .count();
    assert_eq!(events, 205);
}

#[tokio::test]
async fn moves_only_chats_whose_repo_belongs_to_one_project_that_wants_them() {
    let data = tempfile::tempdir().unwrap();
    let (upkeep, _, node_side) = upkeep(data.path(), json!([])).await;
    node_side
        .exec("INSERT INTO workspaces (id, name, root_path, virtual) VALUES ('group-b', 'b', 'b', 1), ('outside', 'o', 'o', 0)")
        .unwrap();
    save_project(data.path(), json!({ "name": "A", "members": ["ws"] }));
    add_chat(&node_side, "ws", "bot", "completed", json!({ "botControl": { "owner": "x" } }));
    add_chat(&node_side, "ws", "idle", "completed", json!({}));
    add_chat(&node_side, "outside", "other", "completed", json!({}));
    add_chat(&node_side, "group-a", "own", "completed", json!({}));
    let here = ["bot ws", "idle group-a", "other outside", "own group-a"];
    let back = ["bot ws", "idle ws", "other outside", "own group-a"];

    assert_eq!(upkeep.reconcile_chats().await.ok(), Some((1, 0)));
    assert_eq!(column(&node_side, "workspace_id"), here);
    let turned_off = json!({ "name": "A", "members": ["ws"], "memberChatsInRepos": true });
    save_project(data.path(), turned_off);
    assert_eq!(upkeep.reconcile_chats().await.ok(), Some((0, 1)));
    assert_eq!(column(&node_side, "workspace_id"), back);

    save_project(data.path(), json!({ "name": "A", "members": ["ws"] }));
    assert_eq!(upkeep.reconcile_chats().await.ok(), Some((1, 0)));
    let second = data.path().join("repos/group-b");
    std::fs::create_dir_all(&second).unwrap();
    std::fs::write(second.join("group.json"), r#"{ "name": "B", "members": ["ws"] }"#).unwrap();
    assert_eq!(upkeep.reconcile_chats().await.ok(), Some((0, 1)), "in two projects");
    assert_eq!(column(&node_side, "workspace_id"), back);
}

#[tokio::test]
async fn archives_no_thread_that_is_open_pinned_or_waits_for_the_user() {
    let data = tempfile::tempdir().unwrap();
    let (upkeep, _, node_side) = upkeep(data.path(), json!([])).await;
    save_project(
        data.path(),
        json!({
            "name": "A", "members": [], "adoptedAt": "2026-10-15T00:00:00.000Z",
            "threadMarks": {
                "marked": { "resolved": true, "at": "2026-10-20T00:00:00.000Z" },
                "marked-open": { "resolved": false, "at": "2026-10-20T00:00:00.000Z" },
            },
        }),
    );
    let mark = |resolved: bool, at: &str| json!({ "threadResolution": { "resolved": resolved, "at": at } });
    let old = "2026-10-20T00:00:00.000Z";
    for (id, status, more) in [
        ("adopted", "completed", json!({})),
        ("adopted-failed", "failed", json!({})),
        ("asking", "cancelled", json!({ "__pendingAskUser": [{ "id": "q", "detached": true }] })),
        ("bot", "cancelled", json!({ "botControl": { "enabled": true } })),
        ("deciding", "cancelled", json!({ "__decisions": [{ "state": "open" }] })),
        ("marked", "completed", json!({})),
        ("marked-open", "completed", json!({})),
        ("pinned", "cancelled", json!({})),
        ("reopened", "completed", mark(false, old)),
        ("resolved-lately", "completed", mark(true, "2026-12-01T00:00:00.000Z")),
        ("running", "running", mark(true, old)),
    ] {
        add_chat(&node_side, "group-a", id, status, more);
    }
    node_side
        .exec("UPDATE processes SET pinned_at = '2026-10-01T00:00:00.000Z' WHERE id = 'pinned'")
        .unwrap();

    // 2026-12-14.
    assert_eq!(upkeep.archive_threads(1_797_206_400_000).await.ok(), Some(3));
    let archived = column(&node_side, "archived");
    let gone: Vec<_> = archived.iter().filter_map(|chat| chat.strip_suffix(" 1")).collect();
    assert_eq!(gone, ["adopted", "adopted-failed", "marked"]);
}

#[tokio::test]
async fn archives_as_the_settings_say() {
    // The chat ended on 2026-10-01, and now it is ten days later.
    let now = 1_791_676_800_000;
    for (enabled, days, archived) in [(true, 9, 1), (true, 11, 0), (false, 9, 0)] {
        let data = tempfile::tempdir().unwrap();
        let settings = json!({ "enabled": enabled, "days": days });
        let (upkeep, _, node_side) = upkeep_with(data.path(), json!([]), settings).await;
        save_project(data.path(), json!({ "name": "A", "members": [] }));
        add_chat(&node_side, "group-a", "old", "cancelled", json!({}));
        assert_eq!(upkeep.archive_threads(now).await.ok(), Some(archived), "{enabled} {days}");
    }
}

#[tokio::test]
async fn a_thread_comes_back_when_its_reminder_is_due() {
    let data = tempfile::tempdir().unwrap();
    let (upkeep, seen, node_side) = upkeep(data.path(), json!([])).await;
    let mark =
        |at: &str| json!({ "resolved": false, "at": "2026-12-01T00:00:00.000Z", "remindAt": at });
    let (past, future) = ("2026-12-02T00:00:00.000Z", "2999-01-01T00:00:00.000Z");
    let marks = json!({ "due": mark(past), "sandbox:x": mark(past), "later": mark(future) });
    save_project(data.path(), json!({ "name": "A", "members": [], "threadMarks": marks }));
    for id in ["due", "later"] {
        add_chat(&node_side, "group-a", id, "completed", json!({}));
    }
    node_side.exec("UPDATE processes SET seen_at = end_time").unwrap();

    assert!(upkeep.wake_reminders().await.is_ok());
    let marks = read_project(data.path())["threadMarks"].take();
    assert!(marks["due"].get("remindAt").is_none() && marks["sandbox:x"].get("remindAt").is_none());
    assert_eq!(marks["later"], mark(future));
    let seen_at = column(&node_side, "seen_at");
    assert_eq!(seen_at[0], "due null");
    assert_ne!(seen_at[1], "later null");
    assert!(upkeep.wake_reminders().await.is_ok());
    let told: Vec<_> = std::mem::take(&mut *seen.lock().unwrap());
    let [(path, body)] = &told[..] else { panic!("told once: {told:?}") };
    assert!(path.ends_with("/event/thread-reminders-due"));
    let body: Value = serde_json::from_str(body).unwrap();
    assert_eq!(body, json!({ "projectId": "group-a", "threadIds": r#"["due","sandbox:x"]"# }));
}

#[tokio::test]
async fn a_sandbox_thread_waits_for_the_pull_request_of_an_unregistered_repo() {
    let data = tempfile::tempdir().unwrap();
    let (_, _, node_side) = upkeep(data.path(), json!([])).await;
    let asked = "2026-10-01T00:00:00.000Z";
    add_chat(&node_side, "sandbox-s1", "queue_part", "completed", json!({}));
    ThreadResolveRequests::new(node_side.clone()).unwrap().request("queue_part", asked).unwrap();
    let bind = "INSERT INTO pull_request_chat_bindings (workspace_id, pr_id, task_id, created_at) \
                VALUES ('gh_acme_part', '2', 'part', '2026-10-01')";
    node_side.exec(bind).unwrap();
    let pull_request_is = |pull_request: Value| {
        let repo = json!({
            "name": "part", "url": "https://github.com/acme/part", "pullRequest": pull_request,
        });
        let record = json!({ "id": "s1", "workspaceId": "sandbox-s1", "repos": [repo] });
        let records = Documents::new(node_side.clone(), "sandboxes").unwrap();
        records.put("_server", "s1", &record.to_string(), 0).unwrap();
    };
    let (node, _) = node_answering([]).await;
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let read: ReadState = Arc::new(|_| panic!("its record says it"));
    let resolves = ThreadResolves::new(chats, read);

    let later = 1_790_812_800_000 + 60_000;
    pull_request_is(json!({ "id": 2 }));
    assert_eq!(resolves.run(&node, later).await.ok(), Some(0));
    pull_request_is(json!({ "id": 2, "state": "merged" }));
    assert_eq!(resolves.run(&node, later).await.ok(), Some(1));
}

#[tokio::test]
async fn a_thread_that_asked_is_resolved_once_nothing_waits() {
    let data = tempfile::tempdir().unwrap();
    let (_, _, node_side) = upkeep(data.path(), json!([])).await;
    let remote = "UPDATE workspaces SET remote_url = 'git@github.com:Acme/App.git' WHERE id = 'ws'";
    node_side.exec(remote).unwrap();
    let requests = ThreadResolveRequests::new(node_side.clone()).unwrap();
    for (id, status) in [
        ("none", "completed"),
        ("queue_merged", "completed"),
        ("open", "completed"),
        ("closed", "completed"),
        ("unread", "completed"),
        ("elsewhere", "completed"),
        ("asked", "completed"),
        ("decide", "completed"),
        ("running", "running"),
        ("failed", "failed"),
    ] {
        add_chat(&node_side, "group-a", id, status, json!({ "kept": id }));
        requests.request(id, "2026-10-01T00:00:00.000Z").unwrap();
    }
    requests.request("gone", "2026-10-01T00:00:00.000Z").unwrap();
    add_chat(&node_side, "group-a", "silent", "completed", json!({}));
    let question =
        json!([{ "batchId": "b", "questionId": "q", "question": "?", "detached": true }]);
    let decision = json!([{ "id": "d", "question": "?", "options": [], "state": "open" }]);
    for (id, field, value) in
        [("asked", "pendingAskUser", question), ("decide", "decisions", decision)]
    {
        let updates = json!({ field: value }).to_string();
        update_process_json(&node_side, id, &updates, &[field.to_owned()]).unwrap();
    }
    for (origin, number, task) in [
        ("gh_acme_app", 1, "merged"),
        ("gh_acme_app", 2, "merged"),
        ("gh_acme_app", 3, "open"),
        ("gh_acme_app", 4, "open"),
        ("gh_acme_app", 5, "closed"),
        ("gh_acme_app", 6, "unread"),
        ("gh_other_app", 7, "elsewhere"),
    ] {
        let row = format!("'{origin}', '{number}', '{task}', '2026-10-0{number}'");
        let columns = "workspace_id, pr_id, task_id, created_at";
        let table = "pull_request_chat_bindings";
        node_side.exec(&format!("INSERT INTO {table} ({columns}) VALUES ({row})")).unwrap();
    }
    // What the pull requests are; 6 can't be read.
    let states =
        [("1", "merged"), ("2", "closed"), ("3", "merged"), ("4", "draft"), ("5", "closed")];
    let states = Arc::new(Mutex::new(std::collections::HashMap::from(states)));
    let looks = Arc::new(Mutex::new(Vec::new()));
    let read: ReadState = {
        let (states, looks) = (Arc::clone(&states), Arc::clone(&looks));
        Arc::new(move |(repo, number)| {
            assert_eq!(repo, "ws");
            let state = states.lock().unwrap().get(&*number).map(|state| (*state).to_owned());
            looks.lock().unwrap().push(number);
            Box::pin(async move { state.ok_or_else(|| "offline".to_owned()) })
        })
    };
    let looked = || {
        let mut looked = std::mem::take(&mut *looks.lock().unwrap());
        looked.sort();
        looked.join(" ")
    };
    let pending = || {
        let pending = requests.list().unwrap().into_iter().map(|(id, _)| id);
        let mut pending: Vec<_> = pending.collect();
        pending.sort();
        pending.join(" ")
    };
    let resolved = || {
        let chats = column(&node_side, "json_extract(metadata, '$.threadResolution.at')");
        let resolved = chats.iter().filter(|chat| !chat.ends_with(" null"));
        resolved.cloned().collect::<Vec<_>>()
    };
    let (node, told) = node_answering([]).await;
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let resolves = ThreadResolves::new(chats, read);

    // The turns ended at midnight, less than half a minute ago.
    let midnight = 1_790_812_800_000;
    assert_eq!(resolves.run(&node, midnight + 29_000).await.ok(), Some(0));
    assert_eq!(looked(), "");
    assert_eq!(pending(), "asked closed decide elsewhere none open queue_merged running unread");

    assert_eq!(resolves.run(&node, midnight + 30_000).await.ok(), Some(3));
    let at = "2026-10-01T00:00:30.000Z";
    let done = ["elsewhere", "none", "queue_merged"].map(|id| format!("{id} {at}"));
    assert_eq!(resolved(), done);
    assert_eq!(pending(), "asked decide open running unread");
    // The newest first, and an open one is enough.
    assert_eq!(looked(), "1 2 4 5 6");
    let kept = get_process_head_json(&node_side, "none", true).unwrap().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&kept).unwrap()["metadata"]["kept"], "none");
    let mut events: Vec<_> = std::mem::take(&mut *told.lock().unwrap())
        .into_iter()
        .map(|(path, body)| {
            assert!(path.ends_with("/event/chat-changed"), "{path}");
            serde_json::from_str::<Value>(&body).unwrap()["chatId"].take()
        })
        .collect();
    events.sort_by_key(Value::to_string);
    assert_eq!(events, ["elsewhere", "none", "queue_merged"]);

    // One that merged is not read again.
    states.lock().unwrap().insert("4", "merged");
    states.lock().unwrap().insert("6", "open");
    assert_eq!(resolves.run(&node, midnight + 90_000).await.ok(), Some(1));
    assert_eq!((looked().as_str(), pending().as_str()), ("3 4 6", "asked decide running unread"));
    // The user wrote while its pull request was read.
    let racing = {
        let requests = requests.clone();
        let read: ReadState = Arc::new(move |_| {
            requests.cancel("unread").unwrap();
            Box::pin(async { Ok("merged".to_owned()) })
        });
        let chats = ChatDatabase::default();
        chats.open(data.path().to_str().unwrap()).unwrap();
        ThreadResolves::new(chats, read)
    };
    assert_eq!(racing.run(&node, midnight + 150_000).await.ok(), Some(0));
    assert_eq!(resolved().len(), 4);
    // Two weeks on, what still waits is dropped.
    assert_eq!(resolves.run(&node, midnight + 15 * 86_400_000).await.ok(), Some(0));
    assert_eq!(pending(), "");
}

const NOW: &str = "2026-01-01T00:00:00.000Z";

/// A project whose chat is `main`, and chats `(id, workspace, status)`.
fn project_with_chats(data: &std::path::Path, chats: &[(&str, &str, &str)]) -> Database {
    let folder = data.join("repos").join("group-a");
    std::fs::create_dir_all(&folder).unwrap();
    let models = json!({ "orchestrator": { "provider": "codex", "model": "m-2" } });
    let file =
        json!({ "name": "A", "members": [], "orchestratorProcessId": "main", "models": models });
    std::fs::write(folder.join("group.json"), file.to_string()).unwrap();
    let database = Database::open(data.join("processes.db"), false).unwrap();
    let root = folder.to_str().unwrap().replace('\'', "''");
    database
        .exec(&format!(
            "INSERT INTO workspaces (id, name, root_path, virtual) VALUES ('group-a', 'A', '{root}', 1)"
        ))
        .unwrap();
    for (id, workspace, status) in chats {
        let chat = json!({
            "id": id, "type": "chat", "promptPreview": id, "status": status, "startTime": NOW,
            "sdkSessionId": "old", "metadata": { "type": "chat", "workspaceId": workspace },
        });
        insert_process_json(&database, &chat.to_string(), "[]").unwrap();
    }
    database
}

fn asked(front: &Front) -> Vec<(String, Value)> {
    let name = |path: String| path.rsplit_once('/').unwrap().1.to_owned();
    let got = front.node_got().into_iter();
    got.map(|(path, body)| (name(path), serde_json::from_str(&body).unwrap())).collect()
}

#[tokio::test]
async fn a_pause_holds_every_queue_before_it_stops_the_running_chats() {
    let refuse_b = NodeAnswer::reply(|body| {
        let failed = body.contains("\"b\"").then_some("it cannot be stopped");
        json!({ "result": { "failed": failed } }).to_string()
    });
    let answers = [
        ("project-rules", json!({ "exclusiveWriter": false, "serverIds": [] }).into()),
        ("project-workspaces", json!(["group-a", "box"]).into()),
        ("project-queue", json!({ "failed": null }).into()),
        ("project-chat", refuse_b),
    ];
    let front = Front::start_answering("PROJECT_SERVICE", answers).await;
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let running = [("main", "group-a", "running"), ("b", "box", "running")];
    let _database =
        project_with_chats(data.path(), &[&running[..], &[("c", "box", "completed")]].concat());
    front.node_got();

    let pause = |at: Value| json!({ "project": { "id": "group-a", "pausedAt": at }, "updateMask": "pausedAt" });
    let paused = front.rpc(UPDATE, pause(json!(NOW))).await["project"].take();
    assert_ne!(paused["pausedAt"], json!(NOW), "the server stamps the time");
    assert!(paused["pausedAt"].is_string());
    assert_eq!(paused["pausedChatIds"], json!(["main"]), "b still runs");
    let queue = |id: &str, paused: bool| {
        ("project-queue".to_owned(), json!({ "workspaceId": id, "paused": paused }))
    };
    let stop = |id: &str| ("project-chat".to_owned(), json!({ "chatId": id, "action": "stop" }));
    let got = asked(&front);
    assert_eq!(
        got[2..7],
        [
            queue("group-a", true),
            queue("box", true),
            stop("main"),
            stop("b"),
            ("project-chat".to_owned(), json!({ "chatId": "main", "action": "close" })),
        ]
    );
    assert_eq!(got[7].0, "project-changed");
    assert_eq!(got.len(), 8);

    let resumed = front.rpc(UPDATE, pause(Value::Null)).await["project"].take();
    assert_eq!((&resumed["pausedAt"], &resumed["pausedChatIds"]), (&Value::Null, &Value::Null));
    let got = asked(&front);
    assert_eq!(got[2..4], [queue("group-a", false), queue("box", false)]);
    assert_eq!((&got[4].1["chatId"], &got[4].1["action"]), (&json!("main"), &json!("continue")));
    assert_eq!(got[5].0, "project-changed");

    // Node out of reach is an error: nothing says the project is paused.
    front.set_node_down(true);
    assert_eq!(front.rpc(UPDATE, pause(json!(NOW))).await["code"], "unavailable");
    front.set_node_down(false);
    let project = front.rpc(GET, json!({ "id": "group-a" })).await;
    assert_eq!(project["project"]["pausedAt"], Value::Null);
}

#[tokio::test]
async fn a_reset_waits_for_node_to_hold_the_chat_and_refuses_one_that_is_not_idle() {
    let busy = Arc::new(AtomicBool::new(true));
    let hold = {
        let busy = Arc::clone(&busy);
        NodeAnswer::reply(move |_| format!("{}\n", json!({ "active": busy.load(Relaxed) })))
    };
    let answers = [("chat-hold", hold), ("project-chat", json!({ "failed": null }).into())];
    let front = Front::start_answering("PROJECT_SERVICE", answers).await;
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let database = project_with_chats(data.path(), &[("main", "group-a", "completed")]);
    front.node_got();
    let reset = || front.rpc("ProjectService/ResetProjectChat", json!({ "projectId": "group-a" }));
    let names = || asked(&front).into_iter().map(|(name, _)| name).collect::<Vec<_>>();

    assert_eq!(reset().await["code"], "failed_precondition");
    assert_eq!(names(), ["chat-hold"]);
    busy.store(false, Relaxed);
    assert_eq!(reset().await, json!({}));
    assert_eq!(names(), ["chat-hold", "project-chat", "chat-changed"]);
    let chat = get_process_head_json(&database, "main", true).unwrap().unwrap();
    let chat: Value = serde_json::from_str(&chat).unwrap();
    assert_eq!(
        (&chat["metadata"]["provider"], &chat["metadata"]["model"]),
        (&json!("codex"), &json!("m-2"))
    );
    assert_eq!(chat["sdkSessionId"], Value::Null);
}

#[tokio::test]
async fn moves_a_projects_artifacts_and_names_a_missing_folder() {
    let front = Front::start("PROJECT_SERVICE").await;
    let data = tempfile::tempdir().unwrap();
    let place = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let database = project_with_chats(data.path(), &[]);
    front.node_got();
    // A thread's sandbox on this server saves with its project.
    let thread = json!({ "id": "sb1", "workspaceId": "sandbox-sb1", "local": true, "origin": { "project": "group-a" } });
    Documents::new(database, "sandboxes")
        .unwrap()
        .put("_server", "sb1", &thread.to_string(), 0)
        .unwrap();
    let data_dir = data.path().to_str().unwrap();
    let store = CanvasStore::new(data_dir);
    for workspace in ["group-a", "sandbox-sb1"] {
        let plan = json!({ "id": "plan", "workspaceId": workspace, "title": "Plan", "type": "markdown", "content": "# Plan" });
        store.create_canvas(&js::parse(&plan.to_string()).unwrap(), NOW).unwrap();
    }

    let ask = |name: &'static str, more: Value| {
        let mut body = json!({ "projectId": "group-a" });
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        front.rpc(name, body)
    };
    const GET: &str = "ProjectService/GetArtifactsFolder";
    const MOVE: &str = "ProjectService/MoveArtifactsFolder";
    let folder = place.path().join("artifacts");
    let path = folder.to_str().unwrap();
    assert_eq!(ask(MOVE, json!({ "path": "relative" })).await["code"], "invalid_argument");
    ask(MOVE, json!({ "path": path })).await;
    let moved = loop {
        let now = ask(GET, json!({})).await["folder"].take();
        if now["move"]["running"] != true {
            break now;
        }
    };
    assert_eq!((&moved["path"], &moved["artifactCount"]), (&json!(path), &json!(2)), "{moved}");
    assert!(folder.join("group-a").join("plan").is_dir());
    assert!(folder.join("sandbox-sb1").join("plan").is_dir());

    std::fs::rename(&folder, place.path().join("unplugged")).unwrap();
    let missing = ask(GET, json!({})).await;
    let reason = missing["folder"]["missingReason"].as_str().unwrap();
    assert!(reason.contains("Reconnect the drive"), "{missing}");
    let refused = ask(MOVE, json!({})).await;
    assert_eq!(
        (&refused["code"], &refused["message"]),
        (&json!("failed_precondition"), &json!(reason))
    );
    assert_eq!(ask("ProjectService/CancelArtifactsMove", json!({})).await, json!({}));
    let unknown = front.rpc(GET, json!({ "projectId": "group-gone" })).await;
    assert_eq!(unknown["code"], "not_found");
    assert_eq!(front.node_got(), [], "nothing was proxied");
}
