//! N-API binding for the Ralph grilling state (`core::ralph::grilling`).
//! `src/ralph-grilling.ts` wraps it.
//!
//! One operation crosses per call as JSON text (a key set to `undefined` as
//! `{"$undefined":true}`), runs off the Node thread and answers JSON text
//! the same way. A failure's reason is tagged so the wrapper rethrows the
//! error the TypeScript threw: `[ralph-store:<kind>] ` as the session store
//! tags it, `[ralph-grilling:json] <file text>` (the wrapper lets
//! `JSON.parse` throw its own `SyntaxError`) or `[ralph-grilling:zod] <zod's
//! message>`.

use coc_native_core::ralph::grilling::{self, GrillingError};
use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::session_store::StoreErrorKind;
use napi::{Error, Result};
use napi_derive::napi;

fn tagged(error: GrillingError) -> Error {
    let text = match error {
        GrillingError::Json(raw) => format!("[ralph-grilling:json] {raw}"),
        GrillingError::Zod(message) => format!("[ralph-grilling:zod] {message}"),
        GrillingError::Store(store) => {
            let tag = match store.kind {
                StoreErrorKind::Plain => "error".to_owned(),
                StoreErrorKind::Type => "type".to_owned(),
                StoreErrorKind::Status(code) => code.to_string(),
                StoreErrorKind::Fs(code) => format!("fs:{code}"),
            };
            format!("[ralph-store:{tag}] {}", store.message)
        }
    };
    Error::from_reason(text)
}

/// `isValidRalphGoal`.
#[napi]
pub fn ralph_grilling_is_valid_goal(text: String) -> bool {
    grilling::is_valid_goal(&text)
}

/// `goalRevision`: sha256 (hex) of the trimmed text.
#[napi]
pub fn ralph_grilling_goal_revision(text: String) -> String {
    grilling::goal_revision(&text)
}

/// `extractGoalSpecFromGrillingResponse`.
#[napi]
pub fn ralph_grilling_extract_goal_spec(text: Option<String>) -> Option<String> {
    grilling::extract_goal_spec(text.as_deref())
}

/// `RalphGrillingStore.goalPath`.
#[napi]
pub fn ralph_grilling_goal_path(
    data_dir: String,
    workspace_id: String,
    session_id: String,
) -> Result<String> {
    grilling::goal_path(&data_dir, &workspace_id, &session_id).map_err(tagged)
}

/// Runs one grilling operation (see `grilling::run`).
#[napi]
pub async fn ralph_grilling_run(data_dir: String, op_json: String) -> Result<String> {
    napi::tokio::task::spawn_blocking(move || {
        let op = Js::parse_with_undefined(&op_json)
            .ok_or_else(|| Error::from_reason("invalid Ralph grilling operation"))?;
        grilling::run(&data_dir, &op).map(|value| value.to_json()).map_err(tagged)
    })
    .await
    .map_err(|e| Error::from_reason(e.to_string()))?
}
