//! N-API binding for coc's agent provider decisions (`core::agent_rules`).
//! `src/agent-rules.ts` wraps it.

use coc_native_core::agent_rules;
use coc_native_core::ralph::json::Js;
use napi::{Error, Result};
use napi_derive::napi;

/// Runs one decision (`op` names it; see `agent_rules::run`). Arguments and
/// answers are JSON text; `null` stands for `undefined`.
#[napi]
pub fn agent_rule(op: String, args_json: String) -> Result<Option<String>> {
    let args =
        Js::parse(&args_json).ok_or_else(|| Error::from_reason("invalid agent rule JSON"))?;
    Ok(agent_rules::run(&op, &args).map_err(Error::from_reason)?.stringify())
}
