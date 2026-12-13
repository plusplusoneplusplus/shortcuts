//! Planning for the notes sync engine (`packages/coc/src/server/sync/`).
//!
//! Two pure planners, no filesystem and no git:
//!
//! - [`mirror`] decides what a mirror copy of one directory tree over another
//!   does: which directories to create, which destination entries to delete,
//!   and which files to copy outright or byte-compare first. TypeScript takes
//!   the two snapshots and applies the plan in order.
//! - [`union_merge`] decides, for the one-time reconcile, what happens to
//!   every path across two trees held as bytes.
//!
//! Both are pinned to the TypeScript they replaced by
//! `tests/fixtures/sync_mirror/golden.json`.

pub mod mirror;
pub mod union_merge;

pub use mirror::{fold_name, plan_mirror, MirrorOp, MirrorOptions, NameFolding, TreeEntry};
pub use union_merge::{
    is_decodable_text, local_variant_path, plan_union_merge, MergeEntry, MergeOutcome, MergePlan,
};
