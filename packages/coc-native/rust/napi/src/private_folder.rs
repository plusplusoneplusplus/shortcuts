//! N-API binding for folders that only this user can open (`core::private_folder`).

use coc_native_core::private_folder;
use napi::{Error, Result};
use napi_derive::napi;

/// Makes a folder that only this user can open, also when it is there already.
#[napi]
pub async fn make_private_folder(folder: String) -> Result<()> {
    napi::tokio::task::spawn_blocking(move || private_folder::make_private(folder.as_ref()))
        .await
        .map_err(|error| Error::from_reason(error.to_string()))?
        .map_err(|error| Error::from_reason(error.to_string()))
}
