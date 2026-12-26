//! Planning for the notes sync engine (`packages/coc/src/server/sync/`).
//!
//! Two pure planners, no filesystem and no git:
//!
//! - [`mirror`] decides what a mirror copy of one directory tree over another
//!   does: which directories to create, which destination entries to delete,
//!   and which files to copy outright or byte-compare first.
//! - [`union_merge`] decides, for the one-time reconcile, what happens to
//!   every path across two trees held as bytes.
//!
//! Both are pinned to the TypeScript they replaced by
//! `tests/fixtures/sync_mirror/golden.json`.
//!
//! Beside them, the rest of the engine's decisions, pinned by
//! `tests/fixtures/sync_reconcile/golden.json`:
//!
//! - [`reconcile`]: the baseline and resolution markers, the reconcile
//!   predicates, the tree reads, the merge write-back and the commit messages.
//! - [`conflict`]: the textual merge, the AI prompt and the answer checks.
//! - [`git`]: every git command the mirror runs and how its answer is read.
//!
//! - [`files`]: the mirror copy's I/O around the planner.
//! - [`copy_back`]: the copy back into the notes folder, note by note, so a
//!   note saved during the sync is not overwritten.
//! - [`lock`]: the lock that keeps two syncs off one mirror.
//! - [`run`]: a whole sync in order, pinned by
//!   `tests/fixtures/sync_run/golden.json`.
//!
//! The timer, the status object, the logger and the AI call stay in
//! TypeScript.

pub mod conflict;
pub mod copy_back;
pub mod files;
pub mod git;
pub mod lock;
pub mod mirror;
pub mod reconcile;
pub mod run;
pub mod union_merge;

pub use mirror::{fold_name, plan_mirror, MirrorOp, MirrorOptions, NameFolding, TreeEntry};
pub use union_merge::{
    is_decodable_text, local_variant_path, plan_union_merge, MergeEntry, MergeOutcome, MergePlan,
};
