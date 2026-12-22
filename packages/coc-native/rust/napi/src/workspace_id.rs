//! N-API binding for machine-scoped physical workspace IDs.

use coc_native_core::workspace_id;
use napi_derive::napi;

/// `ws-v2-<hash>` for a repository root on the machine named `rawHostname`
/// (this platform's path rules).
#[napi]
pub fn compute_workspace_id(raw_hostname: Option<String>, root_path: String) -> String {
    workspace_id::compute_workspace_id(raw_hostname.as_deref(), &root_path)
}
