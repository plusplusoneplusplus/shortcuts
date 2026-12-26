//! Phone pairing: `ServerService`'s device methods, the open pairing windows,
//! the one-time SSH keys in `authorized_keys` and the list of paired phones,
//! `devices.json`. The logic is auth-sdk's `pairing`. Every operation holds one
//! lock, because auth-sdk reads the list, changes it and writes it back.
//!
//! Phones come in through the ports of [`crate::phone_ports`], whose gate reads
//! `devices.json`. What proves a phone that pairs or renews its token is the
//! secret in the request, not where it came from. [`crate::phones`] opens the
//! way in for each pairing.
//!
//! Dev Tunnel tokens are made here with the `devtunnel` tool that this machine
//! is signed in with. They go to the phone alone: nothing keeps or logs them.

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
use coc_native_core::schedules::js_trim;
use prost_types::Timestamp;

use crate::json;
use crate::phones::{Door, WaysIn};
use crate::services::{failed, Answer, Code, ConnectError, Registry};

/// coc-api's `PAIRING_QR_PREFIX`.
const QR_PREFIX: &str = "coc-pair:";

/// Where the store keeps what it has.
pub struct Files {
    pub data_dir: PathBuf,
    pub authorized_keys: PathBuf,
    /// Where sshd keeps its public host keys.
    pub host_key_dir: PathBuf,
    /// How long a pairing stays open; auth-sdk's three minutes if `None`.
    pub window_ms: Option<u64>,
}

/// The pairing store, once it is known where its files are.
#[derive(Clone, Default)]
pub struct PhonePairings {
    open: Arc<Mutex<Option<(PathBuf, Pairings)>>>,
    ways: Arc<OnceLock<WaysIn>>,
    /// Held while the way in opens or closes: it must not close between
    /// its opening and the window being there.
    door: Arc<tokio::sync::Mutex<()>>,
}

impl PhonePairings {
    /// Runs `work` off the async threads; `None` until the store is open.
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

    /// `None` until the store is open.
    fn data_dir(&self) -> Option<PathBuf> {
        let open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        open.as_ref().map(|(data_dir, _)| data_dir.clone())
    }

    /// Opening also removes the one-time SSH keys a crashed run left behind.
    pub fn open(&self, ways: WaysIn, files: Files) -> Result<(), String> {
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        match &*open {
            Some((data_dir, _)) if *data_dir == files.data_dir => {}
            Some(_) => return Err("the pairings are open on another data directory".to_owned()),
            None => {
                let pairings = Pairings::new(PairingConfig {
                    data_dir: files.data_dir.clone(),
                    authorized_keys: files.authorized_keys,
                    host_key_dir: files.host_key_dir,
                    window_ms: files.window_ms.unwrap_or(DEFAULT_WINDOW_MS),
                    clock: system_clock(),
                });
                let _ = self.ways.set(ways);
                *open = Some((files.data_dir, pairings));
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
}

/// Serve the methods of `coc.v1.ServerService` answered here.
pub fn register(registry: &mut Registry, store: &PhonePairings) {
    let service = Service { store: store.clone() };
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

#[derive(Clone)]
struct Service {
    store: PhonePairings,
}

impl Service {
    async fn run<T: Send + 'static>(
        &self,
        what: &str,
        work: impl FnOnce(&Pairings) -> Result<T, PairingError> + Send + 'static,
    ) -> Result<T, Answer> {
        let done = self.store.run(work).await.map_err(|error| failed(what, error))?;
        done.ok_or_else(starting)?.map_err(refused)
    }

    /// What the phone needs to know about this server, with its way in open.
    async fn door(&self, mode: PairingMode) -> Result<Door, Answer> {
        let ways = self.store.ways.get().ok_or_else(starting)?;
        ways.door(mode).await.map_err(|why| failed("opening the way in for the phone", why))
    }

    /// A connect token for this server's Dev Tunnel.
    async fn tunnel_access(&self, door: &Door) -> Result<tunnel::TunnelAccess, Answer> {
        let data_dir = self.store.data_dir().ok_or_else(starting)?;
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

    /// Ends windows with `work`; the pairing port closes after the last.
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
            if let Some(ways) = self.store.ways.get() {
                ways.idle().await;
            }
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
/// that is 0. A phone port whose own token can't be had gets one for the whole
/// tunnel.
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

fn starting() -> Answer {
    ConnectError::new(Code::Unavailable, "the server is still starting").into()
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
