//! What follows a chat's turn (`pr_watches/turn_ended`): the pull requests the
//! chat opened are bound to it, and a project's thread gets a watch on each,
//! once. That Node's owner does the same is coc's
//! `test/conformance/rust-front-opened-pull-requests.conformance.test.ts`.

use crate::common;
use crate::common::{Answers, Front};
use coc_native_core::linked_prs::plans::{Plan, PlanPart, Plans};
use coc_native_core::sqlite::Database;
use coc_native_core::store::chat_bindings::{BoundTo, ChatBindings};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::insert_process_json;
use coc_native_core::store::trigger;
use coc_server::chat_database::ChatDatabase;
use coc_server::pr_watches::PrWatches;
use coc_server::sandboxes::{COLLECTION, RECORDS_KEY};
use coc_server::stores::Stores;
use serde_json::{json, Value};

struct Server {
    front: Front,
    database: Database,
    data: tempfile::TempDir,
}

/// With the project `group-p` of the repos `app` (its remote only in its
/// checkout), `lib` and `gone`, whose folder is missing.
async fn start() -> Server {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    let app = data.path().join("app");
    std::fs::create_dir_all(&app).unwrap();
    for args in [&["init", "-q"][..], &["remote", "add", "origin", "https://github.com/acme/app"]] {
        let git = std::process::Command::new("git").current_dir(&app).args(args).status();
        assert!(git.unwrap().success());
    }
    let project = data.path().join("repos").join("group-p");
    std::fs::create_dir_all(&project).unwrap();
    let file = json!({ "name": "P", "members": ["app", "lib", "gone"] });
    std::fs::write(project.join("group.json"), file.to_string()).unwrap();
    let there = data.path().to_str().unwrap().replace('\'', "''");
    let app = app.to_str().unwrap().replace('\'', "''");
    database
        .exec(&format!(
            "INSERT INTO workspaces (id, name, root_path, remote_url, virtual) VALUES
             ('app', 'App', '{app}', NULL, 0),
             ('lib', 'Lib', '{there}', 'git@github.com:acme/lib.git', 0),
             ('gone', 'Gone', '{there}/none', 'https://github.com/acme/gone', 0),
             ('group-p', 'P', '{there}', NULL, 1)"
        ))
        .unwrap();
    let watches = PrWatches::new(chats.clone(), common::delivery(&chats));
    let stores = Stores { chats: Some(chats), pr_watches: Some(watches), ..Stores::default() };
    let front = Front::start_with("CHAT_SERVICE", stores, Answers::default(), None).await;
    Server { front, database, data }
}

impl Server {
    /// A finished chat whose agent ran these: `(command, output)`.
    fn chat(&self, id: &str, workspace: &str, more: Value, ran: &[(&str, &str)]) {
        let mut metadata = json!({ "type": "chat", "workspaceId": workspace });
        metadata.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let at = "2026-01-01T00:00:00.000Z";
        let chat = json!({
            "id": id, "type": "chat", "status": "completed", "promptPreview": "x",
            "fullPrompt": "x", "startTime": at, "metadata": metadata,
        });
        let call = |(index, (command, output)): (usize, &(&str, &str))| {
            json!({ "type": "tool-complete", "timestamp": at, "toolCall": {
                "id": format!("t{index}"), "name": "bash", "args": { "command": command },
                "result": output, "status": "completed", "startTime": at,
            }})
        };
        let timeline: Vec<Value> = ran.iter().enumerate().map(call).collect();
        let turn = json!({
            "role": "assistant", "content": "Done", "turnIndex": 0, "timestamp": at,
            "timeline": timeline,
        });
        insert_process_json(&self.database, &chat.to_string(), &json!([turn]).to_string()).unwrap();
    }

    /// The sandbox `box`, which may change `app` only.
    fn sandbox(&self) {
        let record = json!({
            "id": "box", "workspaceId": "sandbox-box", "status": "ready",
            "repos": [
                { "name": "app", "url": "https://github.com/acme/app", "path": "/box/app" },
                { "name": "lib", "url": "https://github.com/acme/lib", "path": "/box/lib", "readOnly": true },
            ],
        });
        let records = Documents::new(self.database.clone(), COLLECTION).unwrap();
        records.put(RECORDS_KEY, "box", &record.to_string(), 0).unwrap();
    }

    async fn turn_ended(&self, chat: &str, auto_fix: bool) -> Value {
        let body = json!({ "chatId": chat, "autoFix": auto_fix });
        self.front.store("pr_watches/turn_ended", body).await
    }

    fn owner(&self, origin: &str, pr: &str) -> Option<String> {
        let bindings = ChatBindings::new(self.database.clone(), BoundTo::PullRequest);
        bindings.get(origin, pr).unwrap().map(|binding| binding.task_id)
    }

    /// The watches as `(chat, origin, pull request)`.
    fn watched(&self) -> Vec<(String, String, String)> {
        let _ = trigger::ensure_table(&self.database);
        let rows = trigger::get_all(&self.database).unwrap().into_iter().map(|row| {
            let event: Value = serde_json::from_str(&row.event).unwrap();
            assert_eq!(
                (&*row.status, &event["repairScope"]),
                ("active", &json!("ci-and-conflicts"))
            );
            let text = |key: &str| event[key].as_str().unwrap().to_owned();
            (row.process_id, text("originId"), text("prId"))
        });
        let mut rows: Vec<_> = rows.collect();
        rows.sort();
        rows
    }
}

const CREATE: &str = "gh pr create --fill";
const APP: &str = "gh_acme_app";
const LIB: &str = "gh_acme_lib";

fn row(chat: &str, origin: &str, pr: &str) -> (String, String, String) {
    (chat.to_owned(), origin.to_owned(), pr.to_owned())
}

#[tokio::test]
async fn a_threads_pull_requests_are_bound_and_watched_once() {
    let server = start().await;
    let ran = [
        (CREATE, "https://github.com/acme/app/pull/7"),
        (CREATE, "https://github.com/acme/lib/pull/8"),
        // Not a repo of the project that is still there, and one only looked at.
        (CREATE, "https://github.com/acme/gone/pull/9"),
        (CREATE, "https://github.com/other/app/pull/10"),
        ("gh pr view 11", "https://github.com/acme/app/pull/11"),
    ];
    server.chat("queue_a", "group-p", json!({}), &ran);
    let both = [row("queue_a", APP, "7"), row("queue_a", LIB, "8")];
    // The next turn finds the same ones.
    for _ in 0..2 {
        let ended = server.turn_ended("queue_a", true).await;
        assert!(ended.get("error").is_none(), "{ended}");
        assert_eq!(server.watched(), both);
    }
    assert_eq!(
        (server.owner(APP, "7"), server.owner(LIB, "8")),
        (Some("a".into()), Some("a".into()))
    );
    for (origin, pr) in [("gh_acme_gone", "9"), ("gh_other_app", "10"), (APP, "11")] {
        assert_eq!(server.owner(origin, pr), None, "{origin} {pr}");
    }

    // Turned off by a person: a later turn does not turn it on again.
    let all = trigger::get_all(&server.database).unwrap();
    for watch in all {
        trigger::delete(&server.database, &watch.id).unwrap();
    }
    server.turn_ended("queue_a", true).await;
    assert_eq!(server.watched(), []);
}

#[tokio::test]
async fn only_a_projects_threads_get_a_watch_and_only_while_the_setting_is_on() {
    let server = start().await;
    let seven = [(CREATE, "https://github.com/acme/app/pull/7")];
    let eight = [(CREATE, "https://github.com/acme/lib/pull/8")];
    server.chat("plain", "app", json!({}), &seven);
    server.chat("lead", "group-p", json!({ "orchestrator": true }), &eight);
    server.turn_ended("plain", true).await;
    server.turn_ended("lead", true).await;
    assert_eq!(
        (server.owner(APP, "7"), server.owner(LIB, "8")),
        (Some("plain".into()), Some("lead".into()))
    );
    assert_eq!(server.watched(), []);

    let nine = [(CREATE, "https://github.com/acme/app/pull/9")];
    server.chat("thread", "group-p", json!({}), &nine);
    server.turn_ended("thread", false).await;
    assert_eq!((server.owner(APP, "9"), server.watched()), (Some("thread".into()), vec![]));
    // Off is not "once": the next turn after it was turned on watches it.
    server.turn_ended("thread", true).await;
    assert_eq!(server.watched(), [row("thread", APP, "9")]);
}

#[tokio::test]
async fn a_sandboxs_pull_request_keeps_its_first_chat() {
    let server = start().await;
    server.sandbox();
    let ran = [
        (CREATE, "https://github.com/acme/app/pull/7"),
        (CREATE, "https://github.com/acme/lib/pull/8"),
    ];
    for chat in ["first", "second"] {
        server.chat(chat, "sandbox-box", json!({}), &ran);
        let ended = server.turn_ended(chat, true).await;
        assert!(ended.get("error").is_none(), "{ended}");
        assert_eq!(server.watched(), [row("first", APP, "7")]);
    }
    assert_eq!((server.owner(APP, "7"), server.owner(LIB, "8")), (Some("first".into()), None));
}

#[tokio::test]
async fn a_linked_plans_thread_gets_no_watch_until_the_plan_is_stopped() {
    let server = start().await;
    server.sandbox();
    let plans = Plans::new(server.database.clone()).unwrap();
    let part = |id: &str, thread: Option<&str>| PlanPart {
        id: id.into(),
        title: id.into(),
        thread: thread.map(Into::into),
        ..PlanPart::default()
    };
    let plan = Plan {
        id: "plan".into(),
        title: "Big".into(),
        repo_url: "https://github.com/acme/app".into(),
        main_branch: "main".into(),
        parts: vec![part("one", Some("rcdd1e3bcfc71a")), part("two", None)],
        chat: None,
        told: None,
        times_told: 0,
    };
    plans.add("group-p", &plan, 0).unwrap();
    // A thread's id is not its sandbox's.
    let link = json!({ "id": "rcdd1e3bcfc71a", "sandboxId": "box", "workspaceId": "sandbox-box" });
    let links = Documents::new(server.database.clone(), "remote-project-chats").unwrap();
    links.put("group-p", "rcdd1e3bcfc71a", &link.to_string(), 0).unwrap();
    let ran = [(CREATE, "https://github.com/acme/app/pull/7")];
    server.chat("thread", "sandbox-box", json!({}), &ran);

    let ended = server.turn_ended("thread", true).await;
    assert!(ended.get("error").is_none(), "{ended}");
    assert_eq!((server.owner(APP, "7"), server.watched()), (Some("thread".into()), vec![]));

    plans.remove("group-p", "plan").unwrap();
    server.turn_ended("thread", true).await;
    assert_eq!(server.watched(), [row("thread", APP, "7")]);
}

#[tokio::test]
async fn says_why_it_could_not_look() {
    let server = start().await;
    server.chat("a", "group-p", json!({}), &[(CREATE, "https://github.com/acme/app/pull/7")]);
    std::fs::remove_file(server.data.path().join("repos/group-p/group.json")).unwrap();
    let ended = server.turn_ended("a", true).await;
    assert!(ended["error"].to_string().contains("membership"), "{ended}");
    assert_eq!((server.owner(APP, "7"), server.watched()), (None, vec![]));
}
