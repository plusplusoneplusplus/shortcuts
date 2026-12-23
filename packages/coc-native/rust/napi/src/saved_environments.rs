//! N-API binding for the saved environments (`core::saved_environments`),
//! which `src/saved-environments.ts` wraps. Operations cross as JSON text, as
//! in `workspaces.rs`, and run on the blocking pool.

use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::lock::lock;
use coc_native_core::saved_environments as environments;
use coc_native_core::workspaces::OpError;
use napi::{Error, Result};
use napi_derive::napi;

use crate::workspaces::blocking;

/// Every saved environment, by name; secrets by name only.
#[napi]
pub async fn saved_environments_list(data_dir: String) -> Result<String> {
    blocking(move || environments::list(&data_dir).map(Js::Arr)).await
}

/// The variables and secret values of an environment's processes; undefined
/// when there is no environment.
#[napi]
pub async fn saved_environments_process_env(data_dir: String, id: String) -> Result<String> {
    blocking(move || Ok(environments::process_env(&data_dir, &id)?.unwrap_or(Js::Undef))).await
}

/// Runs one change (`op`: `create`, `update` or `remove`) under the lock
/// `coc-server` takes too. `update_json` holds the fields to set.
#[napi]
pub async fn saved_environments_change(
    data_dir: String,
    op: String,
    id: String,
    update_json: String,
) -> Result<String> {
    let update = Js::parse(&update_json)
        .ok_or_else(|| Error::from_reason("invalid saved environment JSON"))?;
    blocking(move || {
        let held = lock(&data_dir);
        let _held =
            held.map_err(|e| OpError::new("error", e.to_js().prop("message").js_string()))?;
        match op.as_str() {
            "create" => environments::create(&data_dir, &update),
            "update" => environments::update(&data_dir, &id, &update),
            "remove" => environments::remove(&data_dir, &id).map(Js::Bool),
            other => Err(OpError::new("error", format!("unknown operation {other}"))),
        }
    })
    .await
}
