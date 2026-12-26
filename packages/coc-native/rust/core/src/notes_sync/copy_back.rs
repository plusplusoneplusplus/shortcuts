//! Copying the mirror back over the notes folder without losing a note saved
//! while the sync ran.
//!
//! A sync copies the notes out, commits, pulls, pushes and then copies the
//! mirror back. A note saved, created or deleted in between is newer than
//! what the mirror holds, so the copy back must not simply overwrite it. Each
//! note is settled on its own against what this sync copied out of it (its
//! *base*, [`CopiedOut`]):
//!
//! - the note is still its base: it takes the mirror's version (written, or
//!   deleted when the mirror lost it);
//! - the note changed here and the mirror's version is still the base: the
//!   note stays as saved, and the next sync sends it;
//! - both changed: two texts are combined by the caller with the base as the
//!   common ancestor and the result is written here (the next sync sends it);
//!   a note deleted here comes back with the pulled text; a note the pull
//!   deleted stays as changed here; two binaries are both kept, the local
//!   one at `<stem>.local<ext>`.
//!
//! The check and the write run under the note's write lock
//! ([`lock_note_paths`]), one note at a time and only around file work: the
//! base is known before the lock is taken, and combining two texts (git, the
//! AI) runs with no lock held. A note saved again while its texts were being
//! combined is settled afresh.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::Path;

use super::files::{list_files, plan_copy, set_times, text, under, Deletes};
use super::mirror::MirrorOp;
use super::union_merge::local_variant_path;
use crate::forge_skills::node_fs::{self, node_error};
use crate::notes_fs::{lock_note_paths, move_revision_past, note_temp_path};

/// What a sync copied out of the notes folder: the base each note is settled
/// against.
#[derive(Debug, Clone, Default)]
pub struct CopiedOut {
    /// The notes folder's files when the copy out began. A path not here had
    /// no note to copy out.
    pub paths: HashSet<String>,
    /// The copied-out bytes of the notes a merge may change, read before it;
    /// `None` when there was nothing at that path. A note of `paths` that is
    /// not here was copied out as the mirror still holds it.
    pub texts: HashMap<String, Option<Vec<u8>>>,
}

impl CopiedOut {
    /// The notes folder as it is now, before the copy out.
    pub fn list(local_dir: &Path, ignore: &[String]) -> Self {
        CopiedOut { paths: list_files(local_dir, ignore), texts: HashMap::new() }
    }

    /// Notes read whole (the reconcile reads every note before merging).
    pub fn read(notes: HashMap<String, Vec<u8>>) -> Self {
        CopiedOut {
            paths: notes.keys().cloned().collect(),
            texts: notes.into_iter().map(|(path, bytes)| (path, Some(bytes))).collect(),
        }
    }

    /// Keep the mirror's current bytes of `paths` as their base: called
    /// before a merge that may change them.
    pub fn keep_from_mirror(&mut self, mirror_dir: &Path, paths: &[String]) -> Result<(), String> {
        for path in paths {
            if self.paths.contains(path) && !self.texts.contains_key(path) {
                let bytes = read_optional(&under(mirror_dir, path))?;
                self.texts.insert(path.clone(), bytes);
            }
        }
        Ok(())
    }

    fn base<'a>(&'a self, path: &str, mirror: Option<&'a [u8]>) -> Option<&'a [u8]> {
        if !self.paths.contains(path) {
            return None;
        }
        match self.texts.get(path) {
            Some(bytes) => bytes.as_deref(),
            None => mirror,
        }
    }
}

/// How the caller combined a note changed on both sides.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Combined {
    /// One text holding both sides.
    Text(Vec<u8>),
    /// No text to combine (a binary): keep both files.
    KeepBoth,
}

/// `(path, base, here, mirror)` → both texts in one.
pub type Combine<'a> = dyn FnMut(&str, Option<&[u8]>, &[u8], &[u8]) -> Combined + 'a;

/// Copy `mirror_dir` back over `local_dir`, note by note against `copied`.
/// Returns how many notes it wrote or deleted.
pub fn copy_back_tree(
    mirror_dir: &Path,
    local_dir: &Path,
    ignore: &[String],
    deletes: Deletes,
    copied: &CopiedOut,
    combine: &mut Combine<'_>,
) -> Result<u32, String> {
    if !mirror_dir.exists() {
        return Ok(0);
    }
    let may_delete = matches!(deletes, Deletes::Mirror { .. });
    let mut changed = 0;
    for op in plan_copy(mirror_dir, local_dir, ignore, deletes) {
        match op {
            MirrorOp::Mkdir { path } => {
                let target = under(local_dir, &path);
                fs::create_dir_all(&target)
                    .map_err(|e| node_error(&e, "mkdir", Some(&text(&target)), None))?;
            }
            MirrorOp::Copy { src, dest, .. } => {
                let note = Note { mirror_dir, local_dir, may_delete, mirror: &src, local: &dest };
                changed += u32::from(note.settle(copied, combine)?);
            }
            MirrorOp::Remove { path, recursive: false } => {
                let note = Note { mirror_dir, local_dir, may_delete, mirror: &path, local: &path };
                changed += u32::from(note.settle(copied, combine)?);
            }
            MirrorOp::Remove { path, recursive: true } => {
                for file in list_files(&under(local_dir, &path), ignore) {
                    let file = format!("{path}/{file}");
                    let note =
                        Note { mirror_dir, local_dir, may_delete, mirror: &file, local: &file };
                    changed += u32::from(note.settle(copied, combine)?);
                }
                remove_empty_folders(&under(local_dir, &path));
            }
        }
    }
    Ok(changed)
}

/// What to do with one note.
#[derive(Debug, PartialEq)]
enum Step {
    /// Here and in the mirror alike.
    Same,
    /// Unchanged here: take the mirror's version.
    TakeMirror,
    /// Changed only here.
    KeepLocal,
    /// Changed on both sides.
    Combine,
}

fn step(here: Option<&[u8]>, mirror: Option<&[u8]>, base: Option<&[u8]>) -> Step {
    if here == mirror {
        Step::Same
    } else if here == base {
        Step::TakeMirror
    } else if mirror == base {
        Step::KeepLocal
    } else {
        match (here, mirror) {
            // Deleted here, changed by the pull: the pulled text comes back.
            (None, Some(_)) => Step::TakeMirror,
            // Changed here, deleted by the pull: what was saved stays.
            (Some(_), None) => Step::KeepLocal,
            _ => Step::Combine,
        }
    }
}

/// One note: its path in the mirror and in the notes folder (the two can
/// differ in case on a volume that ignores it).
struct Note<'a> {
    mirror_dir: &'a Path,
    local_dir: &'a Path,
    /// Whether a note the mirror lacks may be deleted here.
    may_delete: bool,
    mirror: &'a str,
    local: &'a str,
}

impl Note<'_> {
    /// Settle the note; whether it was written or deleted.
    fn settle(&self, copied: &CopiedOut, combine: &mut Combine<'_>) -> Result<bool, String> {
        let source = under(self.mirror_dir, self.mirror);
        let target = under(self.local_dir, self.local);
        let mirror = read_optional(&source)?;
        let base = copied.base(self.local, mirror.as_deref());
        // A note saved again while the texts were combined is settled afresh;
        // one that keeps changing is left as saved for the next sync.
        for _ in 0..3 {
            let here = {
                let _lock = lock_note_paths(&[target.as_path()]);
                let here = read_optional(&target)?;
                match step(here.as_deref(), mirror.as_deref(), base) {
                    Step::Same => {
                        if mirror.is_some() {
                            align_times(&source, &target);
                        }
                        return Ok(false);
                    }
                    Step::KeepLocal => return Ok(false),
                    Step::TakeMirror if mirror.is_none() && !self.may_delete => return Ok(false),
                    Step::TakeMirror => {
                        put(&target, mirror.as_deref(), Some(&source))?;
                        return Ok(true);
                    }
                    Step::Combine => here,
                }
            };
            let (Some(here), Some(theirs)) = (here.as_deref(), mirror.as_deref()) else {
                return Ok(false);
            };
            let combined = combine(self.local, base, here, theirs);
            // A binary's local copy is parked beside it: both paths at once.
            let parked = (combined == Combined::KeepBoth).then(|| {
                let taken = list_files(self.local_dir, &[]);
                under(self.local_dir, &local_variant_path(self.local, &taken))
            });
            let mut paths = vec![target.as_path()];
            paths.extend(parked.as_deref());
            let _lock = lock_note_paths(&paths);
            if read_optional(&target)?.as_deref() != Some(here) {
                continue;
            }
            match (combined, parked) {
                (Combined::Text(text), _) => put(&target, Some(&text), None)?,
                (Combined::KeepBoth, parked) => {
                    if let Some(parked) = parked {
                        put(&parked, Some(here), None)?;
                    }
                    put(&target, Some(theirs), Some(&source))?;
                }
            }
            return Ok(true);
        }
        Ok(false)
    }
}

/// A file's bytes, `None` when there is none.
fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => {
            Ok(None)
        }
        Err(e) => Err(node_error(&e, "open", Some(&text(path)), None)),
    }
}

/// Write `bytes` to `target` through a temporary file of its own, or delete
/// `target` when `bytes` is `None`. With `times_of`, the file takes that
/// file's times, so the next copy out sees nothing to copy. Under the note's
/// write lock.
fn put(target: &Path, bytes: Option<&[u8]>, times_of: Option<&Path>) -> Result<(), String> {
    let previous = fs::metadata(target).and_then(|meta| meta.modified()).ok();
    let Some(bytes) = bytes else {
        return match fs::remove_file(target) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => {
                Err(node_error(&e, "unlink", Some(&text(target)), None))
            }
            _ => Ok(()),
        };
    };
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| node_error(&e, "mkdir", Some(&text(parent)), None))?;
    }
    let temp = note_temp_path(target);
    let written = fs::write(&temp, bytes)
        .map_err(|e| node_error(&e, "open", Some(&text(&temp)), None))
        .and_then(|()| {
            if let Some(source) = times_of {
                align_times(source, &temp);
            }
            fs::rename(&temp, target)
                .map_err(|e| node_error(&e, "rename", Some(&text(&temp)), Some(&text(target))))
        });
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written?;
    // The note's time is its revision: an editor that read the old text must
    // not be able to save over this one.
    if let Some(previous) = previous {
        move_revision_past(target, previous);
    }
    Ok(())
}

/// Best effort: a file whose time cannot be set is compared next time.
fn align_times(source: &Path, target: &Path) {
    let times =
        fs::metadata(source).ok().and_then(|m| Some((m.accessed().ok()?, m.modified().ok()?)));
    if let Some((accessed, modified)) = times {
        let _ = set_times(target, accessed, modified);
    }
}

/// Remove `dir` and the folders in it that hold nothing any more, deepest
/// first. A folder a note was saved into since stays.
fn remove_empty_folders(dir: &Path) {
    if let Ok(entries) = node_fs::read_dir(&text(dir)) {
        for entry in entries.into_iter().filter(|entry| entry.is_dir) {
            remove_empty_folders(&dir.join(&entry.name));
        }
    }
    let _lock = lock_note_paths(&[dir]);
    let _ = fs::remove_dir(dir);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_side_is_settled_against_the_copied_out_text() {
        let (a, b, c): (&[u8], &[u8], &[u8]) = (b"a", b"b", b"c");
        assert_eq!(step(Some(a), Some(a), Some(b)), Step::Same);
        assert_eq!(step(None, None, Some(a)), Step::Same);
        // Unchanged here.
        assert_eq!(step(Some(a), Some(b), Some(a)), Step::TakeMirror);
        assert_eq!(step(Some(a), None, Some(a)), Step::TakeMirror);
        assert_eq!(step(None, Some(b), None), Step::TakeMirror);
        // Changed only here: saved, created, deleted.
        assert_eq!(step(Some(b), Some(a), Some(a)), Step::KeepLocal);
        assert_eq!(step(Some(b), None, None), Step::KeepLocal);
        assert_eq!(step(None, Some(a), Some(a)), Step::KeepLocal);
        // Changed on both sides.
        assert_eq!(step(Some(b), Some(c), Some(a)), Step::Combine);
        assert_eq!(step(Some(b), Some(c), None), Step::Combine);
        assert_eq!(step(None, Some(c), Some(a)), Step::TakeMirror);
        assert_eq!(step(Some(b), None, Some(a)), Step::KeepLocal);
    }
}
