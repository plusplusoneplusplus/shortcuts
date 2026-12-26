//! N-API bindings for the remote CoC servers this machine knows
//! (`core::remote_servers`). `src/remote-servers.ts` wraps them. Values cross
//! as JSON text.

use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::{identity, run};
use napi::{Error, Result, Status};
use napi_derive::napi;

fn parse(json: &str) -> Result<Js> {
    Js::parse_with_undefined(json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "invalid remote server JSON"))
}

fn json(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".into())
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
