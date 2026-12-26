//! What a page asks of another CoC server through this one (`remote_relay`):
//! what must stay refused.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use bytes::Bytes;
use coc_server::phone_ports::PhonePorts;
use coc_server::proxy::{Front, Readiness};
use coc_server::remote_relay::RemoteRelay;
use coc_server::services::Registry;
use http_body_util::{channel::Channel, combinators::BoxBody, BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::HeaderValue;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;

const STEP: Duration = Duration::from_secs(10);
const SOCKET: &str = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
                      Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";

type Seen = Arc<Mutex<Vec<String>>>;

/// A server that names itself and what it was asked. `…/Watch` streams until
/// the asker leaves, `/ws` echoes, and `/ws/none` refuses.
async fn server(name: &'static str, left: oneshot::Sender<()>) -> (SocketAddr, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (seen, left) = (Seen::default(), Arc::new(Mutex::new(Some(left))));
    let asked = seen.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (seen, left) = (seen.clone(), left.clone());
            let service = hyper::service::service_fn(move |req| {
                seen.lock().unwrap().push(format!("{} {}", req.method(), req.uri()));
                let left = left.clone();
                async move { Ok::<_, Infallible>(answer(name, req, left).await) }
            });
            let http = hyper::server::conn::http1::Builder::new();
            tokio::spawn(http.serve_connection(TokioIo::new(stream), service).with_upgrades());
        }
    });
    (address, asked)
}

async fn answer(
    name: &str,
    mut req: Request<Incoming>,
    left: Arc<Mutex<Option<oneshot::Sender<()>>>>,
) -> Response<BoxBody<Bytes, Infallible>> {
    let full = |text: String| Full::new(Bytes::from(text)).boxed();
    match req.uri().path() {
        "/rpc/coc.v1.EventService/Watch" => {
            let (mut sender, body) = Channel::<Bytes, Infallible>::new(1);
            tokio::spawn(async move {
                while sender.send_data(Bytes::from_static(b"heartbeat;")).await.is_ok() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                let _ = left.lock().unwrap().take().unwrap().send(());
            });
            Response::new(body.boxed())
        }
        "/ws" => {
            let upgraded = hyper::upgrade::on(&mut req);
            tokio::spawn(async move {
                let mut io = TokioIo::new(upgraded.await.unwrap());
                let mut bytes = [0; 5];
                io.read_exact(&mut bytes).await.unwrap();
                io.write_all(&bytes).await.unwrap();
            });
            let answer = Response::builder().status(101).header("connection", "upgrade");
            answer.header("upgrade", "websocket").body(full(String::new())).unwrap()
        }
        "/ws/none" => Response::builder().status(403).body(full("no".into())).unwrap(),
        _ => {
            let (parts, body) = req.into_parts();
            let headers: serde_json::Map<String, Value> = parts
                .headers
                .iter()
                .map(|(name, value)| (name.to_string(), json!(value.to_str().unwrap())))
                .collect();
            let body = body.collect().await.unwrap().to_bytes();
            let said = json!({ "server": name, "path": parts.uri.to_string(), "headers": headers,
                               "body": String::from_utf8_lossy(&body) });
            Response::builder()
                .header("content-type", "application/json")
                .header("set-cookie", "upstream=secret")
                .header("access-control-allow-origin", "*")
                .body(full(said.to_string()))
                .unwrap()
        }
    }
}

struct Setup {
    /// This server's public port, and the one for phones from a Dev Tunnel.
    port: u16,
    phones: u16,
    remote: SocketAddr,
    asked: Seen,
    /// What reached the server behind this one.
    behind: Seen,
    known: Arc<Mutex<Vec<String>>>,
    left: oneshot::Receiver<()>,
    _kept: (watch::Sender<Readiness>, tempfile::TempDir),
}

impl Setup {
    async fn new() -> Self {
        Self::with(true).await
    }

    async fn with(gated: bool) -> Self {
        let (leave, left) = oneshot::channel();
        let (remote, asked) = server("other", leave).await;
        let (node, behind) = server("this", oneshot::channel().0).await;
        // Node's list may end an address with slashes; a page never does.
        let known = Arc::new(Mutex::new(vec![format!("http://{remote}/")]));
        let addresses = known.clone();
        let mut registry = Registry::default();
        registry.relay_with(RemoteRelay::new(move || addresses.lock().unwrap().clone()));
        let local = Arc::new(OnceLock::new());
        let _ = local.set(registry);

        let (ready, starting) = watch::channel(Readiness::Ready(node));
        let ports = PhonePorts::with_address(|| None);
        let gate = gated.then(|| ports.gate());
        let front = Front::new(HeaderValue::from_static("s"), starting, local, gate);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        ports.connect(&front);
        tokio::spawn(front.serve(listener, None, CancellationToken::new(), Duration::ZERO));

        let data = tempfile::tempdir().unwrap();
        let secret: String =
            Sha256::digest("secret").iter().map(|byte| format!("{byte:02x}")).collect();
        let at = "2026-12-24T00:00:00.000Z";
        let phone = json!({ "id": "phone", "name": "phone", "mode": "tunnel", "secretHash": secret,
                            "pairedAt": at, "lastSeenAt": at });
        let devices = json!({ "devices": [phone] }).to_string();
        std::fs::write(data.path().join("devices.json"), devices).unwrap();
        ports.open(data.path().to_owned(), "127.0.0.1", port, true).await.unwrap();
        let phones = ports.tunnel().await.unwrap();
        Self { port, phones, remote, asked, behind, known, left, _kept: (ready, data) }
    }

    fn path(&self, path: &str) -> String {
        format!("/remote/http%3A%2F%2F127.0.0.1%3A{}{path}", self.remote.port())
    }

    async fn ask(&self, path: &str, headers: &str) -> Answer {
        ask(self.port, "GET", &self.path(path), headers, "").await
    }

    /// Nobody was asked anything.
    fn untouched(&self) {
        assert_eq!(*self.asked.lock().unwrap(), [""; 0]);
        assert_eq!(*self.behind.lock().unwrap(), [""; 0]);
    }
}

#[derive(Debug)]
struct Answer {
    status: u16,
    head: String,
    body: String,
}

impl Answer {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap()
    }
}

async fn open(port: u16, method: &str, target: &str, headers: &str, body: &str) -> TcpStream {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = format!(
        "{method} {target} HTTP/1.1\r\nHost: coc.example:4000\r\n{headers}Content-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    stream
}

async fn head(stream: &mut TcpStream) -> String {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(tokio::time::timeout(STEP, stream.read_u8()).await.unwrap().unwrap());
    }
    String::from_utf8(head).unwrap().to_ascii_lowercase()
}

async fn ask(port: u16, method: &str, target: &str, headers: &str, body: &str) -> Answer {
    let closes = if headers.contains("Connection:") { "" } else { "Connection: close\r\n" };
    let mut stream = open(port, method, target, &format!("{closes}{headers}"), body).await;
    let head = head(&mut stream).await;
    let status = head[9..12].parse().unwrap();
    let length = head.split("content-length: ").nth(1).and_then(|rest| rest.lines().next());
    let mut body = vec![0; length.map_or(0, |length| length.parse().unwrap())];
    tokio::time::timeout(STEP, stream.read_exact(&mut body)).await.unwrap().unwrap();
    Answer { status, head, body: String::from_utf8(body).unwrap() }
}

#[tokio::test]
async fn passes_calls_on_without_credentials() {
    let setup = Setup::new().await;
    let headers = "Content-Type: application/json\r\nConnect-Protocol-Version: 1\r\n\
                   Origin: http://coc.example:4000\r\nCookie: local=secret\r\n\
                   Authorization: Bearer local\r\nX-Forwarded-For: 1.2.3.4\r\nX-Coc-Front: s\r\n\
                   X-Coc-Device: phone secret\r\n";
    let target = setup.path("/rpc/coc.v1.ChatService/GetChat?read=1&x=%2F");
    let answer = ask(setup.port, "POST", &target, headers, r#"{"id":"chat"}"#).await;
    assert_eq!(answer.status, 200, "{answer:?}");
    let got = answer.json();
    assert_eq!(got["server"], "other");
    assert_eq!(got["path"], "/rpc/coc.v1.ChatService/GetChat?read=1&x=%2F");
    assert_eq!(got["body"], r#"{"id":"chat"}"#);
    let expected = json!({
        "content-type": "application/json", "connect-protocol-version": "1", "x-coc-phone": "1",
        "transfer-encoding": "chunked", "host": setup.remote.to_string(),
    });
    assert_eq!(got["headers"], expected);
    for kept in ["set-cookie", "access-control-"] {
        assert!(!answer.head.contains(kept), "{}", answer.head);
    }
    assert_eq!(*setup.behind.lock().unwrap(), [""; 0]);
}

/// The other server's answer to a `HEAD` doesn't get a length it didn't say.
#[tokio::test]
async fn a_head_answer_says_only_what_the_other_server_said() {
    let setup = Setup::new().await;
    let target = setup.path("/rpc/coc.v1.EventService/Watch");
    let mut stream = open(setup.port, "HEAD", &target, "", "").await;
    let head = head(&mut stream).await;
    assert!(head.starts_with("http/1.1 200"), "{head}");
    assert!(!head.contains("content-length"), "{head}");
}

#[tokio::test]
async fn says_that_a_phone_asks_only_when_one_does() {
    let setup = Setup::new().await;
    let mark = |answer: Answer| answer.json()["headers"]["x-coc-phone"].clone();
    let plain = setup.ask("/api/health", "").await;
    assert_eq!(plain.json()["headers"], json!({ "host": setup.remote.to_string() }));
    // One that another server relays, too; naming it a hop's header hides nothing.
    let hidden = "X-Coc-Phone: 1\r\nConnection: close, x-coc-phone\r\n";
    assert_eq!(mark(setup.ask("/api/health", hidden).await), "1");
}

#[tokio::test]
async fn streams_until_the_asker_leaves() {
    let mut setup = Setup::new().await;
    let target = setup.path("/rpc/coc.v1.EventService/Watch");
    let mut stream = open(setup.port, "POST", &target, "", "{}").await;
    assert!(head(&mut stream).await.starts_with("http/1.1 200"));
    let mut first = [0; 13];
    tokio::time::timeout(STEP, stream.read_exact(&mut first)).await.unwrap().unwrap();
    assert!(String::from_utf8_lossy(&first).contains("heartbeat"));
    drop(stream);
    tokio::time::timeout(STEP, &mut setup.left).await.unwrap().unwrap();
}

#[tokio::test]
async fn passes_sockets_on() {
    let setup = Setup::new().await;
    let headers = format!("{SOCKET}Origin: http://coc.example:4000\r\n");
    let target = setup.path("/ws?workspace=other");
    let mut stream = open(setup.port, "GET", &target, &headers, "").await;
    assert!(head(&mut stream).await.starts_with("http/1.1 101"));
    stream.write_all(b"hello").await.unwrap();
    let mut echo = [0; 5];
    tokio::time::timeout(STEP, stream.read_exact(&mut echo)).await.unwrap().unwrap();
    assert_eq!(&echo, b"hello");
    assert_eq!(*setup.asked.lock().unwrap(), ["GET /ws?workspace=other"]);
    let refused = ask(setup.port, "GET", &setup.path("/ws/none"), SOCKET, "").await;
    assert_eq!(refused.status, 502, "{refused:?}");
}

#[tokio::test]
async fn refuses_other_web_pages() {
    let setup = Setup::new().await;
    for origin in [
        "https://untrusted.example",
        "http://coc.example:4001",
        "https://coc.example:4000",
        "http://coc.example",
        "http://localhost:4000",
        "null",
        "http://coc.example:4000\r\nOrigin: http://coc.example:4000",
    ] {
        for kind in ["", SOCKET] {
            let headers = format!("{kind}Origin: {origin}\r\n");
            let answer = setup.ask("/ws", &headers).await;
            assert_eq!(answer.status, 403, "{origin}");
            assert!(!answer.head.contains("access-control-"), "{}", answer.head);
        }
    }
    setup.untouched();
}

#[tokio::test]
async fn reaches_only_the_api_of_known_servers() {
    let setup = Setup::new().await;
    let status = |target: String| async move {
        let plain = ask(setup.port, "GET", &target, "", "").await.status;
        let socket = ask(setup.port, "GET", &target, SOCKET, "").await.status;
        assert_eq!(plain, socket, "{target}");
        plain
    };
    let port = setup.remote.port();
    for other in [
        // Another name, port, scheme or folder of that computer is another address.
        format!("http://localhost:{port}"),
        "http://127.0.0.1:1".into(),
        format!("https://127.0.0.1:{port}"),
        format!("http://127.0.0.1:{port}/"),
        format!("http://127.0.0.1:{port}/x"),
        "http://169.254.169.254".into(),
    ] {
        let named: String = url::form_urlencoded::byte_serialize(other.as_bytes()).collect();
        assert_eq!(status(format!("/remote/{named}/api/health")).await, 404, "{other}");
    }
    for invalid in [
        format!("/remote/http%3A%2F%2Fuser%40127.0.0.1%3A{port}/api/health"),
        "/remote/file%3A%2F%2F%2Fetc/api/health".into(),
        "/remote/".into(),
        setup.path(""),
        setup.path("/"),
        setup.path("/index.html"),
        setup.path("/mcp"),
        setup.path("/__coc_internal/v1/query/x"),
        setup.path("/api/../mcp"),
        setup.path("/api/%2e%2e/mcp"),
        setup.path("/api/..%5cmcp"),
        setup.path("/remote/x/api/y"),
    ] {
        assert_eq!(status(invalid.clone()).await, 400, "{invalid}");
    }
    // A server that was removed or lost its connection is no longer reached.
    setup.known.lock().unwrap().clear();
    assert_eq!(status(setup.path("/api/health")).await, 404);
    setup.untouched();
}

#[tokio::test]
async fn phones_pass_the_gate_first() {
    let setup = Setup::new().await;
    const PHONE: &str = "X-Coc-Device: phone secret\r\n";
    let status = |path: &str, headers: String| {
        let target = setup.path(path);
        async move { ask(setup.phones, "GET", &target, &headers, "").await.status }
    };
    for kind in ["", SOCKET] {
        assert_eq!(status("/ws", kind.into()).await, 401);
        let wrong = format!("{kind}X-Coc-Device: phone wrong\r\n");
        assert_eq!(status("/ws", wrong).await, 401);
        for never in ["ListDevices", "CreateDevice", "CreatePairing"] {
            let path = format!("/rpc/coc.v1.ServerService/{never}");
            assert_eq!(status(&path, format!("{kind}{PHONE}")).await, 403, "{never}");
        }
        let foreign = format!("{kind}{PHONE}Origin: https://untrusted.example\r\n");
        assert_eq!(status("/ws", foreign).await, 403);
    }
    setup.untouched();
    let answer = ask(setup.phones, "GET", &setup.path("/api/health"), PHONE, "").await;
    let headers = &answer.json()["headers"];
    assert_eq!((&headers["x-coc-phone"], &headers["x-coc-device"]), (&json!("1"), &Value::Null));
}

/// Where Node has the phone gate, it judges who asks.
#[tokio::test]
async fn leaves_phones_to_node_without_the_gate() {
    let setup = Setup::with(false).await;
    let answer = setup.ask("/api/health", "X-Coc-Phone: 1\r\n").await;
    assert_eq!(answer.json()["server"], "this");
    assert_eq!(setup.ask("/api/health", "").await.json()["server"], "other");
}

#[tokio::test]
async fn a_server_that_is_gone_is_an_error() {
    let setup = Setup::new().await;
    // Bound but not listening: it refuses connections, and no other test can
    // take the port while it is held (a dropped listener's port could be).
    let gone = tokio::net::TcpSocket::new_v4().unwrap();
    gone.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let gone = gone.local_addr().unwrap().port();
    let addresses = [format!("http://127.0.0.1:{gone}"), format!("https://{}", setup.remote)];
    *setup.known.lock().unwrap() = addresses.to_vec();
    for address in addresses {
        let named: String = url::form_urlencoded::byte_serialize(address.as_bytes()).collect();
        for kind in ["", SOCKET] {
            let target = format!("/remote/{named}/api/health");
            let answer = ask(setup.port, "GET", &target, kind, "").await;
            assert_eq!(answer.status, 502);
            assert_eq!(answer.json(), json!({ "error": "Remote server could not be reached" }));
        }
    }
}
