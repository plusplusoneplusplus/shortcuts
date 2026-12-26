//! The channel against a fake peer server speaking PeerService over HTTP.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use coc_api::v1::{
    peer_service_stream_response::Item, PeerEvent, PeerEventResult, PeerServiceAckRequest,
    PeerServiceDeliverRequest, PeerServiceDeliverResponse, PeerServiceStreamRequest,
    PeerServiceStreamResponse,
};
use coc_api::Message;
use http_body_util::{BodyExt, Full};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use parking_lot::Mutex;

use super::*;

#[derive(Default)]
struct FakeState {
    /// Events the fake keeps for its caller, by seq.
    outbox: Vec<PeerEvent>,
    stream_requests: Vec<PeerServiceStreamRequest>,
    acks: Vec<i64>,
    delivered: Vec<String>,
    /// Ids whose next Deliver fails once.
    fail_once: Vec<String>,
    /// Answer every call with 404 (an older CoC).
    missing: bool,
}

type State = Arc<Mutex<FakeState>>;

fn frame(flags: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![flags];
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(body);
    out
}

async fn serve(
    state: State,
    req: Request<hyper::body::Incoming>,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let path = req.uri().path().to_owned();
    let body = req.into_body().collect().await.unwrap().to_bytes();
    if state.lock().missing {
        return Ok(Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Full::new(Bytes::from_static(b"Not found")))
            .unwrap());
    }
    let reply = |bytes: Vec<u8>| Ok(Response::new(Full::new(Bytes::from(bytes))));
    match path.as_str() {
        "/rpc/coc.v1.PeerService/Deliver" => {
            let req = PeerServiceDeliverRequest::decode(body).unwrap();
            let mut s = state.lock();
            let mut results = Vec::new();
            let mut stopped = false;
            for e in req.events {
                // Like a real receiver: after a failure, later events wait (order).
                if stopped {
                    results.push(PeerEventResult {
                        id: e.id,
                        accepted: false,
                        result_json: String::new(),
                        error: String::new(),
                    });
                    continue;
                }
                if let Some(i) = s.fail_once.iter().position(|id| *id == e.id) {
                    s.fail_once.remove(i);
                    stopped = true;
                    results.push(PeerEventResult {
                        id: e.id,
                        accepted: false,
                        result_json: String::new(),
                        error: "busy".into(),
                    });
                    continue;
                }
                let result_json =
                    if e.r#type == "echo" { e.payload_json.clone() } else { String::new() };
                s.delivered.push(e.id.clone());
                results.push(PeerEventResult {
                    id: e.id,
                    accepted: true,
                    result_json,
                    error: String::new(),
                });
            }
            reply(PeerServiceDeliverResponse { results }.encode_to_vec())
        }
        "/rpc/coc.v1.PeerService/Ack" => {
            let req = PeerServiceAckRequest::decode(body).unwrap();
            state.lock().acks.push(req.up_to_seq);
            reply(Vec::new())
        }
        "/rpc/coc.v1.PeerService/Stream" => {
            let req = PeerServiceStreamRequest::decode(body.slice(5..)).unwrap();
            let mut s = state.lock();
            let mut out = frame(
                0,
                &PeerServiceStreamResponse { item: Some(Item::Heartbeat(true)) }.encode_to_vec(),
            );
            for e in s.outbox.iter().filter(|e| e.seq > req.after_seq) {
                out.extend(frame(
                    0,
                    &PeerServiceStreamResponse { item: Some(Item::Event(e.clone())) }
                        .encode_to_vec(),
                ));
            }
            s.stream_requests.push(req);
            // The stream ends at once, like a dropped connection.
            out.extend(frame(0x02, b"{}"));
            reply(out)
        }
        _ => Ok(Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Full::new(Bytes::new()))
            .unwrap()),
    }
}

/// Start the fake on its own runtime thread; returns its base URL.
fn start_fake(state: State) -> String {
    let (tx, rx) = std::sync::mpsc::channel::<SocketAddr>();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            tx.send(listener.local_addr().unwrap()).unwrap();
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let state = state.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |req| serve(state.clone(), req));
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
    });
    format!("http://{}", rx.recv().unwrap())
}

#[derive(Default)]
struct Recorder {
    handled: Mutex<Vec<(String, String)>>,
    fail_first: Mutex<bool>,
    answer: Option<String>,
}

impl Inbound for Recorder {
    fn handle(&self, sender: &str, event: PeerEvent) -> HandleFuture {
        let fail = std::mem::take(&mut *self.fail_first.lock());
        let answer = self.answer.clone();
        if !fail {
            self.handled.lock().push((sender.to_owned(), event.id));
        }
        Box::pin(async move {
            if fail {
                Err("not now".into())
            } else {
                // Long enough for a second copy of the event to arrive meanwhile.
                tokio::time::sleep(Duration::from_millis(5)).await;
                Ok(answer)
            }
        })
    }
}

fn options(path: Option<PathBuf>) -> Options {
    let mut o = Options::new("local", path);
    o.retry_min = Duration::from_millis(20);
    o.retry_max = Duration::from_millis(100);
    o.unsupported_retry = Duration::from_millis(200);
    o
}

fn event(id: &str, seq: i64) -> PeerEvent {
    PeerEvent {
        id: id.into(),
        r#type: "t".into(),
        payload_json: "{}".into(),
        from: "remote".into(),
        created_at: "x".into(),
        seq,
        epoch: "f1".into(),
    }
}

fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..3000 {
        if done() {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("timed out waiting for {what}");
}

#[test]
fn streamed_events_are_handled_once_in_order_across_drops_and_restarts() {
    let state: State = Arc::default();
    state.lock().outbox = vec![event("a", 1), event("b", 2), event("a", 3)];
    let url = start_fake(state.clone());
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("peer.db");
    let recorder = Arc::new(Recorder::default());
    *recorder.fail_first.lock() = true;
    {
        let channel = PeerChannel::open(options(Some(path.clone())), recorder.clone()).unwrap();
        channel.set_peers(vec![Peer { identity: "remote".into(), url: url.clone() }]);
        wait_for("all events acked", || state.lock().acks.last() == Some(&3));
        // The first try failed and the stream reconnected; a repeated id ran once.
        let handled: Vec<_> =
            recorder.handled.lock().iter().map(|(s, id)| format!("{s}:{id}")).collect();
        assert_eq!(handled, ["remote:a", "remote:b"]);
        assert!(channel.status()[0].connected || state.lock().stream_requests.len() > 1);
        channel.close();
    }
    // After a restart the stream resumes after the last handled event.
    let channel = PeerChannel::open(options(Some(path)), recorder.clone()).unwrap();
    let before = state.lock().stream_requests.len();
    channel.set_peers(vec![Peer { identity: "remote".into(), url }]);
    wait_for("a new stream", || state.lock().stream_requests.len() > before);
    let last = state.lock().stream_requests.last().cloned().unwrap();
    assert_eq!(last.peer, "local");
    assert_eq!(last.after_seq, 3);
    assert_eq!(recorder.handled.lock().len(), 2);
}

#[test]
fn a_call_that_is_taken_but_never_answered_is_made_again() {
    let tunnel = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", tunnel.local_addr().unwrap());
    let mut options = options(None);
    options.stream_idle = Duration::from_millis(100);
    let channel = PeerChannel::open(options, Arc::new(Recorder::default())).unwrap();
    channel.set_peers(vec![Peer { identity: "remote".into(), url }]);
    // Held open, so only the time limit ends the first call.
    let _calls = [tunnel.accept().unwrap(), tunnel.accept().unwrap()];
    wait_for("the reason", || channel.status()[0].last_error.is_some());
}

#[test]
fn queued_events_reach_a_dialed_peer_in_order_despite_a_failure() {
    let state: State = Arc::default();
    let url = start_fake(state.clone());
    let channel = PeerChannel::open(options(None), Arc::new(Recorder::default())).unwrap();
    let ids: Vec<_> = (0..3)
        .map(|i| channel.send("remote", "t", &format!("{{\"n\":{i}}}"), None, None).unwrap())
        .collect();
    state.lock().fail_once.push(ids[1].clone());
    channel.set_peers(vec![Peer { identity: "remote".into(), url }]);
    wait_for("all delivered", || state.lock().delivered.len() == 3);
    assert_eq!(state.lock().delivered, ids);
    wait_for("outbox empty", || channel.shared.store.pending("remote", 0, 10).unwrap().is_empty());
    // This server delivers to that peer itself, so a stream from it carries nothing.
    channel.send("remote", "t", "{}", None, None).unwrap();
    assert!(!channel.stream_carries_events("remote"));
    assert!(channel.pending("remote", 0, channel.epoch(), 10).unwrap().is_empty());
}

#[test]
fn events_for_a_peer_that_dials_in_wait_in_the_outbox() {
    let channel = PeerChannel::open(options(None), Arc::new(Recorder::default())).unwrap();
    let first = channel.send("dialer", "t", "{}", None, None).unwrap();
    channel.send("dialer", "t", "{}", None, None).unwrap();
    let epoch = channel.epoch().to_owned();
    let pending = channel.pending("dialer", 0, &epoch, 10).unwrap();
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[0].id, first);
    assert_eq!(pending[0].from, "local");
    assert_eq!(pending[0].epoch, epoch);
    // Resuming in this epoch skips what the dialer counted; another epoch
    // (this database was reopened since) starts from the oldest kept event.
    assert_eq!(channel.pending("dialer", pending[0].seq, &epoch, 10).unwrap().len(), 1);
    assert_eq!(channel.pending("dialer", pending[1].seq, "older", 10).unwrap().len(), 2);
    channel.ack("dialer", pending[0].seq).unwrap();
    assert_eq!(channel.pending("dialer", 0, &epoch, 10).unwrap().len(), 1);
}

#[test]
fn receive_runs_each_event_once_whichever_path_brings_it() {
    let recorder = Arc::new(Recorder::default());
    let channel = PeerChannel::open(options(None), recorder.clone()).unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let channel = Arc::new(channel);
    // The same event on Deliver and on a stream at once runs once.
    let both: Vec<_> = (0..2)
        .map(|_| {
            let channel = channel.clone();
            runtime.spawn(async move { channel.receive("remote", event("a", 1)).await })
        })
        .collect();
    for task in both {
        runtime.block_on(task).unwrap().unwrap();
    }
    // A lower number from the same database ran already; a new database's runs.
    runtime.block_on(channel.receive("remote", event("b", 2))).unwrap();
    runtime.block_on(channel.receive("remote", event("c", 1))).unwrap();
    let mut fresh = event("d", 1);
    fresh.epoch = "f2".into();
    runtime.block_on(channel.receive("remote", fresh)).unwrap();
    let handled: Vec<_> = recorder.handled.lock().iter().map(|(_, id)| id.clone()).collect();
    assert_eq!(handled, ["a", "b", "d"]);
}

#[test]
fn read_requests_leave_no_seen_row_but_queued_reads_keep_their_record_and_cursor() {
    let recorder =
        Arc::new(Recorder { answer: Some("x".repeat(512 * 1024)), ..Default::default() });
    let channel = PeerChannel::open(options(None), recorder.clone()).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let mut read = event("read", 0);
    read.r#type = "rpc.call".into();
    read.payload_json = serde_json::json!({
        "path": "/coc.v1.ChatService/ListChats", "body": "", "header": {}
    })
    .to_string();
    for _ in 0..2 {
        assert_eq!(
            runtime.block_on(channel.receive("remote", read.clone())).unwrap(),
            recorder.answer
        );
    }
    assert_eq!(recorder.handled.lock().len(), 2);
    assert_eq!(channel.shared.store.admit("remote", "", 0, "read").unwrap(), Received::Run);

    read.id = "queued-read".into();
    read.seq = 1;
    for _ in 0..2 {
        runtime.block_on(channel.receive("remote", read.clone())).unwrap();
    }
    assert_eq!(recorder.handled.lock().len(), 3);
    assert_eq!(channel.shared.store.inbox("remote").unwrap(), ("f1".into(), 1));
    read.epoch = "after-restart".into();
    runtime.block_on(channel.receive("remote", read)).unwrap();
    assert_eq!(recorder.handled.lock().len(), 3);
    assert_eq!(channel.shared.store.inbox("remote").unwrap(), ("after-restart".into(), 1));
}

#[test]
fn a_lost_changing_call_answer_is_replayed_without_running_it_again_even_after_restart() {
    struct ChangingCall(Mutex<u32>);
    impl Inbound for ChangingCall {
        fn handle(&self, _: &str, _: PeerEvent) -> HandleFuture {
            let mut runs = self.0.lock();
            *runs += 1;
            let answer = serde_json::json!({
                "status": 200, "header": {}, "trailer": {}, "body": runs.to_string()
            })
            .to_string();
            Box::pin(async move { Ok(Some(answer)) })
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("peer-channel.db");
    let handler = Arc::new(ChangingCall(Mutex::new(0)));
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let mut call = event("changing-call", 0);
    call.r#type = "rpc.call".into();
    call.payload_json = serde_json::json!({
        "path": "/coc.v1.ChatService/SendMessage", "header": {}, "body": ""
    })
    .to_string();
    let first = {
        let channel = PeerChannel::open(options(Some(path.clone())), handler.clone()).unwrap();
        // The receiver commits, but the transport loses this answer.
        runtime.block_on(channel.receive("remote", call.clone())).unwrap()
    };
    let channel = PeerChannel::open(options(Some(path)), handler.clone()).unwrap();
    let resent = runtime.block_on(channel.receive("remote", call)).unwrap();
    assert_eq!(resent, first);
    assert_eq!(*handler.0.lock(), 1);
}

#[test]
fn request_returns_the_handlers_answer() {
    let state: State = Arc::default();
    let url = start_fake(state.clone());
    let channel = PeerChannel::open(options(None), Arc::new(Recorder::default())).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let unknown = runtime.block_on(channel.request("nobody", "echo", "{}", Duration::from_secs(5)));
    assert!(unknown.unwrap_err().contains("cannot be reached"));
    channel.set_peers(vec![Peer { identity: "remote".into(), url }]);
    let answer =
        runtime.block_on(channel.request("remote", "echo", "{\"x\":1}", Duration::from_secs(5)));
    assert_eq!(answer.unwrap().as_deref(), Some("{\"x\":1}"));
    assert_eq!(
        runtime.block_on(channel.request("remote", "t", "{}", Duration::from_secs(5))).unwrap(),
        None
    );
}

#[test]
fn a_new_peer_list_counts_as_soon_as_it_is_set() {
    // Every round, since the channel's own thread could win the race by chance.
    for round in 0..50 {
        let channel = PeerChannel::open(options(None), Arc::new(Recorder::default())).unwrap();
        let peer = |url: &str| vec![Peer { identity: "remote".into(), url: url.into() }];
        channel.set_peers(peer("http://127.0.0.1:9"));
        assert!(channel.dials("remote"), "round {round}");
        channel.set_peers(peer("http://127.0.0.1:10"));
        assert_eq!(channel.status()[0].url, "http://127.0.0.1:10");
        channel.set_peers(Vec::new());
        assert!(!channel.dials("remote"), "round {round}");
    }
}

#[test]
fn a_peer_without_the_channel_is_marked_unsupported() {
    let state: State = Arc::default();
    state.lock().missing = true;
    let url = start_fake(state.clone());
    let channel = PeerChannel::open(options(None), Arc::new(Recorder::default())).unwrap();
    channel.send("remote", "t", "{}", None, None).unwrap();
    channel.set_peers(vec![Peer { identity: "remote".into(), url }]);
    wait_for("unsupported", || channel.status().first().is_some_and(|s| !s.supported));
    // The event waits; it is never counted as a failed attempt.
    assert_eq!(channel.shared.store.pending("remote", 0, 10).unwrap()[0].attempts, 0);
    // Once the peer is upgraded, the link picks up again.
    state.lock().missing = false;
    wait_for("delivered after upgrade", || state.lock().delivered.len() == 1);
}

#[test]
fn events_from_an_older_coc_without_epochs_still_run_once() {
    // A sender on the previous release sends no epoch: its events are told
    // apart by id alone, as before.
    let state: State = Arc::default();
    let mut old = vec![event("a", 1), event("b", 2), event("a", 3)];
    for e in &mut old {
        e.epoch.clear();
    }
    state.lock().outbox = old;
    let url = start_fake(state.clone());
    let recorder = Arc::new(Recorder::default());
    let channel = PeerChannel::open(options(None), recorder.clone()).unwrap();
    channel.set_peers(vec![Peer { identity: "remote".into(), url }]);
    wait_for("all events acked", || state.lock().acks.last() == Some(&3));
    let handled: Vec<_> = recorder.handled.lock().iter().map(|(_, id)| id.clone()).collect();
    assert_eq!(handled, ["a", "b"]);
    // It asks to take requests, which an older server ignores.
    assert!(state.lock().stream_requests[0].accepts_requests);
}
