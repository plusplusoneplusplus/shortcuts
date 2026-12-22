//! Which definitions claim a document, in what order, the LSP language id
//! for a document, and the project root a server starts in.

use std::cmp::Ordering;
use std::collections::HashMap;

use crate::forge_skills::node_path;

use super::file_match::{
    best_matching_pattern, file_extension, normalize_relative_path, pattern_specificity,
};

/// The parts of a definition selection reads.
#[derive(Debug, Clone, Default)]
pub struct SelectionCandidate {
    pub id: String,
    pub file_patterns: Vec<String>,
    pub priority: Option<f64>,
}

/// JavaScript `<` on strings: UTF-16 code unit order.
fn js_string_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Highest priority first, then the most specific matching pattern, then the
/// smallest id. Equal entries keep their input order (the sort is stable).
fn compare(a: (&SelectionCandidate, usize), b: (&SelectionCandidate, usize)) -> Ordering {
    let priority = b.0.priority.unwrap_or(0.0) - a.0.priority.unwrap_or(0.0);
    if priority != 0.0 {
        // A `NaN` difference is returned as is in JavaScript, and `sort`
        // reads it as "equal".
        return priority.partial_cmp(&0.0).unwrap_or(Ordering::Equal);
    }
    match b.1.cmp(&a.1) {
        Ordering::Equal => js_string_cmp(&a.0.id, &b.0.id),
        other => other,
    }
}

/// Indexes of every candidate that claims the file, in preference order.
pub fn select_for_file(candidates: &[SelectionCandidate], relative_path: &str) -> Vec<usize> {
    let mut matched: Vec<(usize, usize)> = candidates
        .iter()
        .enumerate()
        .filter_map(|(index, candidate)| {
            best_matching_pattern(&candidate.file_patterns, relative_path)
                .map(|pattern| (index, pattern_specificity(pattern)))
        })
        .collect();
    matched.sort_by(|a, b| compare((&candidates[a.0], a.1), (&candidates[b.0], b.1)));
    matched.into_iter().map(|(index, _)| index).collect()
}

/// Indexes of every candidate in preference order, for a query that names no
/// document (a workspace symbol search); file patterns play no part.
pub fn select_for_workspace(candidates: &[SelectionCandidate]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..candidates.len()).collect();
    order.sort_by(|a, b| compare((&candidates[*a], 0), (&candidates[*b], 0)));
    order
}

/// LSP language id from the extension map, falling back to the first
/// declared language id.
pub fn resolve_language_id(
    extension_language_ids: Option<&HashMap<String, String>>,
    language_ids: &[String],
    relative_path: &str,
) -> Option<String> {
    extension_language_ids
        .and_then(|map| map.get(&file_extension(relative_path)).cloned())
        .or_else(|| language_ids.first().cloned())
}

/// One existence check the root walk makes: `candidate` is a marker path,
/// and `dir` becomes the root when it exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerRootProbe {
    pub dir: String,
    pub candidate: String,
}

/// The workspace root (resolved against `cwd`) and every probe of the walk,
/// nearest directory first, markers in declared order. The walk never leaves
/// the workspace root.
pub fn server_root_probes(
    root_markers: &[String],
    workspace_root: &str,
    relative_path: &str,
    cwd: &str,
) -> (String, Vec<ServerRootProbe>) {
    let root = node_path::resolve(cwd, &[workspace_root]);
    let below = format!("{root}{}", node_path::SEP);
    let normalized = normalize_relative_path(relative_path);
    let mut dir = node_path::dirname(&node_path::resolve(cwd, &[&root, &normalized]));
    let mut probes = Vec::new();
    while dir == root || dir.starts_with(&below) {
        for marker in root_markers {
            probes.push(ServerRootProbe {
                dir: dir.clone(),
                candidate: node_path::join(&[&dir, marker]),
            });
        }
        let parent = node_path::dirname(&dir);
        if parent == dir {
            break;
        }
        dir = parent;
    }
    (root, probes)
}

/// Nearest directory from the file up to the workspace root that holds a
/// root marker, or the workspace root when none does.
pub fn resolve_server_root(
    root_markers: &[String],
    workspace_root: &str,
    relative_path: &str,
    cwd: &str,
    exists: impl Fn(&str) -> bool,
) -> String {
    let (root, probes) = server_root_probes(root_markers, workspace_root, relative_path, cwd);
    probes.into_iter().find(|probe| exists(&probe.candidate)).map_or(root, |probe| probe.dir)
}
