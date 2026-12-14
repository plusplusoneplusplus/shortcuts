//! The reconcile's union-merge planner.
//!
//! Given the local and remote trees as bytes, decides what happens to every
//! path: nothing is ever deleted, a path on one side is kept, identical bytes
//! are left alone, two decodable texts go to the conflict resolver, and
//! anything else keeps both copies with the local one parked at
//! `<stem>.local<ext>`. Paths are visited in JavaScript's default sort order
//! (UTF-16 code units), so a given pair of trees always yields the same plan
//! and the same variant names.

use std::collections::{HashMap, HashSet};

/// What the union merge does with one path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeOutcome {
    Identical,
    AddedFromLocal,
    KeptFromRemote,
    Combined,
    KeptBothBinary,
}

impl MergeOutcome {
    /// Every outcome, in the order the TypeScript count record lists them.
    pub const ALL: [MergeOutcome; 5] = [
        MergeOutcome::Identical,
        MergeOutcome::AddedFromLocal,
        MergeOutcome::KeptFromRemote,
        MergeOutcome::Combined,
        MergeOutcome::KeptBothBinary,
    ];

    /// The TypeScript `MergeOutcome` string.
    pub fn as_str(self) -> &'static str {
        match self {
            MergeOutcome::Identical => "identical",
            MergeOutcome::AddedFromLocal => "addedFromLocal",
            MergeOutcome::KeptFromRemote => "keptFromRemote",
            MergeOutcome::Combined => "combined",
            MergeOutcome::KeptBothBinary => "keptBothBinary",
        }
    }
}

/// The decision for one path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeEntry {
    pub path: String,
    pub outcome: MergeOutcome,
    /// Only for [`MergeOutcome::KeptBothBinary`]: where the local copy goes.
    pub local_variant_path: Option<String>,
}

/// Every path's decision, sorted, plus the lists the report needs.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MergePlan {
    pub entries: Vec<MergeEntry>,
    /// Paths handed to the conflict resolver.
    pub combined: Vec<String>,
    /// Paths where both binaries were kept.
    pub flagged: Vec<String>,
}

impl MergePlan {
    /// How many entries landed in `outcome`.
    pub fn count(&self, outcome: MergeOutcome) -> usize {
        self.entries.iter().filter(|e| e.outcome == outcome).count()
    }
}

/// Whether bytes can go through the string-based conflict resolver: valid
/// UTF-8 (what a fatal `TextDecoder` accepts) with no NUL.
pub fn is_decodable_text(bytes: &[u8]) -> bool {
    !bytes.contains(&0) && std::str::from_utf8(bytes).is_ok()
}

/// Node's `path.posix.extname`.
fn posix_extname(path: &str) -> &str {
    let bytes = path.as_bytes();
    let mut start_dot: Option<usize> = None;
    let mut start_part = 0;
    let mut end: Option<usize> = None;
    let mut matched_slash = true;
    // 0: no non-dot seen before the last dot; 1: a dot run; -1: a real stem.
    let mut pre_dot_state = 0;
    for i in (0..bytes.len()).rev() {
        let c = bytes[i];
        if c == b'/' {
            if !matched_slash {
                start_part = i + 1;
                break;
            }
            continue;
        }
        if end.is_none() {
            matched_slash = false;
            end = Some(i + 1);
        }
        if c == b'.' {
            if start_dot.is_none() {
                start_dot = Some(i);
            } else if pre_dot_state != 1 {
                pre_dot_state = 1;
            }
        } else if start_dot.is_some() {
            pre_dot_state = -1;
        }
    }
    match (start_dot, end) {
        (Some(dot), Some(end))
            if pre_dot_state != 0
                && !(pre_dot_state == 1 && dot + 1 == end && dot == start_part + 1) =>
        {
            &path[dot..end]
        }
        _ => "",
    }
}

/// Where a binary collision's local version is parked: `<stem>.local<ext>`,
/// or `<stem>.local-<n><ext>` for the first `n` from 2 not in `taken`.
pub fn local_variant_path(file_path: &str, taken: &HashSet<String>) -> String {
    let ext = posix_extname(file_path);
    let stem = &file_path[..file_path.len() - ext.len()];
    let mut candidate = format!("{stem}.local{ext}");
    let mut n = 2;
    while taken.contains(&candidate) {
        candidate = format!("{stem}.local-{n}{ext}");
        n += 1;
    }
    candidate
}

/// Decide the union merge of two trees, each a list of (POSIX path, bytes)
/// with unique paths.
pub fn plan_union_merge(local: &[(String, &[u8])], remote: &[(String, &[u8])]) -> MergePlan {
    let local_map: HashMap<&str, &[u8]> = local.iter().map(|(p, b)| (p.as_str(), *b)).collect();
    let remote_map: HashMap<&str, &[u8]> = remote.iter().map(|(p, b)| (p.as_str(), *b)).collect();

    // Variant names must dodge every real path, plus the ones handed out.
    let mut taken: HashSet<String> =
        local_map.keys().chain(remote_map.keys()).map(|p| (*p).to_owned()).collect();
    let mut all_paths: Vec<String> = taken.iter().cloned().collect();
    all_paths.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));

    let mut plan = MergePlan::default();
    for path in all_paths {
        let local_bytes = local_map.get(path.as_str());
        let remote_bytes = remote_map.get(path.as_str());
        let (outcome, variant) = match (local_bytes, remote_bytes) {
            (Some(_), None) => (MergeOutcome::AddedFromLocal, None),
            (None, Some(_)) => (MergeOutcome::KeptFromRemote, None),
            (Some(l), Some(r)) if l == r => (MergeOutcome::Identical, None),
            (Some(l), Some(r)) if is_decodable_text(l) && is_decodable_text(r) => {
                plan.combined.push(path.clone());
                (MergeOutcome::Combined, None)
            }
            (Some(_), Some(_)) => {
                let variant = local_variant_path(&path, &taken);
                taken.insert(variant.clone());
                plan.flagged.push(path.clone());
                (MergeOutcome::KeptBothBinary, Some(variant))
            }
            (None, None) => unreachable!("every path comes from one of the two trees"),
        };
        plan.entries.push(MergeEntry { path, outcome, local_variant_path: variant });
    }
    plan
}
