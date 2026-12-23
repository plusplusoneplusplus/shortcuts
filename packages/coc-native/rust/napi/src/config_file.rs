//! N-API binding for the config file's rules (`core::config_file`).
//! `src/config-file.ts` wraps it. Values cross as JSON text.

use coc_native_core::config_file;
use coc_native_core::ralph::json::Js;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// Runs one operation (`op` names it; see `config_file::run`).
#[napi]
pub fn config_file_run(op_json: String) -> Result<String> {
    let op = Js::parse(&op_json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "invalid operation JSON"))?;
    let value = config_file::run(&op).map_err(Error::from_reason)?;
    Ok(value.stringify().unwrap_or_else(|| "null".into()))
}
