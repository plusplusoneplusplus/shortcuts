//! `ProjectService` through the proxy with a fake Node server. That the answers
//! equal Node's is checked by coc's `test/conformance/rust-front-projects`,
//! `rust-front-project-changes`, `rust-front-repo-changes` and
//! `rust-front-saved-environments` tests.

mod common;

use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::Arc;

use coc_native_core::chat_tools::side_notes::file_name;
use coc_native_core::sqlite::{Database, Value as SqlValue};
use coc_native_core::store::process_ops::{get_process_head_json, insert_process_json};
use coc_server::chat_database::ChatDatabase;
use coc_server::services::project_upkeep::ProjectUpkeep;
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
    let chats = ChatDatabase::default();
    chats.open(data.to_str().unwrap()).unwrap();
    let (node, seen) = node_answering([
        ("thread-archive-settings", json!({ "enabled": true, "days": 30 }).into()),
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
