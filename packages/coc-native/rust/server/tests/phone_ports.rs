//! The phones' ports and their gate (`phone_ports`) in front of a stand-in Node
//! server that names what reached it.

use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::atomic::{AtomicU16, Ordering::Relaxed};
use std::sync::Arc;
use std::time::Duration;

use coc_server::internal::Registry;
use coc_server::phone_ports::PhonePorts;
use coc_server::proxy::{Front, Readiness};
use http_body_util::{BodyExt, Full};
use hyper::header::HeaderValue;
use hyper::{HeaderMap, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

const TAILSCALE: &str = "X-Coc-Device: dev-ts secret\r\n";
const TUNNEL: &str = "X-Coc-Device: dev-tunnel secret\r\n";
const SERVICE: &str = "/rpc/coc.v1.ServerService";

/// Answers `Node: <path> <what marks a phone>` once it has the whole request.
async fn node() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let service = hyper::service::service_fn(|req| async move {
                let (req, body) = hyper::Request::<hyper::body::Incoming>::into_parts(req);
                let _ = body.collect().await;
                let mark = |name: &str| req.headers.get(name).map(|v| v.to_str().unwrap());
                let (device, relayed) = (mark("x-coc-device"), mark("x-coc-phone"));
                let text = format!("Node: {} {device:?} {relayed:?}", req.uri);
                Ok::<_, Infallible>(Response::new(Full::new(bytes::Bytes::from(text))))
            });
            let http = hyper::server::conn::http1::Builder::new();
            tokio::spawn(http.serve_connection(TokioIo::new(stream), service));
        }
    });
    address
}

/// A free port with free ones after it, below those that systems hand out, so
/// that no other test gets it in the meantime.
async fn free_port() -> u16 {
    static NEXT: AtomicU16 = AtomicU16::new(0);
    loop {
        let port = 20_000 + (std::process::id() % 400) as u16 * 25 + NEXT.fetch_add(25, Relaxed);
        if TcpListener::bind(("127.0.0.1", port)).await.is_ok() {
            return port;
        }
    }
}

struct Doors {
    ports: Registry,
    /// The port CoC says it has.
    main: u16,
    data: tempfile::TempDir,
    _ready: watch::Sender<Readiness>,
}

fn devices(data: &Path, modes: &[(&str, &str)]) {
    let secret_hash: String =
        Sha256::digest("secret").iter().map(|byte| format!("{byte:02x}")).collect();
    let at = "2026-12-24T00:00:00.000Z";
    let devices: Vec<Value> = modes
        .iter()
        .map(|(id, mode)| {
            json!({ "id": id, "name": id, "mode": mode, "secretHash": secret_hash,
                    "pairedAt": at, "lastSeenAt": at })
        })
        .collect();
    std::fs::write(data.join("devices.json"), json!({ "devices": devices }).to_string()).unwrap();
}

impl Doors {
    async fn new(address: fn() -> Option<Ipv4Addr>) -> Self {
        let (ready, starting) = watch::channel(Readiness::Ready(node().await));
        let ports = PhonePorts::with_address(address);
        ports.connect(&Front::new(
            HeaderValue::from_static("s"),
            starting,
            Arc::default(),
            Some(ports.gate()),
        ));
        let mut registry = Registry::default();
        ports.register(&mut registry);
        let main = free_port().await;
        let data = tempfile::tempdir().unwrap();
        Self { ports: registry, main, data, _ready: ready }
    }

    async fn open(address: fn() -> Option<Ipv4Addr>) -> Self {
        let doors = Self::new(address).await;
        devices(doors.data.path(), &[("dev-ts", "tailscale"), ("dev-tunnel", "tunnel")]);
        doors.call("open", doors.options("127.0.0.9")).await.unwrap();
        doors
    }

    fn options(&self, host: &str) -> Value {
        json!({ "dataDir": self.data.path(), "host": host, "port": self.main, "tunnelPort": true })
    }

    async fn call(&self, op: &str, body: Value) -> Result<Value, String> {
        let handler = self.ports.get("phone_ports", op).unwrap();
        handler(body).await.map_err(|error| error.message)
    }

    async fn port(&self, op: &str) -> u16 {
        let answer = self.call(op, Value::Null).await.unwrap();
        answer["port"].as_u64().or(answer.as_u64()).unwrap() as u16
    }

    fn saved(&self, file: &str) -> Option<Value> {
        let text = std::fs::read(self.data.path().join(file)).ok()?;
        Some(serde_json::from_slice(&text).unwrap())
    }
}

fn here() -> Option<Ipv4Addr> {
    Some(Ipv4Addr::LOCALHOST)
}

fn nowhere() -> Option<Ipv4Addr> {
    None
}

/// The whole answer to one request, as text.
async fn ask(port: u16, target: &str, headers: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let headers = if headers.contains("Connection:") {
        headers.to_owned()
    } else {
        format!("Connection: close\r\n{headers}")
    };
    let request = format!("GET {target} HTTP/1.1\r\nHost: phone\r\n{headers}\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = vec![0; 4096];
    let mut read = 0;
    let end = async {
        while let Ok(more @ 1..) = stream.read(&mut answer[read..]).await {
            read += more;
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(2), end).await;
    String::from_utf8_lossy(&answer[..read]).into_owned()
}

/// `200`, `401`…
async fn status(port: u16, target: &str, headers: &str) -> u16 {
    ask(port, target, headers).await[9..12].parse().unwrap()
}

#[tokio::test]
async fn the_dev_tunnel_port_lets_in_its_own_phones_only() {
    let doors = Doors::open(nowhere).await;
    let port = doors.port("tunnel").await;
    assert_eq!(status(port, "/", "").await, 401);
    assert_eq!(status(port, "/", TAILSCALE).await, 401);
    assert_eq!(status(port, "/", "X-Coc-Device: dev-tunnel wrong\r\n").await, 401);
    assert_eq!(status(port, "/", TUNNEL).await, 200);
    // What two headers say together is no credential.
    assert_eq!(status(port, "/", &TUNNEL.repeat(2)).await, 401);
    for open in ["CreateDevice", "RenewTunnelAccess"] {
        assert_eq!(status(port, &format!("{SERVICE}/{open}"), "").await, 200);
    }
    for never in ["ListDevices", "CreatePairing", "DeletePairing", "DeleteDevice"] {
        assert_eq!(status(port, &format!("{SERVICE}/{never}"), TUNNEL).await, 403);
    }
    assert_eq!(status(port, "/rpc//coc.v1.ServerService/%4cistDevices", TUNNEL).await, 403);
    // Removing the phone cuts it off.
    devices(doors.data.path(), &[]);
    assert_eq!(status(port, "/", TUNNEL).await, 401);
}

#[tokio::test]
async fn a_phone_cannot_drop_its_mark() {
    let doors = Doors::open(nowhere).await;
    let port = doors.port("tunnel").await;
    let hidden =
        format!("{TUNNEL}X-Coc-Phone: 1\r\nConnection: close, x-coc-device, X-Coc-Phone\r\n");
    let answer = ask(port, "/", &hidden).await;
    assert!(answer.ends_with(r#"Node: / Some("dev-tunnel secret") Some("1")"#), "{answer}");
}

#[tokio::test]
async fn relayed_requests_pass_the_gate_again() {
    let doors = Doors::open(here).await;
    let relay = "/remote/http%3A%2F%2F127.0.0.1%3A4001";
    for (op, phone) in [("tunnel", TUNNEL), ("tailnet", TAILSCALE)] {
        let port = doors.port(op).await;
        assert_eq!(status(port, &format!("{relay}/api/health"), "").await, 401);
        assert_eq!(status(port, &format!("{relay}/api/health"), phone).await, 200);
        for method in ["ListDevices", "DeleteDevice", "CreateDevice", "renewtunnelaccess?x"] {
            let target = format!("{relay}{SERVICE}/{method}");
            assert_eq!(status(port, &target, phone).await, 403, "{method}");
        }
        assert_eq!(status(port, &format!("{relay}/api/x?a=/CreateDevice"), phone).await, 403);
        assert_eq!(status(port, &format!("{relay}/api/%5c..%5crpc"), phone).await, 403);
        assert_eq!(status(port, "/remote/nothing", phone).await, 403);
        // The target's scheme and host change nothing about the path.
        let absolute = format!("http://phone{relay}{SERVICE}/ListDevices");
        assert_eq!(status(port, &absolute, phone).await, 403);
    }
}

#[tokio::test]
async fn refusals_say_why() {
    let doors = Doors::open(nowhere).await;
    let port = doors.port("tunnel").await;
    let answer = ask(port, "/", "").await;
    assert!(answer.contains("content-type: application/json\r\n"), "{answer}");
    assert!(answer
        .ends_with(r#"{"code":"unauthenticated","message":"pair this phone with CoC first"}"#));
    let answer = ask(port, &format!("{SERVICE}/ListDevices"), TUNNEL).await;
    assert!(answer.ends_with(r#"{"code":"permission_denied","message":"phones cannot call this"}"#));
    for bad in ["/%", "/%zz", "/%ff", "/a%00b"] {
        let answer = ask(port, bad, "").await;
        assert!(answer.starts_with("HTTP/1.1 400"), "{answer}");
        assert!(answer.ends_with(r#"{"error":"Invalid request address"}"#), "{answer}");
    }
    let socket = "Connection: Upgrade\r\nUpgrade: websocket\r\n";
    for (target, code) in [("/ws", 401), ("/%", 400)] {
        let answer = ask(port, target, socket).await;
        assert!(answer.starts_with(&format!("HTTP/1.1 {code}")), "{answer}");
        assert!(answer.contains("connection: close\r\n") && answer.ends_with("\r\n\r\n"));
    }
    // An open call is still no way to a WebSocket on the pairing port.
    let port = doors.port("pairing").await;
    assert_eq!(status(port, &format!("{SERVICE}/CreateDevice"), socket).await, 403);
}

#[tokio::test]
async fn the_pairing_port_serves_one_call_until_it_closes() {
    let doors = Doors::open(nowhere).await;
    let port = doors.port("pairing").await;
    assert_eq!(doors.port("pairing").await, port);
    assert_eq!(status(port, &format!("{SERVICE}/CreateDevice"), "").await, 200);
    for refused in ["/", "/rpc/coc.v1.ServerService/RenewTunnelAccess", "/remote/x/api/y"] {
        assert_eq!(status(port, refused, TAILSCALE).await, 403);
        assert_eq!(status(port, refused, TUNNEL).await, 403);
    }
    let idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    doors.call("close-pairing", Value::Null).await.unwrap();
    let mut buffer = [0; 1];
    let mut idle = tokio::io::BufReader::new(idle);
    let ended = tokio::time::timeout(Duration::from_secs(5), idle.read(&mut buffer)).await;
    assert!(matches!(ended, Ok(Ok(0) | Err(_))), "an idle connection is closed");
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    // The next pairing opens one again.
    doors.port("pairing").await;
}

#[tokio::test]
async fn the_tailnet_port_stands_in_for_coc_s_own() {
    let doors = Doors::open(here).await;
    let taken = TcpListener::bind(("127.0.0.1", doors.main)).await.unwrap();
    let port = doors.port("tailnet").await;
    assert!(port > doors.main);
    assert_eq!(doors.saved("tailnet.json"), Some(json!({ "port": port })));
    assert_eq!(status(port, "/", "").await, 401);
    assert_eq!(status(port, "/", TUNNEL).await, 401);
    assert_eq!(status(port, "/", TAILSCALE).await, 200);
    // Renewing is for Dev Tunnel phones.
    assert_eq!(status(port, &format!("{SERVICE}/RenewTunnelAccess"), "").await, 401);
    assert_eq!(status(port, &format!("{SERVICE}/CreateDevice"), "").await, 200);
    drop(taken);
}

#[tokio::test]
async fn a_port_saved_by_a_run_elsewhere_is_dropped() {
    let doors = Doors::new(here).await;
    std::fs::write(doors.data.path().join("tailnet.json"), r#"{"port":1}"#).unwrap();
    devices(doors.data.path(), &[]);
    doors.call("open", doors.options("127.0.0.9")).await.unwrap();
    assert_eq!(doors.port("tailnet").await, doors.main);
    assert_eq!(doors.saved("tailnet.json"), None);
}

#[tokio::test]
async fn no_tailnet_port_of_its_own_where_the_public_one_is_reachable() {
    for host in ["0.0.0.0", "::", "127.0.0.1"] {
        let doors = Doors::new(here).await;
        doors.call("open", doors.options(host)).await.unwrap();
        assert_eq!(doors.port("tailnet").await, doors.main);
        assert!(TcpStream::connect(("127.0.0.1", doors.main)).await.is_err());
    }
    let doors = Doors::open(nowhere).await;
    let error = doors.call("tailnet", Value::Null).await.unwrap_err();
    assert_eq!(error, "Tailscale is not running on this server");
}

#[tokio::test]
async fn paired_phones_find_their_ports_after_a_restart() {
    let doors = Doors::new(nowhere).await;
    let kept = free_port().await;
    let saved = json!({ "port": kept }).to_string();
    std::fs::write(doors.data.path().join("tunnel-phone.json"), saved).unwrap();
    devices(doors.data.path(), &[("dev-tunnel", "tunnel")]);
    doors.call("open", doors.options("127.0.0.9")).await.unwrap();
    assert_eq!(status(kept, "/", TUNNEL).await, 200);
    assert_eq!(doors.port("tunnel").await, kept);
    // Opening again changes nothing, and never to another folder.
    doors.call("open", doors.options("127.0.0.9")).await.unwrap();
    doors.call("open", doors.options("127.0.0.8")).await.unwrap_err();
}

#[tokio::test]
async fn nothing_opens_or_passes_before_node_has_named_the_folder() {
    let doors = Doors::new(here).await;
    for op in ["tailnet", "pairing", "tunnel"] {
        doors.call(op, Value::Null).await.unwrap_err();
    }
    let peer = "100.64.0.7:5000".parse().unwrap();
    let gate = PhonePorts::default().gate();
    let create = format!("{SERVICE}/CreateDevice").parse().unwrap();
    let refusal = gate.refusal(None, peer, &create, &HeaderMap::new(), false).unwrap();
    assert_eq!(refusal.status(), 403);
}

/// On the public port only tailnet clients are phones.
#[tokio::test]
async fn the_public_port_checks_tailnet_clients() {
    let ports = PhonePorts::with_address(nowhere);
    let mut registry = Registry::default();
    ports.register(&mut registry);
    let data = tempfile::tempdir().unwrap();
    devices(data.path(), &[("dev-ts", "tailscale")]);
    let options =
        json!({ "dataDir": data.path(), "host": "0.0.0.0", "port": 4000, "tunnelPort": false });
    registry.get("phone_ports", "open").unwrap()(options).await.unwrap();
    let gate = ports.gate();
    let ask = |peer: &str, credential: Option<&'static str>| {
        let mut headers = HeaderMap::new();
        if let Some(credential) = credential {
            headers.insert("x-coc-device", HeaderValue::from_static(credential));
        }
        let answer =
            gate.refusal(None, peer.parse().unwrap(), &"/".parse().unwrap(), &headers, false);
        answer.map(|answer| answer.status().as_u16())
    };
    for phone in ["100.64.0.7:1", "[::ffff:100.100.1.2]:1", "[fd7a:115c:a1e0::5]:1"] {
        assert_eq!(ask(phone, None), Some(401), "{phone}");
        assert_eq!(ask(phone, Some("dev-ts secret")), None, "{phone}");
    }
    for other in ["127.0.0.1:1", "[::1]:1", "192.168.1.7:1", "100.128.0.1:1"] {
        assert_eq!(ask(other, None), None, "{other}");
    }
}

/// The request that ends the last pairing is answered before its port closes.
#[tokio::test]
async fn a_closing_pairing_port_answers_the_request_it_is_at() {
    let doors = Doors::open(nowhere).await;
    let port = doors.port("pairing").await;
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request =
        format!("POST {SERVICE}/CreateDevice HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{{");
    stream.write_all(request.as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    doors.call("close-pairing", Value::Null).await.unwrap();
    stream.write_all(b"}").await.unwrap();
    let mut answer = String::new();
    let read = tokio::time::timeout(Duration::from_secs(5), stream.read_to_string(&mut answer));
    read.await.unwrap().unwrap();
    assert!(answer.contains("Node: /rpc/coc.v1.ServerService/CreateDevice"), "{answer}");
}
