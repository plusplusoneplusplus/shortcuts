use coc_native_core::sandbox_cache as core;
use napi::bindgen_prelude::{AsyncTask, Error};
use napi_derive::napi;
use std::path::PathBuf;

use crate::task::Blocking;

#[napi]
pub fn sandbox_repo_key(host: String, segments: Vec<String>) -> String {
    core::repo_key(&host, &segments)
}

#[napi]
pub fn sandbox_clone_slug(name: String, key: String) -> String {
    core::clone_slug(&name, &key)
}

#[napi(ts_return_type = "Promise<string[]>")]
pub fn sandbox_list_clones(root: String) -> AsyncTask<Blocking<Vec<String>>> {
    AsyncTask::new(Blocking::new(move || {
        let paths = core::list_clones(&PathBuf::from(&root)).map_err(|error| {
            Error::from_reason(format!("Cannot list sandbox clones in {root}: {error}"))
        })?;
        paths
            .into_iter()
            .map(|path| {
                path.into_os_string().into_string().map_err(|path| {
                    Error::from_reason(format!("Sandbox clone path is not UTF-8: {path:?}"))
                })
            })
            .collect()
    }))
}

#[napi(ts_return_type = "Promise<number>")]
pub fn sandbox_clone_bytes(root: String) -> AsyncTask<Blocking<f64>> {
    AsyncTask::new(Blocking::new(move || {
        core::clone_bytes(&PathBuf::from(&root)).map(|bytes| bytes as f64).map_err(|error| {
            Error::from_reason(format!("Cannot measure sandbox clone {root}: {error}"))
        })
    }))
}
