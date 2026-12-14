//! N-API bindings for the notes sync planners.
//!
//! Synchronous: both planners are pure CPU over inputs TypeScript already
//! read (tree snapshots, file bytes), so there is no filesystem work to move
//! off the event loop. TypeScript applies the plans.

use coc_native_core::notes_sync::{
    self as core, MergeOutcome, MirrorOp, MirrorOptions, NameFolding, TreeEntry,
};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

/// How one volume compares names.
#[napi(object)]
#[derive(Clone, Copy)]
pub struct SyncNameFolding {
    /// `Note.md` and `note.md` are the same entry (Windows, default macOS).
    pub case_insensitive: bool,
    /// NFC and NFD spellings are the same entry (macOS).
    pub normalize_unicode: bool,
}

impl From<SyncNameFolding> for NameFolding {
    fn from(f: SyncNameFolding) -> Self {
        NameFolding { case_insensitive: f.case_insensitive, normalize_unicode: f.normalize_unicode }
    }
}

/// One directory entry of a snapshot, in readdir order.
#[napi(object)]
pub struct SyncTreeEntry {
    pub name: String,
    /// The `Dirent`'s directory bit.
    pub is_dir: bool,
    /// `fs.stat` size, absent when the stat failed or was not taken.
    pub size: Option<f64>,
    /// `fs.stat` mtime in ms, absent when the stat failed or was not taken.
    pub mtime_ms: Option<f64>,
    /// A directory's entries; absent when unreadable or not descended into.
    pub children: Option<Vec<SyncTreeEntry>>,
}

fn to_core(entries: Vec<SyncTreeEntry>) -> Vec<TreeEntry> {
    entries
        .into_iter()
        .map(|e| TreeEntry {
            name: e.name,
            is_dir: e.is_dir,
            size: e.size,
            mtime_ms: e.mtime_ms,
            children: e.children.map(to_core),
        })
        .collect()
}

/// What to mirror, and how.
#[napi(object)]
pub struct SyncMirrorPlanInput {
    /// The source root's entries; absent when it does not exist.
    pub src: Option<Vec<SyncTreeEntry>>,
    /// The destination root's entries; absent when it does not exist.
    pub dest: Option<Vec<SyncTreeEntry>>,
    /// Basenames never copied nor deleted, compared exactly at every depth.
    pub ignore: Vec<String>,
    /// Whether destination entries the source lacks are deleted.
    pub mirror_deletes: bool,
    /// Destination-only entries with an mtime at or after this are kept.
    pub preserve_newer_than_ms: Option<f64>,
    pub src_names: SyncNameFolding,
    pub dest_names: SyncNameFolding,
}

/// One step of a mirror plan. Paths are root-relative, `/`-separated, and
/// empty for the root.
#[napi(object)]
pub struct SyncMirrorOp {
    /// `mkdir` (recursive), `remove`, or `copy`.
    pub kind: String,
    /// The destination path.
    pub path: String,
    /// `copy`: the source path.
    pub src: Option<String>,
    /// `remove`: a directory, removed recursively; otherwise unlinked.
    pub recursive: Option<bool>,
    /// `copy`: sizes matched, mtimes did not — compare bytes first, and only
    /// realign the mtime when they are identical.
    pub compare: Option<bool>,
}

/// Plan a mirror copy of one tree over another: the old `copyDirContents`
/// decisions, in the order it made them.
#[napi]
pub fn plan_sync_mirror(input: SyncMirrorPlanInput) -> Vec<SyncMirrorOp> {
    let src = input.src.map(to_core);
    let options = MirrorOptions {
        ignore: input.ignore,
        mirror_deletes: input.mirror_deletes,
        preserve_newer_than_ms: input.preserve_newer_than_ms,
        src_names: input.src_names.into(),
        dest_names: input.dest_names.into(),
    };
    core::plan_mirror(src.as_deref(), input.dest.map(to_core), &options)
        .into_iter()
        .map(|op| match op {
            MirrorOp::Mkdir { path } => SyncMirrorOp {
                kind: "mkdir".into(),
                path,
                src: None,
                recursive: None,
                compare: None,
            },
            MirrorOp::Remove { path, recursive } => SyncMirrorOp {
                kind: "remove".into(),
                path,
                src: None,
                recursive: Some(recursive),
                compare: None,
            },
            MirrorOp::Copy { src, dest, compare } => SyncMirrorOp {
                kind: "copy".into(),
                path: dest,
                src: Some(src),
                recursive: None,
                compare: Some(compare),
            },
        })
        .collect()
}

/// One file of a tree, by repo-relative POSIX path.
#[napi(object)]
pub struct SyncTreeFile {
    pub path: String,
    pub bytes: Buffer,
}

/// The union merge's decision for one path.
#[napi(object)]
pub struct SyncMergeEntry {
    pub path: String,
    /// `identical`, `addedFromLocal`, `keptFromRemote`, `combined` or
    /// `keptBothBinary`.
    pub outcome: String,
    /// `keptBothBinary` only: where the local version is parked.
    pub local_variant_path: Option<String>,
}

/// How many paths landed in each outcome.
#[napi(object)]
pub struct SyncMergeCounts {
    pub identical: u32,
    pub added_from_local: u32,
    pub kept_from_remote: u32,
    pub combined: u32,
    pub kept_both_binary: u32,
}

/// Every path's decision, in JavaScript sort order, plus the report lists.
#[napi(object)]
pub struct SyncMergePlan {
    pub entries: Vec<SyncMergeEntry>,
    pub counts: SyncMergeCounts,
    /// Paths for the conflict resolver.
    pub combined: Vec<String>,
    /// Paths where both binaries were kept.
    pub flagged: Vec<String>,
}

/// Decide the reconcile's union merge of two trees. Paths are unique per side.
#[napi]
pub fn plan_sync_union_merge(local: Vec<SyncTreeFile>, remote: Vec<SyncTreeFile>) -> SyncMergePlan {
    fn refs(files: &[SyncTreeFile]) -> Vec<(String, &[u8])> {
        files.iter().map(|f| (f.path.clone(), f.bytes.as_ref())).collect()
    }
    let plan = core::plan_union_merge(&refs(&local), &refs(&remote));
    let count = |outcome| plan.count(outcome) as u32;
    SyncMergePlan {
        counts: SyncMergeCounts {
            identical: count(MergeOutcome::Identical),
            added_from_local: count(MergeOutcome::AddedFromLocal),
            kept_from_remote: count(MergeOutcome::KeptFromRemote),
            combined: count(MergeOutcome::Combined),
            kept_both_binary: count(MergeOutcome::KeptBothBinary),
        },
        entries: plan
            .entries
            .into_iter()
            .map(|e| SyncMergeEntry {
                path: e.path,
                outcome: e.outcome.as_str().to_owned(),
                local_variant_path: e.local_variant_path,
            })
            .collect(),
        combined: plan.combined,
        flagged: plan.flagged,
    }
}
