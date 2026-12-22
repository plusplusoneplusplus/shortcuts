//! N-API binding for language-server definitions (`core::language_servers`):
//! built-in presets, the definition schema, file-pattern matching, server
//! selection, project roots, workspace search paths and language detection.
//! `src/language-servers.ts` wraps it.
//!
//! Synchronous: every call is pure logic over a few small strings, except
//! root and detection probes, which are a bounded handful of `stat`s and
//! directory reads the TypeScript also ran on the calling thread.
//! Definitions cross as JSON text so key order and free-form values survive.

use std::collections::HashMap;
use std::path::Path;

use coc_native_core::language_servers as ls;
use napi_derive::napi;

/// The parts of a definition selection reads.
#[napi(object)]
pub struct LanguageServerSelectionCandidate {
    pub id: String,
    pub file_patterns: Vec<String>,
    pub priority: Option<f64>,
}

/// The parts of a definition detection reads.
#[napi(object)]
pub struct LanguageServerDetectionCandidate {
    pub id: String,
    pub root_markers: Option<Vec<String>>,
    pub file_patterns: Option<Vec<String>>,
}

/// One existence check of the project-root walk.
#[napi(object)]
pub struct LanguageServerRootProbe {
    /// The root when `candidate` exists.
    pub dir: String,
    pub candidate: String,
}

/// The workspace root and the probes of the walk towards it.
#[napi(object)]
pub struct LanguageServerRootWalk {
    pub root: String,
    pub probes: Vec<LanguageServerRootProbe>,
}

/// One inherited environment variable, in key order.
#[napi(object)]
pub struct LanguageServerEnvEntry {
    pub key: String,
    pub value: Option<String>,
}

/// The `PATH` variable a server environment sets.
#[napi(object)]
pub struct LanguageServerPathEntry {
    pub key: String,
    pub value: String,
}

/// Detection's fixed limits.
#[napi(object)]
pub struct LanguageServerDetectionLimits {
    pub excluded_directories: Vec<String>,
    pub max_depth: f64,
    pub max_entries: f64,
}

/// The POSIX workspace-relative form used for matching.
#[napi]
pub fn normalize_language_server_path(file_path: String) -> String {
    ls::normalize_relative_path(&file_path)
}

/// Lowercase extension with its dot, or `""`.
#[napi]
pub fn language_server_file_extension(file_path: String) -> String {
    ls::file_extension(&file_path)
}

/// True when the workspace-relative path matches the glob pattern.
#[napi]
pub fn matches_language_server_pattern(pattern: String, file_path: String) -> bool {
    ls::matches_pattern(&pattern, &file_path)
}

/// Most specific matching pattern, or undefined.
#[napi]
pub fn best_language_server_pattern(patterns: Vec<String>, file_path: String) -> Option<String> {
    ls::best_matching_pattern(&patterns, &file_path).map(str::to_owned)
}

/// Literal (non-wildcard) UTF-16 units in a pattern.
#[napi]
pub fn language_server_pattern_specificity(pattern: String) -> u32 {
    ls::pattern_specificity(&pattern) as u32
}

fn selection(candidates: Vec<LanguageServerSelectionCandidate>) -> Vec<ls::SelectionCandidate> {
    candidates
        .into_iter()
        .map(|c| ls::SelectionCandidate {
            id: c.id,
            file_patterns: c.file_patterns,
            priority: c.priority,
        })
        .collect()
}

/// Indexes of the candidates that claim the file, in preference order.
#[napi]
pub fn select_language_servers_for_file(
    candidates: Vec<LanguageServerSelectionCandidate>,
    relative_path: String,
) -> Vec<u32> {
    ls::select_for_file(&selection(candidates), &relative_path)
        .into_iter()
        .map(|i| i as u32)
        .collect()
}

/// Indexes of every candidate in preference order, ignoring file patterns.
#[napi]
pub fn select_language_servers_for_workspace(
    candidates: Vec<LanguageServerSelectionCandidate>,
) -> Vec<u32> {
    ls::select_for_workspace(&selection(candidates)).into_iter().map(|i| i as u32).collect()
}

/// LSP language id from the extension map, else the first language id.
#[napi]
pub fn resolve_language_server_language_id(
    language_ids: Vec<String>,
    extension_language_ids: Option<HashMap<String, String>>,
    relative_path: String,
) -> Option<String> {
    ls::resolve_language_id(extension_language_ids.as_ref(), &language_ids, &relative_path)
}

/// The resolved workspace root and the marker probes from the file's
/// directory up to it, for a caller that checks existence itself.
#[napi]
pub fn language_server_root_probes(
    root_markers: Vec<String>,
    workspace_root: String,
    relative_path: String,
    cwd: String,
) -> LanguageServerRootWalk {
    let (root, probes) =
        ls::server_root_probes(&root_markers, &workspace_root, &relative_path, &cwd);
    LanguageServerRootWalk {
        root,
        probes: probes
            .into_iter()
            .map(|p| LanguageServerRootProbe { dir: p.dir, candidate: p.candidate })
            .collect(),
    }
}

/// Nearest directory from the file up to the workspace root holding a root
/// marker on disk, or the workspace root.
#[napi]
pub fn resolve_language_server_root(
    root_markers: Vec<String>,
    workspace_root: String,
    relative_path: String,
    cwd: String,
) -> String {
    ls::resolve_server_root(&root_markers, &workspace_root, &relative_path, &cwd, |candidate| {
        Path::new(candidate).exists()
    })
}

/// Built-in definitions as a JSON array, in preset order.
#[napi]
pub fn language_server_built_in_definitions() -> String {
    ls::built_in_definitions_json().to_owned()
}

/// Ids of the presets whose server is found on the host.
#[napi]
pub fn language_server_toolchain_preset_ids() -> Vec<String> {
    ls::TOOLCHAIN_PRESET_IDS.iter().map(|id| (*id).to_owned()).collect()
}

/// Built-ins layered with a JSON array of workspace definitions; JSON array.
#[napi]
pub fn merge_language_server_definitions(configured_json: String) -> String {
    ls::merge_with_built_ins_json(&configured_json)
}

/// Validate one definition given as JSON; `{ok, definition}` or `{ok, errors}` JSON.
#[napi]
pub fn validate_language_server_definition_json(raw_json: String) -> String {
    ls::validate_definition_json(&raw_json)
}

/// Validate a JSON list of definitions; `{definitions, errors}` JSON.
#[napi]
pub fn validate_language_server_definitions_json(raw_json: String) -> String {
    ls::validate_definitions_json(&raw_json)
}

/// Validate search paths given as JSON for Windows (`win32`) or POSIX rules;
/// `{searchPaths, errors}` JSON.
#[napi]
pub fn validate_language_server_search_paths(raw_json: String, win32: bool) -> String {
    ls::validate_search_paths_json(&raw_json, win32)
}

/// The `PATH` entry a server environment sets, or undefined when the
/// workspace adds no folders.
#[napi]
pub fn language_server_path_entry(
    search_paths: Vec<String>,
    win32: bool,
    env: Vec<LanguageServerEnvEntry>,
    home_dir: String,
) -> Option<LanguageServerPathEntry> {
    let env: Vec<(String, Option<String>)> = env.into_iter().map(|e| (e.key, e.value)).collect();
    ls::language_server_path_entry(&search_paths, win32, &env, &home_dir)
        .map(|entry| LanguageServerPathEntry { key: entry.key, value: entry.value })
}

/// Ids of the candidates the workspace appears to use, in candidate order.
#[napi]
pub fn detect_language_server_languages(
    workspace_root: String,
    candidates: Vec<LanguageServerDetectionCandidate>,
    max_depth: Option<f64>,
    max_entries: Option<f64>,
) -> Vec<String> {
    let candidates: Vec<ls::DetectionCandidate> = candidates
        .into_iter()
        .map(|c| ls::DetectionCandidate {
            id: c.id,
            root_markers: c.root_markers.unwrap_or_default(),
            file_patterns: c.file_patterns.unwrap_or_default(),
        })
        .collect();
    ls::detect_workspace_languages(&workspace_root, &candidates, max_depth, max_entries)
}

/// Detection's excluded directories and default limits.
#[napi]
pub fn language_server_detection_limits() -> LanguageServerDetectionLimits {
    LanguageServerDetectionLimits {
        excluded_directories: ls::DETECTION_EXCLUDED_DIRECTORIES
            .iter()
            .map(|d| (*d).to_owned())
            .collect(),
        max_depth: ls::DETECTION_MAX_DEPTH,
        max_entries: ls::DETECTION_MAX_ENTRIES,
    }
}
