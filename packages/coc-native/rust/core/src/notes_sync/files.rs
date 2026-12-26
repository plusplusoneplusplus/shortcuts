//! The mirror copy's I/O: snapshots of both trees, how each volume compares
//! names, and a [`plan_mirror`] plan applied step by step.
//!
//! Replaces `packages/coc/src/server/sync/sync-mirror.ts`. Two properties
//! keep an idle sync from touching the disk: files whose size and mtime match
//! are skipped, and same-size files are compared before being rewritten, so
//! `git add -A` need not hash them again.

use std::collections::HashSet;
use std::fs::{self, FileTimes, Metadata, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use super::mirror::{is_ignored, plan_mirror, MirrorOp, MirrorOptions, NameFolding, TreeEntry};
use crate::forge_skills::node_fs::{self, node_error};

/// Names never copied into, nor deleted from, either side, nor committed: the
/// mirror's own history, the lock file older versions kept inside the mirror,
/// and a note writer's temporary file (`*` + `notes_fs::NOTE_TEMP_SUFFIX`),
/// whether still being written or left behind by a crash.
pub const IGNORE_NAMES: [&str; 3] = [".git", ".lock", "*.coc-tmp"];

/// [`IGNORE_NAMES`] as the planners take them.
pub fn ignore_names() -> Vec<String> {
    IGNORE_NAMES.map(str::to_owned).to_vec()
}

/// What a mirror copy may delete.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Deletes {
    /// Nothing: a file missing from the source may simply be unknown to it.
    None,
    /// Whatever the source lacks, except entries whose mtime is at or after
    /// the cutoff (epoch ms), which were written too recently for the source
    /// to know about them.
    Mirror { preserve_newer_than_ms: Option<f64> },
}

/// One call that changed the disk, for callers that want to see them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiskCall<'a> {
    Mkdir(&'a Path),
    RemoveDir(&'a Path),
    Unlink(&'a Path),
    Copy(&'a Path, &'a Path),
    SetTimes(&'a Path),
}

/// Copy `src` over `dest`, changed files only. Returns how many files were
/// written; `seen` is told each call as it is made.
pub fn copy_tree(
    src: &Path,
    dest: &Path,
    ignore: &[String],
    deletes: Deletes,
    seen: &mut dyn FnMut(DiskCall<'_>),
) -> Result<u32, String> {
    let cutoff = match deletes {
        Deletes::None => None,
        Deletes::Mirror { preserve_newer_than_ms } => preserve_newer_than_ms,
    };
    let plan = plan_copy(src, dest, ignore, deletes);

    let mut copied = 0;
    for op in plan {
        match op {
            MirrorOp::Mkdir { path } => {
                let target = under(dest, &path);
                seen(DiskCall::Mkdir(&target));
                fs::create_dir_all(&target)
                    .map_err(|e| node_error(&e, "mkdir", Some(&text(&target)), None))?;
            }
            MirrorOp::Remove { path, recursive } => {
                let target = under(dest, &path);
                // Planned from the snapshot: look again right before deleting,
                // so a note written since is left for the next sync.
                if let (Some(cutoff), Ok(meta)) = (cutoff, fs::metadata(&target)) {
                    if mtime_ms(&meta).is_some_and(|m| m >= cutoff) {
                        continue;
                    }
                }
                if recursive {
                    seen(DiskCall::RemoveDir(&target));
                    node_fs::remove_all(&text(&target))?;
                } else {
                    seen(DiskCall::Unlink(&target));
                    fs::remove_file(&target)
                        .map_err(|e| node_error(&e, "unlink", Some(&text(&target)), None))?;
                }
            }
            MirrorOp::Copy { src: from, dest: to, compare } => {
                if copy_file(&under(src, &from), &under(dest, &to), compare, seen)? {
                    copied += 1;
                }
            }
        }
    }
    Ok(copied)
}

/// The steps that copy `src` over `dest`, from snapshots of both.
pub fn plan_copy(src: &Path, dest: &Path, ignore: &[String], deletes: Deletes) -> Vec<MirrorOp> {
    let (mirror_deletes, cutoff) = match deletes {
        Deletes::None => (false, None),
        Deletes::Mirror { preserve_newer_than_ms } => (true, preserve_newer_than_ms),
    };
    let src_tree = snapshot(src, ignore);
    let options = MirrorOptions {
        ignore: ignore.to_vec(),
        mirror_deletes,
        preserve_newer_than_ms: cutoff,
        src_names: volume_folding(src),
        dest_names: volume_folding(dest),
    };
    plan_mirror(src_tree.as_deref(), snapshot(dest, ignore), &options)
}

/// Every file under `dir` but the ignored names, as `/`-separated paths.
/// Names only: nothing is read.
pub fn list_files(dir: &Path, ignore: &[String]) -> HashSet<String> {
    fn walk(dir: &Path, prefix: &str, ignore: &[String], out: &mut HashSet<String>) {
        let Ok(entries) = node_fs::read_dir(&text(dir)) else { return };
        for entry in entries {
            if is_ignored(ignore, &entry.name) {
                continue;
            }
            let rel = if prefix.is_empty() {
                entry.name.clone()
            } else {
                format!("{prefix}/{}", entry.name)
            };
            if entry.is_dir {
                walk(&dir.join(&entry.name), &rel, ignore, out);
            } else if entry.is_file {
                out.insert(rel);
            }
        }
    }
    let mut out = HashSet::new();
    walk(dir, "", ignore, &mut out);
    out
}

pub(super) fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A plan's `/`-separated path under `root`.
pub(super) fn under(root: &Path, relative: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    path.extend(relative.split('/').filter(|part| !part.is_empty()));
    path
}

/// `Stats.mtimeMs`.
fn mtime_ms(meta: &Metadata) -> Option<f64> {
    let modified = meta.modified().ok()?;
    Some(match modified.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_secs_f64() * 1000.0,
        Err(before) => -before.duration().as_secs_f64() * 1000.0,
    })
}

/// Copy one planned file. With `compare`, equal bytes only move the
/// destination's mtime to the source's. Returns whether it wrote the file.
fn copy_file(
    src: &Path,
    dest: &Path,
    compare: bool,
    seen: &mut dyn FnMut(DiskCall<'_>),
) -> Result<bool, String> {
    let times = fs::metadata(src).ok().and_then(|m| Some((m.accessed().ok()?, m.modified().ok()?)));
    let read =
        |path: &Path| fs::read(path).map_err(|e| node_error(&e, "open", Some(&text(path)), None));
    let same = compare && read(src)? == read(dest)?;
    if !same {
        seen(DiskCall::Copy(src, dest));
        node_fs::copy_file(&text(src), &text(dest))?;
    }
    if let Some((accessed, modified)) = times {
        seen(DiskCall::SetTimes(dest));
        // Best effort: a file whose time cannot be set is compared next time.
        let _ = set_times(dest, accessed, modified);
    }
    Ok(!same)
}

pub(super) fn set_times(
    path: &Path,
    accessed: SystemTime,
    modified: SystemTime,
) -> std::io::Result<()> {
    let times = FileTimes::new().set_accessed(accessed).set_modified(modified);
    // Windows needs a writable handle; on Unix the owner may set the times of
    // a read-only file through a read handle.
    let file = OpenOptions::new().read(true).write(cfg!(windows)).open(path)?;
    file.set_times(times)
}

/// What the planner needs of a tree; `None` for a missing or unreadable root.
/// Ignored names are listed, because another spelling can match them on a
/// volume that ignores case, but never opened: `.git` is not walked.
fn snapshot(dir: &Path, ignore: &[String]) -> Option<Vec<TreeEntry>> {
    let entries = node_fs::read_dir(&text(dir)).ok()?;
    Some(
        entries
            .into_iter()
            .map(|entry| {
                let is_dir = entry.is_dir;
                if is_ignored(ignore, &entry.name) {
                    return TreeEntry {
                        name: entry.name,
                        is_dir,
                        size: None,
                        mtime_ms: None,
                        children: None,
                    };
                }
                let path = dir.join(&entry.name);
                let meta = fs::metadata(&path).ok();
                TreeEntry {
                    name: entry.name,
                    is_dir,
                    size: meta.as_ref().map(|m| m.len() as f64),
                    mtime_ms: meta.as_ref().and_then(mtime_ms),
                    children: if is_dir { snapshot(&path, ignore) } else { None },
                }
            })
            .collect(),
    )
}

/// How the volume holding `dir` compares names. Case is probed. Normalization
/// cannot be probed without a non-ASCII name, so it follows the platform:
/// macOS volumes treat NFC and NFD spellings as one name.
fn volume_folding(dir: &Path) -> NameFolding {
    NameFolding {
        case_insensitive: ignores_case(dir),
        normalize_unicode: cfg!(target_os = "macos"),
    }
}

/// Look the nearest existing component with a cased letter up under its own
/// and its flipped spelling: the volume ignores case when both are one file.
fn ignores_case(dir: &Path) -> bool {
    let resolved = std::path::absolute(dir).unwrap_or_else(|_| dir.to_path_buf());
    for current in resolved.ancestors() {
        let (Some(name), Some(parent)) = (current.file_name(), current.parent()) else {
            break;
        };
        let name = name.to_string_lossy();
        let flipped = flip_case(&name);
        if flipped != name && current.exists() {
            return same_file(current, &parent.join(flipped));
        }
    }
    cfg!(any(windows, target_os = "macos"))
}

fn flip_case(name: &str) -> String {
    name.chars()
        .flat_map(|c| -> Vec<char> {
            if c.to_uppercase().eq([c]) {
                c.to_lowercase().collect()
            } else {
                c.to_uppercase().collect()
            }
        })
        .collect()
}

#[cfg(unix)]
fn same_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(a), Ok(b)) => a.ino() == b.ino() && a.dev() == b.dev(),
        _ => false,
    }
}

/// Windows resolves a path to its stored spelling.
#[cfg(not(unix))]
fn same_file(a: &Path, b: &Path) -> bool {
    matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The sync leaves out exactly the names note writers give their
    /// temporary files, at any depth, and nothing else that looks close.
    #[test]
    fn the_sync_ignores_note_temporary_files() {
        let ignore = ignore_names();
        assert!(ignore.contains(&format!("*{}", crate::notes_fs::NOTE_TEMP_SUFFIX)));
        let temp = crate::notes_fs::note_temp_path(Path::new("notes/sub/a.md"));
        let temp = temp.file_name().unwrap().to_str().unwrap();
        assert!(is_ignored(&ignore, temp), "{temp}");
        for name in [".git", ".lock"] {
            assert!(is_ignored(&ignore, name), "{name}");
        }
        for name in ["a.md", "a.coc-tmp.md", "a.tmp", ".gitignore", "x.lock"] {
            assert!(!is_ignored(&ignore, name), "{name}");
        }
    }

    #[test]
    fn flips_only_cased_letters() {
        assert_eq!(flip_case("My-notes_1é"), "mY-NOTES_1É");
        assert_eq!(flip_case("123"), "123");
    }

    #[test]
    fn an_unchanged_tree_is_not_written_again() {
        let root = tempfile::tempdir().unwrap();
        let (src, dest) = (root.path().join("src"), root.path().join("dest"));
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::write(src.join("sub/a.md"), "a").unwrap();
        let copy = |calls: &mut u32| {
            copy_tree(
                &src,
                &dest,
                &ignore_names(),
                Deletes::Mirror { preserve_newer_than_ms: None },
                &mut |call| {
                    if !matches!(call, DiskCall::Mkdir(_)) {
                        *calls += 1;
                    }
                },
            )
            .unwrap()
        };
        let mut calls = 0;
        assert_eq!(copy(&mut calls), 1);
        calls = 0;
        assert_eq!(copy(&mut calls), 0);
        assert_eq!(calls, 0, "sub-millisecond mtimes survive the copy");
    }

    #[cfg(unix)]
    #[test]
    fn a_read_only_file_keeps_its_time() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let (src, dest) = (root.path().join("src"), root.path().join("dest"));
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.md"), "a").unwrap();
        fs::set_permissions(src.join("a.md"), fs::Permissions::from_mode(0o444)).unwrap();
        copy_tree(&src, &dest, &[], Deletes::None, &mut |_| {}).unwrap();
        let time = |p: PathBuf| fs::metadata(p).unwrap().modified().unwrap();
        assert_eq!(time(src.join("a.md")), time(dest.join("a.md")));
    }
}
