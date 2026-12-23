//! Phone pairing (`COC_STORE_OWNER_PAIRINGS=server`): the open pairing
//! windows, the one-time SSH keys in `authorized_keys` and the list of paired
//! phones, `devices.json`. The logic is auth-sdk's `pairing`, which the addon
//! runs when Node owns the store. Every operation holds one lock, because
//! auth-sdk reads the list, changes it and writes it back.
//!
//! Phones only ever reach Node: through the tailnet, the loopback port that
//! SSH one-time keys forward to and the Dev Tunnel phone port, all behind
//! its phone gate (coc's `server/phone-gate.ts`, which reads `devices.json`).
//! So `CreateDevice` and `RenewTunnelAccess` stay there and use the store over
//! the internal channel, as does `CreatePairing` for Dev Tunnels, whose tokens
//! come from an adapter of the host. The other methods are answered here
//! (`register`): `CreatePairing` asks Node to open the way in for the phone
//! (`pairing-door`), and Node is told when no window is left
//! (`pairing-idle`), to close it. The registry leaves a phone's own calls to
//! Node, which refuses them.
//!
//! Node's side is coc's `server/rpc/{device-service,front-pairings}.ts`.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use auth::pairing::{
    system_clock, OpenedPairing, PairingConfig, PairingError, PairingErrorKind, PairingMode,
    Pairings, StoredDevice, DEFAULT_WINDOW_MS,
};
use base64::prelude::{Engine, BASE64_URL_SAFE_NO_PAD};
use coc_api::v1::pairing_payload::Connection;
use coc_api::v1::{
    CreatePairingRequest, CreatePairingResponse, DeleteDeviceRequest, DeleteDeviceResponse,
    DeletePairingRequest, DeletePairingResponse, Device, ListDevicesRequest, ListDevicesResponse,
    PairingMode as Mode, PairingPayload, SshPairing, TailscalePairing,
};
use coc_base::store_owner::StoreId;
use coc_native_core::schedules::js_trim;
use prost_types::Timestamp;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::internal::{self, ChannelError, ErrorCode};
use crate::json;
use crate::rpc::{self, Upstream};
use crate::services::{failed, node_query_failed, Answer, Code, ConnectError, Registry};

/// Node's `pairing-door` query (coc's `server/rpc/device-service.ts`).
const DOOR_QUERY: &str = "pairing-door";
/// Node's `pairing-idle` event.
const IDLE_EVENT: &str = "pairing-idle";
/// coc-api's `PAIRING_QR_PREFIX`.
const QR_PREFIX: &str = "coc-pair:";

/// What an operation works on, with its arguments.
type Operation = fn(&Pairings, &Value) -> Result<Value, PairingError>;

/// Node calls these with a JSON body.
const OPERATIONS: [(&str, Operation); 9] = [
    ("window", |pairings, body| {
        let window = pairings.open(mode(body)?, port(body)?)?;
        let ssh = window.ssh.map(|ssh| {
            json!({ "hostKeyFingerprints": ssh.host_key_fingerprints, "bootstrapKey": ssh.bootstrap_key })
        });
        let mut opened = json!({ "id": window.id, "secret": window.secret, "expiresAtMs": window.expires_at_ms });
        if let Some(ssh) = ssh {
            opened["ssh"] = ssh;
        }
        Ok(opened)
    }),
    ("close", |pairings, body| {
        pairings.close(text(body, "id")?);
        Ok(Value::Null)
    }),
    ("sweep", |pairings, _| {
        pairings.sweep();
        Ok(Value::Null)
    }),
    ("has-open-windows", |pairings, _| Ok(pairings.has_open_windows().into())),
    ("peek", |pairings, body| Ok(mode_name(pairings.peek(text(body, "secret")?)?).into())),
    ("claim", |pairings, body| {
        let key = body["publicKey"].as_str();
        let claimed =
            pairings.claim(text(body, "secret")?, text(body, "name")?, key, port(body)?)?;
        Ok(json!({ "device": device_json(&claimed.device), "deviceSecret": claimed.device_secret }))
    }),
    ("authenticate", |pairings, body| {
        let device =
            pairings.authenticate(text(body, "id")?, text(body, "secret")?, mode(body)?)?;
        Ok(device_json(&device))
    }),
    ("list", |pairings, _| Ok(pairings.list().iter().map(device_json).collect())),
    ("remove", |pairings, body| pairings.remove(text(body, "id")?).map(|()| Value::Null)),
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenOptions {
    data_dir: PathBuf,
    authorized_keys_path: PathBuf,
    host_key_dir: PathBuf,
    window_ms: Option<u64>,
}

/// The pairing store, once Node has said where its files are.
#[derive(Clone, Default)]
pub struct PhonePairings {
    open: Arc<Mutex<Option<(PathBuf, Pairings)>>>,
}

impl PhonePairings {
    /// Runs `work` off the async threads; `None` until Node has opened the store.
    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Pairings) -> T + Send + 'static,
    ) -> Result<Option<T>, tokio::task::JoinError> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let open = store.open.lock().unwrap_or_else(PoisonError::into_inner);
            open.as_ref().map(|(_, pairings)| work(pairings))
        })
        .await
    }

    /// Opening also removes the one-time SSH keys a crashed run left behind.
    fn open(&self, options: OpenOptions) -> Result<(), ChannelError> {
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        match &*open {
            Some((data_dir, _)) if *data_dir == options.data_dir => {}
            Some(_) => return Err(invalid("the pairings are open on another data directory")),
            None => {
                let pairings = Pairings::new(PairingConfig {
                    data_dir: options.data_dir.clone(),
                    authorized_keys: options.authorized_keys_path,
                    host_key_dir: options.host_key_dir,
                    window_ms: options.window_ms.unwrap_or(DEFAULT_WINDOW_MS),
                    clock: system_clock(),
                });
                *open = Some((options.data_dir, pairings));
            }
        }
        Ok(())
    }

    /// Ends every window, so that no one-time SSH key outlives this process.
    pub fn close_all(&self) {
        if let Some((_, pairings)) = &*self.open.lock().unwrap_or_else(PoisonError::into_inner) {
            pairings.close_all();
        }
    }

    /// Serve the store's operations on the internal channel. A refusal of
    /// auth-sdk is an answer: `{ error: { kind, message } }`.
    pub fn register(&self, registry: &mut internal::Registry) {
        let id = StoreId::Pairings.as_str();
        let store = self.clone();
        registry.register(id, "open", move |body| {
            let store = store.clone();
            async move {
                let options = serde_json::from_value(body)
                    .map_err(|error| invalid(&format!("bad pairing options: {error}")))?;
                let opened = tokio::task::spawn_blocking(move || store.open(options)).await;
                opened.map_err(broken)?.map(|()| Value::Null)
            }
        });
        for (op, operation) in OPERATIONS {
            let store = self.clone();
            registry.register(id, op, move |body| {
                let store = store.clone();
                async move {
                    let done = store.run(move |pairings| operation(pairings, &body)).await;
                    match done.map_err(broken)? {
                        Some(Ok(value)) => Ok(json!({ "value": value })),
                        Some(Err(error)) => Ok(json!({
                            "error": { "kind": kind_name(error.kind), "message": error.message },
                        })),
                        None => Err(invalid("the pairings are not open")),
                    }
                }
            });
        }
    }
}

fn invalid(message: &str) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn broken(error: tokio::task::JoinError) -> ChannelError {
    ChannelError::new(ErrorCode::Internal, error.to_string())
}

fn bad(message: String) -> PairingError {
    PairingError { kind: PairingErrorKind::InvalidArgument, message }
}

fn text<'a>(body: &'a Value, key: &str) -> Result<&'a str, PairingError> {
    body[key].as_str().ok_or_else(|| bad(format!("{key} is required")))
}

fn port(body: &Value) -> Result<u16, PairingError> {
    let port = body["port"].as_u64().and_then(|port| u16::try_from(port).ok());
    port.filter(|port| *port > 0).ok_or_else(|| bad("port must be 1-65535".into()))
}

fn mode(body: &Value) -> Result<PairingMode, PairingError> {
    serde_json::from_value(body["mode"].clone())
        .map_err(|_| bad(format!("unknown pairing mode {}", body["mode"])))
}

fn mode_name(mode: PairingMode) -> &'static str {
    match mode {
        PairingMode::Ssh => "ssh",
        PairingMode::Tunnel => "tunnel",
        PairingMode::Tailscale => "tailscale",
    }
}

/// auth-sdk's `PairingErrorKind` in TypeScript.
fn kind_name(kind: PairingErrorKind) -> &'static str {
    match kind {
        PairingErrorKind::InvalidArgument => "InvalidArgument",
        PairingErrorKind::PermissionDenied => "PermissionDenied",
        PairingErrorKind::NotFound => "NotFound",
        PairingErrorKind::FailedPrecondition => "FailedPrecondition",
        PairingErrorKind::Unavailable => "Unavailable",
        PairingErrorKind::Io => "Io",
    }
}

/// A phone without the hash of its secret.
fn device_json(device: &StoredDevice) -> Value {
    json!({
        "id": device.id, "name": device.name, "mode": mode_name(device.mode),
        "pairedAt": device.paired_at, "lastSeenAt": device.last_seen_at,
    })
}

/// Serve the methods of `coc.v1.ServerService` answered here.
pub fn register(registry: &mut Registry, node: &Upstream, store: &PhonePairings) {
    let service = Service { node: node.clone(), store: store.clone(), door: Arc::default() };
    macro_rules! serve {
        ($method:literal, $handler:ident) => {
            let handler = service.clone();
            registry.register_unary(concat!("coc.v1.ServerService/", $method), move |request| {
                let service = handler.clone();
                async move { service.$handler(request).await }
            });
        };
    }
    serve!("CreatePairing", create_pairing);
    serve!("DeletePairing", delete_pairing);
    serve!("ListDevices", list_devices);
    serve!("DeleteDevice", delete_device);
}

/// Node's answer to `pairing-door`: what the QR code says about this server,
/// or why the phone has no way in.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Door {
    server_name: String,
    server_identity: String,
    /// The server's own port.
    port: u16,
    /// SSH: the user this server runs as.
    #[serde(default)]
    user: String,
    /// SSH: the loopback port that serves only `CreateDevice`; 0 without one.
    #[serde(default)]
    pairing_port: u16,
    /// Tailscale: where this server listens for phones.
    #[serde(default)]
    url: String,
    error: Option<String>,
}

#[derive(Clone)]
struct Service {
    node: Upstream,
    store: PhonePairings,
    /// Held while the way in opens or closes: it must not close between
    /// Node opening it and the window being there.
    door: Arc<tokio::sync::Mutex<()>>,
}

impl Service {
    async fn run<T: Send + 'static>(
        &self,
        what: &str,
        work: impl FnOnce(&Pairings) -> Result<T, PairingError> + Send + 'static,
    ) -> Result<T, Answer> {
        let done = self.store.run(work).await.map_err(|error| failed(what, error))?;
        done.ok_or(Answer::Decline)?.map_err(refused)
    }

    async fn create_pairing(
        &self,
        req: CreatePairingRequest,
    ) -> Result<CreatePairingResponse, Answer> {
        let refuse = |code, message: &str| Err(Answer::from(ConnectError::new(code, message)));
        let host = js_trim(&req.ssh_host).to_owned();
        let mode = match req.mode() {
            Mode::Unspecified => return refuse(Code::InvalidArgument, "mode is required"),
            Mode::Ssh if host.is_empty() => {
                return refuse(Code::InvalidArgument, "ssh_host is required")
            }
            Mode::Ssh => PairingMode::Ssh,
            Mode::Tailscale => PairingMode::Tailscale,
            // Its token comes from the host's adapter in Node.
            Mode::DevTunnel => return Err(Answer::Decline),
        };
        let _door = self.door.lock().await;
        // Nothing is opened in Node for a store that isn't open here.
        self.run("reading the pairings", |_| Ok(())).await?;
        let door = json!({ "mode": mode_name(mode) });
        let what = "opening the way in for the phone";
        let door = rpc::query(&self.node, DOOR_QUERY, &door)
            .await
            .map_err(|error| node_query_failed(what, error))?;
        let door: Door = serde_json::from_value(door).map_err(|error| failed(what, error))?;
        if let Some(error) = door.error {
            return refuse(Code::FailedPrecondition, &error);
        }
        let forwards_to = if door.pairing_port > 0 { door.pairing_port } else { door.port };
        let OpenedPairing { id, secret, expires_at_ms, ssh } =
            self.run("opening the pairing", move |p| p.open(mode, forwards_to)).await?;
        let connection = match ssh {
            Some(ssh) => Connection::Ssh(SshPairing {
                host,
                port: if req.ssh_port == 0 { 22 } else { req.ssh_port },
                user: match js_trim(&req.ssh_user) {
                    "" => door.user,
                    user => user.to_owned(),
                },
                host_key_fingerprints: ssh.host_key_fingerprints,
                bootstrap_key: ssh.bootstrap_key,
                remote_port: door.port.into(),
                pairing_port: door.pairing_port.into(),
            }),
            None => Connection::Tailscale(TailscalePairing { url: door.url }),
        };
        let expires_at = Some(Timestamp {
            seconds: (expires_at_ms / 1000) as i64,
            nanos: (expires_at_ms % 1000) as i32 * 1_000_000,
        });
        self.sweep_at(expires_at_ms);
        let payload = PairingPayload {
            version: 1,
            server_name: door.server_name,
            server_identity: door.server_identity,
            pairing_secret: secret,
            expires_at,
            connection: Some(connection),
        };
        let qr_text = QR_PREFIX.to_owned() + &BASE64_URL_SAFE_NO_PAD.encode(json::encode(&payload));
        Ok(CreatePairingResponse { pairing_id: id, qr_text, expires_at })
    }

    /// Removes a window's one-time key when it runs out, even if nobody calls.
    fn sweep_at(&self, expires_at_ms: u64) {
        let service = self.clone();
        let left = expires_at_ms.saturating_sub(system_clock()()) + 1;
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(left)).await;
            let _ = service.close(|pairings| pairings.sweep()).await;
        });
    }

    /// Ends windows with `work`; Node closes its pairing port after the last.
    async fn close(&self, work: impl FnOnce(&Pairings) + Send + 'static) -> Result<(), Answer> {
        let _door = self.door.lock().await;
        let open = self
            .run("closing the pairing", move |pairings| {
                work(pairings);
                Ok(pairings.has_open_windows())
            })
            .await?;
        if !open {
            rpc::send_event(&self.node, IDLE_EVENT, &json!({})).await;
        }
        Ok(())
    }

    async fn delete_pairing(
        &self,
        req: DeletePairingRequest,
    ) -> Result<DeletePairingResponse, Answer> {
        self.close(move |pairings| pairings.close(&req.pairing_id)).await?;
        Ok(DeletePairingResponse {})
    }

    async fn list_devices(&self, _: ListDevicesRequest) -> Result<ListDevicesResponse, Answer> {
        let devices = self.run("reading the paired phones", |p| Ok(p.list())).await?;
        let devices = devices.into_iter().map(device).collect::<Result<_, _>>()?;
        Ok(ListDevicesResponse { devices })
    }

    async fn delete_device(
        &self,
        req: DeleteDeviceRequest,
    ) -> Result<DeleteDeviceResponse, Answer> {
        self.run("removing the phone", move |pairings| pairings.remove(&req.id)).await?;
        Ok(DeleteDeviceResponse {})
    }
}

fn refused(error: PairingError) -> Answer {
    let code = match error.kind {
        PairingErrorKind::InvalidArgument => Code::InvalidArgument,
        PairingErrorKind::PermissionDenied => Code::PermissionDenied,
        PairingErrorKind::NotFound => Code::NotFound,
        PairingErrorKind::FailedPrecondition => Code::FailedPrecondition,
        PairingErrorKind::Unavailable => Code::Unavailable,
        PairingErrorKind::Io => Code::Internal,
    };
    ConnectError::new(code, error.message).into()
}

fn device(device: StoredDevice) -> Result<Device, Answer> {
    let at = |text: &str| {
        text.parse::<Timestamp>()
            .map(Some)
            .map_err(|error| failed("reading the paired phones", format!("{text:?}: {error}")))
    };
    let mode = match device.mode {
        PairingMode::Ssh => Mode::Ssh,
        PairingMode::Tunnel => Mode::DevTunnel,
        PairingMode::Tailscale => Mode::Tailscale,
    };
    Ok(Device {
        paired_at: at(&device.paired_at)?,
        last_seen_at: at(&device.last_seen_at)?,
        id: device.id,
        name: device.name,
        mode: mode.into(),
    })
}
