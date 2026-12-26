//! The proxy against an in-process fake upstream: methods, bodies, query
//! strings, forwarded headers, streaming, WebSocket upgrades, keep-alive,
//! readiness and a dead upstream.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use coc_server::proxy::{self, Readiness};
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::body::{Frame, Incoming};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Notify};

const STEP: Duration = Duration::from_secs(10);

type Body = BoxBody<Bytes, Infallible>;

fn full(text: impl Into<Bytes>) -> Body {
    Full::new(text.into()).boxed()
}

/// The fake upstream. `/stream` sends one chunk, waits for `release`, then
/// sends the last one; `/ws` upgrades and echoes; anything else echoes the
/// request line, selected headers and the body.
async fn upstream(release: Arc<Notify>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let release = Arc::clone(&release);
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |req| {
                    let release = Arc::clone(&release);
                    async move { Ok::<_, Infallible>(respond(req, release).await) }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .with_upgrades()
                    .await;
            });
        }
    });
    addr
}

async fn respond(mut req: Request<Incoming>, release: Arc<Notify>) -> Response<Body> {
    match req.uri().path() {
        "/stream" => {
            let (tx, rx) = mpsc::channel::<Bytes>(4);
            tokio::spawn(async move {
                tx.send(Bytes::from_static(b"first;")).await.unwrap();
                release.notified().await;
                tx.send(Bytes::from_static(b"last")).await.unwrap();
            });
            Response::builder()
                .header("content-type", "application/connect+json")
                .body(ChannelBody(rx).boxed())
                .unwrap()
        }
        "/ws" => {
            let key = req.headers()["sec-websocket-key"].to_str().unwrap().to_owned();
            let front: Vec<String> = req
                .headers()
                .get_all(proxy::FRONT_HEADER)
                .iter()
                .map(|v| v.to_str().unwrap().to_owned())
                .collect();
            let forwarded_for = req.headers()["x-forwarded-for"].to_str().unwrap().to_owned();
            let upgraded = hyper::upgrade::on(&mut req);
            tokio::spawn(async move {
                let mut io = TokioIo::new(upgraded.await.unwrap());
                let mut buf = [0u8; 1024];
                loop {
                    let n = io.read(&mut buf).await.unwrap_or(0);
                    if n == 0 || io.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            });
            Response::builder()
                .status(StatusCode::SWITCHING_PROTOCOLS)
                .header("connection", "Upgrade")
                .header("upgrade", "websocket")
                .header("sec-websocket-accept", format!("accept-{key}"))
                .header("x-seen-front", front.join("|"))
                .header("x-seen-forwarded-for", forwarded_for)
                .body(full(""))
                .unwrap()
        }
        "/not-ws" => Response::builder().status(400).body(full("no upgrade here")).unwrap(),
        _ => {
            let mut text = format!("{} {}\n", req.method(), req.uri());
            for name in [
                "host",
                "x-forwarded-for",
                "x-forwarded-proto",
                "x-forwarded-host",
                "x-custom",
                "x-coc-front",
                "connection",
                "keep-alive",
            ] {
                if let Some(value) = req.headers().get(name) {
                    text.push_str(&format!("{name}: {}\n", value.to_str().unwrap()));
                }
            }
            let body = req.into_body().collect().await.unwrap().to_bytes();
            text.push('\n');
            text.push_str(std::str::from_utf8(&body).unwrap());
            Response::builder().header("x-upstream", "yes").body(full(text)).unwrap()
        }
    }
}

/// A body fed chunk by chunk from a channel.
struct ChannelBody(mpsc::Receiver<Bytes>);

impl hyper::body::Body for ChannelBody {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        self.0.poll_recv(cx).map(|chunk| chunk.map(|bytes| Ok(Frame::data(bytes))))
    }
}

const SECRET: &str = "front-secret-for-tests";

async fn start_proxy(ready: watch::Receiver<Readiness>) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let secret = hyper::header::HeaderValue::from_static(SECRET);
    tokio::spawn(proxy::serve(listener, secret, ready));
    addr
}

async fn ready_proxy() -> (SocketAddr, Arc<Notify>) {
    let release = Arc::new(Notify::new());
    let upstream = upstream(Arc::clone(&release)).await;
    let (tx, rx) = watch::channel(Readiness::Ready(upstream));
    std::mem::forget(tx);
    (start_proxy(rx).await, release)
}

type Sender = hyper::client::conn::http1::SendRequest<Body>;

async fn connect(addr: SocketAddr) -> Sender {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(conn);
    sender
}

async fn text(res: Response<Incoming>) -> String {
    String::from_utf8(res.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap()
}

fn get(path: &str) -> Request<Body> {
    Request::get(path).header("host", "front.example:4000").body(full("")).unwrap()
}

#[tokio::test]
async fn get_with_query_and_forwarded_headers() {
    let (proxy, _) = ready_proxy().await;
    let mut sender = connect(proxy).await;
    let req = Request::get("/api/things?a=1&b=two%20words")
        .header("host", "front.example:4000")
        .header("x-custom", "kept")
        .header("x-forwarded-for", "10.1.2.3")
        .header("connection", "keep-alive")
        .header("keep-alive", "timeout=5")
        .body(full(""))
        .unwrap();
    let res = sender.send_request(req).await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["x-upstream"], "yes");
    let body = text(res).await;
    assert!(body.starts_with("GET /api/things?a=1&b=two%20words\n"), "{body}");
    assert!(body.contains("host: front.example:4000\n"), "Host is kept: {body}");
    assert!(body.contains("x-forwarded-for: 10.1.2.3, 127.0.0.1\n"), "{body}");
    assert!(body.contains("x-forwarded-proto: http\n"), "{body}");
    assert!(body.contains("x-forwarded-host: front.example:4000\n"), "{body}");
    assert!(body.contains("x-custom: kept\n"), "{body}");
    assert!(body.contains(&format!("x-coc-front: {SECRET}\n")), "marked as the front's: {body}");
    assert!(!body.contains("keep-alive: timeout"), "hop-by-hop dropped: {body}");
}

/// A client cannot pass as the front: its own `X-Coc-Front` never reaches the
/// upstream, only the front's secret does, once, beside the real peer.
#[tokio::test]
async fn client_front_header_is_replaced() {
    let (proxy, _) = ready_proxy().await;
    let mut sender = connect(proxy).await;
    let req = Request::get("/api/who")
        .header("host", "front.example")
        .header("x-coc-front", "guessed")
        .header("x-coc-front", SECRET)
        .header("x-forwarded-for", "127.0.0.1")
        .body(full(""))
        .unwrap();
    let body = text(sender.send_request(req).await.unwrap()).await;
    assert_eq!(body.matches("x-coc-front: ").count(), 1, "{body}");
    assert!(body.contains(&format!("x-coc-front: {SECRET}\n")), "{body}");
    assert!(!body.contains("guessed"), "{body}");
    // The peer the front saw is last; the client's claim stays to its left.
    assert!(body.contains("x-forwarded-for: 127.0.0.1, 127.0.0.1\n"), "{body}");

    let mut stream = TcpStream::connect(proxy).await.unwrap();
    stream
        .write_all(
            b"GET /ws HTTP/1.1\r\nHost: front.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
              Sec-WebSocket-Key: k\r\nX-Coc-Front: guessed\r\nX-Forwarded-For: 100.64.0.9\r\n\r\n",
        )
        .await
        .unwrap();
    let head = read_head(&mut stream).await;
    assert!(head.starts_with("http/1.1 101"), "{head}");
    assert!(head.contains(&format!("x-seen-front: {SECRET}\r\n")), "{head}");
    assert!(head.contains("x-seen-forwarded-for: 100.64.0.9, 127.0.0.1\r\n"), "{head}");
}

#[tokio::test]
async fn post_bodies_and_keep_alive() {
    let (proxy, _) = ready_proxy().await;
    let mut sender = connect(proxy).await;
    for i in 0..3 {
        let payload = format!("{{\"n\":{i}}}").repeat(1000);
        let req = Request::post("/rpc/coc.v1.Svc/Method")
            .header("host", "front.example")
            .header("content-type", "application/json")
            .body(full(payload.clone()))
            .unwrap();
        sender.ready().await.unwrap();
        let res = sender.send_request(req).await.unwrap();
        assert_eq!(res.status(), 200);
        let body = text(res).await;
        assert!(body.starts_with("POST /rpc/coc.v1.Svc/Method\n"), "{body}");
        assert!(body.ends_with(&format!("\n\n{payload}")), "request {i} body round-trips");
    }
}

/// Node never closes them.
#[tokio::test]
async fn closes_an_upstream_connection_that_no_request_needs() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (_tx, rx) = watch::channel(Readiness::Ready(listener.local_addr().unwrap()));
    let proxy = start_proxy(rx).await;
    let upstream = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 4096];
        assert!(stream.read(&mut request).await.unwrap() > 0);
        stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n").await.unwrap();
        tokio::time::timeout(2 * STEP, stream.read(&mut request)).await
    });
    let mut sender = connect(proxy).await;
    assert_eq!(sender.send_request(get("/")).await.unwrap().status(), 200);
    assert_eq!(upstream.await.unwrap().expect("it is still open").unwrap(), 0);
}

#[tokio::test]
async fn streamed_request_body() {
    let (proxy, _) = ready_proxy().await;
    let mut sender = connect(proxy).await;
    let (tx, rx) = mpsc::channel::<Bytes>(4);
    let req = Request::post("/upload")
        .header("host", "front.example")
        .body(ChannelBody(rx).boxed())
        .unwrap();
    let pending = tokio::spawn(async move { sender.send_request(req).await });
    for part in ["one,", "two,", "three"] {
        tx.send(Bytes::from(part)).await.unwrap();
    }
    drop(tx);
    let res = tokio::time::timeout(STEP, pending).await.unwrap().unwrap().unwrap();
    assert!(text(res).await.ends_with("\n\none,two,three"));
}

#[tokio::test]
async fn streaming_response_arrives_chunk_by_chunk() {
    let (proxy, release) = ready_proxy().await;
    let mut sender = connect(proxy).await;
    let res =
        tokio::time::timeout(STEP, sender.send_request(get("/stream"))).await.unwrap().unwrap();
    assert_eq!(res.headers()["content-type"], "application/connect+json");
    let mut body = res.into_body();
    // The upstream holds its last chunk until this one has been seen, so a
    // buffering proxy times out here.
    let first = tokio::time::timeout(STEP, body.frame()).await.expect("first chunk before the end");
    assert_eq!(first.unwrap().unwrap().into_data().unwrap(), "first;");
    release.notify_one();
    let rest = tokio::time::timeout(STEP, body.collect()).await.unwrap().unwrap().to_bytes();
    assert_eq!(rest, "last");
}

async fn read_head(stream: &mut TcpStream) -> String {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        let n = tokio::time::timeout(STEP, stream.read(&mut byte)).await.unwrap().unwrap();
        assert_eq!(n, 1, "connection closed inside the response head");
        head.push(byte[0]);
    }
    String::from_utf8(head).unwrap().to_ascii_lowercase()
}

#[tokio::test]
async fn websocket_upgrade_echoes_both_ways() {
    let (proxy, _) = ready_proxy().await;
    let mut stream = TcpStream::connect(proxy).await.unwrap();
    stream
        .write_all(
            b"GET /ws?client=1 HTTP/1.1\r\nHost: front.example\r\nConnection: Upgrade\r\n\
              Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: abc==\r\n\r\n",
        )
        .await
        .unwrap();
    let head = read_head(&mut stream).await;
    assert!(head.starts_with("http/1.1 101"), "{head}");
    assert!(head.contains("upgrade: websocket\r\n"), "{head}");
    assert!(head.contains("connection: upgrade\r\n"), "{head}");
    assert!(head.contains("sec-websocket-accept: accept-abc==\r\n"), "{head}");
    for message in [&b"hello"[..], b"\x81\x05world", &[0u8, 255, 10, 13]] {
        stream.write_all(message).await.unwrap();
        let mut echoed = vec![0u8; message.len()];
        tokio::time::timeout(STEP, stream.read_exact(&mut echoed)).await.unwrap().unwrap();
        assert_eq!(echoed, message);
    }
}

#[tokio::test]
async fn refused_upgrade_passes_the_upstream_answer() {
    let (proxy, _) = ready_proxy().await;
    let mut stream = TcpStream::connect(proxy).await.unwrap();
    stream
        .write_all(b"GET /not-ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: k\r\n\r\n")
        .await
        .unwrap();
    let head = read_head(&mut stream).await;
    assert!(head.starts_with("http/1.1 400"), "{head}");
}

/// `HEAD` answers without a length must not claim that the page is empty.
#[tokio::test]
async fn head_answers_pass_with_the_length_they_have() {
    for (head, length) in [
        ("200 OK\r\nTransfer-Encoding: chunked", None),
        ("200 OK\r\nContent-Length: 5", Some("5")),
        ("304 Not Modified\r\nETag: x", None),
        ("204 No Content", None),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_head(&mut stream).await;
            stream.write_all(format!("HTTP/1.1 {head}\r\n\r\n").as_bytes()).await.unwrap();
        });
        let (_ready, rx) = watch::channel(Readiness::Ready(addr));
        let mut sender = connect(start_proxy(rx).await).await;
        let req = Request::head("/page").header("host", "h").body(full("")).unwrap();
        let res = sender.send_request(req).await.unwrap();
        let passed = res.headers().get("content-length").map(|v| v.to_str().unwrap());
        assert_eq!(passed, length, "{head}");
    }
}

#[tokio::test]
async fn dead_upstream_is_502() {
    // An upstream that hangs up on every connection without answering: the
    // port stays held (no parallel test can take it), unlike a closed port,
    // and it fails the same way on every OS (a bound socket that never
    // listens hung the connect on macOS).
    let dead = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let free = dead.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = dead.accept().await {
            drop(stream);
        }
    });
    let (tx, rx) = watch::channel(Readiness::Ready(free));
    let proxy = start_proxy(rx).await;
    let mut sender = connect(proxy).await;
    let res = sender.send_request(get("/api/health")).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(res.headers()["content-type"], "application/json");
    let mut stream = TcpStream::connect(proxy).await.unwrap();
    stream
        .write_all(
            b"GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
        )
        .await
        .unwrap();
    assert!(read_head(&mut stream).await.starts_with("http/1.1 502"));
    drop(tx);
}

#[tokio::test]
async fn requests_wait_for_readiness() {
    let upstream = upstream(Arc::new(Notify::new())).await;
    let (tx, rx) = watch::channel(Readiness::Starting);
    let proxy = start_proxy(rx).await;
    let mut sender = connect(proxy).await;
    let pending = tokio::spawn(async move { sender.send_request(get("/early")).await });
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!pending.is_finished(), "held while the upstream starts");
    tx.send(Readiness::Ready(upstream)).unwrap();
    let res = tokio::time::timeout(STEP, pending).await.unwrap().unwrap().unwrap();
    assert_eq!(res.status(), 200);
    assert!(text(res).await.starts_with("GET /early\n"));
}

#[tokio::test]
async fn failed_start_is_503() {
    let (tx, rx) = watch::channel(Readiness::Starting);
    let proxy = start_proxy(rx).await;
    tx.send(Readiness::Failed).unwrap();
    let mut sender = connect(proxy).await;
    let res = sender.send_request(get("/api/health")).await.unwrap();
    assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
}
