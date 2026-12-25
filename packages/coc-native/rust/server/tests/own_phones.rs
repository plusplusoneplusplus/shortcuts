//! The ways in for phones when no Node server runs. The pairings themselves are
//! tried against a temporary home folder by coc's `rust-front-devices`
//! conformance test: opening them reads `~/.ssh/authorized_keys`.

use std::sync::Arc;

use coc_base::store_owner::StoreOwners;
use coc_server::own_answers::OwnAnswers;
use coc_server::proxy::{Front, Readiness};
use coc_server::rpc::{self, Upstream};
use coc_server::stores::Stores;
use coc_server::without_node::stand_in;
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
    own: Arc<OwnAnswers>,
    node: Upstream,
    _ready: watch::Sender<Readiness>,
}

/// A server with the settings `serve`, which has the phones' ports if `ports`.
async fn setup(serve: Value, ports: bool) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap().to_owned();
    let config = dir.path().join("config.yaml");
    std::fs::write(&config, json!({ "serve": serve }).to_string()).unwrap();
    let config = config.to_str().unwrap().to_owned();
    let on = |name: &str| match name {
        "COC_STORE_OWNER_SETTINGS" => true,
        "COC_STORE_OWNER_PHONE_PORTS" => ports,
        _ => false,
    };
    let owners = StoreOwners::from_env(|name| on(name).then(|| "server".to_owned()));
    let stores = Stores::for_owners(&owners.unwrap());
    stores.settings.as_ref().unwrap().open(&config, None).unwrap();
    // What passes the gate finds nobody at this address.
    let (ready, starting) = watch::channel(Readiness::Ready(([127, 0, 0, 1], MAIN).into()));
    if let Some(ports) = &stores.phone_ports {
        let secret = HeaderValue::from_static("s");
        ports.connect(&Front::new(secret, starting, Arc::default(), Some(ports.gate())));
    }
    let (host, queues) = ("127.0.0.1".to_owned(), Default::default());
    let own =
        OwnAnswers::new(stores, Arc::default(), (data, config), host, dir.path(), queues).unwrap();
    let own = Arc::new(own);
    let addr = stand_in(Arc::clone(&own)).await.unwrap();
    let node = Upstream { addr, secret: HeaderValue::from_static("s") };
    Setup { dir, own, node, _ready: ready }
}

impl Setup {
    async fn door(&self, mode: &str) -> Result<Value, String> {
        let door = rpc::query(&self.node, "pairing-door", &json!({ "mode": mode })).await;
        door.map_err(|error| format!("{error:?}"))
    }
}

/// The status that somebody without a credential gets.
async fn status(port: u64, target: &str) -> String {
    status_of(port, target, "").await
}

/// The status that the phone with `credential` gets.
async fn status_of(port: u64, target: &str, credential: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port as u16)).await.unwrap();
    let request = format!("GET {target} HTTP/1.1\r\nHost: phone\r\nConnection: close\r\nX-Coc-Device: {credential}\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = [0; 12];
    stream.read_exact(&mut answer).await.unwrap();
    String::from_utf8_lossy(&answer[9..]).into_owned()
}

#[tokio::test]
async fn the_pairing_port_is_open_until_the_last_pairing_ends() {
    let setup = setup(json!({ "serverName": "Box" }), true).await;
    setup.own.open_phones(MAIN).await.unwrap();
    let door = setup.door("ssh").await.unwrap();
    assert_eq!((&door["serverName"], &door["port"]), (&json!("Box"), &json!(MAIN)));
    assert!(door["serverIdentity"].as_str().is_some_and(|id| !id.is_empty()));
    assert!(door["user"].as_str().is_some_and(|user| !user.is_empty()));
    let port = door["pairingPort"].as_u64().unwrap();
    assert_eq!(status(port, "/api/health").await, "403");
    rpc::send_event(&setup.node, "pairing-idle", &json!({})).await;
    assert!(TcpStream::connect(("127.0.0.1", port as u16)).await.is_err());
}

#[tokio::test]
async fn only_paired_phones_get_in_through_the_port_they_find_after_a_start() {
    let setup = setup(json!({}), true).await;
    let hash = Sha256::digest("secret");
    let secret_hash: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
    let phone = json!({
        "id": "p", "name": "p", "mode": "tunnel", "secretHash": secret_hash,
        "pairedAt": "2026-12-24T00:00:00.000Z", "lastSeenAt": "2026-12-24T00:00:00.000Z",
    });
    let devices = json!({ "devices": [phone] }).to_string();
    let list = setup.dir.path().join("devices.json");
    std::fs::write(&list, devices).unwrap();
    setup.own.open_phones(MAIN).await.unwrap();
    let saved = std::fs::read(setup.dir.path().join("tunnel-phone.json")).unwrap();
    let port = serde_json::from_slice::<Value>(&saved).unwrap()["port"].clone();
    assert_eq!(setup.door("tunnel").await.unwrap()["phonePort"], port);
    let port = port.as_u64().unwrap();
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
    let setup = setup(json!({ "devTunnelPhonePortEnabled": false }), true).await;
    setup.own.open_phones(MAIN).await.unwrap();
    assert_eq!(setup.door("tunnel").await.unwrap()["phonePort"], Value::Null);
}

#[tokio::test]
async fn no_way_in_without_the_gate() {
    let setup = setup(json!({}), false).await;
    setup.own.open_phones(MAIN).await.unwrap();
    for mode in ["ssh", "tunnel", "tailscale"] {
        let error = setup.door(mode).await.unwrap_err();
        assert!(error.contains("phones need COC_STORE_OWNER_PHONE_PORTS=server"), "{error}");
    }
    let setup = self::setup(json!({}), true).await;
    // Not before the gate is on, and never for something unknown.
    setup.door("ssh").await.unwrap_err();
    setup.own.open_phones(MAIN).await.unwrap();
    setup.door("carrier-pigeon").await.unwrap_err();
}
