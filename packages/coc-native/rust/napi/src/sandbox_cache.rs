use coc_native_core::sandbox_cache as core;
use napi_derive::napi;

#[napi]
pub fn sandbox_repo_key(host: String, segments: Vec<String>) -> String {
    core::repo_key(&host, &segments)
}

#[napi]
pub fn sandbox_clone_slug(name: String, key: String) -> String {
    core::clone_slug(&name, &key)
}
