//! Language-server definitions (layer 7, slice 1 of
//! `packages/coc/src/server/language-servers`): the built-in presets, the
//! definition schema, file-pattern matching, server selection, project-root
//! discovery, workspace search paths and workspace language detection.
//!
//! Everything here is language-neutral: a definition says which files it
//! claims and how its server starts, and nothing knows about a particular
//! language. Strings follow JavaScript semantics where the TypeScript relied
//! on them (UTF-16 lengths and ordering, `trim`, `RegExp`), and definitions
//! keep their key order so the JSON written back reads as it did.

pub mod archive_install;
pub mod client_requests;
pub mod config;
pub mod config_store;
pub mod connection;
mod detection;
pub mod external_sources;
pub mod file_identity;
mod file_match;
pub mod host;
pub mod install;
mod ordered;
mod presets;
pub mod prime_document;
mod pull_diagnostics;
pub mod runtimes;
mod schema;
mod search_paths;
mod selection;
pub mod session_lifecycle;
pub mod session_registry;
pub mod uri_mapping;
mod zip;

pub use detection::{
    detect_workspace_languages, DetectionCandidate, DETECTION_EXCLUDED_DIRECTORIES,
    DETECTION_MAX_DEPTH, DETECTION_MAX_ENTRIES,
};
pub use file_match::{
    best_matching_pattern, file_extension, matches_pattern, normalize_relative_path,
    pattern_specificity,
};
pub use ordered::OrderedObject;
pub use presets::{
    built_in_definitions, built_in_definitions_json, installable_for_effective,
    merge_with_built_ins, merge_with_built_ins_json, TOOLCHAIN_PRESET_IDS,
};
pub use schema::{
    validate_definition, validate_definition_json, validate_definitions, validate_definitions_json,
    DefinitionError, DefinitionValidation, DefinitionsValidation,
};
pub use search_paths::{
    language_server_path_entry, validate_search_paths, validate_search_paths_json, PathEntry,
    SearchPathsValidation, MAX_SEARCH_PATHS, MAX_SEARCH_PATH_LENGTH,
};
pub use selection::{
    resolve_language_id, resolve_server_root, select_for_file, select_for_workspace,
    server_root_probes, SelectionCandidate, ServerRootProbe,
};
