//! Web page comments served by the front: the `comments` store over the
//! internal channel, and `CommentService` calls through the proxy with a fake
//! Node server that records the events it gets. The answers' bytes are
//! compared with Node's in coc's `rust-front-comments.conformance.test.ts`.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine;
use bytes::Bytes;
use coc_base::service_owner::ServiceOwners;
use coc_server::comments_store::CommentsStore;
use coc_server::internal::{self, Secret};
use coc_server::proxy::{self, Readiness};
use coc_server::rpc::Upstream;
use coc_server::services::{self, Registry};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::HeaderValue;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

/// The (path, body) of each request the fake Node server got.
type Seen = Arc<Mutex<Vec<(String, String)>>>;

async fn fake_node() -> (SocketAddr, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Seen::default();
    let record = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let record = Arc::clone(&record);
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let record = Arc::clone(&record);
                    async move {
                        let path = req.uri().path().to_owned();
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        let body = String::from_utf8_lossy(&body).into_owned();
                        record.lock().unwrap().push((path, body));
                        Ok::<_, Infallible>(Response::new(Full::new(Bytes::from("\"node\""))))
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    (addr, seen)
}

struct Front {
    public: SocketAddr,
    channel: SocketAddr,
    seen: Seen,
}

impl Front {
    async fn start() -> Front {
        let vars = [("COC_SERVICE_OWNER_COMMENT_SERVICE".to_owned(), "server".to_owned())];
        let owners = ServiceOwners::from_vars(services::SERVED, vars).unwrap();
        let (node, seen) = fake_node().await;
        let node = Upstream { addr: node, secret: HeaderValue::from_static("s") };
        let comments = CommentsStore::default();
        let mut stores = internal::Registry::default();
        comments.register(&mut stores);
        let internal = internal::bind_loopback().await.unwrap();
        let channel = internal.local_addr().unwrap();
        let (listening, _) = watch::channel(None);
        tokio::spawn(internal::serve(internal, Secret::new("s"), stores, listening));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let public = listener.local_addr().unwrap();
        let (tx, ready) = watch::channel(Readiness::Ready(node.addr));
        // Keep the sender alive with the proxy.
        std::mem::forget(tx);
        let registry = Registry::for_owners(&owners, &node, &comments);
        let local = Arc::new(OnceLock::from(registry));
        tokio::spawn(proxy::serve_with(listener, node.secret, ready, local));
        Front { public, channel, seen }
    }

    async fn store(&self, op: &str, body: Value) -> Value {
        let path = format!("/__coc_internal/v1/store/comments/{op}");
        serde_json::from_str(&post(self.channel, &path, body.to_string()).await).unwrap()
    }

    async fn rpc(&self, method: &str, body: Value) -> Value {
        let path = format!("/rpc/coc.v1.CommentService/{method}");
        serde_json::from_str(&post(self.public, &path, body.to_string()).await).unwrap()
    }

    /// What Node got since the last call.
    fn node_got(&self) -> Vec<(String, String)> {
        std::mem::take(&mut self.seen.lock().unwrap())
    }
}

async fn post(addr: SocketAddr, path: &str, body: String) -> String {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(conn);
    let req = Request::post(path)
        .header("host", addr.to_string())
        .header("content-type", "application/json")
        .header("x-coc-front", "s")
        .body(Full::new(Bytes::from(body)))
        .unwrap();
    let body = sender.send_request(req).await.unwrap().into_body().collect().await.unwrap();
    String::from_utf8(body.to_bytes().to_vec()).unwrap()
}

fn draft(comment: &str) -> Value {
    json!({
        "comment": comment,
        "selection": {
            "kind": "area",
            "rect": { "x": 1, "y": 2, "width": 3, "height": 4 },
            "page": {
                "url": "http://localhost:3000/",
                "title": "T",
                "viewport": { "width": 8, "height": 6, "devicePixelRatio": 1 },
            },
        },
    })
}

fn target() -> Value {
    json!({ "repoId": "ws", "kind": "page", "key": "chat" })
}

#[tokio::test]
async fn node_uses_the_store_over_the_internal_channel() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().to_str().unwrap();
    let front = Front::start().await;
    assert_eq!(
        front.store("open", json!({ "dataDir": data_dir })).await,
        json!({ "result": null })
    );
    let other = front.store("open", json!({ "dataDir": "/elsewhere" })).await;
    assert_eq!(other["error"]["code"], "invalid_argument");

    let args = json!({ "ws": "ws", "chat": "chat", "id": "a", "now": "n", "body": draft("hi") });
    let call = |args: &Value| json!({ "dataDir": data_dir, "args": args.to_string() });
    let created = front.store("create", call(&args)).await;
    // JSON text, in the record's own key order.
    let text = created["result"].as_str().unwrap();
    assert!(text.starts_with(r#"{"comment":{"id":"a","number":1,"comment":"hi","#), "{text}");
    let listed = front.store("list", call(&json!({ "ws": "ws", "chat": "chat" }))).await;
    assert!(listed["result"].as_str().unwrap().starts_with(r#"[{"id":"a","number":1,"#));
    assert!(dir.path().join("repos/ws/page-comments/chat.json").exists());

    for body in
        [json!({}), json!({ "dataDir": data_dir }), json!({ "dataDir": data_dir, "args": "{" })]
    {
        assert_eq!(front.store("list", body).await["error"]["code"], "invalid_argument");
    }
    assert_eq!(front.store("list", call(&json!({}))).await["error"]["code"], "internal");
    assert!(front.node_got().is_empty());
}

#[tokio::test]
async fn page_comments_are_answered_here_once_the_store_is_open() {
    let front = Front::start().await;
    let list = json!({ "target": target() });
    // Until Node says where the store is, Node answers.
    assert_eq!(front.rpc("ListComments", list.clone()).await, "node");
    front.node_got();

    let dir = tempfile::tempdir().unwrap();
    front.store("open", json!({ "dataDir": dir.path().to_str().unwrap() })).await;
    assert_eq!(front.rpc("ListComments", list.clone()).await, json!({}));

    let created =
        front.rpc("CreateComment", json!({ "target": target(), "data": draft("hi") })).await;
    let id = created["comment"]["id"].as_str().unwrap().to_owned();
    let changed = (
        "/__coc_internal/v1/event/page-comments-changed".to_owned(),
        r#"{"processId":"chat","workspaceId":"ws"}"#.to_owned(),
    );
    assert_eq!(front.node_got(), vec![changed.clone()]);

    let reply = json!({ "parentId": id, "data": { "text": "and?", "author": "You" } });
    let replied = front.rpc("CreateComment", reply).await;
    assert_eq!(replied["comment"]["text"], "and?");
    assert_eq!(replied["parent"]["replies"][0], replied["comment"]);
    let reply_id = replied["comment"]["id"].as_str().unwrap();
    assert_eq!(front.rpc("DeleteComment", json!({ "id": reply_id })).await, json!({}));

    let update =
        json!({ "comment": { "id": id, "data": { "comment": "ho" } }, "updateMask": "data" });
    assert_eq!(front.rpc("UpdateComment", update).await["comment"]["data"]["comment"], "ho");
    let got = front.rpc("GetComment", json!({ "id": id })).await;
    assert_eq!(got["comment"]["data"]["comment"], "ho");
    assert_eq!(front.node_got(), vec![changed.clone(); 3]);

    assert_eq!(front.rpc("DeleteComment", json!({ "id": id })).await, json!({}));
    assert_eq!(front.node_got(), [changed]);
    // A refused change is not one.
    let gone = front.rpc("DeleteComment", json!({ "id": id })).await;
    assert_eq!(gone, json!({ "code": "not_found", "message": "Comment not found" }));
    assert!(front.node_got().is_empty());
}

#[tokio::test]
async fn what_node_owns_still_reaches_node() {
    let dir = tempfile::tempdir().unwrap();
    let front = Front::start().await;
    front.store("open", json!({ "dataDir": dir.path().to_str().unwrap() })).await;
    let id =
        |parts: Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(parts.to_string());
    let page = id(json!(["ws", "page", "chat", {}, "a"]));
    let file = id(json!(["ws", "file", "a.md", {}, "a"]));
    let odd = id(json!(["ws", "page", "chat", { "root": "x" }, "a"]));
    let cases = [
        ("ListComments", json!({ "target": { "repoId": "ws", "kind": "file", "key": "a.md" } })),
        (
            "ListComments",
            json!({ "target": { "repoId": "ws", "kind": "page", "key": "c", "params": { "a": "b" } } }),
        ),
        ("GetComment", json!({ "id": file })),
        ("GetComment", json!({ "id": odd })),
        ("GetComment", json!({ "id": "not an id" })),
        ("DeleteComment", json!({ "id": file })),
        ("UpdateComment", json!({ "comment": { "id": file }, "updateMask": "data" })),
        ("CreateComment", json!({ "parentId": file, "data": { "text": "x" } })),
        ("CreateComment", json!({ "parentId": page, "askAi": true })),
        ("ResolveComments", json!({ "target": target() })),
    ];
    for (method, body) in cases {
        assert_eq!(front.rpc(method, body.clone()).await, "node", "{method} {body}");
        assert_eq!(front.node_got()[0].1, body.to_string());
    }

    // A record Node reads in its own way is left alone, and to Node.
    let file = dir.path().join("repos/ws/page-comments/chat.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let stored = r#"[{"id":"a","createdAt":"yesterday"}]"#;
    std::fs::write(&file, stored).unwrap();
    assert_eq!(front.rpc("GetComment", json!({ "id": page })).await, "node");
    assert_eq!(
        front.rpc("CreateComment", json!({ "parentId": page, "data": { "text": "x" } })).await,
        "node"
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), stored);
}
