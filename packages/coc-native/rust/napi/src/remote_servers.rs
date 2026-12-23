//! N-API bindings for the remote CoC servers this machine knows
//! (`core::remote_servers`). `src/remote-servers.ts` wraps them. Values cross
//! as JSON text.

use std::sync::{Mutex, MutexGuard};

use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::runtime::RemoteServerRuntime;
use coc_native_core::remote_servers::store::{create_input, RemoteServerStore, StoreError};
use coc_native_core::remote_servers::{identity, run};
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn parse(json: &str) -> Result<Js> {
    Js::parse_with_undefined(json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "invalid remote server JSON"))
}

fn json(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".into())
}

fn store_error(error: StoreError) -> Error {
    match error {
        StoreError::Invalid(message) => Error::from_reason(message),
        StoreError::Database(error) => to_napi_error(error),
    }
}

/// Runs one stateless operation (`op` names it; see `remote_servers::run`).
/// Answers `null` for no value; throws the message a refused request shows.
#[napi]
pub fn remote_servers_run(op_json: String) -> Result<String> {
    run(&parse(&op_json)?).map(|value| json(&value)).map_err(Error::from_reason)
}

/// This installation's identity, made the first time.
#[napi]
pub fn server_identity(data_dir: String) -> Result<String> {
    identity::get_or_create(&data_dir).map_err(Error::from_reason)
}

/// A host name as shown to people, without its LAN suffix (`.local`, `.lan`).
#[napi]
pub fn short_host_name(host: String) -> String {
    identity::short_host_name(&host).to_owned()
}

/// The saved remote servers.
#[napi]
pub struct NativeRemoteServerStore {
    store: RemoteServerStore,
}

#[napi]
impl NativeRemoteServerStore {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        let store = RemoteServerStore::new(database.database.clone()).map_err(to_napi_error)?;
        Ok(Self { store })
    }

    /// Every saved server, oldest first.
    #[napi]
    pub fn list(&self) -> Result<String> {
        self.store.list().map(|servers| json(&Js::Arr(servers))).map_err(store_error)
    }

    #[napi]
    pub fn create(&self, input_json: String, id: String, now: f64) -> Result<String> {
        self.store.create(&parse(&input_json)?, &id, now).map(|s| json(&s)).map_err(store_error)
    }

    /// The checked fields of a new server, without saving it.
    #[napi]
    pub fn validate_create(&self, input_json: String) -> Result<String> {
        create_input(&parse(&input_json)?).map(|input| json(&input)).map_err(Error::from_reason)
    }

    #[napi]
    pub fn update(&self, id: String, patch_json: String, now: f64) -> Result<String> {
        self.store.update(&id, &parse(&patch_json)?, now).map(|s| json(&s)).map_err(store_error)
    }

    /// Keeps the identity seen through an SSH server's own forward; answers
    /// whether anything was written.
    #[napi]
    pub fn remember_identity(
        &self,
        server_json: String,
        identity: String,
        now: f64,
    ) -> Result<bool> {
        self.store.remember_identity(&parse(&server_json)?, &identity, now).map_err(store_error)
    }

    /// Keeps the identity a server last answered with; answers whether
    /// anything was written.
    #[napi]
    pub fn remember_known_identity(
        &self,
        server_json: String,
        identity: String,
        now: f64,
    ) -> Result<bool> {
        self.store
            .remember_known_identity(&parse(&server_json)?, &identity, now)
            .map_err(store_error)
    }

    /// Removes a server; answers its record, or `null`.
    #[napi]
    pub fn remove(&self, id: String) -> Result<Option<String>> {
        self.store.remove(&id).map(|removed| removed.map(|s| json(&s))).map_err(store_error)
    }

    /// Fills in missing SSH identities from stored thread results; answers
    /// whether anything was written.
    #[napi]
    pub fn recover_identities(&self, now: f64) -> Result<bool> {
        self.store.recover_identities(now).map_err(store_error)
    }
}

/// What is known about each remote server's connection (see
/// `runtime::RemoteServerRuntime`).
#[napi]
pub struct NativeRemoteServerRuntime {
    runtime: Mutex<RemoteServerRuntime>,
}

#[napi]
impl NativeRemoteServerRuntime {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self { runtime: Mutex::default() }
    }

    fn locked(&self) -> MutexGuard<'_, RemoteServerRuntime> {
        self.runtime.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// A server's runtime, from its record and its connector's state (`null`
    /// when it never connected).
    #[napi]
    pub fn runtime(&self, server_json: String, state_json: String) -> Result<String> {
        Ok(json(&self.locked().runtime(&parse(&server_json)?, &parse(&state_json)?)))
    }

    /// Starts a probe and answers its number; probes before it are revoked.
    #[napi]
    pub fn begin_probe(&self, id: String) -> f64 {
        self.locked().begin_probe(&id) as f64
    }

    #[napi]
    pub fn is_current(&self, id: String, probe: f64) -> bool {
        self.locked().is_current(&id, probe as u64)
    }

    /// Ends the current probe, keeping its health record when there is one.
    #[napi]
    pub fn end_probe(&self, id: String, health_json: Option<String>) -> Result<()> {
        let health = health_json.as_deref().map(parse).transpose()?;
        self.locked().end_probe(&id, health);
        Ok(())
    }

    /// Whether listing should probe this server now.
    #[napi]
    pub fn claim_listed_probe(&self, id: String, now: f64, fresh_ms: f64) -> bool {
        self.locked().claim_listed_probe(&id, now, fresh_ms)
    }

    #[napi]
    pub fn listed_probe_done(&self, id: String) {
        self.locked().listed_probe_done(&id);
    }

    /// Notes a probe through a Dev Tunnel; true when it should be reconnected.
    #[napi]
    pub fn tunnel_probed(&self, tunnel_id: String, healthy: bool, connected: bool) -> bool {
        self.locked().tunnel_probed(&tunnel_id, healthy, connected)
    }

    /// Forgets a server that was changed or removed.
    #[napi]
    pub fn forget(&self, id: String) {
        self.locked().forget(&id);
    }
}
