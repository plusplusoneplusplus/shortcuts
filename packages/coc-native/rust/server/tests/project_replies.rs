//! Replies to messages between projects, brought back by this process: what is
//! in the ledger, what Node is asked to deliver, and what a restart changes.

mod common;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use coc_native_core::delegation::{self, replies};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity;
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{
    get_conversation_turns_json, get_process_json, insert_process_json,
};
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_delivery::ChatDelivery;
use coc_server::project_replies::ProjectReplies;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use common::{Answers, Front};
use serde_json::{json, Value};

const NOW: &str = "2100-01-01T00:00:00.000Z";
const LONG_AGO: &str = "2020-01-01T00:00:00.000Z";
const OTHER: &str = "22222222-2222-4222-8222-222222222222";

struct Server {
    front: Front,
    database: Database,
    changes: AtomicU64,
    got: Mutex<Vec<(String, String)>>,
    data: tempfile::TempDir,
}

/// What Node answers to a server that queues tasks.
fn node() -> Answers {
    let context = json!({ "queue": 1, "global": {}, "commands": [], "botControl": false });
    Answers::from([
        ("queue-context", context.into()),
        ("queue-change", json!({ "results": ["id"] }).into()),
        ("project-reply-send", json!({}).into()),
    ])
}

/// A front on `data`, where `before` wrote what an earlier run left.
async fn start(before: impl Fn(&Server)) -> Server {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    let queue = TaskQueues::new(chats.clone());
    let server = |front| Server {
        front,
        database: database.clone(),
        changes: AtomicU64::default(),
        got: Mutex::default(),
        data,
    };
    // Only what `before` needs: the front it starts with has no replies.
    let earlier = server(Front::start("CHAT_SERVICE").await);
    before(&earlier);
    let delivery = ChatDelivery::new(chats.clone(), queue.clone());
    let stores = Stores {
        project_replies: Some(ProjectReplies::new(chats.clone(), queue.clone(), delivery.clone())),
        chat_delivery: Some(delivery),
        chats: Some(chats),
        queue: Some(queue),
        ..Stores::default()
    };
    let front = Front::start_with("CHAT_SERVICE", stores, node(), None).await;
    let server = Server { front, ..earlier };
    server.queue("open", json!([100])).await;
    server
}

impl Server {
    fn documents(&self) -> Documents {
        Documents::new(self.database.clone(), "delegated-jobs").unwrap()
    }

    fn rows(&self) -> Vec<Value> {
        let saved = self.documents().get("alpha", "ledger").unwrap();
        saved.map(|saved| serde_json::from_str(&saved).unwrap()).unwrap_or_default()
    }

    fn row(&self, id: &str) -> Value {
        self.rows().into_iter().find(|row| row["id"] == id).unwrap()
    }

    /// Add a message from `alpha`'s chat `asks` to `beta`'s chat `answers`, as Node does.
    fn sent(&self, id: &str, at: &str, over: Value) {
        let mut job = json!({
            "id": id, "kind": "project-message", "title": "Beta",
            "parent": { "workspaceId": "alpha", "processId": "asks" },
            "child": { "workspaceId": "beta", "processId": "answers", "requestId": id },
        });
        job.as_object_mut().unwrap().extend(over.as_object().unwrap().clone());
        self.change("jobs.register", json!({ "registration": job, "now": at }));
    }

    fn change(&self, op: &str, input: Value) {
        let mut op = json!({
            "op": op, "workspaceId": "alpha", "dataDir": self.data.path().to_str().unwrap(),
        });
        if !self.rows().is_empty() {
            op["saved"] = self.rows().into();
        }
        op.as_object_mut().unwrap().extend(input.as_object().unwrap().clone());
        let answer = delegation::run(&Js::from_value(&op)).unwrap();
        let rows = answer.prop("rows").to_json();
        self.documents().put("alpha", "ledger", &rows, 0).unwrap();
    }

    fn chat(&self, id: &str, workspace: &str, status: &str, turns: &[(&str, &str, &str)]) {
        let chat = json!({
            "id": id, "type": "chat", "status": status, "promptPreview": id,
            "startTime": LONG_AGO, "metadata": { "type": "chat", "workspaceId": workspace },
        });
        let turn = |(index, (role, content, request)): (usize, &(&str, &str, &str))| {
            let mut turn = json!({
                "role": role, "content": content, "turnIndex": index, "timestamp": LONG_AGO,
            });
            if !request.is_empty() {
                turn["relayRequestId"] = json!(request);
            }
            turn
        };
        let turns: Vec<Value> = turns.iter().enumerate().map(turn).collect();
        insert_process_json(&self.database, &chat.to_string(), &json!(turns).to_string()).unwrap();
    }

    /// A change of the task queue, as Node sends it.
    async fn queue(&self, op: &str, args: Value) {
        let seq = self.changes.fetch_add(1, Ordering::Relaxed) + 1;
        let op = json!({
            "queue": 1, "seq": seq, "repoId": "beta", "rootPath": "/beta", "op": op,
            "args": args.to_string(), "made": "made", "now": now_ms(),
        });
        let answer = self.front.store("queue/apply", json!({ "ops": [op] })).await;
        assert!(answer.get("result").is_some(), "{answer}");
    }

    async fn enqueue(&self, request: &str, chat: &str) {
        let task = json!({
            "id": request, "type": "chat", "priority": "normal", "repoId": "beta", "processId": chat,
            "payload": { "kind": "chat", "processId": chat, "relayRequestId": request },
            "config": {},
        });
        self.queue("enqueue", json!([task])).await;
        self.queue("markStarted", json!([request])).await;
    }

    async fn changed(&self) {
        self.front.store("project_replies/changed", json!({})).await;
    }

    /// The bodies Node got for one query.
    fn asked(&self, what: &str) -> Vec<Value> {
        let mut got = self.got.lock().unwrap();
        got.extend(self.front.node_got());
        let asked = got.iter().filter(|(path, _)| path.ends_with(what));
        asked.map(|(_, body)| serde_json::from_str(body).unwrap()).collect()
    }

    /// The messages that wait in a chat.
    fn waiting(&self, chat: &str) -> Vec<Value> {
        let chat = get_process_json(&self.database, chat).unwrap().unwrap();
        let chat: Value = serde_json::from_str(&chat).unwrap();
        chat["pendingMessages"].as_array().cloned().unwrap_or_default()
    }

    async fn until(&self, id: &str, state: &str) -> Value {
        for _ in 0..500 {
            let row = self.row(id);
            if row["terminal"]["delivery"]["state"] == state {
                return row;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("{id} never got {state}: {:#}; Node got {:?}", self.row(id), self.got);
    }
}

fn report(message: &Value) -> Value {
    let content = message["content"].as_str().unwrap();
    assert!(content.starts_with("<coc-thread-result>\nAnother project's message request"));
    serde_json::from_str(content.rsplit_once('\n').unwrap().1).unwrap()
}

#[tokio::test]
async fn a_reply_comes_back_once_and_is_done_with_its_turn() {
    let server = start(|_| {}).await;
    server.chat("asks", "alpha", "completed", &[]);
    server.sent("m1", NOW, json!({}));
    server.enqueue("m1", "answers").await;
    server.changed().await;
    server.chat(
        "answers",
        "beta",
        "completed",
        &[("user", "Frozen?", "m1"), ("assistant", "Yes, until Friday.", "")],
    );
    assert_eq!(server.row("m1").get("terminal"), None);
    server.queue("markCompleted", json!(["m1", null])).await;
    let row = server.until("m1", "queued").await;
    assert_eq!(row["terminal"]["result"]["terminalEventId"], "request:beta:answers:m1:terminal");
    let waiting = server.waiting("asks");
    assert_eq!(waiting.len(), 1);
    let receipt = waiting[0]["id"].as_str().unwrap();
    assert_eq!(row["terminal"]["delivery"]["receiptId"], receipt);
    let own = identity::get_or_create(server.data.path().to_str().unwrap()).unwrap();
    let report = report(&waiting[0]);
    assert_eq!(report["summary"], "Yes, until Friday.");
    assert_eq!(report["outcome"], "completed");
    assert_eq!(
        report["thread"],
        json!({ "serverIdentity": own, "workspaceId": "beta", "processId": "answers", "threadId": "m1" })
    );

    server.enqueue(receipt, "asks").await;
    server.queue("markCompleted", json!([receipt, null])).await;
    server.until("m1", "delivered").await;
    server.changed().await;
    assert_eq!(server.waiting("asks").len(), 1);
}

#[tokio::test]
async fn a_failed_turn_says_only_what_is_safe_and_a_refused_reply_fails() {
    let server = start(|_| {}).await;
    server.chat("asks", "alpha", "cancelled", &[]);
    server.sent("m1", NOW, json!({}));
    server.enqueue("m1", "answers").await;
    server.chat("answers", "beta", "failed", &[("user", "Frozen?", "m1")]);
    server.queue("markFailed", json!(["m1", "secret at /home/me"])).await;
    let row = server.until("m1", "failed").await;
    assert_eq!(row["terminal"]["result"]["outcome"], "failed");
    assert_eq!(row["terminal"]["result"]["reason"], "This request could not be completed.");
    assert_eq!(row["terminal"]["delivery"]["reason"], "Review parent has been stopped");
}

#[tokio::test]
async fn a_usage_limit_is_the_reply_and_another_projects_chat_is_not() {
    let server = start(|_| {}).await;
    server.chat("asks", "alpha", "completed", &[]);
    server.sent("m1", NOW, json!({}));
    let limit = "You've hit your weekly limit · resets 3am (UTC)";
    server.chat(
        "answers",
        "beta",
        "failed",
        &[("user", "Frozen?", "m1"), ("assistant", limit, "")],
    );
    server.changed().await;
    let result = server.until("m1", "queued").await["terminal"]["result"].clone();
    assert_eq!(result["outcome"], "failed");
    let notice = "Provider usage limit reached. Resets at 3am (UTC). Send a follow-up after the reset to retry.";
    assert_eq!(result["summary"], notice);

    // The chat's id is now one of another project's, with an answer of its own.
    let elsewhere =
        json!({ "child": { "workspaceId": "beta", "processId": "foreign", "requestId": "m2" } });
    server.sent("m2", LONG_AGO, elsewhere);
    server.chat(
        "foreign",
        "gamma",
        "completed",
        &[("user", "?", "m2"), ("assistant", "Foreign answer", "")],
    );
    server.changed().await;
    let terminal = server.until("m2", "failed").await["terminal"].clone();
    assert_eq!(terminal["result"]["outcome"], "failed");
    assert!(!terminal.to_string().contains("Foreign"), "{terminal}");
}

#[tokio::test]
async fn a_cancelled_message_gets_a_notice_once_the_chat_is_free() {
    let server = start(|_| {}).await;
    server.chat("asks", "alpha", "running", &[("user", "Ask Beta", "")]);
    server.sent("m1", NOW, json!({}));
    server.enqueue("other", "asks").await;
    server.enqueue("m1", "answers").await;
    server.queue("cancelTask", json!(["m1"])).await;
    server.until("m1", "pending").await;
    server.database.exec("UPDATE processes SET status = 'completed'").unwrap();
    server.queue("markCompleted", json!(["other", null])).await;
    server.until("m1", "delivered").await;
    server.changed().await;
    let turns = get_conversation_turns_json(&server.database, "asks").unwrap();
    let turns: Vec<Value> = serde_json::from_str(&turns).unwrap();
    assert_eq!(turns.len(), 2, "{turns:?}");
    assert_eq!(turns[1]["content"], "Delegated job \"Beta\" in \"beta\" was cancelled.");
    // Nobody answers it.
    assert!(server.waiting("asks").is_empty() && server.asked("query/queue-change").is_empty());
}

#[tokio::test]
async fn a_damaged_ledger_or_a_reply_that_fails_holds_up_no_other() {
    let server = start(|earlier| {
        earlier.documents().put("aaa", "ledger", "{", 0).unwrap();
    })
    .await;
    server.chat("asks", "alpha", "completed", &[]);
    let turns = [
        ("user", "1", "m1"),
        ("assistant", "one", ""),
        ("user", "2", "m2"),
        ("assistant", "two", ""),
    ];
    server.chat("answers", "beta", "completed", &turns);
    let locked = "CREATE TRIGGER locked BEFORE UPDATE OF metadata ON processes WHEN NEW.metadata LIKE '%one%'
        BEGIN SELECT RAISE(ABORT, 'busy'); END";
    server.database.exec(locked).unwrap();
    server.sent("m1", NOW, json!({}));
    server.sent("m2", NOW, json!({}));
    server.changed().await;
    server.until("m2", "queued").await;
    assert_eq!(server.row("m1")["terminal"]["delivery"]["state"], "pending");
    server.database.exec("DROP TRIGGER locked").unwrap();
    server.changed().await;
    server.until("m1", "queued").await;
    let waiting = server.waiting("asks");
    let summaries: Vec<Value> = waiting.iter().map(|m| report(m)["summary"].clone()).collect();
    assert_eq!(summaries, ["two", "one"]);
}

#[tokio::test]
async fn results_go_to_and_come_from_another_server() {
    let server = start(|_| {}).await;
    let own = identity::get_or_create(server.data.path().to_str().unwrap()).unwrap();
    server.chat("asks", "alpha", "completed", &[]);
    // One this server got.
    let reply_to = json!({ "serverIdentity": OTHER, "workspaceId": "theirs", "jobId": "j" });
    server.sent("got", NOW, json!({ "replyTo": reply_to }));
    server.chat("answers", "beta", "completed", &[("user", "?", "got"), ("assistant", "!", "")]);
    // One it sent, whose result Node wrote.
    server.sent(
        "sent",
        NOW,
        json!({
            "child": { "workspaceId": "group", "processId": "there", "serverId": "vm", "requestId": "sent" },
            "remote": {
                "originServerIdentity": own, "serverIdentity": OTHER, "requestId": "sent", "kind": "follow-up",
            },
        }),
    );
    server.changed().await;
    server.until("got", "delivered").await;
    let sent = server.asked("query/project-reply-send");
    let job: Value = serde_json::from_str(sent[0]["job"].as_str().unwrap()).unwrap();
    assert_eq!((&job["replyTo"], &job["terminal"]["result"]["summary"]), (&reply_to, &json!("!")));
    assert_eq!(server.row("sent").get("terminal"), None);

    let result = json!({ "terminalEventId": "e", "outcome": "cancelled", "summary": "Stopped.", "links": [] });
    server.change(
        "jobs.recordResult",
        json!({ "jobId": "sent", "result": result, "delivery": { "state": "pending" } }),
    );
    server.changed().await;
    server.until("sent", "queued").await;
    // Not a notice: the user cancelled it on another server.
    let waiting = server.waiting("asks");
    assert_eq!(waiting.len(), 1);
    let report = report(&waiting[0]);
    assert_eq!(
        (&report["outcome"], &report["thread"]["serverIdentity"]),
        (&json!("cancelled"), &json!(OTHER))
    );
}

#[tokio::test]
async fn a_restart_finds_what_ended_and_what_was_lost() {
    let server = start(|earlier| {
        earlier.chat("asks", "alpha", "completed", &[]);
        earlier.sent("answered", LONG_AGO, json!({}));
        earlier.sent("lost", LONG_AGO, json!({}));
        earlier.sent("new", NOW, json!({}));
        let reply_to = json!({ "serverIdentity": OTHER, "workspaceId": "theirs", "jobId": "j" });
        earlier.sent("theirs", LONG_AGO, json!({ "replyTo": reply_to }));
        // A row of features that are gone.
        earlier.sent("old", LONG_AGO, json!({}));
        let mut rows = earlier.rows();
        rows.last_mut().unwrap().as_object_mut().unwrap().remove("kind");
        let rows = json!(rows).to_string();
        earlier.documents().put("alpha", "ledger", &rows, 0).unwrap();
        let turns = [("user", "?", "answered"), ("assistant", "!", ""), ("user", "next", "")];
        earlier.chat("answers", "beta", "running", &turns);
    })
    .await;
    server.until("answered", "queued").await;
    let lost = server.until("lost", "failed").await;
    assert_eq!(
        lost["terminal"]["result"]["summary"],
        "The follow-up request is unavailable after restart."
    );
    let theirs = server.until("theirs", "delivered").await;
    assert_eq!(
        theirs["terminal"]["result"]["reason"],
        "The message was lost when the server restarted."
    );
    assert_eq!(server.row("new").get("terminal"), None);
    assert_eq!(server.row("old").get("terminal"), None);
    let waiting = server.waiting("asks");
    // What was lost is only recorded.
    let summaries: Vec<_> = waiting.iter().map(|m| report(m)["summary"].clone()).collect();
    assert_eq!(summaries, ["!"]);
}

#[tokio::test]
async fn a_chat_that_goes_on_after_a_restart_answers_with_that_turn() {
    let server = start(|earlier| {
        earlier.chat("asks", "alpha", "completed", &[]);
        earlier.sent("cut", LONG_AGO, json!({}));
        earlier.chat("answers", "beta", "failed", &[("user", "?", "cut"), ("assistant", "ha", "")]);
        let cut = "UPDATE processes SET error = 'Process orphaned by server restart';
            UPDATE conversation_turns SET interrupted = 1 WHERE role = 'assistant'";
        earlier.database.exec(cut).unwrap();
    })
    .await;
    server.changed().await;
    // Its going on is planned a moment after the start.
    let plan = r#"UPDATE processes SET metadata = json_set(metadata, '$.restartResume', json('{"wakeupId":"restart-resume_1","firesAt":"2026-01-01T00:00:10.000Z","attempt":1}'))"#;
    server.database.exec(plan).unwrap();
    server.changed().await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(server.row("cut").get("terminal"), None);
    let on = r#"INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, timeline, turn_source)
            VALUES ('answers', 2, 'user', 'Continue', '2026-01-01T00:00:10.000Z', '[]', '{"source":"wakeup","wakeupId":"restart-resume_1"}'),
                   ('answers', 3, 'assistant', 'the whole answer', '2026-01-01T00:00:11.000Z', '[]', NULL);
        UPDATE processes SET status = 'completed', error = NULL, metadata = json_remove(metadata, '$.restartResume')"#;
    server.database.exec(on).unwrap();
    server.changed().await;
    let row = server.until("cut", "queued").await;
    let result = &row["terminal"]["result"];
    assert_eq!(
        (&result["outcome"], &result["summary"]),
        (&json!("completed"), &json!("the whole answer"))
    );
}

#[tokio::test]
async fn a_message_whose_task_was_cut_off_is_not_answered_yet() {
    let server = start(|earlier| {
        earlier.chat("asks", "alpha", "completed", &[]);
        earlier.chat("answers", "beta", "completed", &[]);
        for id in ["waits", "gone"] {
            earlier.sent(id, NOW, json!({}));
        }
    })
    .await;
    for id in ["waits", "gone"] {
        server.enqueue(id, "answers").await;
    }
    let waiting = json!([{ "id": "waits", "relayRequestId": "waits", "content": "?" }]);
    let cut = format!(
        "UPDATE processes SET metadata = json_set(metadata, '$.__pendingMessages', json('{waiting}'));
         UPDATE queue_tasks SET status = 'failed', started_at = 1, error = 'Task interrupted by server restart'"
    );
    server.database.exec(&cut).unwrap();
    server.changed().await;
    server.until("gone", "queued").await;
    assert_eq!(server.row("waits").get("terminal"), None);
}

#[tokio::test]
async fn this_process_puts_replies_into_chats_that_still_take_them() {
    let server = start(|_| {}).await;
    server.chat("asks", "alpha", "completed", &[]);
    server.chat("quit", "alpha", "cancelled", &[]);
    let turns = [("user", "1", "m1"), ("assistant", "one", "")];
    server.chat("answers", "beta", "completed", &turns);
    server.sent("m1", NOW, json!({}));
    let to = |chat: &str| json!({ "parent": { "workspaceId": "alpha", "processId": chat } });
    for (id, chat) in [("m2", "quit"), ("m3", "gone")] {
        server.sent(id, NOW, to(chat));
        server.enqueue(id, "answers").await;
        server.queue("markFailed", json!([id, "no"])).await;
    }
    server.sent("m4", NOW, json!({}));
    server.enqueue("m4", "answers").await;
    server.queue("cancelTask", json!(["m4"])).await;
    server.changed().await;

    let row = server.until("m1", "queued").await;
    let receipt = row["terminal"]["delivery"]["receiptId"].as_str().unwrap();
    let why = |row: Value| row["terminal"]["delivery"]["reason"].clone();
    assert_eq!(why(server.until("m2", "failed").await), "Review parent has been stopped");
    let gone = "Review parent is unavailable in its originating workspace";
    assert_eq!(why(server.until("m3", "failed").await), gone);

    server.until("m4", "delivered").await;
    server.changed().await;
    // The pass that the delivery makes once at its start may ask for the task
    // too, since this Node stores none; the task's id makes them one.
    let tasks = || {
        let asked = server.asked("query/queue-change");
        assert!(!asked.is_empty() && asked.iter().all(|asked| asked["op"] == "enqueue"));
        let id = |asked: &Value| {
            let args: Value = serde_json::from_str(asked["args"].as_str().unwrap()).unwrap();
            args[0]["id"].as_str().unwrap().to_owned()
        };
        asked.iter().map(id).collect::<std::collections::BTreeSet<_>>()
    };
    let once = std::collections::BTreeSet::from([format!("pending-asks-{receipt}")]);
    assert_eq!(tasks(), once);

    // Somebody takes it out of the chat: it does not come again.
    let gone = "UPDATE processes SET metadata = json_remove(metadata, '$.__pendingMessages')";
    server.database.exec(gone).unwrap();
    server.changed().await;
    assert_eq!(why(server.until("m1", "failed").await), "Follow-up cancelled");
    assert_eq!(tasks(), once);
}

/// Every state that a stop can leave between the steps of a reply's way: this
/// process stores it in the chat, queues its task and notes that; the task
/// starts, turns it into a turn and ends. Node's start removes the tasks that
/// ran, so what is left of one is its turn, or the message that still waits.
#[tokio::test]
async fn a_reply_is_finished_wherever_the_last_run_was_cut_off() {
    for noted in [false, true] {
        for turn in [false, true] {
            let server = start(|earlier| {
                earlier.sent("m1", LONG_AGO, json!({}));
                let turns = [("user", "1", "m1"), ("assistant", "one", "")];
                earlier.chat("answers", "beta", "completed", &turns);
                let result = json!({ "terminalEventId": "e", "outcome": "completed", "summary": "one", "links": [] });
                let change = |op: &str, more: Value| {
                    let mut input = json!({ "jobId": "m1" });
                    input.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
                    earlier.change(op, input);
                };
                change(
                    "jobs.recordResult",
                    json!({ "result": result, "delivery": { "state": "pending" } }),
                );
                let receipt = replies::receipt(&Js::from_value(&earlier.row("m1")));
                if noted {
                    let next = json!({ "state": "queued", "receiptId": receipt });
                    change("jobs.delivery", json!({ "expected": "pending", "next": next }));
                }
                let receipts =
                    Documents::new(earlier.database.clone(), "chat-message-receipts").unwrap();
                receipts.put("alpha", &receipt, &json!({ "chatId": "asks" }).to_string(), now_ms() as i64).unwrap();
                if turn {
                    let turns = [("user", "one", &*receipt), ("assistant", "Error: cut off", "")];
                    earlier.chat("asks", "alpha", "failed", &turns);
                } else {
                    earlier.chat("asks", "alpha", "completed", &[]);
                    let waiting = json!([{ "id": receipt, "content": "one", "relayRequestId": receipt }]);
                    let sql = format!(
                        "UPDATE processes SET metadata = json_set(metadata, '$.__pendingMessages', json('{waiting}')) WHERE id = 'asks'"
                    );
                    earlier.database.exec(&sql).unwrap();
                }
            })
            .await;
            // Nothing else happens on this server that could have it look again.
            if turn {
                server.until("m1", "delivered").await;
                assert_eq!(server.asked("query/queue-change").len(), 0, "it had its turn");
                continue;
            }
            let row = server.until("m1", "queued").await;
            let receipt = row["terminal"]["delivery"]["receiptId"].as_str().unwrap();
            let mut asked = Vec::new();
            for _ in 0..200 {
                asked = server.asked("query/queue-change");
                if !asked.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert!(!asked.is_empty(), "noted {noted}: the message waits for ever");
            let task: Value = serde_json::from_str(asked[0]["args"].as_str().unwrap()).unwrap();
            assert_eq!(task[0]["id"], format!("pending-asks-{receipt}"));
            server.queue("enqueue", task.clone()).await;
            server.queue("markStarted", json!([task[0]["id"]])).await;
            server.queue("markCompleted", json!([task[0]["id"], null])).await;
            server.until("m1", "delivered").await;
        }
    }
}
