//! The Copilot SDK's MCP OAuth token cache (`~/.copilot/mcp-oauth-config/`).
//!
//! The SDK writes two files per server, keyed by a hash:
//!   - `<hash>.json`         metadata: `{ serverUrl, authorizationServerUrl, clientId, ... }`
//!   - `<hash>.tokens.json`  tokens:   `{ accessToken, expiresAt, scope, refreshToken? }`
//!
//! `expiresAt` is in seconds. `serverUrl` comparison is exact; trailing
//! slashes are not normalised. Directory entries are visited in libuv's
//! `readdir` order: sorted by bytes on Unix, as the OS returns them on Windows.

use std::fs;
use std::path::Path;

use super::shared::{is_remote_transport, AuthInfo, AuthStatus, CachedAuth};
use crate::transcripts::json::Json;

/// Seconds before expiry at which a token already reads as expired.
const EXPIRY_SKEW_SECS: f64 = 60.0;

/// Status and still-valid access token for one remote MCP server URL. Never
/// refreshes and never writes the cache.
pub fn read_mcp_server_auth(
    server_url: Option<&str>,
    server_type: Option<&str>,
    cache_dir: &Path,
    now_ms: f64,
) -> CachedAuth {
    let Some(url) = server_url.filter(|u| !u.is_empty()) else {
        return CachedAuth::of(AuthStatus::NotRequired);
    };
    if !is_remote_transport(server_type) {
        return CachedAuth::of(AuthStatus::NotRequired);
    }
    let Some(hash) = metadata_hashes(cache_dir, url).into_iter().next() else {
        return CachedAuth::of(AuthStatus::Unknown);
    };
    let tokens = fs::read(cache_dir.join(format!("{hash}.tokens.json")))
        .ok()
        .and_then(|bytes| Json::parse(&String::from_utf8_lossy(&bytes)));
    let Some(tokens) = tokens else { return CachedAuth::of(AuthStatus::Unknown) };
    let Some(access_token) =
        tokens.get("accessToken").and_then(Json::as_str).filter(|t| !t.is_empty())
    else {
        return CachedAuth::of(AuthStatus::Unknown);
    };
    let expires_at = match tokens.get("expiresAt") {
        Some(Json::Num(secs)) => Some(*secs),
        _ => None,
    };
    let has_refresh_token =
        tokens.get("refreshToken").and_then(Json::as_str).is_some_and(|t| !t.is_empty());
    let now_secs = (now_ms / 1000.0).floor();
    if expires_at.is_some_and(|at| at <= now_secs + EXPIRY_SKEW_SECS) {
        return CachedAuth {
            info: AuthInfo {
                status: AuthStatus::Expired,
                expires_at,
                has_refresh_token: Some(has_refresh_token),
            },
            access_token: None,
        };
    }
    CachedAuth {
        info: AuthInfo {
            status: AuthStatus::Authenticated,
            expires_at,
            has_refresh_token: Some(has_refresh_token),
        },
        access_token: Some(access_token.to_owned()),
    }
}

/// Delete the metadata and token files of every entry for `server_url`.
/// Returns whether any file was removed.
pub fn clear_mcp_server_auth(server_url: &str, cache_dir: &Path) -> bool {
    let mut removed = false;
    for hash in metadata_hashes(cache_dir, server_url) {
        for name in [format!("{hash}.json"), format!("{hash}.tokens.json")] {
            removed |= fs::remove_file(cache_dir.join(name)).is_ok();
        }
    }
    removed
}

/// Hashes of the metadata files whose `serverUrl` is exactly `server_url`.
/// Unreadable or malformed entries are skipped.
fn metadata_hashes(cache_dir: &Path, server_url: &str) -> Vec<String> {
    let Ok(dir) = fs::read_dir(cache_dir) else { return Vec::new() };
    let names: Vec<String> = dir.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect();
    #[cfg(unix)]
    let names = {
        let mut names = names;
        names.sort();
        names
    };
    names
        .into_iter()
        .filter(|name| name.ends_with(".json") && !name.contains(".tokens."))
        .filter(|name| {
            fs::read(cache_dir.join(name))
                .ok()
                .and_then(|bytes| Json::parse(&String::from_utf8_lossy(&bytes)))
                .and_then(|meta| {
                    meta.get("serverUrl").and_then(Json::as_str).map(|u| u == server_url)
                })
                .unwrap_or(false)
        })
        .map(|name| name[..name.len() - ".json".len()].to_owned())
        .collect()
}
