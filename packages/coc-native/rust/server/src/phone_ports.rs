//! The ways in for phones (`COC_STORE_OWNER_PHONE_PORTS=server`) and the gate
//! that every request coming through one of them passes first. Who may do what
//! is decided by auth-sdk's proved `pairing::gate`, as when Node owns them.
//!
//! - Tailscale: this machine's tailnet address, on CoC's own port or one of
//!   the next few, while a Tailscale phone is paired or pairing. A front that
//!   listens on every address has tailnet clients on its own port instead,
//!   which the same gate checks ([`Gate::refusal`]).
//! - Pairing: a loopback port that SSH one-time keys may forward to, only while
//!   a pairing is open. It serves `CreateDevice` and nothing else.
//! - Dev Tunnel: a loopback port with a tunnel port of its own.
//!
//! What the gate lets in goes on as any request on the public port does
//! ([`Front::serve_connection`]). Until Node has named the data folder with
//! `open`, which it does before it takes requests, the gate refuses everything.
//!
//! Node opens and closes the ports over the internal channel (coc's
//! `server/front-phone-ports.ts`), because it runs the pairing calls; with no
//! Node server, [`crate::own_phones`] does.

use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use auth::pairing::gate::{is_tailnet_address, Door, PhoneGate, Verdict};
use auth::pairing::{has_devices, PairingMode};
use coc_base::store_owner::StoreId;
use coc_native_core::shared_reference::remote_path_units;
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::{Response, StatusCode, Uri};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::{CancellationToken, DropGuard};

use crate::internal::{self, ChannelError, ErrorCode};
use crate::proxy::{self, Front, ProxyBody};

/// A phone's credential: `<device id> <device secret>`.
const DEVICE_HEADER: &str = "x-coc-device";
/// Requests under this path go on to another CoC server.
const REMOTE_PREFIX: &str = "/remote/";
/// Ports tried after CoC's own.
const FALLBACK_PORTS: u16 = 10;
/// The port phones dial on the tailnet, when it is not CoC's own.
const TAILNET_FILE: &str = "tailnet.json";
/// The port of the Dev Tunnel phones, part of the address they saved.
const TUNNEL_FILE: &str = "tunnel-phone.json";
/// How often the tailnet address is looked up again.
const RECHECK_EVERY: Duration = Duration::from_secs(60);
/// How long the pairing port's last requests may take once it closes.
const PAIRING_GRACE: Duration = Duration::from_secs(2);

/// Decides which phones' requests go on.
#[derive(Clone, Default)]
pub struct Gate(Arc<OnceLock<PhoneGate>>);

impl Gate {
    /// The answer to a request that may not go on; `None` when it may. `door`
    /// is the phones' port it came through. On the public port that is `None`,
    /// and only clients from the tailnet are checked.
    pub fn refusal(
        &self,
        door: Option<Door>,
        peer: SocketAddr,
        uri: &Uri,
        headers: &HeaderMap,
        upgrade: bool,
    ) -> Option<Response<ProxyBody>> {
        let door =
            door.or_else(|| is_tailnet_address(&peer.ip().to_string()).then_some(Door::Tailnet))?;
        if decoded_path(uri.path()).is_none() {
            return Some(invalid_address(upgrade));
        }
        let verdict = match door {
            Door::PairingPort if upgrade => Verdict::Forbidden,
            door => self.verdict(door, uri, headers),
        };
        refused(verdict, upgrade)
    }

    /// Judges the path that is passed on, not the target's scheme and host.
    fn verdict(&self, door: Door, uri: &Uri, headers: &HeaderMap) -> Verdict {
        let Some(gate) = self.0.get() else { return Verdict::Forbidden };
        let target = uri.path_and_query().map_or("/", |target| target.as_str());
        let credential = credential(headers);
        let verdict = gate.check(door, target, credential.as_deref());
        if verdict != Verdict::Allow || !target.starts_with(REMOTE_PREFIX) {
            return verdict;
        }
        // What the other server is asked passes the same rules, and phones pair
        // only with the server that they reach themselves.
        let units: Vec<u16> = target.encode_utf16().collect();
        let Some((_, path)) = remote_path_units(&units) else { return Verdict::Forbidden };
        let path = String::from_utf16_lossy(&path);
        if names_device_call(&path) {
            return Verdict::Forbidden;
        }
        gate.check(door, &path, credential.as_deref())
    }
}

/// The credential as Node reads it: several headers are one, joined.
fn credential(headers: &HeaderMap) -> Option<String> {
    let given: Option<Vec<_>> =
        headers.get_all(DEVICE_HEADER).iter().map(|value| value.to_str().ok()).collect();
    given.filter(|given| !given.is_empty()).map(|given| given.join(", "))
}

/// Whether a relayed path names a call that is open to phones without a
/// credential, in its query too.
fn names_device_call(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    ["/createdevice", "/renewtunnelaccess"].iter().any(|call| {
        path.match_indices(call).any(|(at, _)| {
            let rest = &path[at + call.len()..];
            rest.is_empty() || rest.starts_with('?')
        })
    })
}

/// What `decodeURIComponent` makes of `path`; `None` for one that it can't
/// read or that holds a NUL. Node answers such a request itself, before it
/// looks at who asks.
pub(crate) fn decoded_path(path: &str) -> Option<String> {
    let hex = |byte: Option<&u8>| byte.and_then(|byte| char::from(*byte).to_digit(16));
    let mut decoded = Vec::with_capacity(path.len());
    let mut bytes = path.as_bytes();
    while let Some((&byte, rest)) = bytes.split_first() {
        bytes = rest;
        if byte != b'%' {
            decoded.push(byte);
            continue;
        }
        let (Some(high), Some(low)) = (hex(bytes.first()), hex(bytes.get(1))) else {
            return None;
        };
        decoded.push((high * 16 + low) as u8);
        bytes = &bytes[2..];
    }
    String::from_utf8(decoded).ok().filter(|decoded| !decoded.contains('\0'))
}

fn refused(verdict: Verdict, upgrade: bool) -> Option<Response<ProxyBody>> {
    let (status, body) = match verdict {
        Verdict::Allow => return None,
        Verdict::Unauthenticated => (
            StatusCode::UNAUTHORIZED,
            r#"{"code":"unauthenticated","message":"pair this phone with CoC first"}"#,
        ),
        Verdict::Forbidden => (
            StatusCode::FORBIDDEN,
            r#"{"code":"permission_denied","message":"phones cannot call this"}"#,
        ),
    };
    Some(refusal(status, "application/json", body, upgrade))
}

pub(crate) fn invalid_address(upgrade: bool) -> Response<ProxyBody> {
    let body = r#"{"error":"Invalid request address"}"#;
    refusal(StatusCode::BAD_REQUEST, "application/json; charset=utf-8", body, upgrade)
}

/// A refused WebSocket gets no body.
fn refusal(
    status: StatusCode,
    content_type: &'static str,
    body: &'static str,
    upgrade: bool,
) -> Response<ProxyBody> {
    let mut res = Response::new(if upgrade { proxy::empty() } else { proxy::text(body) });
    *res.status_mut() = status;
    let (name, value) =
        if upgrade { (header::CONNECTION, "close") } else { (header::CONTENT_TYPE, content_type) };
    res.headers_mut().insert(name, HeaderValue::from_static(value));
    res
}

/// Node's `open`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Options {
    data_dir: PathBuf,
    /// Where the public port is.
    host: String,
    port: u16,
    /// Whether Dev Tunnel phones have a port of their own
    /// (`serve.devTunnelPhonePortEnabled`).
    tunnel_port: bool,
}

/// An open port; dropping it closes it.
struct Port {
    address: SocketAddr,
    _open: DropGuard,
}

#[derive(Default)]
struct Ports {
    tailnet: Option<Port>,
    pairing: Option<Port>,
    tunnel: Option<Port>,
}

/// The phones' ports of this front.
#[derive(Clone)]
pub struct PhonePorts {
    gate: Gate,
    front: Arc<OnceLock<Front>>,
    options: Arc<OnceLock<Options>>,
    ports: Arc<Mutex<Ports>>,
    /// This machine's tailnet address.
    find_address: fn() -> Option<Ipv4Addr>,
}

impl Default for PhonePorts {
    fn default() -> Self {
        Self::with_address(tailscale_address)
    }
}

impl PhonePorts {
    pub fn with_address(find_address: fn() -> Option<Ipv4Addr>) -> Self {
        Self {
            gate: Gate::default(),
            front: Arc::default(),
            options: Arc::default(),
            ports: Arc::default(),
            find_address,
        }
    }

    pub fn gate(&self) -> Gate {
        self.gate.clone()
    }

    /// What answers the requests that the gate lets in.
    pub fn connect(&self, front: &Front) {
        let _ = self.front.set(front.clone());
    }

    /// Serve the operations Node calls on the internal channel.
    pub fn register(&self, registry: &mut internal::Registry) {
        macro_rules! serve {
            ($op:literal, $run:expr) => {
                let ports = self.clone();
                registry.register(StoreId::PhonePorts.as_str(), $op, move |body| {
                    let ports = ports.clone();
                    let run = $run;
                    async move { run(ports, body).await }
                });
            };
        }
        serve!("open", |ports: Self, body| async move {
            ports.open(internal::argument(body)?).await.map(|()| Value::Null)
        });
        serve!("tailnet", |ports: Self, _| async move {
            let at = ports.tailnet().await?;
            Ok::<_, ChannelError>(json!({ "address": at.ip().to_string(), "port": at.port() }))
        });
        serve!("pairing", |ports: Self, _| async move { ports.pairing().await.map(Value::from) });
        serve!("close-pairing", |ports: Self, _| async move {
            ports.close_pairing().await;
            Ok::<_, ChannelError>(Value::Null)
        });
        serve!("tunnel", |ports: Self, _| async move { ports.tunnel().await.map(Value::from) });
    }

    /// Turns the gate on, and opens the ports of the phones already paired.
    async fn open(&self, options: Options) -> Result<(), ChannelError> {
        let known = self.options.get_or_init(|| options.clone());
        if *known != options {
            return Err(failed("the phones' ports are open with other settings"));
        }
        if self.gate.0.set(PhoneGate::new(&options.data_dir)).is_err() {
            return Ok(());
        }
        if options.tunnel_port && has_devices(&options.data_dir, PairingMode::Tunnel) {
            if let Err(error) = self.tunnel().await {
                eprintln!("[devices] Dev Tunnel phone port: {}", error.message);
            }
        }
        let ports = self.clone();
        tokio::spawn(async move {
            let mut every = tokio::time::interval(RECHECK_EVERY);
            loop {
                every.tick().await;
                ports.recheck_tailnet().await;
            }
        });
        Ok(())
    }

    /// [`Self::open`] in `data_dir`, for a public port at `host` and `port`.
    pub(crate) async fn open_at(
        &self,
        data_dir: PathBuf,
        host: &str,
        port: u16,
        tunnel_port: bool,
    ) -> Result<(), ChannelError> {
        self.open(Options { data_dir, host: host.to_owned(), port, tunnel_port }).await
    }

    /// The public port.
    pub(crate) fn main(&self) -> Result<u16, ChannelError> {
        self.opened().map(|(options, _)| options.port)
    }

    /// Whether Dev Tunnel phones have a port of their own.
    pub(crate) fn has_tunnel_port(&self) -> bool {
        self.options.get().is_some_and(|options| options.tunnel_port)
    }

    pub(crate) async fn close_pairing(&self) {
        self.ports.lock().await.pairing = None;
    }

    fn opened(&self) -> Result<(&Options, &Front), ChannelError> {
        self.options
            .get()
            .zip(self.front.get())
            .ok_or_else(|| failed("the server is still starting"))
    }

    /// Keeps the tailnet port through restarts and changes of the address
    /// while phones are paired.
    async fn recheck_tailnet(&self) {
        let paired = |options: &Options| has_devices(&options.data_dir, PairingMode::Tailscale);
        if !self.options.get().is_some_and(paired) {
            return;
        }
        let Some(address) = (self.find_address)() else { return };
        let open = self.ports.lock().await.tailnet.as_ref().map(|port| port.address.ip());
        if open != Some(address.into()) {
            if let Err(error) = self.tailnet().await {
                eprintln!("[tailnet] listen failed: {}", error.message);
            }
        }
    }

    /// Where phones on the tailnet reach this server, listening there now.
    pub(crate) async fn tailnet(&self) -> Result<SocketAddr, ChannelError> {
        let (options, front) = self.opened()?;
        let address = (self.find_address)()
            .ok_or_else(|| failed("Tailscale is not running on this server"))?;
        let main = options.port;
        if matches!(options.host.as_str(), "0.0.0.0" | "::" | "")
            || options.host == address.to_string()
        {
            return Ok((address, main).into());
        }
        let mut ports = self.ports.lock().await;
        if let Some(port) = ports.tailnet.as_ref().filter(|port| port.address.ip() == address) {
            return Ok(port.address);
        }
        ports.tailnet = None;
        // Phones keep the address they paired with, so a port that stood in for
        // CoC's own is used again, unless a run on another port left it behind.
        let nearby = main..=main.saturating_add(FALLBACK_PORTS);
        let saved = saved_port(&options.data_dir, TAILNET_FILE);
        let again = saved.filter(|port| nearby.contains(port));
        let (listener, at) =
            listen(address, again.into_iter().chain(nearby)).await?.ok_or_else(|| {
                let last = u32::from(main) + u32::from(FALLBACK_PORTS);
                failed(format!(
                    "ports {main}-{last} are all taken on the Tailscale address {address}"
                ))
            })?;
        if at.port() == main {
            if saved.is_some() {
                let _ = std::fs::remove_file(options.data_dir.join(TAILNET_FILE));
            }
        } else if Some(at.port()) != saved {
            save_port(&options.data_dir, TAILNET_FILE, at.port());
        }
        ports.tailnet = Some(serve(front, listener, at, Door::Tailnet, Duration::ZERO));
        let note = if at.port() == main {
            String::new()
        } else {
            format!(" (port {main} is taken there, e.g. by a tailscale serve rule)")
        };
        eprintln!("[tailnet] phones on your tailnet can reach CoC at http://{at}{note}");
        Ok(at)
    }

    /// The loopback port that serves only `CreateDevice`, open until
    /// `close-pairing`.
    pub(crate) async fn pairing(&self) -> Result<u16, ChannelError> {
        let (_, front) = self.opened()?;
        let mut ports = self.ports.lock().await;
        if let Some(port) = &ports.pairing {
            return Ok(port.address.port());
        }
        let bound = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await;
        let (listener, at) = bound.and_then(with_address).map_err(failed)?;
        ports.pairing = Some(serve(front, listener, at, Door::PairingPort, PAIRING_GRACE));
        Ok(at.port())
    }

    /// The loopback port that Dev Tunnel phones reach.
    pub(crate) async fn tunnel(&self) -> Result<u16, ChannelError> {
        let (options, front) = self.opened()?;
        let mut ports = self.ports.lock().await;
        if let Some(port) = &ports.tunnel {
            return Ok(port.address.port());
        }
        let saved = saved_port(&options.data_dir, TUNNEL_FILE);
        let nearby = (1..=FALLBACK_PORTS).filter_map(|next| options.port.checked_add(next));
        // Last, any free port (0): Windows can keep all the nearby ones.
        let candidates = saved.into_iter().chain(nearby).chain([0]);
        let (listener, at) = listen(Ipv4Addr::LOCALHOST, candidates)
            .await?
            .ok_or_else(|| failed("no free port on 127.0.0.1 for Dev Tunnel phones"))?;
        if Some(at.port()) != saved {
            save_port(&options.data_dir, TUNNEL_FILE, at.port());
        }
        ports.tunnel = Some(serve(front, listener, at, Door::TunnelPhone, Duration::ZERO));
        Ok(at.port())
    }
}

fn failed(error: impl std::fmt::Display) -> ChannelError {
    ChannelError::new(ErrorCode::Internal, error.to_string())
}

/// Listens on the first of `ports` that is free. One that another program has,
/// or that the system keeps for itself (Windows reserves blocks of ports),
/// is not.
async fn listen(
    address: Ipv4Addr,
    ports: impl Iterator<Item = u16>,
) -> Result<Option<(TcpListener, SocketAddr)>, ChannelError> {
    for port in ports {
        match TcpListener::bind((address, port)).await {
            Ok(listener) => return with_address(listener).map(Some).map_err(failed),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
                ) => {}
            Err(error) => return Err(failed(error)),
        }
    }
    Ok(None)
}

fn with_address(listener: TcpListener) -> io::Result<(TcpListener, SocketAddr)> {
    listener.local_addr().map(|address| (listener, address))
}

/// Serves `listener` until the port is dropped. Its connections then have
/// `grace` to finish the request they are at.
fn serve(
    front: &Front,
    listener: TcpListener,
    address: SocketAddr,
    door: Door,
    grace: Duration,
) -> Port {
    let closed = CancellationToken::new();
    tokio::spawn(front.clone().serve(listener, Some(door), closed.clone(), grace));
    Port { address, _open: closed.drop_guard() }
}

fn saved_port(data_dir: &Path, file: &str) -> Option<u16> {
    let saved: Value = serde_json::from_slice(&std::fs::read(data_dir.join(file)).ok()?).ok()?;
    let port = saved["port"].as_u64()?;
    u16::try_from(port).ok().filter(|port| *port > 0)
}

/// Best effort: without it, phones may have to pair again after a restart.
fn save_port(data_dir: &Path, file: &str, port: u16) {
    let _ = std::fs::create_dir_all(data_dir);
    let _ = std::fs::write(data_dir.join(file), json!({ "port": port }).to_string());
}

/// This machine's Tailscale IPv4 address (100.64.0.0/10), if it has one.
fn tailscale_address() -> Option<Ipv4Addr> {
    let interfaces = if_addrs::get_if_addrs().ok()?;
    interfaces.iter().find_map(|interface| match interface.ip() {
        IpAddr::V4(ip) if is_tailnet_address(&ip.to_string()) && interface.is_oper_up() => Some(ip),
        _ => None,
    })
}
