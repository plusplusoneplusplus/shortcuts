//! The document a session opens on its own behalf so a project-scoped server
//! has something loaded when the editor has nothing open (was coc's
//! `server/language-servers/prime-document.ts`).
//!
//! `tsserver` answers `workspace/symbol` from the project of the first open
//! file, and nothing at all when no file is open. One representative source
//! file from the project root is enough: opening it loads its project.
//!
//! The search is bounded and deterministic: entries are visited
//! breadth-first and in name order (UTF-16 code units, as JavaScript's `<`
//! compares), so the same project always primes with the same file.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use super::detection::DETECTION_EXCLUDED_DIRECTORIES;
use super::file_match::best_matching_pattern;
use super::selection::resolve_language_id;
use super::uri_mapping::{path_to_file_url, resolve, PathFlavor};

/// Directory levels below the project root the search descends.
pub const PRIME_MAX_DEPTH: f64 = 6.0;
/// Upper bound on directory entries read.
pub const PRIME_MAX_ENTRIES: f64 = 20_000.0;
/// Largest file used as a prime.
pub const PRIME_MAX_BYTES: f64 = 512.0 * 1024.0;

/// What the search reads from a definition.
#[derive(Clone, Debug, Default)]
pub struct PrimeDefinition {
    pub file_patterns: Vec<String>,
    pub language_ids: Vec<String>,
    pub extension_language_ids: Option<HashMap<String, String>>,
}

/// A `didOpen` payload: the host `file://` URI, the language id and the text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrimeDocument {
    pub uri: String,
    pub language_id: Option<String>,
    pub text: String,
}

/// The search's bounds; `None` takes the default.
#[derive(Clone, Copy, Debug, Default)]
pub struct PrimeLimits {
    pub max_depth: Option<f64>,
    pub max_entries: Option<f64>,
    pub max_bytes: Option<f64>,
}

/// First file under `root_path` the definition claims. `None` when the
/// project holds none, or when every match is unreadable or too large.
pub fn resolve_prime_document(
    definition: &PrimeDefinition,
    root_path: &Path,
    limits: PrimeLimits,
) -> Option<PrimeDocument> {
    let max_depth = limits.max_depth.unwrap_or(PRIME_MAX_DEPTH);
    let max_entries = limits.max_entries.unwrap_or(PRIME_MAX_ENTRIES);
    let max_bytes = limits.max_bytes.unwrap_or(PRIME_MAX_BYTES);
    let cwd = host_cwd();
    let flavor = PathFlavor { win32: cfg!(windows), cwd: &cwd };
    let root = PathBuf::from(resolve(flavor, &[&root_path.to_string_lossy()]));
    let mut budget = max_entries;
    let mut queue: Vec<(PathBuf, String, f64)> = vec![(root, String::new(), 0.0)];

    while !queue.is_empty() && budget > 0.0 {
        let mut next = Vec::new();
        for (dir, relative, depth) in queue {
            let Ok(read) = fs::read_dir(&dir) else {
                continue;
            };
            let mut entries: Vec<(String, fs::FileType)> = read
                .filter_map(Result::ok)
                .filter_map(|entry| {
                    let kind = entry.file_type().ok()?;
                    Some((entry.file_name().to_string_lossy().into_owned(), kind))
                })
                .collect();
            entries.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            for (name, kind) in entries {
                if budget <= 0.0 {
                    return None;
                }
                budget -= 1.0;
                let child_relative =
                    if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
                if kind.is_dir() {
                    if depth + 1.0 <= max_depth
                        && !DETECTION_EXCLUDED_DIRECTORIES.contains(&name.as_str())
                    {
                        next.push((dir.join(&name), child_relative, depth + 1.0));
                    }
                    continue;
                }
                if !kind.is_file()
                    || best_matching_pattern(&definition.file_patterns, &child_relative).is_none()
                {
                    continue;
                }
                if let Some(document) =
                    read_prime(definition, &dir.join(&name), &child_relative, max_bytes)
                {
                    return Some(document);
                }
            }
        }
        queue = next;
    }
    None
}

fn read_prime(
    definition: &PrimeDefinition,
    path: &Path,
    relative: &str,
    max_bytes: f64,
) -> Option<PrimeDocument> {
    // An unreadable candidate is not a prime; the search moves on.
    if fs::metadata(path).ok()?.len() as f64 > max_bytes {
        return None;
    }
    let path_text = path.to_string_lossy();
    let cwd = host_cwd();
    let uri = path_to_file_url(PathFlavor { win32: cfg!(windows), cwd: &cwd }, &path_text)?;
    let bytes = fs::read(path).ok()?;
    Some(PrimeDocument {
        uri,
        language_id: resolve_language_id(
            definition.extension_language_ids.as_ref(),
            &definition.language_ids,
            relative,
        ),
        text: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

/// `process.cwd()`, which `path.resolve` falls back to.
fn host_cwd() -> String {
    std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default()
}
