//! N-API binding for the rules of connected accounts (`core::accounts`).
//! `src/account-rules.ts` wraps it. Values cross as JSON text.

use std::path::Path;

use coc_base::store_owner::StoreId;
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

/// Runs one change on the account list in `data_dir` and writes it (see
/// `accounts::change`). Throws when the store belongs to coc-server.
#[napi]
pub fn accounts_change(data_dir: String, op_json: String) -> Result<String> {
    crate::store_owner::node_may_open(StoreId::Accounts)?;
    let op = Js::parse(&op_json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "invalid operation JSON"))?;
    let result = accounts::change(Path::new(&data_dir), &op).map_err(Error::from_reason)?;
    Ok(result.stringify().unwrap_or_else(|| "null".into()))
}
