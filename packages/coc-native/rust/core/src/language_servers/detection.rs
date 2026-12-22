//! Which definitions a workspace's files call for.
//!
//! Every signal comes from the definition's own `rootMarkers` and
//! `filePatterns`, so a new preset is detected without code here. It stays
//! cheap for workspace symbol acquisition: root markers are a handful of
//! existence checks, and the bounded breadth-first scan only runs for
//! definitions no marker claimed. Detection never checks that the server is
//! installed; a missing binary surfaces through the start-failure path.

use std::fs;
use std::path::Path;

use crate::forge_skills::node_path;

use super::file_match::matches_pattern;

/// Directories that never say anything about the languages a repo uses.
pub const DETECTION_EXCLUDED_DIRECTORIES: [&str; 7] =
    ["node_modules", ".git", "target", "dist", "build", "__pycache__", ".venv"];

/// Directory levels below the workspace root the fallback scan descends.
pub const DETECTION_MAX_DEPTH: f64 = 3.0;

/// Upper bound on entries the fallback scan reads.
pub const DETECTION_MAX_ENTRIES: f64 = 5000.0;

/// The parts of a definition detection reads.
#[derive(Debug, Clone, Default)]
pub struct DetectionCandidate {
    pub id: String,
    pub root_markers: Vec<String>,
    pub file_patterns: Vec<String>,
}

fn exists(path: &str) -> bool {
    Path::new(path).exists()
}

/// Directory entries as `fs.readdirSync` lists them: libuv sorts by byte
/// order on Unix and keeps the file system's order on Windows.
fn read_dir(dir: &str) -> Option<Vec<(String, fs::FileType)>> {
    let mut entries: Vec<(String, fs::FileType)> = fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            Some((entry.file_name().to_string_lossy().into_owned(), entry.file_type().ok()?))
        })
        .collect();
    if cfg!(unix) {
        entries.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    }
    Some(entries)
}

/// Ids of the candidates this workspace appears to use, in candidate order.
/// A candidate matches when one of its root markers sits at the workspace
/// root or, for candidates no marker claimed, when the scan finds a file one
/// of its patterns matches. `max_depth` and `max_entries` default to
/// [`DETECTION_MAX_DEPTH`] and [`DETECTION_MAX_ENTRIES`].
pub fn detect_workspace_languages(
    workspace_root: &str,
    candidates: &[DetectionCandidate],
    max_depth: Option<f64>,
    max_entries: Option<f64>,
) -> Vec<String> {
    let mut matched: Vec<&str> = Vec::new();
    let mut unmatched: Vec<&DetectionCandidate> = Vec::new();
    for candidate in candidates {
        let has_marker = candidate
            .root_markers
            .iter()
            .any(|marker| exists(&node_path::join(&[workspace_root, marker])));
        if has_marker {
            matched.push(&candidate.id);
        } else if !candidate.file_patterns.is_empty() {
            unmatched.push(candidate);
        }
    }
    if !unmatched.is_empty() {
        scan(
            workspace_root,
            unmatched,
            &mut matched,
            max_depth.unwrap_or(DETECTION_MAX_DEPTH),
            max_entries.unwrap_or(DETECTION_MAX_ENTRIES),
        );
    }
    candidates
        .iter()
        .filter(|candidate| matched.contains(&candidate.id.as_str()))
        .map(|candidate| candidate.id.clone())
        .collect()
}

/// Breadth-first, so shallow files, the ones most likely to identify the
/// repo, are seen before the entry budget runs out.
fn scan<'a>(
    workspace_root: &str,
    mut remaining: Vec<&'a DetectionCandidate>,
    matched: &mut Vec<&'a str>,
    max_depth: f64,
    max_entries: f64,
) {
    let mut budget = max_entries;
    let mut queue: Vec<(String, String, f64)> =
        vec![(workspace_root.to_owned(), String::new(), 0.0)];
    while !queue.is_empty() && !remaining.is_empty() && budget > 0.0 {
        let mut next = Vec::new();
        for (dir, relative, depth) in &queue {
            let Some(entries) = read_dir(dir) else {
                continue;
            };
            for (name, file_type) in entries {
                if budget <= 0.0 || remaining.is_empty() {
                    return;
                }
                budget -= 1.0;
                let child_relative =
                    if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
                if file_type.is_dir() {
                    if depth + 1.0 <= max_depth
                        && !DETECTION_EXCLUDED_DIRECTORIES.contains(&name.as_str())
                    {
                        next.push((node_path::join(&[dir, &name]), child_relative, depth + 1.0));
                    }
                    continue;
                }
                if !file_type.is_file() {
                    continue;
                }
                remaining.retain(|candidate| {
                    if !candidate
                        .file_patterns
                        .iter()
                        .any(|pattern| matches_pattern(pattern, &child_relative))
                    {
                        return true;
                    }
                    matched.push(&candidate.id);
                    false
                });
            }
        }
        queue = next;
    }
}
