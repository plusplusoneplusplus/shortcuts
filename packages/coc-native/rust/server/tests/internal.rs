//! The internal channel in-process: authentication, loopback-only peers,
//! routing, the framing of results and errors, and a registered handler.

use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::time::Duration;

use coc_server::internal::{self, ChannelError, ErrorCode, Registry, Secret};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

const SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const STEP: Duration = Duration::from_secs(10);

async fn channel(registry: Registry) -> SocketAddr {
    let listener = internal::bind_loopback().await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(internal::serve(listener, Secret::new(SECRET), registry, watch::channel(None).0));
    addr
}

struct Answer {
    status: u16,
    version: Option<String>,
    body: Value,
}

/// One HTTP/1.1 request with `Connection: close`; `secrets` become one
/// `X-Coc-Front` header each.
async fn call(addr: SocketAddr, method: &str, path: &str, secrets: &[&str], body: &[u8]) -> Answer {
    call_declaring(addr, method, path, secrets, body, body.len()).await
}

/// [`call`] with a `Content-Length` that need not match the body sent.
async fn call_declaring(
    addr: SocketAddr,
    method: &str,
    path: &str,
    secrets: &[&str],
    body: &[u8],
    length: usize,
) -> Answer {
    let mut stream = tokio::time::timeout(STEP, TcpStream::connect(addr)).await.unwrap().unwrap();
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: {length}\r\n"
    );
    for secret in secrets {
        head.push_str(&format!("X-Coc-Front: {secret}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    let mut raw = Vec::new();
    tokio::time::timeout(STEP, stream.read_to_end(&mut raw)).await.unwrap().unwrap();
    let text = String::from_utf8(raw).unwrap();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    let version = head
        .lines()
        .find_map(|line| line.strip_prefix("x-coc-internal-version: "))
        .map(str::to_owned);
    Answer {
        status: head[9..12].parse().unwrap(),
        version,
        body: serde_json::from_str(body).unwrap(),
    }
}

fn error_code(answer: &Answer) -> &str {
    answer.body["error"]["code"].as_str().unwrap_or_else(|| panic!("no error in {}", answer.body))
}

#[tokio::test]
async fn ping_answers_with_the_secret() {
    let addr = channel(Registry::default()).await;
    let answer = call(addr, "POST", "/__coc_internal/v1/ping", &[SECRET], b"").await;
    assert_eq!(answer.status, 200, "{}", answer.body);
    assert_eq!(answer.version.as_deref(), Some("1"));
    assert_eq!(answer.body["result"]["protocol"], 1);
    assert_eq!(answer.body["result"]["server"], "coc-server");
}

/// Another front's child does not know the secret, so it cannot name itself.
#[tokio::test]
async fn takes_the_first_port_the_child_names() {
    let listener = internal::bind_loopback().await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = watch::channel(None);
    tokio::spawn(internal::serve(listener, Secret::new(SECRET), Registry::default(), tx));
    let path = "/__coc_internal/v1/listening";
    let wrong = "f".repeat(SECRET.len());
    assert_eq!(call(addr, "POST", path, &[&wrong], br#"{"port":4000}"#).await.status, 401);
    for body in [&b""[..], b"{}", br#"{"port":0}"#, br#"{"port":65536}"#, br#"{"port":"1"}"#] {
        let answer = call(addr, "POST", path, &[SECRET], body).await;
        assert_eq!(answer.status, 400, "{}", answer.body);
    }
    assert_eq!(*rx.borrow(), None);
    for body in [br#"{"port":4001}"#, br#"{"port":4002}"#] {
        assert_eq!(call(addr, "POST", path, &[SECRET], body).await.status, 200);
        assert_eq!(*rx.borrow(), Some(4001));
    }
}

#[tokio::test]
async fn refuses_requests_without_the_secret() {
    let addr = channel(Registry::default()).await;
    let wrong = "f".repeat(SECRET.len());
    let cases: [&[&str]; 5] = [&[], &[wrong.as_str()], &["short"], &[SECRET, SECRET], &[""]];
    for secrets in cases {
        let answer = call(addr, "POST", "/__coc_internal/v1/ping", secrets, b"{}").await;
        assert_eq!(answer.status, 401, "{secrets:?}");
        assert_eq!(error_code(&answer), "unauthenticated");
        assert!(!answer.body.to_string().contains(SECRET), "the secret is never echoed");
    }
    // Neither is a request with the secret that somebody forwarded.
    let forwarded = format!("{SECRET}\r\nX-Forwarded-For: 127.0.0.1");
    let answer = call(addr, "POST", "/__coc_internal/v1/ping", &[&forwarded], b"{}").await;
    assert_eq!(answer.status, 401);
    // Before routing: an unknown path without the secret is 401 too.
    let answer = call(addr, "GET", "/anything", &[], b"").await;
    assert_eq!(answer.status, 401);
}

#[tokio::test]
async fn a_refusal_reads_the_body_so_the_answer_arrives() {
    // Closing with unread request bytes resets the connection (always on
    // macOS), which loses the 401. A body near the drain limit makes that
    // likely everywhere, so repeat it.
    let addr = channel(Registry::default()).await;
    let body = vec![b' '; 60 * 1024];
    for _ in 0..20 {
        let answer = call(addr, "POST", "/__coc_internal/v1/ping", &[], &body).await;
        assert_eq!(answer.status, 401);
        let answer = call(addr, "GET", "/__coc_internal/v1/ping", &[SECRET], &body).await;
        assert_eq!(answer.status, 405);
    }
}

#[tokio::test]
async fn routes_and_frames_errors() {
    let addr = channel(Registry::default()).await;
    let cases = [
        ("POST", "/__coc_internal/v1/store/notes_index/search", &b"{}"[..], 404, "not_found"),
        ("POST", "/__coc_internal/v2/ping", b"", 404, "not_found"),
        ("POST", "/api/health", b"", 404, "not_found"),
        ("GET", "/__coc_internal/v1/ping", b"", 405, "method_not_allowed"),
        ("POST", "/__coc_internal/v1/ping", b"{not json", 400, "invalid_argument"),
    ];
    for (method, path, body, status, code) in cases {
        let answer = call(addr, method, path, &[SECRET], body).await;
        assert_eq!(answer.status, status, "{method} {path}: {}", answer.body);
        assert_eq!(error_code(&answer), code, "{method} {path}");
        assert_eq!(answer.version.as_deref(), Some("1"));
    }
    // Refused from its declared length, before any of it is read.
    let path = "/__coc_internal/v1/ping";
    let answer = call_declaring(addr, "POST", path, &[SECRET], b"", internal::MAX_BODY + 1).await;
    assert_eq!(answer.status, 413);
    assert_eq!(error_code(&answer), "too_large");
}

#[tokio::test]
async fn calls_a_registered_store_operation() {
    let mut registry = Registry::default();
    registry.register("comments", "echo", |body: Value| async move {
        match body.get("fail") {
            Some(_) => Err(ChannelError::new(ErrorCode::InvalidArgument, "asked to fail")),
            None => Ok(json!({ "echo": body })),
        }
    });
    let addr = channel(registry).await;
    let path = "/__coc_internal/v1/store/comments/echo";
    let answer = call(addr, "POST", path, &[SECRET], br#"{"a":[1,"x"]}"#).await;
    assert_eq!(answer.status, 200, "{}", answer.body);
    assert_eq!(answer.body, json!({ "result": { "echo": { "a": [1, "x"] } } }));
    let answer = call(addr, "POST", path, &[SECRET], br#"{"fail":true}"#).await;
    assert_eq!(answer.status, 400);
    assert_eq!(
        answer.body["error"],
        json!({ "code": "invalid_argument", "message": "asked to fail" })
    );
    let answer = call(addr, "POST", path, &[], br#"{}"#).await;
    assert_eq!(answer.status, 401, "a registered operation needs the secret too");
}

/// This machine's address on its default route, if it has one.
fn non_loopback_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

/// Even on a listener that other hosts could reach, a non-loopback peer is
/// refused, with or without the secret.
#[tokio::test]
async fn refuses_non_loopback_peers() {
    let Some(ip) = non_loopback_ip() else {
        eprintln!("skipped: no non-loopback address on this machine");
        return;
    };
    let listener = TcpListener::bind(("0.0.0.0", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(internal::serve(
        listener,
        Secret::new(SECRET),
        Registry::default(),
        watch::channel(None).0,
    ));
    let answer =
        call(SocketAddr::new(ip, port), "POST", "/__coc_internal/v1/ping", &[SECRET], b"").await;
    assert_eq!(answer.status, 403);
    assert_eq!(error_code(&answer), "permission_denied");
    let answer = call(
        SocketAddr::from(([127, 0, 0, 1], port)),
        "POST",
        "/__coc_internal/v1/ping",
        &[SECRET],
        b"",
    )
    .await;
    assert_eq!(answer.status, 200);
}
