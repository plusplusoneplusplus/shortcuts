//! Codex's MCP OAuth tokens.
//!
//! `mcp_oauth_credentials_store` (default `auto`) picks the OS keyring
//! (service `Codex MCP Credentials`, account `<server name>|<hash>`) and falls
//! back to `$CODEX_HOME/.credentials.json` when no keyring is available.
//! Expiry is in epoch milliseconds. On Windows Codex keeps keyring-mode tokens
//! in an encrypted secrets file this store does not read; file mode works
//! everywhere. Codex refreshes its own tokens, so this store only reads them;
//! `clear` edits the file only.

use std::io;
use std::path::PathBuf;

use super::secret_cache::SecretCache;
use super::shared::{
    auth_info_from_token, is_remote_transport, mcp_server_store_key, pick_best, read_json_object,
    write_json_object, AuthInfo, AuthStatus, TokenCandidate,
};
use crate::transcripts::json::Json;

/// Keyring service Codex writes MCP OAuth tokens under.
pub const CODEX_KEYRING_SERVICE: &str = "Codex MCP Credentials";

#[derive(Clone, Debug, Default)]
pub struct CodexStoreOptions {
    /// `$CODEX_HOME/.credentials.json`.
    pub file: PathBuf,
    /// `process.platform`. The keyring is read on macOS and Linux.
    pub platform: String,
}

pub struct CodexStore {
    file: PathBuf,
    use_keyring: bool,
    cache: SecretCache,
}

impl CodexStore {
    pub fn new(options: CodexStoreOptions) -> Self {
        Self::with_cache(options, SecretCache::default())
    }

    pub fn with_cache(options: CodexStoreOptions, cache: SecretCache) -> Self {
        let use_keyring = options.platform == "darwin" || options.platform == "linux";
        CodexStore { file: options.file, use_keyring, cache }
    }

    pub fn location(&self) -> String {
        if self.use_keyring {
            format!("Keyring: {CODEX_KEYRING_SERVICE} (fallback {})", self.file.display())
        } else {
            self.file.display().to_string()
        }
    }

    pub fn get_auth_info<E>(
        &self,
        server_url: Option<&str>,
        transport: Option<&str>,
        server_name: Option<&str>,
        now_ms: f64,
        read: impl FnMut(&str, &str) -> Result<Option<String>, E>,
    ) -> Result<AuthInfo, E> {
        let Some(url) = server_url.filter(|u| !u.is_empty()) else {
            return Ok(AuthInfo::of(AuthStatus::NotRequired));
        };
        if !is_remote_transport(transport) {
            return Ok(AuthInfo::of(AuthStatus::NotRequired));
        }
        let token = self.find(url, server_name, read)?;
        Ok(auth_info_from_token(token.as_ref(), now_ms).info)
    }

    pub fn get_access_token<E>(
        &self,
        server_url: &str,
        server_name: Option<&str>,
        now_ms: f64,
        read: impl FnMut(&str, &str) -> Result<Option<String>, E>,
    ) -> Result<Option<String>, E> {
        let token = self.find(server_url, server_name, read)?;
        Ok(auth_info_from_token(token.as_ref(), now_ms).access_token)
    }

    /// Delete the server's entries from the credentials file.
    pub fn clear(&self, server_url: &str, server_name: Option<&str>) -> io::Result<bool> {
        let Some(Json::Obj(mut entries)) = read_json_object(&self.file) else {
            return Ok(false);
        };
        let before = entries.len();
        entries.retain(|(_, entry)| !file_entry_matches(entry, server_url, server_name));
        if entries.len() == before {
            return Ok(false);
        }
        write_json_object(&self.file, &Json::Obj(entries))?;
        self.cache.invalidate();
        Ok(true)
    }

    fn find<E>(
        &self,
        server_url: &str,
        server_name: Option<&str>,
        read: impl FnMut(&str, &str) -> Result<Option<String>, E>,
    ) -> Result<Option<TokenCandidate>, E> {
        if let Some(found) = self.keyring_lookup(server_url, server_name, read)? {
            return Ok(Some(found));
        }
        let entries = match read_json_object(&self.file) {
            Some(Json::Obj(entries)) => entries,
            _ => Vec::new(),
        };
        Ok(pick_best(
            entries
                .iter()
                .filter(|(_, entry)| file_entry_matches(entry, server_url, server_name))
                .map(|(_, entry)| {
                    TokenCandidate::from_fields(
                        Some(entry),
                        "access_token",
                        "refresh_token",
                        "expires_at",
                    )
                })
                .collect(),
        ))
    }

    fn keyring_lookup<E>(
        &self,
        server_url: &str,
        server_name: Option<&str>,
        mut read: impl FnMut(&str, &str) -> Result<Option<String>, E>,
    ) -> Result<Option<TokenCandidate>, E> {
        let Some(name) = server_name.filter(|n| !n.is_empty()) else { return Ok(None) };
        if !self.use_keyring {
            return Ok(None);
        }
        // Codex hashes every remote server as type `http` with no headers.
        let account = mcp_server_store_key(name, "http", server_url, &[]);
        let raw = self.cache.get(CODEX_KEYRING_SERVICE, &account, &mut read)?;
        let Some(entry) = raw.filter(|r| !r.is_empty()).and_then(|r| Json::parse(&r)) else {
            return Ok(None);
        };
        // Property reads on `null` threw and were caught as "no entry".
        if entry == Json::Null {
            return Ok(None);
        }
        if let Some(url) = entry.get("url") {
            if url.as_str() != Some(server_url) {
                return Ok(None);
            }
        }
        let tokens = entry.get("token_response");
        let field = |key: &str| tokens.and_then(|t| t.get(key)).and_then(Json::as_str);
        Ok(Some(TokenCandidate {
            access_token: field("access_token").map(str::to_owned),
            refresh_token: field("refresh_token").map(str::to_owned),
            expires_at_ms: entry.get("expires_at").cloned(),
        }))
    }
}

/// `$CODEX_HOME/.credentials.json` entry for this server.
fn file_entry_matches(entry: &Json, server_url: &str, name: Option<&str>) -> bool {
    entry.get("server_url").and_then(Json::as_str) == Some(server_url)
        && name
            .filter(|n| !n.is_empty())
            .is_none_or(|n| entry.get("server_name").and_then(Json::as_str) == Some(n))
}
