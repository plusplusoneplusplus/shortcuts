//! Reading and autosaving a single note.
//!
//! A port of the `GET /notes/content` body in `notes-read-handler.ts` and the
//! `PUT /notes/content` body in `notes-write-handler.ts`.
//!
//! The two routes share their path resolution, and it is not the same rule as
//! the rest of the Notes API: the **default** managed root accepts absolute
//! paths (chat-created and session-state files the SPA edits live outside the
//! notes tree) and checks them against an allow-list of prefixes the caller
//! computes — workspace data dir, `~/.copilot`, the workspace root. A
//! **selected** root has no such escape hatch and goes through
//! [`resolve_safe_notes_path`].

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use super::index_sync;
use super::path_safety::{
    is_absolute_request, is_same_or_within_directory, lexical_relative, resolve_lexically,
    resolve_safe_notes_path, spelled_notes_path, PathSafetyError, SafePathOptions,
    PATH_SAFETY_STATUS_CODE,
};
use super::timestamp::{js_round, unix_millis_f64};
use super::write_lock::{lock_note_paths, move_revision_past, note_temp_path, NoteWriteGuard};

/// Which regime the request runs under, and what the default root is allowed to
/// reach.
#[derive(Debug, Clone, Copy)]
pub struct ContentOptions<'a> {
    /// The managed default root, with the absolute-path escape hatch.
    pub is_default_root: bool,
    /// Directories an absolute (or root-relative) path may live under when
    /// `is_default_root`. Computed in Node — it knows the data dir, the home
    /// directory and the workspace root. Ignored for a selected root.
    pub allowed_prefixes: &'a [PathBuf],
}

/// Why a content operation could not be completed. The variants map one-to-one
/// onto the status codes the routes already return.
#[derive(Debug)]
pub enum ContentError {
    /// 403, carrying the message the client sees verbatim.
    Denied(PathSafetyError),
    /// 404 `File not found`.
    NotFound,
    /// The existing file is not valid UTF-8.
    InvalidUtf8,
    /// 500; the route prefixes the message with `Failed to read/write file: `.
    Io(io::Error),
}

impl ContentError {
    fn denied(message: &str) -> Self {
        ContentError::Denied(PathSafetyError {
            error: message.to_string(),
            status_code: PATH_SAFETY_STATUS_CODE,
        })
    }
}

impl From<PathSafetyError> for ContentError {
    fn from(error: PathSafetyError) -> Self {
        ContentError::Denied(error)
    }
}

/// A note as the read route returns it.
#[derive(Debug, Clone, PartialEq)]
pub struct NoteContent {
    pub content: String,
    pub mtime_ms: f64,
    pub invalid_utf8: bool,
}

/// The two ways an autosave can end.
#[derive(Debug, Clone, PartialEq)]
pub enum WriteOutcome {
    Written {
        mtime_ms: f64,
    },
    /// Optimistic-locking failure: the file moved under the client. The route
    /// answers 409 with both fields so the SPA can offer a merge.
    Conflict {
        current_mtime: f64,
        current_content: String,
    },
}

/// The message the default root returns when a path lands outside every
/// allowed prefix. It says *workspace data directory* rather than naming the
/// prefix that failed, and that wording is what the SPA matches on.
const OUTSIDE_WORKSPACE: &str = "Access denied: path is outside workspace data directory";

/// Where a request's note is, by its spelling alone, as
/// [`resolve_content_path`] gives it once the checks pass: what saves and reads
/// of the note lock before they look at the disk.
fn content_path(
    notes_root: &Path,
    requested_path: &str,
    options: ContentOptions<'_>,
) -> Result<PathBuf, ContentError> {
    Ok(if options.is_default_root && is_absolute_request(requested_path) {
        resolve_lexically(Path::new(requested_path))
    } else if !options.is_default_root {
        spelled_notes_path(notes_root, requested_path)?
    } else {
        resolve_lexically(&resolve_lexically(notes_root).join(requested_path))
    })
}

/// The note's lock, and its path checked under it. The check follows the
/// note's links, so it must not overlap a save of the note: on Windows a check
/// that opens the note while a save renames its text over it sees the replaced
/// file, which Windows has moved out of the folder, and refuses it as a link
/// out of the collection.
fn locked_content_path(
    notes_root: &Path,
    requested_path: &str,
    options: ContentOptions<'_>,
) -> Result<(NoteWriteGuard, PathBuf), ContentError> {
    let path = content_path(notes_root, requested_path, options)?;
    let lock = lock_note_paths(&[path.as_path()]);
    let resolved = resolve_content_path(notes_root, requested_path, options)?;
    if resolved != path {
        return Err(ContentError::Io(io::Error::other(format!(
            "note path {} resolved to {}",
            path.display(),
            resolved.display()
        ))));
    }
    Ok((lock, resolved))
}

/// Resolve a client-supplied content path to the file to touch.
///
/// Shared by both routes deliberately: a path that reads must be the same path
/// that writes, or the conflict check would guard a different file than the one
/// the rename lands on.
pub fn resolve_content_path(
    notes_root: &Path,
    requested_path: &str,
    options: ContentOptions<'_>,
) -> Result<PathBuf, ContentError> {
    let resolved = if options.is_default_root && is_absolute_request(requested_path) {
        resolve_lexically(Path::new(requested_path))
    } else if !options.is_default_root {
        resolve_safe_notes_path(notes_root, requested_path, SafePathOptions::default())?
            .absolute_path
    } else {
        resolve_lexically(&resolve_lexically(notes_root).join(requested_path))
    };

    if options.is_default_root && !is_allowed_path(&resolved, options.allowed_prefixes) {
        return Err(ContentError::denied(OUTSIDE_WORKSPACE));
    }
    Ok(resolved)
}

fn is_allowed_path(resolved: &Path, allowed_prefixes: &[PathBuf]) -> bool {
    allowed_prefixes.iter().any(|prefix| is_same_or_within_directory(resolved, prefix))
}

/// Read a note.
///
/// Invalid UTF-8 is replaced for display and marked so it cannot be saved.
pub fn read_note(
    notes_root: &Path,
    requested_path: &str,
    options: ContentOptions<'_>,
) -> Result<NoteContent, ContentError> {
    // Under the note's lock, like a save: see `write_note`.
    let (_lock, resolved) = locked_content_path(notes_root, requested_path, options)?;

    let bytes = fs::read(&resolved).map_err(read_error)?;
    let metadata = fs::metadata(&resolved).map_err(read_error)?;
    Ok(NoteContent {
        content: String::from_utf8_lossy(&bytes).into_owned(),
        mtime_ms: modified_millis(&metadata),
        invalid_utf8: std::str::from_utf8(&bytes).is_err(),
    })
}

/// Autosave a note.
///
/// `expected_mtime` is the optimistic lock. Both sides are rounded to whole
/// milliseconds before comparing: the client got its value as a JSON number and
/// filesystems disagree about sub-millisecond precision, so an exact comparison
/// would report phantom conflicts. A missing file is never a conflict — that is
/// the first save of a new note.
///
/// The write itself goes to a temporary sibling of its own and is renamed into
/// place, so a reader (the search indexer, the git autocommit, another tab)
/// never observes a half-written note. The note's write lock is held from the
/// check to the rename: of several saves from one revision exactly one wins,
/// and the others get the conflict.
pub fn write_note(
    notes_root: &Path,
    requested_path: &str,
    content: &str,
    expected_mtime: Option<f64>,
    options: ContentOptions<'_>,
) -> Result<WriteOutcome, ContentError> {
    let (_lock, resolved) = locked_content_path(notes_root, requested_path, options)?;

    // The note's time before this write: the write must not keep its revision.
    let previous = match fs::metadata(&resolved) {
        Ok(metadata) if metadata.is_file() => {
            let bytes = fs::read(&resolved).map_err(ContentError::Io)?;
            if std::str::from_utf8(&bytes).is_err() {
                return Err(ContentError::InvalidUtf8);
            }
            metadata.modified().ok()
        }
        Ok(_) => None,
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(ContentError::Io(error)),
    };

    if let Some(expected) = expected_mtime {
        match fs::metadata(&resolved) {
            Ok(metadata) => {
                let current = modified_millis(&metadata);
                if js_round(current) != js_round(expected) {
                    let bytes = fs::read(&resolved).map_err(ContentError::Io)?;
                    return Ok(WriteOutcome::Conflict {
                        current_mtime: current,
                        current_content: String::from_utf8_lossy(&bytes).into_owned(),
                    });
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(ContentError::Io(error)),
        }
    }

    let temp_path = temp_sibling(notes_root, &resolved, options)?;
    if let Some(parent) = resolved.parent() {
        fs::create_dir_all(parent).map_err(ContentError::Io)?;
    }
    let written = fs::write(&temp_path, content).and_then(|()| fs::rename(&temp_path, &resolved));
    if let Err(error) = written {
        let _ = fs::remove_file(&temp_path);
        return Err(ContentError::Io(error));
    }
    if let Some(previous) = previous {
        #[cfg(test)]
        tests::keep_stamp_if_coarse(&resolved, previous);
        move_revision_past(&resolved, previous);
    }

    let metadata = fs::metadata(&resolved).map_err(ContentError::Io)?;
    index_sync::file_changed(notes_root, &resolved);
    Ok(WriteOutcome::Written { mtime_ms: modified_millis(&metadata) })
}

/// A temporary sibling of `resolved` for this write alone. On a selected root
/// it is re-checked like any path there, so a symlinked folder can't send it
/// somewhere the note itself could never go.
fn temp_sibling(
    notes_root: &Path,
    resolved: &Path,
    options: ContentOptions<'_>,
) -> Result<PathBuf, ContentError> {
    let temp_path = note_temp_path(resolved);
    if options.is_default_root {
        return Ok(temp_path);
    }
    let relative = lexical_relative(notes_root, &temp_path);
    let safe = resolve_safe_notes_path(
        notes_root,
        &relative.to_string_lossy(),
        SafePathOptions::default(),
    )?;
    Ok(safe.absolute_path)
}

fn modified_millis(metadata: &fs::Metadata) -> f64 {
    metadata.modified().map(unix_millis_f64).unwrap_or(0.0)
}

/// Only a missing file is a 404. Everything else — `EISDIR`, `ENOTDIR`,
/// permissions — is a 500, matching the read route's single `ENOENT` test.
fn read_error(error: io::Error) -> ContentError {
    if error.kind() == io::ErrorKind::NotFound {
        return ContentError::NotFound;
    }
    ContentError::Io(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes_fs::write_lock::set_modified;
    use std::cell::Cell;
    use std::time::{Duration, SystemTime};

    thread_local! {
        /// Saves on this thread act as on a filesystem with coarse times: the
        /// new text keeps the time the note had before the write.
        static COARSE: Cell<bool> = const { Cell::new(false) };
    }

    pub(super) fn keep_stamp_if_coarse(path: &Path, previous: SystemTime) {
        if COARSE.with(Cell::get) {
            set_modified(path, previous).expect("keep the old time");
        }
    }

    /// Two saves from one revision, where the first one's text got the same
    /// time as the note had: the second must still get the conflict. The
    /// same time is forced, not waited for.
    #[test]
    fn a_save_that_keeps_the_old_time_still_ends_that_revision() {
        COARSE.with(|coarse| coarse.set(true));
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let note = root.join("note.md");
        fs::write(&note, "base").unwrap();
        let base_ms = 1_600_000_000_000_u64;
        set_modified(&note, SystemTime::UNIX_EPOCH + Duration::from_millis(base_ms)).unwrap();
        let options = ContentOptions { is_default_root: false, allowed_prefixes: &[] };
        let base = Some(base_ms as f64);

        let first = write_note(&root, "note.md", "first", base, options).unwrap();
        let second = write_note(&root, "note.md", "second", base, options).unwrap();

        let WriteOutcome::Written { mtime_ms } = first else { panic!("{first:?}") };
        assert_ne!(js_round(mtime_ms), base_ms as f64);
        let WriteOutcome::Conflict { current_content, .. } = &second else { panic!("{second:?}") };
        assert_eq!(current_content, "first");
        assert_eq!(fs::read_to_string(&note).unwrap(), "first");
    }
}
