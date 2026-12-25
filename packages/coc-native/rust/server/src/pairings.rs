//! Phone pairing (`COC_STORE_OWNER_PAIRINGS=server`): the open pairing
//! windows, the one-time SSH keys in `authorized_keys` and the list of paired
//! phones, `devices.json`. The logic is auth-sdk's `pairing`, which the addon
//! runs when Node owns the store. Every operation holds one lock, because
//! auth-sdk reads the list, changes it and writes it back.
//!
//! Phones come in through the tailnet, the loopback port that SSH one-time
//! keys forward to and the Dev Tunnel phone port, all behind a phone gate that
//! reads `devices.json`: Node's (coc's `server/phone-gate.ts`), or the one of
//! [`crate::phone_ports`] with its switch. The registry leaves every call that
//! bears a phone's mark to Node either way. Node hands on the two calls that
//! phones make, `CreateDevice` and `RenewTunnelAccess`, once the gate has let
//! them in (`call`); what proves the phone is the secret in the request, not
//! where it came from.
//!
//! With `ServerService` here, its device methods are answered directly
//! (`register`). A pairing asks Node to open the way in for the phone
//! (`pairing-door`), and Node is told when no window is left
//! (`pairing-idle`), to close it.
//!
//! Dev Tunnel tokens are made here with the `devtunnel` tool that this machine
//! is signed in with. They go to the phone alone: nothing keeps or logs them.
//! A server with another Dev Tunnel profile never opens this store, so its
//! phones stay Node's.
//!
//! Node's side is coc's `server/rpc/{device-service,front-pairings}.ts`; with no
//! Node server it is [`crate::own_phones`].

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use auth::pairing::{
    system_clock, tunnel, OpenedPairing, PairingConfig, PairingError, PairingErrorKind,
    PairingMode, Pairings, StoredDevice, DEFAULT_WINDOW_MS,
};
use base64::prelude::{Engine, BASE64_URL_SAFE_NO_PAD};
use coc_api::v1::pairing_payload::Connection;
use coc_api::v1::{
    CreateDeviceRequest, CreateDeviceResponse, CreatePairingRequest, CreatePairingResponse,
    DeleteDeviceRequest, DeleteDeviceResponse, DeletePairingRequest, DeletePairingResponse, Device,
    ListDevicesRequest, ListDevicesResponse, PairingMode as Mode, PairingPayload,
    RenewTunnelAccessRequest, RenewTunnelAccessResponse, SshPairing, TailscalePairing,
    TunnelPairing,
};
use coc_api::{Message, Name};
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
const OPERATIONS: [(&str, Operation); 6] = [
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
    node: Arc<OnceLock<Upstream>>,
    /// Held while the way in opens or closes: it must not close between
    /// Node opening it and the window being there.
    door: Arc<tokio::sync::Mutex<()>>,
}

impl PhonePairings {
    /// The Node server, which has the ways in for phones.
    pub fn connect(&self, node: &Upstream) {
        let _ = self.node.set(node.clone());
    }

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

    /// `None` until Node has opened the store.
    fn data_dir(&self) -> Option<PathBuf> {
        let open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        open.as_ref().map(|(data_dir, _)| data_dir.clone())
    }

    /// [`Self::open`] with the usual time for a pairing.
    pub(crate) fn open_in(
        &self,
        data_dir: PathBuf,
        authorized_keys_path: PathBuf,
        host_key_dir: PathBuf,
    ) -> Result<(), ChannelError> {
        self.open(OpenOptions { data_dir, authorized_keys_path, host_key_dir, window_ms: None })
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
        let store = self.clone();
        registry.register(id, "call", move |body| {
            let store = store.clone();
            async move { store.call(&body).await }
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

impl PhonePairings {
    /// A phone's call that Node's gate let in: `{ method, request }`, the
    /// request as Connect JSON. Answers the response as text, or
    /// `{ code, message }`.
    async fn call(&self, body: &Value) -> Result<Value, ChannelError> {
        let node = self.node.get().ok_or_else(|| {
            ChannelError::new(ErrorCode::Internal, "the server is still starting")
        })?;
        let service = Service { node: node.clone(), store: self.clone() };
        let request = body["request"].as_str().unwrap_or_default();
        let answer = match body["method"].as_str() {
            Some("CreateDevice") => text_of(service.create_device(read(request)?).await),
            Some("RenewTunnelAccess") => text_of(service.renew_tunnel_access(read(request)?).await),
            _ => return Err(invalid("not a call of a phone")),
        };
        match answer {
            Ok(response) => Ok(response),
            Err(Answer::Error(error)) => {
                Ok(json!({ "code": error.code.as_str(), "message": error.message }))
            }
            Err(_) => Err(invalid("the pairings are not open")),
        }
    }
}

fn read<Req: Message + Name + Default>(request: &str) -> Result<Req, ChannelError> {
    json::decode(request.as_bytes()).map_err(|_| invalid("not a request of this method"))
}

fn text_of<Res: Message + Name>(response: Result<Res, Answer>) -> Result<Value, Answer> {
    response.map(|response| json::encode(&response).into())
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
    let service = Service { node: node.clone(), store: store.clone() };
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
    serve!("CreateDevice", create_device);
    serve!("RenewTunnelAccess", renew_tunnel_access);
    // Managing phones is for the desktop: a leaked phone must not pair more
    // phones or hide itself.
    for method in ["CreatePairing", "DeletePairing", "ListDevices", "DeleteDevice"] {
        registry.refuse_phones(&format!("coc.v1.ServerService/{method}"));
    }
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
    /// Dev Tunnel: the loopback port phones reach through the tunnel; 0 when
    /// they reach the server's own.
    #[serde(default)]
    phone_port: u16,
    /// Tailscale: where this server listens for phones.
    #[serde(default)]
    url: String,
    error: Option<String>,
}

#[derive(Clone)]
struct Service {
    node: Upstream,
    store: PhonePairings,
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

    /// What the phone needs to know about this server, with its way in open.
    async fn door(&self, mode: PairingMode) -> Result<Door, Answer> {
        rpc::query_as(&self.node, DOOR_QUERY, &json!({ "mode": mode_name(mode) }))
            .await
            .map_err(|error| node_query_failed("opening the way in for the phone", error))
    }

    /// A connect token for this server's Dev Tunnel.
    async fn tunnel_access(&self, door: &Door) -> Result<tunnel::TunnelAccess, Answer> {
        let data_dir = self.store.data_dir().ok_or(Answer::Decline)?;
        let (port, phone_port) = (door.port, door.phone_port);
        let access = tokio::task::spawn_blocking(move || mint(&data_dir, port, phone_port)).await;
        access.map_err(|error| failed("making a Dev Tunnel token", error))?.map_err(refused)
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
            Mode::DevTunnel => PairingMode::Tunnel,
        };
        // Making a token takes a while, and a Dev Tunnel's way in stays open.
        let _door = match mode {
            PairingMode::Tunnel => None,
            _ => Some(self.store.door.lock().await),
        };
        // Nothing is opened in Node for a store that isn't open here.
        self.run("reading the pairings", |_| Ok(())).await?;
        let door = self.door(mode).await?;
        if let Some(error) = door.error {
            return refuse(Code::FailedPrecondition, &error);
        }
        let access = match mode {
            PairingMode::Tunnel => Some(self.tunnel_access(&door).await?),
            _ => None,
        };
        let forwards_to = if door.pairing_port > 0 { door.pairing_port } else { door.port };
        let OpenedPairing { id, secret, expires_at_ms, ssh } =
            self.run("opening the pairing", move |p| p.open(mode, forwards_to)).await?;
        let connection = match (ssh, access) {
            (Some(ssh), _) => Connection::Ssh(SshPairing {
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
            (_, Some(access)) => Connection::Tunnel(TunnelPairing {
                url: access.url,
                token: access.token,
                token_expires_at: time(access.expires_at_ms),
            }),
            _ => Connection::Tailscale(TailscalePairing { url: door.url }),
        };
        let expires_at = time(expires_at_ms);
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
            let _ = service.close(Pairings::sweep).await;
        });
    }

    /// Ends windows with `work`; Node closes its pairing port after the last.
    async fn close<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Pairings) -> T + Send + 'static,
    ) -> Result<T, Answer> {
        let _door = self.store.door.lock().await;
        let (done, open) = self
            .run("closing the pairing", move |pairings| {
                Ok((work(pairings), pairings.has_open_windows()))
            })
            .await?;
        if !open {
            rpc::send_event(&self.node, IDLE_EVENT, &json!({})).await;
        }
        Ok(done)
    }

    /// Registers the phone that scanned a QR code. On a task of its own: a
    /// phone that goes away can't leave its window half used up.
    async fn create_device(
        &self,
        req: CreateDeviceRequest,
    ) -> Result<CreateDeviceResponse, Answer> {
        let service = self.clone();
        let created = tokio::spawn(async move { service.claim(req).await }).await;
        created.map_err(|error| failed("registering the phone", error))?
    }

    async fn claim(&self, req: CreateDeviceRequest) -> Result<CreateDeviceResponse, Answer> {
        let secret = req.pairing_secret.clone();
        let mode = self.run("reading the pairing", move |p| p.peek(&secret)).await?;
        let door = self.door(mode).await?;
        // First, so that the code still works when there is no token.
        let access = match mode {
            PairingMode::Tunnel => Some(self.tunnel_access(&door).await?),
            _ => None,
        };
        let claimed = self.close(move |pairings| {
            let key = (mode == PairingMode::Ssh).then_some(&*req.public_key);
            pairings.claim(&req.pairing_secret, &req.name, key, door.port)
        });
        let claimed = claimed.await?.map_err(refused)?;
        Ok(CreateDeviceResponse {
            device: Some(device(claimed.device)?),
            device_secret: claimed.device_secret,
            tunnel_token_expires_at: access.as_ref().and_then(|a| time(a.expires_at_ms)),
            tunnel_token: access.map(|access| access.token).unwrap_or_default(),
        })
    }

    async fn renew_tunnel_access(
        &self,
        req: RenewTunnelAccessRequest,
    ) -> Result<RenewTunnelAccessResponse, Answer> {
        let known = self.run("reading the paired phones", move |pairings| {
            let tunnel = PairingMode::Tunnel;
            Ok(pairings.authenticate(&req.device_id, &req.device_secret, tunnel).is_ok())
        });
        if !known.await? {
            return Err(ConnectError::new(Code::PermissionDenied, "unknown device").into());
        }
        let door = self.door(PairingMode::Tunnel).await?;
        let access = self.tunnel_access(&door).await?;
        Ok(RenewTunnelAccessResponse {
            token: access.token,
            expires_at: time(access.expires_at_ms),
            url: access.url,
        })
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

/// Finds the Dev Tunnel that shares this server's `port` and makes a token for
/// it with the `devtunnel` tool: one that reaches only `phone_port`, unless
/// that is 0. As coc-native's `devtunnel/capabilities/coc.ts`, a phone port
/// whose own token can't be had gets one for the whole tunnel.
fn mint(data_dir: &Path, port: u16, phone_port: u16) -> Result<tunnel::TunnelAccess, PairingError> {
    let env: HashMap<_, _> = std::env::vars_os()
        .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
        .collect();
    let deps = tunnel::TunnelDeps {
        data_dir,
        port,
        cli: tunnel::find_devtunnel_cli(&env),
        env,
        run: &tunnel::run_cli,
        list_processes: &tunnel::list_process_command_lines,
        now_ms: system_clock()(),
    };
    if phone_port == 0 {
        return tunnel::mint_tunnel_access(&deps);
    }
    let fetch = &tunnel::fetch_port_connect_token;
    let access = tunnel::mint_phone_access(&deps, phone_port, fetch, true)?;
    if let Some(reason) = access.fallback_reason {
        eprintln!(
            "[devices] phone port token unavailable ({reason}); handed out a tunnel-wide token"
        );
    }
    let (url, token, expires_at_ms) = (access.url, access.token, access.expires_at_ms);
    Ok(tunnel::TunnelAccess { url, token, expires_at_ms })
}

fn time(ms: u64) -> Option<Timestamp> {
    Some(Timestamp { seconds: (ms / 1000) as i64, nanos: (ms % 1000) as i32 * 1_000_000 })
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
