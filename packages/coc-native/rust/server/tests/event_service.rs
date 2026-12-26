//! `EventService.Watch` through a front that owns it, over HTTP and over the
//! dashboard's WebSocket, with a Node server that streams its change signals
//! and the `messages` subscriptions, which this front leaves to it.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use bytes::{Buf, Bytes, BytesMut};
use coc_base::service_owner::ServiceOwners;
use coc_server::chat_database::ChatDatabase;
use coc_server::proxy::{self, Readiness};
use coc_server::rpc::Upstream;
use coc_server::services::{self, Registry};
use coc_server::stores::Stores;
use coc_server::streams::{envelope, put_envelope};
use coc_server::task_queues::TaskQueues;
use futures_util::{SinkExt, StreamExt};
use http_body_util::channel::{Channel, Sender};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::HeaderValue;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

const WATCH: &str = "/rpc/coc.v1.EventService/Watch";

/// The streams the Node server has open, with each request's path and body.
type Open = Arc<Mutex<Vec<(String, Bytes, Sender<Bytes, Infallible>)>>>;

struct Node {
    addr: SocketAddr,
    open: Open,
}

impl Node {
    async fn start() -> Node {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let open = Open::default();
        let streams = Arc::clone(&open);
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let streams = Arc::clone(&streams);
                let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let streams = Arc::clone(&streams);
                    async move {
                        let path = req.uri().to_string();
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        let (send, answer) = Channel::new(16);
                        streams.lock().unwrap().push((path, body, send));
                        Ok::<_, Infallible>(Response::new(answer))
                    }
                });
                tokio::spawn(
                    hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service),
                );
            }
        });
        Node { addr, open }
    }

    /// The request and the answer of the next stream at `path`.
    async fn stream(&self, path: &str) -> (Bytes, Sender<Bytes, Infallible>) {
        for _ in 0..500 {
            if let Some(found) = self.take(path) {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("nothing opened {path}");
    }

    fn take(&self, path: &str) -> Option<(Bytes, Sender<Bytes, Infallible>)> {
        let mut open = self.open.lock().unwrap();
        let at = open.iter().position(|(opened, ..)| opened == path)?;
        let (_, body, send) = open.remove(at);
        Some((body, send))
    }

    async fn changes(&self) -> Sender<Bytes, Infallible> {
        self.stream("/__coc_internal/v1/stream/changes").await.1
    }
}

async fn signal(changes: &mut Sender<Bytes, Infallible>, signals: Value) {
    changes.send_data(format!("{signals}\n").into()).await.unwrap();
}

async fn front(node: &Node) -> SocketAddr {
    let vars = [("COC_SERVICE_OWNER_EVENT_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, vars).unwrap();
    let secret = HeaderValue::from_static("s");
    let node = Upstream { addr: node.addr, secret: secret.clone() };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, ready) = watch::channel(Readiness::Ready(node.addr));
    // Keep the sender alive with the proxy.
    std::mem::forget(tx);
    // A chat database that is not open yet.
    let chats = ChatDatabase::default();
    let queue = Some(TaskQueues::new(chats.clone()));
    let stores = Stores { chats: Some(chats), queue, ..Default::default() };
    let registry = Registry::for_owners(&owners, &node, &stores);
    tokio::spawn(proxy::serve_with(listener, secret, ready, Arc::new(OnceLock::from(registry))));
    addr
}

fn framed(flags: u8, message: &str) -> Bytes {
    let mut out = BytesMut::new();
    put_envelope(&mut out, flags, message.as_bytes());
    out.freeze()
}

/// A `Watch` call over HTTP.
struct Http {
    body: Incoming,
    buffer: BytesMut,
    _connection: hyper::client::conn::http1::SendRequest<Full<Bytes>>,
}

impl Http {
    async fn open(addr: SocketAddr, body: Bytes) -> Http {
        let stream = TcpStream::connect(addr).await.unwrap();
        let (mut sender, conn) =
            hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
        tokio::spawn(conn);
        let req = Request::post(WATCH)
            .header("host", addr.to_string())
            .header("content-type", "application/connect+json")
            .body(Full::new(body))
            .unwrap();
        let body = sender.send_request(req).await.unwrap().into_body();
        Http { body, buffer: BytesMut::new(), _connection: sender }
    }

    async fn watch(addr: SocketAddr, subscriptions: Value) -> Http {
        let request = json!({ "subscriptions": subscriptions }).to_string();
        Self::open(addr, framed(0, &request)).await
    }

    /// The next message, or the end as `{"end": …}`.
    async fn next(&mut self) -> Value {
        loop {
            if let Some((flags, message, _)) = envelope(&self.buffer) {
                let value: Value = serde_json::from_slice(message).unwrap();
                let length = 5 + message.len();
                self.buffer.advance(length);
                return if flags == 2 { json!({ "end": value }) } else { value };
            }
            let frame = self.body.frame();
            let frame = tokio::time::timeout(Duration::from_secs(10), frame).await;
            let data = frame.expect("a message in time").expect("a message").unwrap();
            self.buffer.extend_from_slice(&data.into_data().unwrap());
        }
    }
}

fn changes(id: &str, topics: &[&str]) -> Value {
    json!({ "id": id, "changes": { "topics": topics } })
}

const BROKEN: &str = "the CoC server is not reachable";

#[tokio::test]
async fn changes_come_in_rounds_with_everything_since_the_last_one() {
    let node = Node::start().await;
    let addr = front(&node).await;
    let mut from_node = node.changes().await;
    let mut watch = Http::watch(addr, json!([changes("c", &["projects", "chats"])])).await;
    assert_eq!(watch.next().await, json!({ "heartbeat": true }));
    assert_eq!(watch.next().await, json!({ "subscriptionId": "c", "synced": true }));

    // One line is one round, in the order asked for.
    let both = json!([
        { "topic": "chats", "workspaceId": "w", "ids": ["1"] },
        { "topic": "git", "workspaceId": "w" },
        { "topic": "projects" },
    ]);
    signal(&mut from_node, both).await;
    let projects = json!({ "subscriptionId": "c", "changed": { "topic": "projects" } });
    assert_eq!(watch.next().await, projects);
    let changed = json!({ "topic": "chats", "workspaceIds": ["w"], "ids": ["1"] });
    assert_eq!(watch.next().await, json!({ "subscriptionId": "c", "changed": changed }));

    // Until a second has passed, further signals gather.
    let started = std::time::Instant::now();
    signal(&mut from_node, json!([{ "topic": "chats", "workspaceId": "w", "ids": ["2"] }])).await;
    signal(&mut from_node, json!([{ "topic": "chats", "workspaceId": "v", "ids": ["3"] }])).await;
    let changed = json!({ "topic": "chats", "workspaceIds": ["w", "v"], "ids": ["2", "3"] });
    assert_eq!(watch.next().await, json!({ "subscriptionId": "c", "changed": changed }));
    assert!(started.elapsed() > Duration::from_millis(500));
}

#[tokio::test]
async fn a_lost_change_stream_ends_the_watch_and_a_new_one_works() {
    let node = Node::start().await;
    let addr = front(&node).await;
    let from_node = node.changes().await;
    let mut watch = Http::watch(addr, json!([changes("c", &[])])).await;
    watch.next().await;
    watch.next().await;
    drop(from_node);
    let end = json!({ "end": { "error": { "code": "unavailable", "message": BROKEN } } });
    assert_eq!(watch.next().await, end);

    let mut again = Http::watch(addr, json!([changes("c", &["git"])])).await;
    again.next().await;
    let mut from_node = node.changes().await;
    assert_eq!(again.next().await, json!({ "subscriptionId": "c", "synced": true }));
    signal(&mut from_node, json!([{ "topic": "git" }])).await;
    let changed = json!({ "subscriptionId": "c", "changed": { "topic": "git" } });
    assert_eq!(again.next().await, changed);
}

#[tokio::test]
async fn the_messages_run_on_node_as_one_stream() {
    let node = Node::start().await;
    let addr = front(&node).await;
    let mut signals = node.changes().await;
    let more = json!({ "id": "a", "messages": {} });
    let messages = json!({ "id": "b", "messages": {} });
    let mut watch = Http::watch(addr, json!([more, changes("c", &["git"]), messages])).await;
    assert_eq!(watch.next().await, json!({ "heartbeat": true }));
    assert_eq!(watch.next().await, json!({ "subscriptionId": "c", "synced": true }));
    let (asked, mut events) = node.stream(WATCH).await;
    let (_, asked, _) = envelope(&asked).unwrap();
    let asked: Value = serde_json::from_slice(asked).unwrap();
    assert_eq!(asked, json!({ "subscriptions": [more, messages] }));

    // Node's own heartbeat stays out; its events pass as they are, also one
    // this front does not know, and in pieces.
    let odd = r#"{"subscriptionId":"a","later":{"z":1,"a":2}}"#;
    let ended = r#"{"subscriptionId":"b","ended":{"code":"not_found","message":"no b"}}"#;
    let sent = [framed(0, r#"{"heartbeat":true}"#), framed(0, odd), framed(0, ended)].concat();
    let (first, rest) = sent.split_at(30);
    events.send_data(Bytes::copy_from_slice(first)).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    events.send_data(Bytes::copy_from_slice(rest)).await.unwrap();
    assert_eq!(watch.next().await, serde_json::from_str::<Value>(odd).unwrap());
    assert_eq!(watch.next().await, serde_json::from_str::<Value>(ended).unwrap());

    // Node's part ends once its subscriptions have; the rest goes on.
    events.send_data(framed(2, "{}")).await.unwrap();
    drop(events);
    signal(&mut signals, json!([{ "topic": "git" }])).await;
    let changed = json!({ "subscriptionId": "c", "changed": { "topic": "git" } });
    assert_eq!(watch.next().await, changed);
}

/// Node would send them back here.
#[tokio::test]
async fn what_cannot_be_followed_yet_ends_alone_and_never_goes_to_node() {
    let node = Node::start().await;
    let addr = front(&node).await;
    let mut signals = node.changes().await;
    let opening = "the chat database is not open yet";
    for (id, target, code, message) in [
        ("a", json!({ "chats": {} }), "unavailable", opening),
        ("b", json!({ "projects": {} }), "unavailable", opening),
        ("c", json!({ "chat": { "chatId": "x" } }), "unavailable", opening),
        ("d", json!({ "chat": { "chatId": "x", "activity": true } }), "unavailable", opening),
        ("e", json!({}), "invalid_argument", "subscription has no target"),
    ] {
        let mut asked = target;
        asked["id"] = json!(id);
        let mut watch = Http::watch(addr, json!([asked, changes("on", &["git"])])).await;
        assert_eq!(watch.next().await, json!({ "heartbeat": true }));
        let both = [watch.next().await, watch.next().await];
        let ended = json!({ "code": code, "message": message });
        assert!(both.contains(&json!({ "subscriptionId": id, "ended": ended })), "{both:?}");
        assert!(both.contains(&json!({ "subscriptionId": "on", "synced": true })), "{both:?}");
        signal(&mut signals, json!([{ "topic": "git" }])).await;
        let changed = json!({ "subscriptionId": "on", "changed": { "topic": "git" } });
        assert_eq!(watch.next().await, changed);
    }
    assert!(node.take(WATCH).is_none());
}

#[tokio::test]
async fn a_broken_node_part_ends_the_whole_stream() {
    let node = Node::start().await;
    let addr = front(&node).await;
    let _signals = node.changes().await;
    let subscriptions = json!([changes("c", &[]), { "id": "m", "messages": {} }]);
    for end in [None, Some(r#"{"error":{"code":"internal","message":"no"}}"#)] {
        let mut watch = Http::watch(addr, subscriptions.clone()).await;
        watch.next().await;
        watch.next().await;
        let (_, mut events) = node.stream(WATCH).await;
        let expected = end.map_or_else(
            || json!({ "error": { "code": "unavailable", "message": BROKEN } }),
            |end| serde_json::from_str(end).unwrap(),
        );
        if let Some(end) = end {
            events.send_data(framed(2, end)).await.unwrap();
        }
        drop(events);
        assert_eq!(watch.next().await, json!({ "end": expected }));
    }
}

#[tokio::test]
async fn a_client_that_leaves_ends_its_stream_in_node() {
    let node = Node::start().await;
    let addr = front(&node).await;
    let _signals = node.changes().await;
    let mut watch = Http::watch(addr, json!([{ "id": "m", "messages": {} }])).await;
    watch.next().await;
    let (_, mut events) = node.stream(WATCH).await;
    drop(watch);
    let closed = async {
        while events.send_data(framed(0, r#"{"heartbeat":true}"#)).await.is_ok() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(5), closed).await.expect("Node's stream closes");
}

#[tokio::test]
async fn refusals_are_worded_here() {
    let node = Node::start().await;
    let addr = front(&node).await;
    let many: Vec<Value> = (0..33).map(|n| changes(&n.to_string(), &[])).collect();
    for (subscriptions, message) in [
        (json!([]), "at least one subscription is required"),
        (json!(many), "at most 32 subscriptions per stream"),
        (json!([{ "changes": {} }]), "every subscription needs an id"),
        (json!([changes("x", &[]), changes("x", &[])]), "duplicate subscription id x"),
    ] {
        let error = json!({ "code": "invalid_argument", "message": message });
        let mut watch = Http::watch(addr, subscriptions).await;
        assert_eq!(watch.next().await, json!({ "end": { "error": error } }));
    }
    let end = Http::open(addr, framed(0, "not json")).await.next().await;
    let message = end["end"]["error"]["message"].as_str().unwrap();
    assert!(message.starts_with("cannot decode message coc.v1.WatchRequest from JSON"), "{end}");
}

/// A call over the dashboard's socket, up to the server's close.
async fn socket(addr: SocketAddr, origin: &str) -> WebSocketStream<TcpStream> {
    let mut request = format!("ws://{addr}/ws/rpc").into_client_request().unwrap();
    request.headers_mut().insert("origin", origin.parse().unwrap());
    let stream = TcpStream::connect(addr).await.unwrap();
    tokio_tungstenite::client_async(request, stream).await.unwrap().0
}

async fn said(socket: &mut WebSocketStream<TcpStream>) -> String {
    match socket.next().await.unwrap().unwrap() {
        Message::Text(text) => text.to_string(),
        Message::Close(frame) => format!("close {}", u16::from(frame.unwrap().code)),
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn the_dashboards_socket_carries_a_stream() {
    let node = Node::start().await;
    let addr = front(&node).await;
    let mut signals = node.changes().await;
    let mut ws = socket(addr, "http://localhost:4000").await;
    let request = json!({ "subscriptions": [changes("c", &["git"])] });
    let call = json!({ "method": "coc.v1.EventService/Watch", "request": request });
    ws.send(Message::text(call.to_string())).await.unwrap();
    assert_eq!(said(&mut ws).await, r#"m{"heartbeat":true}"#);
    assert_eq!(said(&mut ws).await, r#"m{"subscriptionId":"c","synced":true}"#);
    signal(&mut signals, json!([{ "topic": "git", "workspaceId": "w" }])).await;
    let changed = r#"m{"subscriptionId":"c","changed":{"topic":"git","workspaceIds":["w"]}}"#;
    assert_eq!(said(&mut ws).await, changed);
    drop(signals);
    let end = format!(r#"e{{"error":{{"code":"unavailable","message":"{BROKEN}"}}}}"#);
    assert_eq!(said(&mut ws).await, end);
    assert_eq!(said(&mut ws).await, "close 1000");
}

#[tokio::test]
async fn the_socket_passes_other_streams_on_and_refuses_what_is_no_call() {
    let node = Node::start().await;
    let addr = front(&node).await;
    let mut ws = socket(addr, "http://127.0.0.1").await;
    let call = json!({ "method": "/coc.v1.ServerService/WatchLogs", "request": { "x": 1 } });
    ws.send(Message::text(call.to_string())).await.unwrap();
    let (asked, mut events) = node.stream("/rpc/coc.v1.ServerService/WatchLogs").await;
    assert_eq!(asked, framed(0, r#"{"x":1}"#));
    events.send_data(framed(0, r#"{"line":"l"}"#)).await.unwrap();
    events.send_data(framed(2, "{}")).await.unwrap();
    assert_eq!(said(&mut ws).await, r#"m{"line":"l"}"#);
    assert_eq!(said(&mut ws).await, "e{}");

    for (first, code, message) in [
        ("{", "invalid_argument", "the first message must be JSON"),
        ("{}", "unimplemented", "the method is not served here"),
        (r#"{"method":"a b"}"#, "unimplemented", "a b is not served here"),
    ] {
        let mut ws = socket(addr, "http://127.0.0.1").await;
        ws.send(Message::text(first)).await.unwrap();
        let end = format!(r#"e{{"error":{{"code":"{code}","message":"{message}"}}}}"#);
        assert_eq!(said(&mut ws).await, end);
    }
}
