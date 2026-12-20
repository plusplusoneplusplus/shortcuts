use coc_native_core::sandbox_quota as core;
use napi_derive::napi;

#[napi(object)]
pub struct NativeSandboxRepoLimit {
    pub target: String,
    pub limit: f64,
}

#[napi]
pub fn sandbox_repo_limits(text: String) -> Vec<NativeSandboxRepoLimit> {
    core::parse_repo_limits(&text)
        .into_iter()
        .map(|(target, limit)| NativeSandboxRepoLimit { target, limit })
        .collect()
}
