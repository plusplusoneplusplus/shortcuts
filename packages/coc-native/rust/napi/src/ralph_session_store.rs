//! N-API binding for the Ralph session store (`core::ralph::session_store`).
//! `src/ralph-session-store.ts` wraps it.
//!
//! One store operation crosses per call as JSON text (a key set to
//! `undefined` as `{"$undefined":true}`), runs off the Node thread and
//! answers JSON text the same way. A failure's reason is tagged
//! `[ralph-store:<kind>] ` so the wrapper rethrows the error the TypeScript
//! threw: `error`, `type` (a `TypeError`), a status code (`404`, `409`) or
//! `fs:<code>` (a Node `fs` error code).

use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::session_store::{self, StoreError, StoreErrorKind};
use napi::{Error, Result};
use napi_derive::napi;

/// The paths of one Ralph session, as `path.join` builds them on this host.
#[napi(object)]
pub struct RalphSessionPaths {
    pub session_dir: String,
    pub progress_path: String,
    pub context_path: String,
    pub record_path: String,
}

/// `getSessionDir` and the three file paths under it.
#[napi]
pub fn ralph_session_paths(
    data_dir: String,
    workspace_id: String,
    session_id: String,
) -> RalphSessionPaths {
    let paths = session_store::session_paths(&data_dir, &workspace_id, &session_id);
    RalphSessionPaths {
        session_dir: paths.session_dir,
        progress_path: paths.progress_path,
        context_path: paths.context_path,
        record_path: paths.record_path,
    }
}

pub(crate) fn tagged(error: StoreError) -> Error {
    let tag = match error.kind {
        StoreErrorKind::Plain => "error".to_owned(),
        StoreErrorKind::Type => "type".to_owned(),
        StoreErrorKind::Status(code) => code.to_string(),
        StoreErrorKind::Fs(code) => format!("fs:{code}"),
    };
    Error::from_reason(format!("[ralph-store:{tag}] {}", error.message))
}

/// Runs one store operation (`op` names the TypeScript method; see
/// `session_store::run`). `now_iso` stands in for arguments left out.
#[napi]
pub async fn ralph_session_store_run(
    data_dir: String,
    op_json: String,
    now_iso: String,
) -> Result<String> {
    napi::tokio::task::spawn_blocking(move || {
        let op = Js::parse_with_undefined(&op_json)
            .ok_or_else(|| Error::from_reason("invalid Ralph session store operation"))?;
        session_store::run(&data_dir, &op, &now_iso).map(|value| value.to_json()).map_err(tagged)
    })
    .await
    .map_err(|e| Error::from_reason(e.to_string()))?
}
