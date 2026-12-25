//! The phones when no Node server runs (`without_node`): their pairings and
//! ports open with the data folder, and a pairing gets its way in here. For
//! `node` these are coc's `front-phone-ports.ts` and `rpc/device-service.ts`.
//!
//! Phones come in through the ports of [`PhonePorts`] alone, whose gate checks
//! them. Without that store there is no way in, and pairing says so.

use std::path::PathBuf;

use auth::pairing::PairingMode;
use coc_base::logging::hostname;
use coc_base::store_owner::StoreId;
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};

use crate::live_config::LiveConfig;
use crate::pairings::PhonePairings;
use crate::phone_ports::PhonePorts;
use crate::services::server_info::server_name;
use crate::stores::Stores;

/// Names a file with another Dev Tunnel profile (`profile-loader.ts`).
const PROFILE_VAR: &str = "SHORTCUTS_PROFILE";

pub struct OwnPhones {
    settings: Option<LiveConfig>,
    pairings: Option<PhonePairings>,
    ports: Option<PhonePorts>,
    identity: String,
}

impl OwnPhones {
    pub fn new(stores: &Stores, identity: String) -> Self {
        Self {
            settings: stores.settings.clone(),
            pairings: stores.pairings.clone(),
            ports: stores.phone_ports.clone(),
            identity,
        }
    }

    /// Open the pairings and the ports of the phones already paired, before
    /// this server takes requests. `host` and `port` are where it listens.
    pub async fn open(&self, data_dir: &str, host: &str, port: u16) -> Result<(), String> {
        if let Some(ports) = &self.ports {
            let tunnel_port = self.config().prop("serve").prop("devTunnelPhonePortEnabled");
            let tunnel_port = tunnel_port != Js::Bool(false);
            let opened = ports.open_at(data_dir.into(), host, port, tunnel_port).await;
            opened.map_err(|error| error.message)?;
        }
        let Some(pairings) = self.pairings.clone() else { return Ok(()) };
        if std::env::var_os(PROFILE_VAR).is_some_and(|file| !file.is_empty()) {
            eprintln!(
                "[devices] phones cannot pair: {PROFILE_VAR} names another Dev Tunnel profile, \
                 which still needs Node"
            );
            return Ok(());
        }
        let home = coc_base::paths::home_dir().ok_or("home directory not found")?;
        let keys = home.join(".ssh").join("authorized_keys");
        let data_dir = PathBuf::from(data_dir);
        // It takes the one-time SSH keys away that a crashed run left behind.
        let open = move || pairings.open_in(data_dir, keys, host_key_dir());
        let opened = tokio::task::spawn_blocking(open).await.map_err(|error| error.to_string())?;
        opened.map_err(|error| error.message)
    }

    /// The query `pairing-door`: opens the way in for a phone that pairs with
    /// `mode`, and says what the QR code tells it about this server.
    pub async fn door(&self, mode: &Value) -> Result<Value, String> {
        let switch = StoreId::PhonePorts.env_var();
        let ports = self.ports.as_ref().ok_or_else(|| {
            format!("this CoC server runs without Node, so phones need {switch}=server")
        })?;
        let mode: PairingMode =
            serde_json::from_value(mode.clone()).map_err(|_| "unknown pairing mode")?;
        let port = ports.main().map_err(|error| error.message)?;
        let mut door = json!({
            "serverName": server_name(&self.config(), &hostname()),
            "serverIdentity": self.identity,
            "port": port,
        });
        match mode {
            PairingMode::Ssh => {
                door["user"] = user_name()?.into();
                door["pairingPort"] = ports.pairing().await.map_err(|error| error.message)?.into();
            }
            PairingMode::Tunnel if ports.has_tunnel_port() => {
                door["phonePort"] = ports.tunnel().await.map_err(|error| error.message)?.into();
            }
            PairingMode::Tunnel => {}
            PairingMode::Tailscale => match ports.tailnet().await {
                Ok(at) => door["url"] = format!("http://{at}").into(),
                Err(error) => {
                    let why = error.message;
                    door["error"] = format!(
                        "{why}. Install Tailscale on this machine, sign in to the same tailnet \
                         as the phone, and try again."
                    )
                    .into();
                }
            },
        }
        Ok(door)
    }

    /// The notice `pairing-idle`: no pairing is open any more.
    pub async fn idle(&self) {
        if let Some(ports) = &self.ports {
            ports.close_pairing().await;
        }
    }

    fn config(&self) -> Js {
        let live = self.settings.as_ref().and_then(LiveConfig::snapshot);
        live.map_or(Js::Null, |live| live.config)
    }
}

/// Where sshd keeps its `ssh_host_*_key.pub`.
fn host_key_dir() -> PathBuf {
    if cfg!(windows) {
        let shared = std::env::var_os("ProgramData").unwrap_or_else(|| "C:\\ProgramData".into());
        PathBuf::from(shared).join("ssh")
    } else {
        "/etc/ssh".into()
    }
}

/// The user this server runs as, whom SSH phones sign in as.
#[cfg(unix)]
fn user_name() -> Result<String, String> {
    let mut buffer = vec![0; 16 * 1024];
    let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut found = std::ptr::null_mut();
    // SAFETY: the entry and its strings are written into `entry` and `buffer`,
    // whose length is passed on; both outlive the reads below.
    let failed = unsafe {
        let (entry, size) = (entry.as_mut_ptr(), buffer.len());
        libc::getpwuid_r(libc::geteuid(), entry, buffer.as_mut_ptr(), size, &mut found)
    };
    if failed != 0 || found.is_null() {
        return Err("this machine doesn't know the user that CoC runs as".to_owned());
    }
    // SAFETY: `found` points to the filled entry, whose name ends with a NUL.
    let name = unsafe { std::ffi::CStr::from_ptr((*found).pw_name) };
    Ok(name.to_string_lossy().into_owned())
}

#[cfg(not(unix))]
fn user_name() -> Result<String, String> {
    std::env::var("USERNAME").map_err(|_| "USERNAME, the user that CoC runs as, is not set".into())
}
