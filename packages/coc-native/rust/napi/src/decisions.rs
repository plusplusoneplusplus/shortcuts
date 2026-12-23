//! N-API binding for the decision API's rules (`core::decisions`).
//! `src/decisions.ts` wraps it. Values cross as JSON text.

use coc_native_core::decisions;
use coc_native_core::ralph::json::Js;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// Runs one operation (`op` names it; see `decisions::run`).
#[napi]
pub fn decision_run(op_json: String) -> Result<String> {
    let op = Js::parse(&op_json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "invalid operation JSON"))?;
    let value = decisions::run(&op).map_err(Error::from_reason)?;
    Ok(value.stringify().unwrap_or_else(|| "null".into()))
}
