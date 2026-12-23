//! N-API binding for the rules of connected accounts (`core::accounts`).
//! `src/account-rules.ts` wraps it. Values cross as JSON text.

use coc_native_core::accounts;
use coc_native_core::ralph::json::Js;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// Runs one operation (`op` names it; see `accounts::run`).
#[napi]
pub fn accounts_run(op_json: String) -> Result<String> {
    let op = Js::parse(&op_json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "invalid operation JSON"))?;
    let value = accounts::run(&op).map_err(Error::from_reason)?;
    Ok(value.stringify().unwrap_or_else(|| "null".into()))
}
