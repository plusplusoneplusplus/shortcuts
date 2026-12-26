//! The phones of this server: their pairings ([`crate::pairings`]) and the
//! ports they come in through ([`crate::phone_ports`], whose gate checks them)
//! open with the data folder, and each pairing gets its way in here.
//!
//! The Node server names the folder over the internal channel
//! (`phone_ports/open`) before it takes requests; without one, `own_start` does.

use std::path::PathBuf;

use auth::pairing::PairingMode;
use coc_base::logging::hostname;
use coc_base::store_owner::StoreId;
use coc_native_core::ralph::json::Js;
use serde::Deserialize;
use serde_json::Value;

use crate::internal::{self, ChannelError, ErrorCode};
use crate::live_config::LiveConfig;
use crate::pairings::{Files, PhonePairings};
use crate::phone_ports::PhonePorts;
use crate::services::server_info::server_name;
use crate::stores::Stores;

/// The server that the phones reach.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub data_dir: PathBuf,
    /// Where the public port is.
    pub host: String,
    pub port: u16,
    /// Tells this server apart from the others a phone knows.
    pub identity: String,
}

#[derive(Clone)]
pub struct Phones {
    settings: Option<LiveConfig>,
    pairings: PhonePairings,
    ports: PhonePorts,
}

impl Phones {
    /// `None` in a process that has no phones.
    pub fn of(stores: &Stores) -> Option<Self> {
        let (pairings, ports) = (stores.pairings.clone()?, stores.phone_ports.clone()?);
        Some(Self { settings: stores.settings.clone(), pairings, ports })
    }

    /// Serve the operation Node calls on the internal channel.
    pub fn register(self, registry: &mut internal::Registry) {
        registry.register(StoreId::PhonePorts.as_str(), "open", move |body| {
            let phones = self.clone();
            async move {
                let opened = phones.open(internal::argument(body)?).await;
                opened.map_err(|why| ChannelError::new(ErrorCode::Internal, why))?;
                Ok(Value::Null)
            }
        });
    }

    /// Open the pairings and the ports of the phones already paired, before
    /// this server takes requests.
    pub async fn open(&self, place: Place) -> Result<(), String> {
        let Place { data_dir, host, port, identity } = place;
        let ways = WaysIn { settings: self.settings.clone(), ports: self.ports.clone(), identity };
        let own_port = ways.config().prop("serve").prop("devTunnelPhonePortEnabled");
        let own_port = own_port != Js::Bool(false);
        self.ports.open(data_dir.clone(), &host, port, own_port).await?;
        let home = coc_base::paths::home_dir().ok_or("home directory not found")?;
        let files = Files {
            data_dir,
            authorized_keys: home.join(".ssh").join("authorized_keys"),
            host_key_dir: host_key_dir(),
            window_ms: None,
        };
        let pairings = self.pairings.clone();
        // It takes the one-time SSH keys away that a crashed run left behind.
        let opened = tokio::task::spawn_blocking(move || pairings.open(ways, files)).await;
        opened.map_err(|error| error.to_string())?
    }
}

/// What a pairing QR code says about this server, and the way in that it
/// opened for the phone.
#[derive(Debug, Default)]
pub struct Door {
    pub server_name: String,
    pub server_identity: String,
    /// The server's own port.
    pub port: u16,
    /// SSH: the user this server runs as.
    pub user: String,
    /// SSH: the loopback port that serves only `CreateDevice`.
    pub pairing_port: u16,
    /// Dev Tunnel: the loopback port phones reach through the tunnel; 0 when
    /// they reach the server's own.
    pub phone_port: u16,
    /// Tailscale: where this server listens for phones.
    pub url: String,
    /// Tailscale: why the phone has no way in.
    pub error: Option<String>,
}

/// Opens the ways in for phones that pair.
#[derive(Clone)]
pub struct WaysIn {
    pub settings: Option<LiveConfig>,
    pub ports: PhonePorts,
    pub identity: String,
}

impl WaysIn {
    /// Opens the way in for a phone that pairs with `mode`.
    pub async fn door(&self, mode: PairingMode) -> Result<Door, String> {
        let ports = &self.ports;
        let mut door = Door {
            server_name: server_name(&self.config(), &hostname()),
            server_identity: self.identity.clone(),
            port: ports.main()?,
            ..Door::default()
        };
        match mode {
            PairingMode::Ssh => {
                door.user = user_name()?;
                door.pairing_port = ports.pairing().await?;
            }
            PairingMode::Tunnel if ports.has_tunnel_port() => {
                door.phone_port = ports.tunnel().await?;
            }
            PairingMode::Tunnel => {}
            PairingMode::Tailscale => match ports.tailnet().await {
                Ok(at) => door.url = format!("http://{at}"),
                Err(why) => {
                    door.error = Some(format!(
                        "{why}. Install Tailscale on this machine, sign in to the same tailnet \
                         as the phone, and try again."
                    ));
                }
            },
        }
        Ok(door)
    }

    /// No pairing is open any more.
    pub async fn idle(&self) {
        self.ports.close_pairing().await;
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
