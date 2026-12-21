//! N-API binding for the Copilot CLI's trusted folders
//! (`core::copilot::trusted_folders`). coc-agent-sdk's `trusted-folder.ts`
//! picks the config path (home override, `XDG_CONFIG_HOME`) and logs.

use std::path::Path;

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
