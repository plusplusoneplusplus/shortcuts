//! The mirror-copy planner.
//!
//! Replaces the decisions `copyDirContents` used to make between filesystem
//! calls. Given snapshots of the source and destination trees (readdir order,
//! the directory bit, `fs.stat` size and mtime), it returns the operations the
//! old recursion performed, in the order it performed them:
//!
//! 1. `mkdir -p` the destination directory.
//! 2. Delete pass (when `mirror_deletes`): every destination entry that is not
//!    ignored, that the source has no entry for, and whose mtime is below
//!    `preserve_newer_than_ms`, is removed (directories recursively).
//! 3. Copy pass, in source order, skipping ignored names: a directory recurses;
//!    a file whose destination has the same size and the same whole-millisecond
//!    mtime is skipped, one with the same size is byte-compared before being
//!    rewritten, anything else is copied.
//!
//! "The source has an entry for it" and "the destination entry for this
//! source name" were filesystem lookups, so they followed the volume's name
//! semantics: a case-insensitive volume (Windows, default macOS) finds
//! `Note.md` when asked for `note.md`, and macOS finds an NFD name when asked
//! for its NFC form. Each side's [`NameFolding`] reproduces that. Paths in
//! the plan are built from the names the old code joined: destination paths
//! use the source's spelling, as `path.join(dest, entry.name)` did, and the
//! volume resolves them to the existing entry.
//!
//! The destination snapshot is updated as the plan is built, so a later step
//! sees what an earlier one did, exactly as the sequential original saw the
//! disk: two source names that fold to one destination entry copy into the
//! same file, and the second directory recursion sees the first one's writes.

use unicode_normalization::UnicodeNormalization;

/// How a volume compares names.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct NameFolding {
    /// `Note.md` and `note.md` name the same entry (Windows, default macOS).
    pub case_insensitive: bool,
    /// NFC and NFD spellings name the same entry (macOS APFS and HFS+).
    pub normalize_unicode: bool,
}

/// The comparison key for `name` on a volume with these semantics: NFC when
/// the volume ignores normalization, then each code point's single-code-point
/// uppercase when it ignores case. A code point whose uppercase is longer than
/// one (`ß`) stays as it is, close to NTFS's per-unit upcase table.
pub fn fold_name(name: &str, folding: NameFolding) -> String {
    let normalized: String =
        if folding.normalize_unicode { name.nfc().collect() } else { name.to_owned() };
    if !folding.case_insensitive {
        return normalized;
    }
    normalized
        .chars()
        .map(|c| {
            let mut upper = c.to_uppercase();
            match (upper.next(), upper.next()) {
                (Some(u), None) => u,
                _ => c,
            }
        })
        .collect()
}

/// One directory entry in a snapshot.
#[derive(Debug, Clone, PartialEq)]
pub struct TreeEntry {
    pub name: String,
    /// The `Dirent`'s directory bit (a symlink to a directory is not one).
    pub is_dir: bool,
    /// `fs.stat` size; `None` when the stat failed or was not taken.
    pub size: Option<f64>,
    /// `fs.stat` mtime in ms; `None` when the stat failed or was not taken.
    pub mtime_ms: Option<f64>,
    /// A directory's entries; `None` when it could not be read or was not
    /// descended into (ignored names).
    pub children: Option<Vec<TreeEntry>>,
}

/// What `copyDirContents` was told.
#[derive(Debug, Clone, Default)]
pub struct MirrorOptions {
    /// Basenames never copied from the source nor deleted from the
    /// destination, at every depth; see [`is_ignored`].
    pub ignore: Vec<String>,
    /// Whether destination entries the source lacks are deleted.
    pub mirror_deletes: bool,
    /// Destination-only entries with an mtime at or after this are kept.
    pub preserve_newer_than_ms: Option<f64>,
    pub src_names: NameFolding,
    pub dest_names: NameFolding,
}

/// One step of a plan. Paths are relative to their root, `/`-separated, and
/// empty for the root itself.
#[derive(Debug, Clone, PartialEq)]
pub enum MirrorOp {
    /// `mkdir -p` of a destination directory.
    Mkdir { path: String },
    /// Delete a destination entry: recursively for a directory, `unlink`
    /// otherwise.
    Remove { path: String, recursive: bool },
    /// Copy a source file over a destination path. With `compare`, the sizes
    /// matched but the mtimes did not: identical bytes only realign the
    /// destination's mtime, different bytes are copied.
    Copy { src: String, dest: String, compare: bool },
}

/// A mtime value for an entry this plan creates: it is written "now", which is
/// after any cutoff a caller passes.
const FRESH: f64 = f64::INFINITY;

struct Planner<'a> {
    options: &'a MirrorOptions,
    ops: Vec<MirrorOp>,
}

/// Whether `name` is one of `ignore`: the same name exactly, or, for an entry
/// `*<end>`, any name ending in `<end>`. The same entries are `git add`
/// exclude pathspecs, where `*<end>` matches at every depth too.
pub fn is_ignored(ignore: &[String], name: &str) -> bool {
    ignore.iter().any(|ignored| match ignored.strip_prefix('*') {
        Some(end) => name.ends_with(end),
        None => ignored == name,
    })
}

fn join(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

impl Planner<'_> {
    fn ignored(&self, name: &str) -> bool {
        is_ignored(&self.options.ignore, name)
    }

    /// One level of the old recursion. `dest` is the model of the destination
    /// directory's entries, `None` when it could not be listed.
    fn copy_dir(
        &mut self,
        src: Option<&[TreeEntry]>,
        dest: &mut Option<Vec<TreeEntry>>,
        src_path: &str,
        dest_path: &str,
    ) {
        self.ops.push(MirrorOp::Mkdir { path: dest_path.to_owned() });

        if self.options.mirror_deletes {
            if let Some(entries) = dest.as_mut() {
                self.delete_pass(src, entries, dest_path);
            }
        }

        let Some(src) = src else {
            return;
        };
        // `mkdir -p` made a missing destination an empty one.
        let dest = dest.get_or_insert_with(Vec::new);

        for entry in src {
            if self.ignored(&entry.name) {
                continue;
            }
            let child_src = join(src_path, &entry.name);
            let child_dest = join(dest_path, &entry.name);
            let key = fold_name(&entry.name, self.options.dest_names);
            let existing =
                dest.iter().position(|d| fold_name(&d.name, self.options.dest_names) == key);

            if entry.is_dir {
                let index = existing.unwrap_or_else(|| {
                    dest.push(TreeEntry {
                        name: entry.name.clone(),
                        is_dir: true,
                        size: None,
                        mtime_ms: Some(FRESH),
                        children: Some(Vec::new()),
                    });
                    dest.len() - 1
                });
                let target = &mut dest[index];
                // A file in the way makes the real `mkdir` throw; the plan
                // still carries the step that will.
                let mut children = if target.is_dir { target.children.take() } else { None };
                self.copy_dir(entry.children.as_deref(), &mut children, &child_src, &child_dest);
                if target.is_dir {
                    target.children = children;
                }
            } else {
                self.copy_file(entry, existing, dest, &child_src, &child_dest);
            }
        }
    }

    fn delete_pass(
        &mut self,
        src: Option<&[TreeEntry]>,
        dest: &mut Vec<TreeEntry>,
        dest_path: &str,
    ) {
        let src_keys: Vec<String> = src
            .unwrap_or_default()
            .iter()
            .map(|e| fold_name(&e.name, self.options.src_names))
            .collect();
        let cutoff = self.options.preserve_newer_than_ms;
        let mut index = 0;
        while index < dest.len() {
            let entry = &dest[index];
            let keep = self.ignored(&entry.name)
                || src_keys.contains(&fold_name(&entry.name, self.options.src_names))
                // Freshly written during this tick: absent from the early
                // source snapshot but not a deletion.
                || matches!((cutoff, entry.mtime_ms), (Some(c), Some(m)) if m >= c);
            if keep {
                index += 1;
                continue;
            }
            self.ops.push(MirrorOp::Remove {
                path: join(dest_path, &entry.name),
                recursive: entry.is_dir,
            });
            dest.remove(index);
        }
    }

    fn copy_file(
        &mut self,
        src: &TreeEntry,
        existing: Option<usize>,
        dest: &mut Vec<TreeEntry>,
        src_path: &str,
        dest_path: &str,
    ) {
        let compare = match (existing.map(|i| &dest[i]), src.size, src.mtime_ms) {
            (Some(d), Some(size), Some(mtime)) if d.size == Some(size) => match d.mtime_ms {
                // Same size and the same whole millisecond: unchanged.
                Some(dm) if dm.floor() == mtime.floor() => return,
                Some(_) => true,
                None => false,
            },
            _ => false,
        };
        self.ops.push(MirrorOp::Copy {
            src: src_path.to_owned(),
            dest: dest_path.to_owned(),
            compare,
        });
        // Either way the destination ends with the source's bytes and its
        // mtime, set through a `Date` (whole milliseconds).
        let size = src.size;
        let mtime_ms = src.mtime_ms.map(f64::trunc);
        match existing {
            Some(index) => {
                let entry = &mut dest[index];
                entry.size = size;
                entry.mtime_ms = mtime_ms;
            }
            None => dest.push(TreeEntry {
                name: src.name.clone(),
                is_dir: false,
                size,
                mtime_ms,
                children: None,
            }),
        }
    }
}

/// Plan a mirror of `src` over `dest`. `None` is a root that does not exist
/// (or could not be listed).
pub fn plan_mirror(
    src: Option<&[TreeEntry]>,
    dest: Option<Vec<TreeEntry>>,
    options: &MirrorOptions,
) -> Vec<MirrorOp> {
    let mut planner = Planner { options, ops: Vec::new() };
    let mut dest = dest;
    planner.copy_dir(src, &mut dest, "", "");
    planner.ops
}
