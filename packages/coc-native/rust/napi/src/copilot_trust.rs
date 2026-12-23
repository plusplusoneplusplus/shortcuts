//! N-API binding for what CoC reads and changes in the Copilot CLI's config:
//! its trusted folders (`core::copilot::trusted_folders`) and the selected
//! account's token (`core::copilot::stored_token`). coc's agent `trusted-folder.ts`
//! picks the config path (home override, `XDG_CONFIG_HOME`) and logs.

use std::path::Path;

use coc_native_core::copilot::stored_token::stored_token;
use coc_native_core::copilot::trusted_folders::{self, Trust};
use napi_derive::napi;

/// What `ensureCopilotFolderTrusted` did.
#[napi(object)]
pub struct CopilotFolderTrust {
    /// The folder as stored and compared.
    pub folder: String,
    /// `false`: it was already listed and the file was not touched.
    pub added: bool,
}

/// Drop full-line `//` comments from JSONC text (Copilot CLI config files).
#[napi]
pub fn strip_jsonc_comments(text: String) -> String {
    trusted_folders::strip_jsonc_comments(&text)
}

/// The token the CLI stored for its selected account, or `null` without one.
/// Throws when the config cannot be read or its credentials are malformed.
#[napi]
pub fn copilot_stored_token(config_path: String) -> napi::Result<Option<String>> {
    stored_token(Path::new(&config_path)).map_err(|_| {
        napi::Error::from_reason(
            "Copilot CLI credential config could not be read or contains invalid credentials.",
        )
    })
}

/// A folder as the trusted list stores and compares it.
#[napi]
pub fn normalize_copilot_trusted_folder(folder: String) -> String {
    trusted_folders::normalize_folder(cfg!(windows), &folder)
}

/// Whether `folder` is in the config's `trusted_folders`.
#[napi]
pub fn is_copilot_folder_trusted(config_path: String, folder: String) -> bool {
    trusted_folders::is_trusted(Path::new(&config_path), cfg!(windows), &folder)
}

/// Add `folder` to `trusted_folders` unless it is listed. Throws when the
/// file cannot be written.
#[napi]
pub fn ensure_copilot_folder_trusted(
    config_path: String,
    folder: String,
) -> napi::Result<CopilotFolderTrust> {
    match trusted_folders::ensure_trusted(Path::new(&config_path), cfg!(windows), &folder) {
        Ok(Trust::Added(folder)) => Ok(CopilotFolderTrust { folder, added: true }),
        Ok(Trust::AlreadyTrusted(folder)) => Ok(CopilotFolderTrust { folder, added: false }),
        Err(error) => {
            Err(napi::Error::from_reason(format!("Cannot update {config_path}: {error}")))
        }
    }
}
