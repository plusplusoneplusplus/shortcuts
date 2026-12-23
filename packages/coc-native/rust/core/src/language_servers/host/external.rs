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
//!
//! A class in a Java library has no source file. The Java server names it with
//! a `jdt:` URI and answers for its text, so that capability holds the URI.

use std::time::{Duration, Instant};

use base64::Engine as _;

use crate::forge_skills::node_path;
use crate::language_servers::runtimes::native_realpath;
use crate::language_servers::uri_mapping::decode_uri_component;

/// Largest external source returned to the browser.
pub const EXTERNAL_SOURCE_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// Bytes probed for a NUL before the content is accepted as text.
const BINARY_PROBE_SIZE: usize = 8192;
/// How long an issued capability stays usable.
pub const EXTERNAL_SOURCE_TTL: Duration = Duration::from_secs(30 * 60);
/// Capabilities retained per socket; the oldest is evicted beyond this.
pub const MAX_EXTERNAL_SOURCES_PER_CLIENT: usize = 128;

/// What a capability reads. Never leaves the host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Source {
    /// A file, by its canonical path.
    File(String),
    /// A class the Java server has the text of, by its `jdt:` URI.
    JavaClass(String),
}

impl Source {
    /// `None` for a URI nothing can be read from.
    pub fn from_class_uri(uri: &str) -> Option<Self> {
        uri.starts_with("jdt:").then(|| Self::JavaClass(uri.to_owned()))
    }

    fn display_name(&self) -> String {
        let name = match self {
            Self::File(path) => node_path::basename(path),
            Self::JavaClass(uri) => {
                let path = uri.split(['?', '#']).next().unwrap_or_default();
                let name = path.rsplit('/').next().unwrap_or_default();
                decode_uri_component(name).unwrap_or_default()
            }
        };
        if name.is_empty() {
            "source".to_owned()
        } else {
            name
        }
    }

    fn key(&self) -> (bool, String) {
        match self {
            Self::File(path) => (true, canonical_key(path)),
            Self::JavaClass(uri) => (false, uri.clone()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    pub id: String,
    pub attachment_id: String,
    pub source: Source,
    /// Basename shown in the editor; carries no directory.
    pub display_name: String,
    expires_at: Instant,
}

/// One socket's capabilities, oldest first.
#[derive(Debug, Default)]
pub struct Grants(Vec<Grant>);

impl Grants {
    /// Issue a capability, or refresh the one this attachment already holds
    /// for the source, so repeated locations share an id.
    pub fn issue(&mut self, attachment_id: &str, source: Source, now: Instant) -> Grant {
        let expires_at = now + EXTERNAL_SOURCE_TTL;
        let key = source.key();
        if let Some(existing) = self
            .0
            .iter_mut()
            .find(|grant| grant.attachment_id == attachment_id && grant.source.key() == key)
        {
            existing.expires_at = expires_at;
            return existing.clone();
        }
        let grant = Grant {
            id: random_id(),
            attachment_id: attachment_id.to_owned(),
            display_name: source.display_name(),
            source,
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

/// Read the one file a grant authorizes, by its canonical path; `Err` is the
/// failure's code.
pub fn read(path: &str) -> Result<ExternalSource, &'static str> {
    let canonical = canonicalize(path).ok_or("not-a-file")?;
    if canonical_key(&canonical) != canonical_key(path) {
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
        let first = grants.issue("a", Source::File("/x/string_view".into()), now);
        assert_eq!(first.id.len(), 32);
        assert_eq!(first.display_name, "string_view");
        let later = now + Duration::from_secs(60);
        assert_eq!(grants.issue("a", Source::File("/x/string_view".into()), later).id, first.id);
        assert_ne!(grants.issue("b", Source::File("/x/string_view".into()), now).id, first.id);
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
            .map(|i| grants.issue("a", Source::File(format!("/x/{i}")), now).id)
            .collect();
        assert!(grants.resolve(&ids[0], "a", now).is_none());
        assert!(grants.resolve(&ids[1], "a", now).is_some());
        grants.revoke_attachment("a");
        assert!(grants.resolve(&ids[1], "a", now).is_none());
    }

    #[test]
    fn a_library_class_is_named_after_its_file() {
        let uri = "jdt://contents/java.base/java.util/Map%24Entry.class?=a/%5C/usr%5C/lib#x";
        let source = Source::from_class_uri(uri).unwrap();
        let grant = Grants::default().issue("a", source, Instant::now());
        assert_eq!(grant.display_name, "Map$Entry.class");
        assert_eq!(Source::from_class_uri("https://example.com/A.class"), None);
    }

    #[test]
    fn reads_text_by_content_and_refuses_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let header = file(&dir, "string_view", b"int x;\n");
        assert_eq!(
            read(&header),
            Ok(ExternalSource { content: "int x;\n".into(), language_hint: String::new() })
        );
        let upper = file(&dir, "a.HPP", b"");
        assert_eq!(read(&upper).unwrap().language_hint, "hpp");
        let binary = file(&dir, "a.out", b"ab\0c");
        assert_eq!(read(&binary), Err("binary"));
        let big = vec![b'x'; EXTERNAL_SOURCE_MAX_BYTES as usize + 1];
        let large = file(&dir, "big", &big);
        assert_eq!(read(&large), Err("too-large"));
        std::fs::remove_file(&header).unwrap();
        assert_eq!(read(&header), Err("not-a-file"));
        assert_eq!(canonicalize(&dir.path().to_string_lossy()), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_file_replaced_by_a_symlink_is_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let secret = file(&dir, "secret", b"secret");
        let header = file(&dir, "header", b"int x;");
        std::fs::remove_file(&header).unwrap();
        std::os::unix::fs::symlink(secret, &header).unwrap();
        assert_eq!(read(&header), Err("moved"));
    }
}
