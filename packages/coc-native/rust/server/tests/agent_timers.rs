//! What agents set with their own tools when the timers are owned here: crons,
//! wake-ups and the watch on a project thread's new pull request. That both
//! owners answer an agent the same is coc's
//! `test/conformance/rust-front-agent-tools.conformance.test.ts`.

use std::time::Duration;

use crate::common;
use crate::common::{Answers, Front};
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_process_json;
use coc_native_core::store::{cron, trigger};
use coc_server::agent_tools::{AgentTools, Timers};
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_timers::ChatTimers;
use coc_server::pr_watches::{NotCreated, PrWatches};
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use serde_json::{json, Value};

struct Server {
    front: Front,
    database: Database,
    watches: PrWatches,
    _data: tempfile::TempDir,
}

/// With the finished chats `queue_a` and `queue_b` of the project `group-p`; `a` owns pull request 7 of
/// origin `o`.
async fn start() -> Server {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    for id in ["queue_a", "queue_b"] {
        let metadata = json!({ "type": "chat", "workspaceId": "group-p" });
        database
            .exec(&format!(
                "INSERT INTO processes (id, type, prompt_preview, full_prompt, status, start_time, workspace_id, metadata) \
                 VALUES ('{id}', 'chat', '', '', 'completed', '2026-01-01T00:00:00.000Z', 'group-p', '{metadata}')"
            ))
            .unwrap();
    }
    database
        .exec(
            "INSERT INTO pull_request_chat_bindings (workspace_id, pr_id, task_id, created_at) \
             VALUES ('o', '7', 'a', '2026-01-01T00:00:00.000Z')",
        )
        .unwrap();
    let timers = ChatTimers::new(chats.clone(), common::delivery(&chats));
    let watches = PrWatches::new(chats.clone(), common::delivery(&chats));
    let owned = Timers { chats: Some(timers.clone()), pull_requests: Some(watches.clone()) };
    let tools = AgentTools::new(chats.clone(), Default::default(), None, Default::default(), owned);
    let stores = Stores {
        chats: Some(chats),
        agent_tools: Some(tools),
        chat_timers: Some(timers.clone()),
        pr_watches: Some(watches.clone()),
        ..Stores::default()
    };
    let answers = Answers::from([
        ("chat-timers-on", json!(true).into()),
        (
            "queue-context",
            json!({ "queue": 1, "global": {}, "commands": [], "botControl": false }).into(),
        ),
        ("queue-change", json!({ "results": ["id"] }).into()),
        ("agent-tool-op", json!(json!({ "ok": "from Node" }).to_string()).into()),
    ]);
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    for _ in 0..500 {
        if timers.on() && watches.on() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    front.node_got();
    Server { front, database, watches, _data: data }
}

impl Server {
    /// The tool's answer to an agent of `chat`.
    async fn call(&self, chat: &str, name: &str, args: Value) -> Value {
        let tool = json!({
            "name": name, "description": name, "inputSchema": { "type": "object" },
            "context": { "processId": chat },
        });
        let body = json!({ "id": chat, "turn": chat, "tools": [tool] });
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

    /// What Node was asked and told since the last call.
    fn node_got(&self) -> Vec<String> {
        let words = |(path, body): (String, String)| {
            let body: Value = serde_json::from_str(&body).unwrap_or_default();
            let what = path.rsplit('/').next().unwrap().to_owned();
            body["type"].as_str().map_or(what, str::to_owned)
        };
        self.front.node_got().into_iter().map(words).collect()
    }
}

#[tokio::test]
async fn an_agents_cron_is_kept_here_from_create_to_cancel() {
    let server = start().await;
    let create = json!({
        "action": "create", "description": "Look", "interval": "5m", "prompt": "Check it",
    });
    let made = server.call("queue_a", "cron", create.clone()).await;
    assert_eq!((&made["created"], &made["intervalMs"]), (&json!(true), &json!(300_000)));
    let id = made["cronId"].as_str().unwrap();
    assert_eq!(server.node_got(), ["cron-created"], "Node is only told");
    let row = cron::get_cron(&server.database, id).unwrap().unwrap();
    assert_eq!(
        (row.process_id.as_str(), row.workspace_id.as_deref(), row.prompt.as_str()),
        ("queue_a", Some("group-p"), "Check it")
    );
    assert_eq!((row.status.as_str(), row.model.as_deref()), ("active", None));

    let list = json!({ "action": "list" });
    assert_eq!(server.call("queue_b", "cron", list.clone()).await["total"], 0);
    let listed = server.call("queue_a", "cron", list.clone()).await;
    assert_eq!(listed["crons"][0]["nextTickAt"], made["nextTickAt"]);
    assert_eq!(listed["crons"][0]["lastTickAt"], Value::Null);

    let cancel = json!({ "action": "cancel", "cronId": id });
    let other = server.call("queue_b", "cron", cancel.clone()).await;
    assert!(other.to_string().contains("different conversation"), "{other}");
    assert!(server.node_got().is_empty());
    assert_eq!(server.call("queue_a", "cron", cancel.clone()).await["cancelled"], true);
    assert_eq!(server.node_got(), ["cron-cancelled"]);
    let row = cron::get_cron(&server.database, id).unwrap().unwrap();
    assert_eq!((row.status.as_str(), row.next_tick_at), ("cancelled", None));
    assert_eq!(server.call("queue_a", "cron", cancel).await["alreadyCancelled"], true);
    let missing = json!({ "action": "cancel", "cronId": "cron_none" });
    let missing = server.call("queue_a", "cron", missing).await;
    assert!(missing.to_string().contains("Cron not found"), "{missing}");

    // The limit counts the crons of every chat.
    for at in 0..50 {
        let filler = cron::CronRecord {
            id: format!("filler-{at}"),
            ..cron::get_cron(&server.database, id).unwrap().unwrap()
        };
        let filler = cron::CronRecord { status: "active".to_owned(), ..filler };
        cron::insert_cron(&server.database, &filler).unwrap();
    }
    let full = server.call("queue_a", "cron", create).await;
    assert!(full.to_string().contains("active cron limit reached (50)"), "{full}");
    assert!(server.node_got().is_empty());
}

#[tokio::test]
async fn an_agents_wakeup_fires_from_here() {
    let server = start().await;
    let later = json!({ "prompt": "Later", "delay": "1h", "model": "m" });
    let later = server.call("queue_a", "scheduleWakeup", later).await;
    assert!(server.node_got().is_empty());
    let id = later["wakeupId"].as_str().unwrap();
    let row = cron::get_wakeup(&server.database, id).unwrap().unwrap();
    assert_eq!((row.status.as_str(), row.model.as_deref()), ("pending", Some("m")));
    assert_eq!(row.workspace_id.as_deref(), Some("group-p"));
    let due = date_parse(&row.fires_at) - now_ms();
    assert!(due > 3_500_000.0 && due <= 3_600_000.0, "due in {due}");

    let soon = json!({ "prompt": "Go on", "delay": "1s" });
    let soon = server.call("queue_a", "scheduleWakeup", soon).await;
    let id = soon["wakeupId"].as_str().unwrap();
    let mut asked = Vec::new();
    for _ in 0..500 {
        asked.extend(server.node_got());
        if asked.iter().any(|asked| asked == "queue-change") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let chat = get_process_json(&server.database, "queue_a").unwrap().unwrap();
    let chat: Value = serde_json::from_str(&chat).unwrap();
    assert_eq!(chat["pendingMessages"][0]["id"], format!("wakeup:{id}"));
    assert!(asked.iter().any(|asked| asked == "queue-change"), "{asked:?}");
}

#[tokio::test]
async fn a_new_pull_request_is_watched_by_itself_only_once() {
    let server = start().await;
    let watch = async |chat: &str, pr: &str| {
        let (chat, pr) = (chat.to_owned(), pr.to_owned());
        server.watches.create_once("group-p".to_owned(), chat, "o".to_owned(), pr).await
    };
    let made = watch("queue_a", "7").await.unwrap().unwrap();
    let event: Value = serde_json::from_str(&made.prop("event").to_json()).unwrap();
    assert_eq!((&event["prId"], &event["repairScope"]), (&json!("7"), &json!("ci-and-conflicts")));
    assert_eq!(server.node_got(), ["trigger-created"]);

    // Turned off by a person: a later turn does not turn it on again.
    server.watches.remove(made.prop("id").js_string()).await.unwrap();
    assert!(watch("queue_a", "7").await.unwrap().is_none());
    assert!(trigger::get_all(&server.database).unwrap().is_empty());

    // One that was refused is not remembered as made.
    for _ in 0..2 {
        assert!(matches!(watch("queue_b", "7").await, Err(NotCreated::Conflict(_))));
    }
    assert!(matches!(watch("queue_new", "7").await, Err(NotCreated::Conflict(_))));
}
