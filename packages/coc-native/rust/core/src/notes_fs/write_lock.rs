//! One writer at a time for each note, the temporary files writers use, and
//! a new revision for every write.
//!
//! A save checks the note's revision and then renames its text into place.
//! Two saves that both pass the check before either renames would both be
//! told "saved", and only one text would stay. So every writer of note files
//! in this process — the save, restoring a version, rename and delete — holds
//! [`lock_note_paths`] for the paths it changes, from its check to its rename.
//!
//! Two paths are in each other's way when one is the other or lies inside it:
//! a folder rename or delete waits for saves below that folder and the other
//! way round, while saves of other notes go on. The lock is a plain `std`
//! mutex and condition variable: writers run on blocking threads and never
//! hold it across an `.await`.
//!
//! Lock order. The notes sync's own lock comes first: its `SyncLock` file,
//! and in coc-server the wait for a running sync before "sync now" starts
//! one. Inside it, the copy back into the notes folder
//! (`notes_sync::copy_back`) takes one note's lock at a time, only around
//! reading, comparing and writing that note; git, the network and the AI run
//! with no note lock held. Nothing that holds a note's lock waits for the
//! sync, for git, for the network or for another note lock (a writer that
//! needs two paths takes them in one call), so the sync and the note writers
//! can never wait for each other.
//!
//! A note's revision is its modified time in whole milliseconds, so a write
//! must also leave a time that rounds differently from the one before it
//! ([`move_revision_past`]); otherwise a second save from the old revision
//! would still pass the check.

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

use super::path_safety::resolve_lexically;
use super::timestamp::{js_round, unix_millis_f64};

/// The ending of every temporary file a note writer makes. No note ends this
/// way: the tree and the search index take only `.md` files, and the notes git
/// commit leaves these names out.
pub const NOTE_TEMP_SUFFIX: &str = ".coc-tmp";

/// The paths writers hold now. A path can be in here twice: a guard takes
/// all of its paths at once, and an empty list never waits.
static HELD: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
static RELEASED: Condvar = Condvar::new();

/// Paths held by one writer; dropping it lets the next writer in.
#[must_use = "the paths are free again as soon as the guard is dropped"]
pub struct NoteWriteGuard {
    keys: Vec<PathBuf>,
}

/// Wait until no other writer holds any of `paths` (or a folder above or a
/// path below one of them), then hold them all. Taking them all at once means
/// two writers that need two paths each can't wait for each other.
pub fn lock_note_paths(paths: &[&Path]) -> NoteWriteGuard {
    let keys: Vec<PathBuf> = paths.iter().map(|path| lock_key(path)).collect();
    let mut held = held();
    while held.iter().any(|other| keys.iter().any(|key| in_the_way(other, key))) {
        held = RELEASED.wait(held).unwrap_or_else(PoisonError::into_inner);
    }
    held.extend(keys.iter().cloned());
    NoteWriteGuard { keys }
}

impl Drop for NoteWriteGuard {
    fn drop(&mut self) {
        let mut held = held();
        for key in &self.keys {
            if let Some(index) = held.iter().position(|other| other == key) {
                held.swap_remove(index);
            }
        }
        drop(held);
        RELEASED.notify_all();
    }
}

fn held() -> MutexGuard<'static, Vec<PathBuf>> {
    HELD.lock().unwrap_or_else(PoisonError::into_inner)
}

fn in_the_way(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

/// The path with its existing folders resolved, so two spellings of one note
/// (a symlinked root, `..`) share a key. The last part stays as written: the
/// note may not exist yet, or be a link the rename replaces.
fn lock_key(path: &Path) -> PathBuf {
    let path = resolve_lexically(path);
    let mut rest: Vec<OsString> = Vec::new();
    let mut folder = path.as_path();
    while let (Some(parent), Some(name)) = (folder.parent(), folder.file_name()) {
        rest.push(name.to_owned());
        folder = parent;
        if let Ok(real) = fs::canonicalize(folder) {
            return rest.iter().rev().fold(real, |key, part| key.join(part));
        }
    }
    path
}

/// A temporary file of its own for one write of `target`, in the same folder
/// so the rename stays on one filesystem: `.<random>.coc-tmp`, 41 bytes. The
/// note's own name stays out of it: a name may have 255 bytes, and a note
/// whose name is that long must still be saved.
pub fn note_temp_path(target: &Path) -> PathBuf {
    let random = uuid::Uuid::new_v4().simple();
    target.with_file_name(format!(".{random}{NOTE_TEMP_SUFFIX}"))
}

/// After a write under the lock: if the note's time still rounds to the same
/// millisecond as `previous` (its time before the write), move it forward.
/// That happens on filesystems with coarse times (whole seconds on some) and
/// for two writes in one millisecond. The steps are what such filesystems
/// keep: 1 ms, then 1 s, then 2 s past `previous`. Best effort: the text is
/// already in place, so a failure here is no reason to fail the save.
pub fn move_revision_past(path: &Path, previous: SystemTime) {
    let stamp = |time: SystemTime| js_round(unix_millis_f64(time));
    let old = stamp(previous);
    let still_old =
        || fs::metadata(path).and_then(|meta| meta.modified()).is_ok_and(|time| stamp(time) == old);
    for step in [1, 1000, 2000] {
        if !still_old() || set_modified(path, previous + Duration::from_millis(step)).is_err() {
            return;
        }
    }
}

/// Set a file's modified time. Windows needs a writable handle; on Unix the
/// owner may set the time of a read-only file through a read handle.
pub(crate) fn set_modified(path: &Path, time: SystemTime) -> io::Result<()> {
    OpenOptions::new().read(true).write(cfg!(windows)).open(path)?.set_modified(time)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};
    use std::time::Duration;

    #[test]
    fn a_folder_and_the_notes_in_it_are_in_each_others_way() {
        let root = Path::new("/notes");
        assert!(in_the_way(&root.join("a.md"), &root.join("a.md")));
        assert!(in_the_way(&root.join("f"), &root.join("f/a.md")));
        assert!(in_the_way(&root.join("f/a.md"), &root.join("f")));
        assert!(!in_the_way(&root.join("f/a.md"), &root.join("f/b.md")));
        assert!(!in_the_way(&root.join("f"), &root.join("f2/a.md")));
    }

    #[test]
    fn temp_files_are_unique_hidden_siblings() {
        let target = Path::new("/notes/f/a.md");
        let (one, two) = (note_temp_path(target), note_temp_path(target));
        assert_ne!(one, two);
        assert_eq!(one.parent(), target.parent());
        let name = one.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with('.') && name.ends_with(NOTE_TEMP_SUFFIX), "{name}");
        assert_eq!(name.len(), 41, "{name}");
    }

    /// Writers of one note run one after another; writers of two notes don't
    /// wait for each other.
    #[test]
    fn one_writer_per_note_at_a_time() {
        fn most_at_once(paths: [&'static str; 4]) -> usize {
            let running = Arc::new(AtomicUsize::new(0));
            let most = Arc::new(AtomicUsize::new(0));
            let start = Arc::new(Barrier::new(paths.len()));
            let writers: Vec<_> = paths
                .into_iter()
                .map(|path| {
                    let (running, most, start) = (running.clone(), most.clone(), start.clone());
                    std::thread::spawn(move || {
                        start.wait();
                        let _guard = lock_note_paths(&[Path::new(path)]);
                        let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                        most.fetch_max(now, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(100));
                        running.fetch_sub(1, Ordering::SeqCst);
                    })
                })
                .collect();
            for writer in writers {
                writer.join().unwrap();
            }
            most.load(Ordering::SeqCst)
        }
        let same = "/write-lock-test/same/a.md";
        assert_eq!(most_at_once([same; 4]), 1);
        assert_eq!(most_at_once(["/write-lock-test/f", same, same, "/write-lock-test/f/x.md"]), 2);
        let apart = [
            "/write-lock-test/1.md",
            "/write-lock-test/2.md",
            "/write-lock-test/3.md",
            "/write-lock-test/4.md",
        ];
        assert_eq!(most_at_once(apart), 4);
    }

    /// A write that kept the stamp of the time before it (a filesystem with
    /// coarse times) gets a new one; a write that already has one keeps it.
    #[test]
    fn a_write_with_the_old_stamp_gets_a_new_one() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("note.md");
        fs::write(&note, "text").unwrap();
        let stamp = |path: &Path| {
            js_round(unix_millis_f64(fs::metadata(path).unwrap().modified().unwrap()))
        };
        for previous_ms in [1_600_000_000_000_u64, 1_600_000_000_999] {
            let previous = SystemTime::UNIX_EPOCH + Duration::from_millis(previous_ms);
            set_modified(&note, previous).unwrap();
            assert_eq!(stamp(&note), previous_ms as f64);

            move_revision_past(&note, previous);

            assert!(stamp(&note) > previous_ms as f64, "{}", stamp(&note));
        }

        let previous = SystemTime::UNIX_EPOCH + Duration::from_millis(1_600_000_000_000);
        let later = previous + Duration::from_secs(60);
        set_modified(&note, later).unwrap();
        move_revision_past(&note, previous);
        assert_eq!(fs::metadata(&note).unwrap().modified().unwrap(), later);
    }
}
