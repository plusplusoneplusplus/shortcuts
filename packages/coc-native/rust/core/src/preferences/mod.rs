//! CoC's dashboard preferences: the global file (`<dataDir>/preferences.json`,
//! `{ "global": { … } }`) and the per-repository file
//! (`<dataDir>/repos/<workspaceId>/preferences.json`).
//!
//! Was coc's `server/preferences/{schema,merge-policy,repository}.ts`. The
//! Zod schemas became hand-written validators with Zod 4's rules: a field
//! without `.catch` that fails wipes the whole per-repo object, output keys
//! follow schema order, a field whose value was caught (or trimmed) to
//! `undefined` keeps an `undefined` slot (it clears the old value in a merge),
//! `.max()` / `.min()` on strings count code points, `.int()` means a safe
//! integer. Files are written as `JSON.stringify(value, null, 2)` through a
//! temp file and a rename.
//!
//! The LLM tool registry and the notes-root limit stay in coc; their lists
//! arrive as a [`ToolPolicy`]. `rust/core/tests/fixtures/preferences/golden.json`
//! pins the TypeScript this replaced.

mod merge;
mod schema;
mod store;
mod value;

pub use merge::{apply_global_preferences_patch, apply_repo_preferences_patch, PatchResult};
pub use schema::js_trim;
pub use schema::{
    normalize_global_preferences_for_read, validate_global_preferences,
    validate_per_repo_preferences,
};
pub use store::{
    read_global_preferences, read_preferences, read_repo_preferences, resolve_default_model,
    write_preferences, write_repo_preferences,
};
pub use value::Val;

/// Name of the preferences file in the data dir and in each repo's dir.
pub const PREFERENCES_FILE_NAME: &str = "preferences.json";
/// Fallback for Ralph max iterations when no preference is set.
pub const RALPH_DEFAULT_MAX_ITERATIONS: u32 = 20;
/// Inclusive upper bound for `maxRalphIterations`.
pub const RALPH_MAX_ITERATIONS_LIMIT: u32 = 200;
/// Inclusive upper bound (minutes) for `autoPull.intervalMinutes`.
pub const AUTO_PULL_MAX_INTERVAL_MINUTES: u32 = 1440;

/// The tool-name lists from coc's LLM tool registry that validation filters
/// with, and the notes-root limit.
#[derive(Clone, Debug, Default)]
pub struct ToolPolicy {
    /// Tools that no longer exist; dropped from every tool list.
    pub removed_llm_tools: Vec<String>,
    /// Tools that can never require approval.
    pub non_gateable_llm_tools: Vec<String>,
    /// Tools that require approval unless the repo opts out.
    pub default_approval_required_llm_tools: Vec<String>,
    /// `MAX_ADDITIONAL_NOTES_ROOTS`.
    pub max_additional_notes_roots: usize,
}
