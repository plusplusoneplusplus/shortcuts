//! Installs a server published as a `.tar.gz` or `.zip`: download, check against its
//! pinned SHA-256, unpack beside the target, then swap it into place, so a
//! failed or interrupted install never leaves half a server behind.

use std::fs;
use std::path::Path;
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::zip;
use crate::plugins::tar::extract_tarball;
use crate::voice::proc::{http_client, runtime};

/// An install that takes longer than this is reported as failed.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);

fn download(url: &str) -> Result<Vec<u8>, String> {
    runtime()?.block_on(async {
        let response = http_client(false, Some(DOWNLOAD_TIMEOUT))?
            .get(url)
            .send()
            .await
            .map_err(|_| "Could not reach the download server.".to_owned())?;
        if !response.status().is_success() {
            return Err(format!("Download failed: HTTP {}", response.status().as_u16()));
        }
        let body =
            response.bytes().await.map_err(|_| "The download was interrupted.".to_owned())?;
        Ok(body.to_vec())
    })
}

/// Replaces `root` with the unpacked archive. Blocks; run it off the main thread.
pub fn install_archive(url: &str, sha256: &str, root: &str) -> Result<(), String> {
    let archive = download(url)?;
    let actual: String = Sha256::digest(&archive).iter().map(|b| format!("{b:02x}")).collect();
    if actual != sha256 {
        return Err("The download does not match its published checksum.".to_owned());
    }
    let staging = format!("{root}.{}.staging", std::process::id());
    let _ = fs::remove_dir_all(&staging);
    let unpacked = if zip::is_zip(&archive) {
        zip::extract_zip(&archive, Path::new(&staging))
    } else {
        extract_tarball(&archive, &staging, None, "/", 0).map(|_| ())
    };
    let result = unpacked.and_then(|()| {
        if fs::metadata(root).is_ok() {
            fs::remove_dir_all(root).map_err(|error| error.to_string())?;
        }
        fs::rename(&staging, root).map_err(|error| error.to_string())
    });
    let _ = fs::remove_dir_all(&staging);
    result
}
