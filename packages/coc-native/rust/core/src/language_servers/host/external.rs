//! Read-only access to files a language server names outside every workspace.
//!
//! clangd answers "go to definition" on `std::string_view` with a libstdc++
//! header. That file is worth reading, but handing the browser its host path
//! would turn a definition result into a general file-reading endpoint. So the
//! host keeps the path: a definition response mints an opaque capability bound
//! to the socket, the workspace, the attachment that asked and the one
//! canonical file the server named, and the browser only sees that id.
//! Reading through it re-canonicalizes first, so replacing the file with a
//! symlink after issuance cannot redirect the read. Capabilities expire, are
//! bounded per socket, and go away with the attachment or the socket.

use std::time::{Duration, Instant};

use base64::Engine as _;

use crate::forge_skills::node_path;
use crate::language_servers::runtimes::native_realpath;

/// Largest external source returned to the browser.
pub const EXTERNAL_SOURCE_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// Bytes probed for a NUL before the content is accepted as text.
const BINARY_PROBE_SIZE: usize = 8192;
/// How long an issued capability stays usable.
pub const EXTERNAL_SOURCE_TTL: Duration = Duration::from_secs(30 * 60);
/// Capabilities retained per socket; the oldest is evicted beyond this.
pub const MAX_EXTERNAL_SOURCES_PER_CLIENT: usize = 128;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    pub id: String,
    pub attachment_id: String,
    /// Canonical host path. Never leaves the host.
    pub canonical_path: String,
    /// Basename shown in the editor; carries no directory.
    pub display_name: String,
    expires_at: Instant,
}

/// One socket's capabilities, oldest first.
#[derive(Debug, Default)]
pub struct Grants(Vec<Grant>);

impl Grants {
    /// Issue a capability, or refresh the one this attachment already holds
    /// for the file, so repeated locations share an id.
    pub fn issue(&mut self, attachment_id: &str, canonical_path: String, now: Instant) -> Grant {
        let expires_at = now + EXTERNAL_SOURCE_TTL;
        let key = canonical_key(&canonical_path);
        if let Some(existing) = self.0.iter_mut().find(|grant| {
            grant.attachment_id == attachment_id && canonical_key(&grant.canonical_path) == key
        }) {
            existing.expires_at = expires_at;
            return existing.clone();
        }
        let name = node_path::basename(&canonical_path);
        let grant = Grant {
            id: random_id(),
            attachment_id: attachment_id.to_owned(),
            display_name: if name.is_empty() { "source".to_owned() } else { name },
            canonical_path,
            expires_at,
        };
        self.0.push(grant.clone());
        if self.0.len() > MAX_EXTERNAL_SOURCES_PER_CLIENT {
            self.0.remove(0);
        }
        grant
    }

    /// The grant for `id`, only when it is `attachment_id`'s own. A forged,
    /// expired or cross-attachment id resolves to nothing.
    pub fn resolve(&mut self, id: &str, attachment_id: &str, now: Instant) -> Option<Grant> {
        self.0.retain(|grant| grant.expires_at > now);
        self.0.iter().find(|g| g.id == id && g.attachment_id == attachment_id).cloned()
    }

    pub fn revoke_attachment(&mut self, attachment_id: &str) {
        self.0.retain(|grant| grant.attachment_id != attachment_id);
    }
}

/// 24 random bytes, base64url.
fn random_id() -> String {
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&bytes[..24])
}

/// Case-folded on Windows, where two spellings name the same file.
fn canonical_key(path: &str) -> String {
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}

/// Canonical path of a readable regular file.
pub fn canonicalize(path: &str) -> Option<String> {
    let resolved = native_realpath(path)?;
    std::fs::metadata(&resolved).is_ok_and(|meta| meta.is_file()).then_some(resolved)
}

#[derive(Debug, PartialEq, Eq)]
pub struct ExternalSource {
    pub content: String,
    /// The file's extension, without its dot, lowercase; may be empty.
    pub language_hint: String,
}

/// Read the one file a grant authorizes; `Err` is the failure's code.
pub fn read(grant: &Grant) -> Result<ExternalSource, &'static str> {
    let canonical = canonicalize(&grant.canonical_path).ok_or("not-a-file")?;
    if canonical_key(&canonical) != canonical_key(&grant.canonical_path) {
        // The path now resolves somewhere else. The capability named a file,
        // not a name, so this is a miss, not a read.
        return Err("moved");
    }
    let size = std::fs::metadata(&canonical).map_err(|_| "read-failed")?.len();
    if size > EXTERNAL_SOURCE_MAX_BYTES {
        return Err("too-large");
    }
    let bytes = std::fs::read(&canonical).map_err(|_| "read-failed")?;
    // Content, not extension, decides: `<string_view>` has no extension.
    if bytes.iter().take(BINARY_PROBE_SIZE).any(|byte| *byte == 0) {
        return Err("binary");
    }
    let name = node_path::basename(&canonical);
    let language_hint = match name.rfind('.') {
        Some(dot) if dot > 0 => name[dot + 1..].to_lowercase(),
        _ => String::new(),
    };
    Ok(ExternalSource { content: String::from_utf8_lossy(&bytes).into_owned(), language_hint })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(dir: &tempfile::TempDir, name: &str, bytes: &[u8]) -> String {
        let path = dir.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        canonicalize(&path.to_string_lossy()).unwrap()
    }

    #[test]
    fn a_grant_belongs_to_its_attachment_and_expires() {
        let mut grants = Grants::default();
        let now = Instant::now();
        let first = grants.issue("a", "/x/string_view".into(), now);
        assert_eq!(first.id.len(), 32);
        assert_eq!(first.display_name, "string_view");
        let later = now + Duration::from_secs(60);
        assert_eq!(grants.issue("a", "/x/string_view".into(), later).id, first.id);
        assert_ne!(grants.issue("b", "/x/string_view".into(), now).id, first.id);
        assert!(grants.resolve(&first.id, "b", now).is_none());
        assert!(grants.resolve("forged", "a", now).is_none());
        // The re-issue moved the expiry.
        assert!(grants.resolve(&first.id, "a", now + EXTERNAL_SOURCE_TTL).is_some());
        assert!(grants.resolve(&first.id, "a", later + EXTERNAL_SOURCE_TTL).is_none());
    }

    #[test]
    fn the_oldest_grant_goes_past_the_bound_and_a_detach_revokes() {
        let mut grants = Grants::default();
        let now = Instant::now();
        let ids: Vec<String> = (0..=MAX_EXTERNAL_SOURCES_PER_CLIENT)
            .map(|i| grants.issue("a", format!("/x/{i}"), now).id)
            .collect();
        assert!(grants.resolve(&ids[0], "a", now).is_none());
        assert!(grants.resolve(&ids[1], "a", now).is_some());
        grants.revoke_attachment("a");
        assert!(grants.resolve(&ids[1], "a", now).is_none());
    }

    #[test]
    fn reads_text_by_content_and_refuses_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let mut grants = Grants::default();
        let now = Instant::now();
        let header = file(&dir, "string_view", b"int x;\n");
        let grant = grants.issue("a", header.clone(), now);
        assert_eq!(
            read(&grant),
            Ok(ExternalSource { content: "int x;\n".into(), language_hint: String::new() })
        );
        let upper = grants.issue("a", file(&dir, "a.HPP", b""), now);
        assert_eq!(read(&upper).unwrap().language_hint, "hpp");
        let binary = grants.issue("a", file(&dir, "a.out", b"ab\0c"), now);
        assert_eq!(read(&binary), Err("binary"));
        let big = vec![b'x'; EXTERNAL_SOURCE_MAX_BYTES as usize + 1];
        let large = grants.issue("a", file(&dir, "big", &big), now);
        assert_eq!(read(&large), Err("too-large"));
        std::fs::remove_file(&header).unwrap();
        assert_eq!(read(&grant), Err("not-a-file"));
        assert_eq!(canonicalize(&dir.path().to_string_lossy()), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_file_replaced_by_a_symlink_is_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let secret = file(&dir, "secret", b"secret");
        let header = file(&dir, "header", b"int x;");
        let grant = Grants::default().issue("a", header.clone(), Instant::now());
        std::fs::remove_file(&header).unwrap();
        std::os::unix::fs::symlink(secret, &header).unwrap();
        assert_eq!(read(&grant), Err("moved"));
    }
}
