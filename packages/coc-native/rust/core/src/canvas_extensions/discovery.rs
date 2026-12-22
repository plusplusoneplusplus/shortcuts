//! `discovery.ts`'s folder scan: each child folder of an extensions
//! directory with `extension.mjs`, `.cjs` or `.js` (first present wins) is an
//! extension, keyed by its owner and folder name, hashed over its entry
//! point and optional `package.json`. Nothing is imported or run.

use std::fs;
use std::io::{self, ErrorKind};

use sha2::{Digest, Sha256};

use super::paths::{self, Flavor};
use super::{hex, Failure};
use crate::repo_files::locale_compare;
use crate::transcripts::json::Json;

/// Same entry names and order as the Copilot CLI.
pub const EXTENSION_ENTRY_FILES: [&str; 3] = ["extension.mjs", "extension.cjs", "extension.js"];

#[derive(Clone, Debug, PartialEq)]
pub struct DiscoveredExtension {
    pub extension_key: String,
    pub name: String,
    pub owner_workspace_id: String,
    pub extension_path: String,
    pub cwd: String,
    pub description: Option<String>,
    pub content_hash: String,
}

fn is_missing(error: &io::Error) -> bool {
    error.kind() == ErrorKind::NotFound || error.kind() == ErrorKind::NotADirectory
}

/// `String.prototype.trim`'s whitespace (Rust's adds U+0085, lacks U+FEFF).
pub fn is_js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn read_file(path: &str) -> io::Result<Vec<u8>> {
    if fs::metadata(path).is_ok_and(|m| m.is_dir()) {
        return Err(io::Error::from(ErrorKind::IsADirectory));
    }
    fs::read(path)
}

fn read_failure(error: &io::Error, path: &str) -> Failure {
    let syscall = if error.kind() == ErrorKind::IsADirectory { "read" } else { "open" };
    Failure::io(error, syscall, path, None)
}

fn read_entry(flavor: Flavor, folder: &str) -> Result<Option<(String, Vec<u8>)>, Failure> {
    for name in EXTENSION_ENTRY_FILES {
        let path = paths::join(flavor, &[folder, name]);
        match fs::metadata(&path) {
            Err(e) if is_missing(&e) => continue,
            Err(e) => return Err(Failure::io(&e, "stat", &path, None)),
            Ok(meta) if !meta.is_file() => continue,
            Ok(_) => {}
        }
        match read_file(&path) {
            Ok(source) => return Ok(Some((path, source))),
            Err(e) if is_missing(&e) => continue,
            Err(e) => return Err(read_failure(&e, &path)),
        }
    }
    Ok(None)
}

fn description(metadata: &[u8]) -> Option<String> {
    let parsed = Json::parse(&String::from_utf8_lossy(metadata))?;
    let text = parsed.get("description")?.as_str()?.trim_matches(is_js_whitespace);
    (!text.is_empty()).then(|| text.to_owned())
}

/// `discoverDirectory(directory, ownerWorkspaceId, repoRoot?)`.
pub fn discover_directory(
    flavor: Flavor,
    directory: &str,
    owner_workspace_id: &str,
    repo_root: Option<&str>,
) -> Result<Vec<DiscoveredExtension>, Failure> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(e) if is_missing(&e) => return Ok(Vec::new()),
        Err(e) => return Err(Failure::io(&e, "scandir", directory, None)),
    };
    let mut folders = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| Failure::io(&e, "scandir", directory, None))?;
        let kind = entry.file_type().map_err(|e| Failure::io(&e, "scandir", directory, None))?;
        folders.push((
            entry.file_name().to_string_lossy().into_owned(),
            kind.is_dir() || kind.is_symlink(),
        ));
    }
    folders.sort_by(|a, b| locale_compare(&a.0, &b.0));

    let mut extensions = Vec::new();
    for (name, folder_like) in folders {
        if !folder_like {
            continue;
        }
        let folder = paths::join(flavor, &[directory, &name]);
        let Some((extension_path, source)) = read_entry(flavor, &folder)? else { continue };
        let package = paths::join(flavor, &[&folder, "package.json"]);
        let metadata = match read_file(&package) {
            Ok(bytes) => Some(bytes),
            Err(e) if is_missing(&e) => None,
            Err(e) => return Err(read_failure(&e, &package)),
        };
        let mut hash = Sha256::new();
        hash.update(source.len().to_string());
        hash.update(":");
        hash.update(&source);
        hash.update(if metadata.is_some() { "package:" } else { "no-package:" });
        hash.update(metadata.as_deref().unwrap_or_default());
        extensions.push(DiscoveredExtension {
            extension_key: format!("{owner_workspace_id}:{name}"),
            name,
            owner_workspace_id: owner_workspace_id.to_owned(),
            extension_path,
            cwd: repo_root.map_or_else(|| folder.clone(), str::to_owned),
            description: metadata.as_deref().and_then(description),
            content_hash: hex(&hash.finalize()),
        });
    }
    Ok(extensions)
}
