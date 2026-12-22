//! forge's `WorkingTreeService`, `GitRangeService` and local patch loaders
//! (`coc_native_core::forge_git::services`). Each call resolves the
//! repository's route (host or WSL distro) and `safe.directory` entry, then
//! runs one operation on a blocking worker.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use coc_native_core::forge_git::services::{call_json, GitServices};
use napi::bindgen_prelude::{Env, PromiseRaw, Result};
use napi_derive::napi;

use crate::forge_git_repo::{with_repo, ForgeGitCancellation};

/// Run one `wt.*`, `range.*` or `patch.*` operation for `repoRoot`, with
/// `inputJson` its arguments. Resolves with `{"result"|"error", "logs"}`
/// JSON; `cancellation` stops range and patch reads.
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_git_services<'env>(
    env: &'env Env,
    repo_root: String,
    op: String,
    input_json: String,
    cancellation: Option<&ForgeGitCancellation>,
) -> Result<PromiseRaw<'env, String>> {
    let flag = cancellation.map_or_else(|| Arc::new(AtomicBool::new(false)), |c| c.flag.clone());
    env.spawn_future(async move {
        with_repo(repo_root, move |repo| {
            let services = GitServices::new(repo, flag);
            Ok(call_json(&services, &op, &input_json))
        })
        .await
    })
}
