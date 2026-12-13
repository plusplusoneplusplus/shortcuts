//! Claude Code's MCP OAuth tokens.
//!
//! They live under `mcpOAuth` in the same credentials blob as the Claude
//! login: the macOS Keychain item `Claude Code-credentials` (suffixed
//! `-<sha256(configDir)[:8]>` when a custom config dir is set), or
//! `<configDir>/.credentials.json` elsewhere and as the macOS fallback. Keys
//! are `<server name>|<hash>` and expiry is in epoch milliseconds. Claude Code
//! refreshes its own tokens, so this store only reads them; `clear` edits the
//! file and leaves Keychain entries alone.

use std::io;
use std::path::PathBuf;

use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use super::secret_cache::SecretCache;
use super::shared::{
    auth_info_from_token, is_remote_transport, js_truthy, mcp_server_store_key, pick_best,
    read_json_object, write_json_object, AuthInfo, AuthStatus, TokenCandidate,
};
use crate::transcripts::json::Json;

/// Keychain service `claude login` and MCP sign-in share on macOS.
pub const CLAUDE_KEYCHAIN_SERVICE: &str = "Claude Code-credentials";

/// Resolved inputs. Path joining and defaults (home dir, environment) stay
/// with the host, which knows its platform's path rules.
#[derive(Clone, Debug, Default)]
pub struct ClaudeStoreOptions {
    /// `<configDir>/.credentials.json`.
    pub file: PathBuf,
    /// The config dir when one was configured (option or `CLAUDE_CONFIG_DIR`);
    /// it suffixes the Keychain service. `None` or empty for the default.
    pub custom_config_dir: Option<String>,
    /// `process.platform`; the Keychain is consulted only on `darwin`.
    pub platform: String,
    /// An explicit Keychain account, used as given.
    pub username: Option<String>,
    /// `$USER`, else the OS user name: used when it is a plain name.
    pub default_username: Option<String>,
}

pub struct ClaudeStore {
    file: PathBuf,
    use_keychain: bool,
    service: String,
    account: String,
    cache: SecretCache,
}

impl ClaudeStore {
    pub fn new(options: ClaudeStoreOptions) -> Self {
        Self::with_cache(options, SecretCache::default())
    }

    pub fn with_cache(options: ClaudeStoreOptions, cache: SecretCache) -> Self {
        let service = match options.custom_config_dir.as_deref().filter(|d| !d.is_empty()) {
            Some(dir) => {
                let normalized: String = dir.nfc().collect();
                let digest = Sha256::digest(normalized.as_bytes());
                let hex: String = digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
                format!("{CLAUDE_KEYCHAIN_SERVICE}-{hex}")
            }
            None => CLAUDE_KEYCHAIN_SERVICE.to_owned(),
        };
        let account = options
            .username
            .unwrap_or_else(|| keychain_account(options.default_username.as_deref()));
        ClaudeStore {
            file: options.file,
            use_keychain: options.platform == "darwin",
            service,
            account,
            cache,
        }
    }

    /// Where the tokens are, for display.
    pub fn location(&self) -> String {
        if self.use_keychain {
            format!("Keychain: {} (fallback {})", self.service, self.file.display())
        } else {
            self.file.display().to_string()
        }
    }

    /// Keychain service and account this store reads.
    pub fn keychain_item(&self) -> (&str, &str) {
        (&self.service, &self.account)
    }

    /// Status for one server. `transport` short-circuits stdio servers.
    #[allow(clippy::too_many_arguments)]
    pub fn get_auth_info<E>(
        &self,
        server_url: Option<&str>,
        transport: Option<&str>,
        server_name: Option<&str>,
        headers: &[(String, String)],
        now_ms: f64,
        read: impl FnMut(&str, &str) -> Result<Option<String>, E>,
    ) -> Result<AuthInfo, E> {
        let Some(url) = server_url.filter(|u| !u.is_empty()) else {
            return Ok(AuthInfo::of(AuthStatus::NotRequired));
        };
        if !is_remote_transport(transport) {
            return Ok(AuthInfo::of(AuthStatus::NotRequired));
        }
        let token = self.find(url, transport, server_name, headers, read)?;
        Ok(auth_info_from_token(token.as_ref(), now_ms).info)
    }

    /// A still-valid access token, never refreshed here.
    pub fn get_access_token<E>(
        &self,
        server_url: &str,
        server_name: Option<&str>,
        headers: &[(String, String)],
        now_ms: f64,
        read: impl FnMut(&str, &str) -> Result<Option<String>, E>,
    ) -> Result<Option<String>, E> {
        let token = self.find(server_url, None, server_name, headers, read)?;
        Ok(auth_info_from_token(token.as_ref(), now_ms).access_token)
    }

    /// Delete the server's entries from the credentials file, keeping every
    /// other key. Returns whether anything was removed.
    pub fn clear(&self, server_url: &str, server_name: Option<&str>) -> io::Result<bool> {
        let Some(Json::Obj(mut blob)) = read_json_object(&self.file) else {
            return Ok(false);
        };
        let Some(Json::Obj(entries)) =
            blob.iter_mut().find(|(k, _)| k == "mcpOAuth").map(|(_, v)| v)
        else {
            return Ok(false);
        };
        let before = entries.len();
        entries.retain(|(_, entry)| !entry_matches(entry, server_url, server_name));
        if entries.len() == before {
            return Ok(false);
        }
        write_json_object(&self.file, &Json::Obj(blob))?;
        self.cache.invalidate();
        Ok(true)
    }

    fn find<E>(
        &self,
        server_url: &str,
        transport: Option<&str>,
        server_name: Option<&str>,
        headers: &[(String, String)],
        mut read: impl FnMut(&str, &str) -> Result<Option<String>, E>,
    ) -> Result<Option<TokenCandidate>, E> {
        let name = server_name.filter(|n| !n.is_empty());
        let key =
            name.map(|n| mcp_server_store_key(n, transport.unwrap_or("http"), server_url, headers));
        let keychain = if self.use_keychain {
            self.cache
                .get(&self.service, &self.account, &mut read)?
                .filter(|raw| !raw.is_empty())
                .and_then(|raw| Json::parse(&raw))
        } else {
            None
        };
        let file = read_json_object(&self.file);
        for blob in [keychain, file] {
            let entries = entries_of(blob.as_ref());
            let exact = key
                .as_deref()
                .and_then(|k| entries.iter().find(|(entry_key, _)| entry_key == k))
                .map(|(_, v)| v)
                .filter(|v| js_truthy(v));
            let candidates: Vec<TokenCandidate> = match exact {
                Some(entry) => vec![candidate(entry)],
                None => entries
                    .iter()
                    .filter(|(_, entry)| entry_matches(entry, server_url, name))
                    .map(|(_, entry)| candidate(entry))
                    .collect(),
            };
            if let Some(best) = pick_best(candidates) {
                return Ok(Some(best));
            }
        }
        Ok(None)
    }
}

/// `blob.mcpOAuth` when it is a non-array object.
fn entries_of(blob: Option<&Json>) -> &[(String, Json)] {
    match blob.and_then(|b| b.get("mcpOAuth")) {
        Some(Json::Obj(entries)) => entries,
        _ => &[],
    }
}

fn entry_matches(entry: &Json, server_url: &str, name: Option<&str>) -> bool {
    entry.get("serverUrl").and_then(Json::as_str) == Some(server_url)
        && name
            .filter(|n| !n.is_empty())
            .is_none_or(|n| entry.get("serverName").and_then(Json::as_str) == Some(n))
}

fn candidate(entry: &Json) -> TokenCandidate {
    TokenCandidate::from_fields(Some(entry), "accessToken", "refreshToken", "expiresAt")
}

/// Claude Code's Keychain account: the user name when it is a plain name,
/// else a fixed placeholder.
fn keychain_account(name: Option<&str>) -> String {
    match name {
        Some(n)
            if !n.is_empty()
                && n.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) =>
        {
            n.to_owned()
        }
        _ => "claude-code-user".to_owned(),
    }
}
