//! Capture actual final writes, then exercise the durable sender and the real
//! peer channel. The receiver may connect only after both runs have ended.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_api::v1::PeerEvent;
use coc_native_core::peer_channel::{HandleFuture, Inbound, Options, Peer, PeerChannel};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{
    insert_process_json, insert_turn_json, update_process_json,
};
use coc_server::chat_database::ChatDatabase;
use coc_server::peer_links::PeerLinks;
use coc_server::stores::Stores;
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

async fn end(chats: &ChatDatabase, at: &str, status: &str, reply: &str) {
    let live = chats.live_turns().begin("c1");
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
    thread_runs::drain(&stores).await.unwrap();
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
    // The peer is away: the channel, rather than the process outbox, now keeps both.
    thread_runs::drain(&stores).await.unwrap();
    assert!(outbox(&reopened.get().unwrap()).is_empty());
    let got = Arc::new(Received::default());
    let other = PeerChannel::open(Options::new("there", None), got.clone()).unwrap();
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    let events = received(&got, 2).await;
    assert_eq!(
        events.iter().map(|e| e["result"]["reply"].clone()).collect::<Vec<_>>(),
        vec![json!("One"), json!("Two")]
    );

    // Replaying the same terminal state cannot queue the latest result again.
    reopened
        .get()
        .unwrap()
        .transaction(|| thread_runs::capture(&reopened.get().unwrap(), "c1"))
        .unwrap();
    thread_runs::drain(&stores).await.unwrap();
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
