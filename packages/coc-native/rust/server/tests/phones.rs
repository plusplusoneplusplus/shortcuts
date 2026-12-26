//! The ways in that pairings open (`phones`). The pairings themselves are
//! tried against a temporary home folder by coc's `rust-front-devices`
//! conformance test.

use std::sync::Arc;
use std::time::Duration;

use auth::pairing::PairingMode;
use coc_server::live_config::LiveConfig;
use coc_server::phone_ports::PhonePorts;
use coc_server::phones::WaysIn;
use coc_server::proxy::{Front, Readiness};
use hyper::header::HeaderValue;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::watch;

/// The port this server says it has; nothing listens there.
const MAIN: u16 = 4;

struct Setup {
    dir: tempfile::TempDir,
    ways: WaysIn,
    _ready: watch::Sender<Readiness>,
}

/// A server with the settings `serve`.
fn setup(serve: Value) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.yaml");
    std::fs::write(&config, json!({ "serve": serve }).to_string()).unwrap();
    let settings = LiveConfig::default();
    settings.open(config.to_str().unwrap(), None).unwrap();
    // What passes the gate finds nobody at this address.
    let (ready, starting) = watch::channel(Readiness::Ready(([127, 0, 0, 1], MAIN).into()));
    let ports = PhonePorts::default();
    let secret = HeaderValue::from_static("s");
    ports.connect(&Front::new(secret, starting, Arc::default(), Some(ports.gate())));
    let ways = WaysIn { settings: Some(settings), ports, identity: "id-1".into() };
    Setup { dir, ways, _ready: ready }
}

impl Setup {
    /// Opens the ports, with one for Dev Tunnel phones if `tunnel_port`.
    async fn open(&self, tunnel_port: bool) {
        let data = self.dir.path().to_owned();
        self.ways.ports.open(data, "127.0.0.1", MAIN, tunnel_port).await.unwrap();
    }
}

/// The status that somebody without a credential gets.
async fn status(port: u16, target: &str) -> String {
    status_of(port, target, "").await
}

/// The status that the phone with `credential` gets.
async fn status_of(port: u16, target: &str, credential: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = format!("GET {target} HTTP/1.1\r\nHost: phone\r\nConnection: close\r\nX-Coc-Device: {credential}\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = [0; 12];
    stream.read_exact(&mut answer).await.unwrap();
    String::from_utf8_lossy(&answer[9..]).into_owned()
}

#[tokio::test]
async fn the_pairing_port_is_open_until_the_last_pairing_ends() {
    let setup = setup(json!({ "serverName": "Box" }));
    // Not before the gate is on.
    setup.ways.door(PairingMode::Ssh).await.unwrap_err();
    setup.open(true).await;
    let door = setup.ways.door(PairingMode::Ssh).await.unwrap();
    assert_eq!((&*door.server_name, &*door.server_identity, door.port), ("Box", "id-1", MAIN));
    assert!(!door.user.is_empty());
    assert_eq!(status(door.pairing_port, "/api/health").await, "403");
    setup.ways.idle().await;
    // The task that serves the port closes it.
    let closed = async {
        while TcpStream::connect(("127.0.0.1", door.pairing_port)).await.is_ok() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), closed).await.expect("the port closes");
}

#[tokio::test]
async fn only_paired_phones_get_in_through_the_port_they_find_after_a_start() {
    let setup = setup(json!({}));
    let hash = Sha256::digest("secret");
    let secret_hash: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
    let phone = json!({
        "id": "p", "name": "p", "mode": "tunnel", "secretHash": secret_hash,
        "pairedAt": "2026-12-24T00:00:00.000Z", "lastSeenAt": "2026-12-24T00:00:00.000Z",
    });
    let devices = json!({ "devices": [phone] }).to_string();
    let list = setup.dir.path().join("devices.json");
    std::fs::write(&list, devices).unwrap();
    setup.open(true).await;
    let saved = std::fs::read(setup.dir.path().join("tunnel-phone.json")).unwrap();
    let port = serde_json::from_slice::<Value>(&saved).unwrap()["port"].clone();
    let door = setup.ways.door(PairingMode::Tunnel).await.unwrap();
    assert_eq!(port, door.phone_port);
    let port = door.phone_port;
    assert_eq!(status(port, "/").await, "401");
    for stranger in ["p wrong", "q secret", "p"] {
        assert_eq!(status_of(port, "/", stranger).await, "401", "{stranger}");
    }
    // Past the gate, where nothing is listening.
    assert_eq!(status_of(port, "/", "p secret").await, "502");
    // Removing the phone cuts it off at once.
    std::fs::write(&list, json!({ "devices": [] }).to_string()).unwrap();
    assert_eq!(status_of(port, "/", "p secret").await, "401");
}

#[tokio::test]
async fn dev_tunnel_phones_have_no_port_of_their_own_when_that_is_off() {
    let setup = setup(json!({}));
    setup.open(false).await;
    assert_eq!(setup.ways.door(PairingMode::Tunnel).await.unwrap().phone_port, 0);
}
