//! Capture actual final writes, then exercise the durable sender and the real
//! peer channel. The receiver may connect only after both runs have ended.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_api::v1::PeerEvent;
use coc_native_core::peer_channel::{HandleFuture, Inbound, Options, Peer, PeerChannel};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::store::RemoteServerStore;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{
    insert_process_json, insert_turn_json, update_process_json,
};
use coc_server::chat_database::ChatDatabase;
use coc_server::peer_links::PeerLinks;
use coc_server::remote_servers::RemoteServers;
use coc_server::sandboxes::Sandboxes;
use coc_server::services::sandbox_thread_asks::{Parts, ThreadStarts};
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use coc_server::thread_runs;
use common::{Answers, Front};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

const FIRST: &str = "2026-12-25T10:01:00.000Z";
const SECOND: &str = "2026-12-25T10:02:00.000Z";

struct Setup {
    chats: ChatDatabase,
    data: tempfile::TempDir,
}

fn setup() -> Setup {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    register_peer(&database, "far", "there");
    let record = json!({
        "id": "sb1", "status": "ready", "workspaceId": "sandbox-sb1", "repos": [],
        "origin": { "server": "there", "project": "group-p" },
    });
    Documents::new(database.clone(), "sandboxes")
        .unwrap()
        .put("_server", "sb1", &record.to_string(), 0)
        .unwrap();
    let process = json!({
        "id": "c1", "type": "chat", "status": "running", "promptPreview": "Fix",
        "startTime": "2026-12-25T10:00:00.000Z", "metadata": { "workspaceId": "sandbox-sb1" },
    });
    let turns = json!([{ "role": "user", "content": "Fix", "timestamp": "2026-12-25T10:00:00.000Z", "turnIndex": 0 }]);
    insert_process_json(&database, &process.to_string(), &turns.to_string()).unwrap();
    Setup { chats, data }
}

fn register_peer(database: &Database, id: &str, identity: &str) {
    let servers = RemoteServerStore::new(database.clone()).unwrap();
    let server = servers
        .create(
            &Js::from_value(&json!({
                "kind": "url", "label": "Example server", "url": format!("http://127.0.0.1:9/{id}"),
            })),
            id,
            0.0,
        )
        .unwrap();
    servers.remember_known_identity(&server, identity, 0.0).unwrap();
}

async fn end(chats: &ChatDatabase, at: &str, status: &str, reply: &str) {
    end_process(chats, "c1", at, status, reply).await;
}

async fn end_process(chats: &ChatDatabase, process: &str, at: &str, status: &str, reply: &str) {
    let live = chats.live_turns().begin(process);
    let turn = json!({
        "role": "assistant", "content": reply, "timestamp": at,
        "interrupted": status != "completed",
        "interruptionReason": if status == "cancelled" { "Stopped by user" } else { "boom" },
    });
    let updates = json!({ "status": status, "endTime": at, "error": if status == "failed" { "boom" } else { "" } });
    live.finish(
        chats.get().unwrap(),
        Js::from_value(&turn),
        Some((updates.to_string(), vec!["status".into(), "endTime".into(), "error".into()])),
        true,
        None,
    )
    .await
    .unwrap();
    chats.live_turns().end(&live);
}

fn add_thread(
    setup: &Setup,
    process: &str,
    sandbox: &str,
    peer: &str,
    local: bool,
    preparing: bool,
) {
    let database = setup.chats.get().unwrap();
    let workspace = format!("sandbox-{sandbox}");
    let record = json!({
        "id": sandbox, "status": "ready", "workspaceId": workspace, "repos": [], "local": local,
        "origin": { "server": peer, "project": "group-p" },
    });
    Documents::new(database.clone(), "sandboxes")
        .unwrap()
        .put("_server", sandbox, &record.to_string(), 0)
        .unwrap();
    let chat = json!({
        "id": process, "type": "chat", "status": "running", "promptPreview": "Fix",
        "startTime": "2026-12-25T10:00:00.000Z", "metadata": { "workspaceId": workspace },
    });
    let turns = json!([{ "role": "user", "content": "Fix", "timestamp": "2026-12-25T10:00:00.000Z", "turnIndex": 0 }]);
    insert_process_json(&database, &chat.to_string(), &turns.to_string()).unwrap();
    if local {
        let group = setup.data.path().join("repos/group-p");
        std::fs::create_dir_all(&group).unwrap();
        std::fs::write(group.join("group.json"), "{}").unwrap();
        let link = json!({
            "id": process, "projectId": "group-p", "serverId": "local", "sandboxId": sandbox,
            "workspaceId": workspace, "processId": if preparing { "" } else { process },
            "state": if preparing { "preparing" } else { "started" },
            "parentProcessId": "p1", "report": { "state": "watching" },
        });
        Documents::new(database, "remote-project-chats")
            .unwrap()
            .put("group-p", process, &link.to_string(), 0)
            .unwrap();
    }
}

fn stores(chats: &ChatDatabase, links: &PeerLinks) -> Stores {
    let sandboxes = Sandboxes::new(chats.clone());
    let servers = RemoteServers::new(chats.clone(), Default::default());
    let starts = ThreadStarts::new(Parts {
        chats: chats.clone(),
        sandboxes: sandboxes.clone(),
        servers: servers.clone(),
        links: links.clone(),
        queues: TaskQueues::new(chats.clone()),
        transforms: None,
    });
    Stores {
        chats: Some(chats.clone()),
        peer_channel: Some(links.clone()),
        sandboxes: Some(sandboxes),
        thread_starts: Some(starts),
        remote_servers: Some(servers),
        ..Stores::default()
    }
}

async fn connected(peer: &PeerChannel) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !peer.status().iter().any(|link| link.connected) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the test peer should connect");
}

fn outbox(database: &Database) -> Vec<Value> {
    Documents::new(database.clone(), "thread-run-outbox")
        .unwrap()
        .list("")
        .unwrap()
        .into_iter()
        .map(|(_, entry)| serde_json::from_str(&entry).unwrap())
        .collect()
}

fn next_run(database: &Database) {
    update_process_json(database, "c1", r#"{"status":"running"}"#, &["status".into()]).unwrap();
    insert_turn_json(database, "c1", &json!({
        "role": "user", "content": "Again", "timestamp": "2026-12-25T10:01:01.000Z", "turnIndex": 2,
    }).to_string()).unwrap();
}

#[derive(Default)]
struct Received(Mutex<Vec<PeerEvent>>);

impl Inbound for Received {
    fn handle(&self, _: &str, event: PeerEvent) -> HandleFuture {
        self.0.lock().unwrap().push(event);
        Box::pin(async { Ok(None) })
    }
}

async fn received(got: &Received, count: usize) -> Vec<Value> {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let events = got.0.lock().unwrap().clone();
            if events.len() >= count {
                return events
                    .iter()
                    .map(|event| {
                        assert_eq!(event.r#type, "thread.run");
                        serde_json::from_str(&event.payload_json).unwrap()
                    })
                    .collect();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the run should arrive within seconds")
}

#[tokio::test]
async fn a_running_sender_notices_the_final_write_without_another_change_or_listing() {
    let setup = setup();
    // Hosts can reply over the project's incoming stream without having a
    // reciprocal saved registration for that project server.
    RemoteServerStore::new(setup.chats.get().unwrap()).unwrap().remove("far").unwrap();
    let links = PeerLinks::default();
    links.open_at("here", None, Some(Duration::from_millis(50))).unwrap();
    let front = Front::with_peer_links(links.clone(), Answers::new()).await;
    let got = Arc::new(Received::default());
    let other = PeerChannel::open(Options::new("there", None), got.clone()).unwrap();
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    let stores =
        Stores { chats: Some(setup.chats.clone()), peer_channel: Some(links), ..Stores::default() };
    let stop = CancellationToken::new();
    let sender = tokio::spawn(thread_runs::start(stores, stop.clone()));
    end(&setup.chats, FIRST, "completed", "The final reply").await;
    let events = received(&got, 1).await;
    assert_eq!(events[0]["result"]["reply"], "The final reply");
    assert_eq!(events[0]["sandbox"]["chats"][0]["endTime"], FIRST);
    stop.cancel();
    sender.await.unwrap();
    other.close();
}

#[tokio::test]
async fn a_restart_after_peer_handoff_replays_the_same_event_once() {
    let setup = setup();
    let links = PeerLinks::default();
    links.open_at("here", None, Some(Duration::from_millis(50))).unwrap();
    let front = Front::with_peer_links(links.clone(), Answers::new()).await;
    let got = Arc::new(Received::default());
    let other = PeerChannel::open(Options::new("there", None), got.clone()).unwrap();
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    let stores = Stores {
        chats: Some(setup.chats.clone()),
        peer_channel: Some(links.clone()),
        ..Stores::default()
    };
    end(&setup.chats, FIRST, "completed", "The run's final answer").await;
    let saved = Documents::new(setup.chats.get().unwrap(), "thread-run-outbox").unwrap();
    let committed = saved.list("").unwrap();
    let stop = CancellationToken::new();
    let sender = tokio::spawn(thread_runs::start(stores.clone(), stop.clone()));
    let events = received(&got, 1).await;
    assert_eq!(events[0]["result"]["reply"], "The run's final answer");
    assert_eq!(events[0]["sandbox"]["chats"][0]["endTime"], FIRST);
    stop.cancel();
    sender.await.unwrap();
    // A crash after peer handoff but before deleting the source outbox entry
    // replays exactly the same event ID. The receiver must still run it once.
    saved.put("", &committed[0].0, &committed[0].1, 0).unwrap();
    thread_runs::Sender::new(stores.clone()).drain().await.unwrap();
    links.send("there", "fence", "{}", None, None).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if got.0.lock().unwrap().iter().any(|event| event.r#type == "fence") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        got.0.lock().unwrap().iter().filter(|event| event.r#type == "thread.run").count(),
        1
    );
    other.close();
}

#[tokio::test]
async fn two_quick_runs_survive_restart_then_reach_a_peer_that_was_away_in_order() {
    let setup = setup();
    end(&setup.chats, FIRST, "completed", "One").await;
    next_run(&setup.chats.get().unwrap());
    end(&setup.chats, SECOND, "completed", "Two").await;
    assert_eq!(outbox(&setup.chats.get().unwrap()).len(), 2);

    // Reopen the process database before the sender has reported either run.
    let reopened = ChatDatabase::default();
    reopened.open(setup.data.path().to_str().unwrap()).unwrap();
    let links = PeerLinks::default();
    links.open("here", setup.data.path().to_str().unwrap()).unwrap();
    let front = Front::with_peer_links(links.clone(), Answers::new()).await;
    let stores =
        Stores { chats: Some(reopened.clone()), peer_channel: Some(links), ..Stores::default() };
    // The peer is away: both entries stay in order in the source outbox.
    let mut resumed_sender = thread_runs::Sender::new(stores.clone());
    resumed_sender.drain().await.unwrap();
    assert_eq!(outbox(&reopened.get().unwrap()).len(), 2);
    let stop = CancellationToken::new();
    let sender = tokio::spawn(thread_runs::start(stores.clone(), stop.clone()));
    let got = Arc::new(Received::default());
    let other = PeerChannel::open(Options::new("there", None), got.clone()).unwrap();
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    let events = received(&got, 2).await;
    assert_eq!(
        events.iter().map(|e| e["result"]["reply"].clone()).collect::<Vec<_>>(),
        vec![json!("One"), json!("Two")]
    );
    stop.cancel();
    sender.await.unwrap();

    // Replaying the same terminal state cannot queue the latest result again.
    reopened
        .get()
        .unwrap()
        .transaction(|| thread_runs::capture(&reopened.get().unwrap(), "c1"))
        .unwrap();
    resumed_sender.drain().await.unwrap();
    assert!(outbox(&reopened.get().unwrap()).is_empty());
    other.close();
}

#[tokio::test]
async fn stopped_and_failed_runs_are_captured_using_the_ended_run_reply_rules() {
    for (status, reply) in
        [("cancelled", "Partial work"), ("failed", "Partial work"), ("cancelled", "")]
    {
        let setup = setup();
        end(&setup.chats, FIRST, status, reply).await;
        let entries = outbox(&setup.chats.get().unwrap());
        assert_eq!(entries.len(), 1);
        // An interrupted partial is not a final answer (PR #3062's rule).
        assert_eq!(entries[0]["payload"]["result"]["reply"], "");
        assert_eq!(entries[0]["payload"]["sandbox"]["chats"][0]["status"], status);
        if status == "failed" {
            assert_eq!(entries[0]["payload"]["result"]["error"], "boom");
        }
    }
}

#[tokio::test]
async fn a_run_that_failed_before_a_reply_still_sends_its_error() {
    let setup = setup();
    let database = setup.chats.get().unwrap();
    database
        .transaction(|| {
            update_process_json(
                &database,
                "c1",
                &json!({
                    "status": "failed", "endTime": FIRST, "error": "No such model",
                })
                .to_string(),
                &["status".into(), "endTime".into(), "error".into()],
            )?;
            thread_runs::capture(&database, "c1")
        })
        .unwrap();
    let entries = outbox(&database);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["payload"]["result"], json!({ "reply": "", "error": "No such model" }));
}

#[tokio::test]
async fn an_uncommitted_end_never_leaves_a_result_in_the_outbox() {
    let setup = setup();
    end(&setup.chats, FIRST, "completed", "One").await;
    let database = setup.chats.get().unwrap();
    let before = outbox(&database);
    next_run(&database);
    let failed: Result<(), Error> = database.transaction(|| {
        update_process_json(
            &database,
            "c1",
            &json!({ "status": "failed", "endTime": SECOND, "error": "boom" }).to_string(),
            &["status".into(), "endTime".into(), "error".into()],
        )?;
        thread_runs::capture(&database, "c1")?;
        Err(Error::InvalidArgument("simulated crash before commit".into()))
    });
    assert!(failed.is_err());
    assert_eq!(outbox(&database), before);
}

#[tokio::test]
async fn capture_failure_rolls_back_only_the_capture_and_saves_the_reply_and_status() {
    let setup = setup();
    let database = setup.chats.get().unwrap();
    // Fail after the outbox entry and sequence were written, at the last write.
    database
        .exec(
            "CREATE TRIGGER fail_capture BEFORE INSERT ON documents
        WHEN NEW.collection = 'thread-run-heads' AND NEW.workspace_id = 'chats'
        BEGIN SELECT RAISE(FAIL, 'capture failed after writing the entry'); END",
        )
        .unwrap();
    end(&setup.chats, FIRST, "completed", "The reply must survive").await;
    let json =
        coc_native_core::store::process_ops::get_process_json(&database, "c1").unwrap().unwrap();
    let chat: Value = serde_json::from_str(&json).unwrap();
    assert_eq!(chat["status"], "completed");
    assert_eq!(chat["endTime"], FIRST);
    assert_eq!(chat["conversationTurns"][1]["content"], "The reply must survive");
    assert!(outbox(&database).is_empty());
    let heads = Documents::new(database.clone(), "thread-run-heads").unwrap();
    assert_eq!(heads.get("sequence", "next").unwrap(), None);
    assert_eq!(heads.get("chats", "c1").unwrap(), None);
    assert!(
        tokio::time::timeout(
            Duration::from_millis(20),
            setup.chats.live_turns().thread_runs().notified()
        )
        .await
        .is_err(),
        "a failed capture sends no wake"
    );

    // A later capture can start at the same sequence; no partial entry survived.
    database.exec("DROP TRIGGER fail_capture").unwrap();
    assert!(thread_runs::capture(&database, "c1").unwrap());
    assert_eq!(outbox(&database).len(), 1);
    assert_eq!(heads.get("sequence", "next").unwrap().as_deref(), Some("1"));
}

#[tokio::test]
async fn a_committed_capture_wakes_the_sender_with_the_reply_already_readable() {
    let setup = setup();
    let wake = setup.chats.live_turns().thread_runs();
    end(&setup.chats, FIRST, "completed", "Committed reply").await;
    tokio::time::timeout(Duration::from_millis(100), wake.notified())
        .await
        .expect("the commit should signal the sender");
    let reopened = ChatDatabase::default();
    reopened.open(setup.data.path().to_str().unwrap()).unwrap();
    let entries = outbox(&reopened.get().unwrap());
    assert_eq!(entries[0]["payload"]["result"]["reply"], "Committed reply");
    assert!(
        tokio::time::timeout(Duration::from_millis(20), wake.notified()).await.is_err(),
        "one commit, one wake"
    );
}

#[tokio::test]
async fn blocked_receivers_do_not_block_other_peers_or_local_threads_and_resume_in_order() {
    let setup = setup();
    let database = setup.chats.get().unwrap();
    register_peer(&database, "near", "elsewhere");
    add_thread(&setup, "blocked", "sb-blocked", "here", true, true);
    add_thread(&setup, "remote", "sb-remote", "elsewhere", false, false);
    add_thread(&setup, "local", "sb-local", "here", true, false);
    let links = PeerLinks::default();
    links.open_at("here", None, Some(Duration::from_millis(50))).unwrap();
    let front = Front::with_peer_links(links.clone(), Answers::new()).await;
    let up = Arc::new(Received::default());
    let other = PeerChannel::open(Options::new("elsewhere", None), up.clone()).unwrap();
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    connected(&other).await;

    end(&setup.chats, FIRST, "completed", "One").await;
    next_run(&database);
    end(&setup.chats, SECOND, "completed", "Two").await;
    end_process(&setup.chats, "blocked", FIRST, "completed", "Still starting here").await;
    end_process(&setup.chats, "remote", FIRST, "completed", "Other peer").await;
    end_process(&setup.chats, "local", FIRST, "completed", "Local result").await;
    let stores = stores(&setup.chats, &links);
    let mut sender = thread_runs::Sender::new(stores);
    sender.drain().await.unwrap();
    let remaining = outbox(&database);
    assert_eq!(remaining.len(), 3, "two offline entries and the local thread still starting");
    assert_eq!(received(&up, 1).await[0]["result"]["reply"], "Other peer");
    let threads = Documents::new(database.clone(), "remote-project-chats").unwrap();
    let local: Value =
        serde_json::from_str(&threads.get("group-p", "local").unwrap().unwrap()).unwrap();
    assert_eq!(local["reportPendingRuns"][0]["report"]["summary"], "Local result");
    sender.drain().await.unwrap();
    assert_eq!(outbox(&database), remaining, "a retry preserves per-receiver order");

    let resumed = Arc::new(Received::default());
    let returning = PeerChannel::open(Options::new("there", None), resumed.clone()).unwrap();
    returning.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    connected(&returning).await;
    sender.drain().await.unwrap();
    let reports = received(&resumed, 2).await;
    assert_eq!(
        reports.iter().map(|report| report["result"]["reply"].clone()).collect::<Vec<_>>(),
        vec![json!("One"), json!("Two")]
    );
    assert_eq!(outbox(&database).len(), 1, "only the still-starting local thread waits");
    other.close();
    returning.close();
}

#[tokio::test]
async fn removed_servers_and_expired_entries_are_discarded() {
    let setup = setup();
    let database = setup.chats.get().unwrap();
    end(&setup.chats, FIRST, "completed", "Removed server").await;
    // An unrelated registration with no known identity must not keep an entry
    // for a definitively removed receiver alive.
    RemoteServerStore::new(database.clone())
        .unwrap()
        .create(
            &Js::from_value(&json!({
                "kind": "url", "label": "Unknown server", "url": "http://127.0.0.1:9/unknown",
            })),
            "unknown",
            0.0,
        )
        .unwrap();
    RemoteServerStore::new(database.clone()).unwrap().remove("far").unwrap();
    let mut sender =
        thread_runs::Sender::new(Stores { chats: Some(setup.chats.clone()), ..Stores::default() });
    sender.drain().await.unwrap();
    assert!(outbox(&database).is_empty());
    register_peer(&database, "far", "there");
    next_run(&database);
    end(&setup.chats, SECOND, "completed", "Expired result").await;
    let entries = Documents::new(database.clone(), "thread-run-outbox").unwrap();
    let (key, entry) = entries.list("").unwrap().pop().unwrap();
    let mut entry: Value = serde_json::from_str(&entry).unwrap();
    entry["queuedAt"] = json!(coc_native_core::dreams::now_millis() - 24 * 60 * 60 * 1000);
    entries.put("", &key, &entry.to_string(), 0).unwrap();
    sender.drain().await.unwrap();
    assert!(outbox(&database).is_empty());
}

#[tokio::test]
async fn deleted_local_threads_and_projects_do_not_keep_entries_waiting() {
    for delete_project in [false, true] {
        let setup = setup();
        add_thread(&setup, "local", "sb-local", "here", true, false);
        end_process(&setup.chats, "local", FIRST, "completed", "Local result").await;
        let database = setup.chats.get().unwrap();
        if delete_project {
            std::fs::remove_file(setup.data.path().join("repos/group-p/group.json")).unwrap();
        } else {
            Documents::new(database.clone(), "remote-project-chats")
                .unwrap()
                .delete("group-p", "local")
                .unwrap();
        }
        thread_runs::Sender::new(Stores { chats: Some(setup.chats.clone()), ..Stores::default() })
            .drain()
            .await
            .unwrap();
        assert!(outbox(&database).is_empty());
    }
}
