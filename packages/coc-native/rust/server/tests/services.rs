//! Service owners end to end through the proxy: a `server`-owned method is
//! answered by the front, every other call reaches the (fake) Node server,
//! and with the default owners everything does.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use coc_api::v1::CheckClaudeProxyRequest;
use coc_api::Message;
use coc_base::service_owner::ServiceOwners;
use coc_server::comments_store::CommentsStore;
use coc_server::proxy::{self, Readiness, Upstream};
use coc_server::services::{self, Registry};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::HeaderValue;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

/// The (path, body) of each request the fake Node server got.
type Seen = Arc<Mutex<Vec<(String, Bytes)>>>;

const CHECK: &str = "/rpc/coc.v1.SettingService/CheckClaudeProxy";

/// A stand-in Node server: records each path and body it gets and answers
/// `node:<path>`.
async fn fake_node() -> (SocketAddr, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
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
                        record.lock().unwrap().push((path.clone(), body));
                        Ok::<_, Infallible>(Response::new(Full::new(Bytes::from(format!(
                            "node:{path}"
                        )))))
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

async fn front(owners: &[(&str, &str)]) -> (SocketAddr, Seen) {
    front_with(owners, CommentsStore::default()).await
}

async fn front_with(owners: &[(&str, &str)], comments: CommentsStore) -> (SocketAddr, Seen) {
    let owners = ServiceOwners::from_vars(
        services::SERVED,
        owners.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())),
    )
    .unwrap();
    let (node, seen) = fake_node().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (_tx, ready) = watch::channel(Readiness::Ready);
    // Keep the sender alive with the proxy.
    std::mem::forget(_tx);
    let upstream = Upstream { addr: node, secret: HeaderValue::from_static("s") };
    let registry = Registry::for_owners(&owners, &upstream, &comments);
    tokio::spawn(proxy::serve_with(listener, upstream, ready, registry));
    (addr, seen)
}

struct Answer {
    status: StatusCode,
    headers: hyper::HeaderMap,
    body: String,
}

async fn post(addr: SocketAddr, path: &str, headers: &[(&str, &str)], body: Vec<u8>) -> Answer {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(conn);
    let mut req = Request::post(path).header("host", addr.to_string());
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    let res = sender.send_request(req.body(Full::new(Bytes::from(body))).unwrap()).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let body = res.into_body().collect().await.unwrap().to_bytes();
    Answer { status, headers, body: String::from_utf8_lossy(&body).into_owned() }
}

const JSON: (&str, &str) = ("content-type", "application/json");
const SWITCH: (&str, &str) = ("COC_SERVICE_OWNER_SETTING_SERVICE", "server");

#[tokio::test]
async fn by_default_every_call_reaches_node() {
    let (addr, seen) = front(&[]).await;
    let res = post(addr, CHECK, &[JSON], b"{}".to_vec()).await;
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(res.body, format!("node:{CHECK}"));
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_server_owned_method_is_answered_here() {
    let (addr, seen) = front(&[SWITCH]).await;
    let res = post(addr, CHECK, &[JSON], b"{}".to_vec()).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        res.body,
        r#"{"code":"invalid_argument","message":"Enter the proxy address first."}"#
    );
    assert_eq!(res.headers["content-type"], "application/json");
    assert!(res.headers.get("access-control-allow-origin").is_none());
    assert_eq!(
        res.headers["access-control-allow-methods"],
        "GET, POST, PUT, PATCH, DELETE, OPTIONS"
    );

    let origin = ("origin", "http://localhost:4000");
    let res = post(addr, CHECK, &[JSON, origin], br#"{"baseUrl":"ftp://x"}"#.to_vec()).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    assert!(res.body.contains("Enter an https:// address"), "{}", res.body);
    assert_eq!(res.headers["access-control-allow-origin"], "http://localhost:4000");
    assert_eq!(res.headers["access-control-allow-credentials"], "true");

    // Binary proto: a port nothing listens on.
    let dead = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}", dead.port());
    let body = CheckClaudeProxyRequest { base_url: base_url.clone() }.encode_to_vec();
    let res = post(addr, CHECK, &[("content-type", "application/proto")], body).await;
    assert_eq!(res.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        res.body,
        format!(
            r#"{{"code":"unavailable","message":"Nothing answered at {base_url}. Check that the proxy is running."}}"#
        )
    );
    assert!(seen.lock().unwrap().is_empty(), "nothing reached Node");
}

#[tokio::test]
async fn checks_the_proxy_health_address() {
    let (addr, seen) = front(&[SWITCH]).await;
    // The fake Node server stands in for a proxy: it answers 200 on /health.
    let (proxy, proxy_seen) = fake_node().await;
    let body = format!(r#"{{"baseUrl":"http://127.0.0.1:{}//"}}"#, proxy.port());
    let res = post(addr, CHECK, &[JSON], body.into_bytes()).await;
    assert_eq!((res.status, res.body.as_str()), (StatusCode::OK, "{}"));
    assert_eq!(proxy_seen.lock().unwrap()[0].0, "/health");
    let res = post(
        addr,
        CHECK,
        &[("content-type", "application/proto")],
        CheckClaudeProxyRequest { base_url: format!("http://localhost:{}", proxy.port()) }
            .encode_to_vec(),
    )
    .await;
    assert_eq!((res.status, res.body.as_str()), (StatusCode::OK, ""));
    assert_eq!(res.headers["content-type"], "application/proto");
    assert!(seen.lock().unwrap().is_empty());
}

/// A request: path, headers, body.
type Case<'a> = (&'a str, Vec<(&'a str, &'a str)>, &'a [u8]);

#[tokio::test]
async fn other_calls_still_reach_node() {
    let (addr, seen) = front(&[SWITCH]).await;
    let cases: Vec<Case> = vec![
        // Another method of the same service, and another service.
        ("/rpc/coc.v1.SettingService/GetSettings", vec![JSON], b"{}"),
        ("/rpc/coc.v1.ServerService/GetServer", vec![JSON], b"{}"),
        // The moved method, in forms the front leaves to Node.
        (CHECK, vec![("content-type", "application/connect+json")], b"{}"),
        (CHECK, vec![("content-type", "text/plain")], b"{}"),
        (CHECK, vec![JSON, ("content-encoding", "gzip")], b"{}"),
        (CHECK, vec![JSON, ("connect-content-encoding", "gzip")], b"{}"),
        (CHECK, vec![JSON, ("origin", "http://192.168.1.10:4000")], b"{}"),
        (CHECK, vec![JSON, ("origin", "null")], b"{}"),
        // Bodies whose error Node words itself.
        (CHECK, vec![JSON], br#"{"baseUrl":5}"#),
        (CHECK, vec![JSON], b"[]"),
        (CHECK, vec![JSON], b"not json"),
        (CHECK, vec![("content-type", "application/proto")], b"\x0a\x05\xff\xfe\xfd\xfc\xfb"),
    ];
    for (i, (path, headers, body)) in cases.iter().enumerate() {
        let res = post(addr, path, headers, body.to_vec()).await;
        assert_eq!(res.body, format!("node:{path}"), "case {i}");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), i + 1, "case {i}");
        assert_eq!(&seen[i].1[..], *body, "case {i}: the body reaches Node whole");
    }
    // A query string, too.
    let res = post(addr, &format!("{CHECK}?x=1"), &[JSON], b"{}".to_vec()).await;
    assert_eq!(res.body, format!("node:{CHECK}"));
}

#[tokio::test]
async fn bodies_over_the_limit_go_to_node_unread() {
    let (addr, seen) = front(&[SWITCH]).await;
    let big = format!(r#"{{"baseUrl":"","pad":"{}"}}"#, "x".repeat(services::MAX_BODY as usize));
    let res = post(addr, CHECK, &[JSON], big.clone().into_bytes()).await;
    assert_eq!(res.body, format!("node:{CHECK}"));
    assert_eq!(seen.lock().unwrap()[0].1.len(), big.len());
}
