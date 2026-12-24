//! N-API binding for work one chat hands to another (`core::delegation`).
//! `src/delegation.ts` wraps it. Values cross as JSON text.

use coc_native_core::delegation::run;
use coc_native_core::ralph::json::Js;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// Runs one step (`op` names it; see `delegation::run`). Answers `{ value }`,
/// or `{ refused }` with the message or the issues to throw. Operations can
/// hold a request's private secret, so an error never quotes one.
#[napi]
pub fn delegation_run(op_json: String) -> Result<String> {
    let op = Js::parse_with_undefined(&op_json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "invalid delegation operation JSON"))?;
    let answer = match run(&op) {
        Ok(value) => Js::obj(vec![("value", value)]),
        Err(refusal) => Js::obj(vec![("refused", refusal.to_js())]),
    };
    Ok(answer.stringify().unwrap_or_else(|| "{}".into()))
}
