//! The lock that keeps two syncs, or two servers, off one mirror.
//!
//! Replaces `packages/coc/src/server/sync/sync-lock.ts`: a file created
//! exclusively that holds the owner's process id. A lock whose process is gone
//! was left by a crash and is taken over.
//!
//! A sync that was killed can also leave git's own lock files in the mirror
//! ([`remove_left_git_locks`]).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use crate::process_tree::is_running;

/// A held lock; dropping it removes the file.
#[derive(Debug)]
pub struct SyncLock {
    path: PathBuf,
}

impl SyncLock {
    /// Take the lock at `path`, or `None` when a running process holds it.
    pub fn acquire(path: &Path) -> Option<SyncLock> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).ok()?;
        }
        if create(path) || (is_stale(path) && fs::remove_file(path).is_ok() && create(path)) {
            return Some(SyncLock { path: path.to_path_buf() });
        }
        None
    }
}

impl Drop for SyncLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn create(path: &Path) -> bool {
    let Ok(mut file) = OpenOptions::new().write(true).create_new(true).open(path) else {
        return false;
    };
    let _ = write!(file, "{}", std::process::id());
    true
}

/// Whether the lock names a process that is no longer running. An unreadable
/// or empty lock may be one another process is writing right now.
fn is_stale(path: &Path) -> bool {
    let Ok(text) = fs::read_to_string(path) else {
        return false;
    };
    let digits: String = text.trim_start().chars().take_while(char::is_ascii_digit).collect();
    match digits.parse::<u32>() {
        Ok(pid) if pid > 0 => !is_running(pid),
        _ => false,
    }
}

/// How old a git lock file must be (by its file time) before a sync takes
/// it for one a killed sync left, and the longest a sync waits for one.
pub const GIT_LOCK_WAIT: Duration = Duration::from_secs(60);

/// Remove the lock files git left in the mirror's `.git` (`index.lock`,
/// `HEAD.lock`, `refs/**/*.lock`, ...) when the sync running it was killed.
/// Git refuses to run while one is there, so without this every later sync
/// would fail. Answers the names removed, relative to `.git`.
///
/// Call it only while holding the [`SyncLock`]: only a sync runs git in the
/// mirror, so a lock found then belongs to a sync that is gone. But that
/// sync's git can still run: git has a process group of its own and lives
/// on when CoC is killed, and `git pull` holds `index.lock` for as long as
/// it writes the notes, which on a slow disk or with many notes takes a
/// while. So a lock younger than [`GIT_LOCK_WAIT`] is waited for until it is
/// gone or that old; only then is it removed. All waits together end after
/// [`GIT_LOCK_WAIT`], also for a file time in the future.
///
/// The wait blocks only the sync's own worker, before the sync touches git,
/// the mirror or any note: it holds no note's lock, and a stopping coc-server
/// does not wait for it (`shutdown_background`).
pub fn remove_left_git_locks(mirror: &Path) -> Vec<String> {
    remove_git_locks_older_than(mirror, GIT_LOCK_WAIT)
}

fn remove_git_locks_older_than(mirror: &Path, wait: Duration) -> Vec<String> {
    let git = mirror.join(".git");
    let mut locks = Vec::new();
    lock_files(&git, false, &mut locks);
    lock_files(&git.join("refs"), true, &mut locks);
    let deadline = Instant::now() + wait;
    let mut removed = Vec::new();
    for lock in locks {
        while Instant::now() < deadline && age(&lock).is_some_and(|age| age < wait) {
            std::thread::sleep(Duration::from_millis(100));
        }
        if fs::remove_file(&lock).is_ok() {
            let name = lock.strip_prefix(&git).unwrap_or(&lock);
            removed.push(name.to_string_lossy().replace('\\', "/"));
        }
    }
    removed
}

/// The `*.lock` files in `dir`, and below it when `deep`.
fn lock_files(dir: &Path, deep: bool, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() && deep => lock_files(&path, true, out),
            Ok(kind)
                if kind.is_file() && entry.file_name().to_string_lossy().ends_with(".lock") =>
            {
                out.push(path)
            }
            _ => {}
        }
    }
}

/// How old a file is; `None` once it is gone. A time in the future counts
/// as new.
fn age(path: &Path) -> Option<Duration> {
    let modified = fs::metadata(path).and_then(|meta| meta.modified()).ok()?;
    Some(SystemTime::now().duration_since(modified).unwrap_or(Duration::ZERO))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_holder_at_a_time_and_released_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("my-work.lock");
        let held = SyncLock::acquire(&path).expect("free lock");
        assert_eq!(fs::read_to_string(&path).unwrap(), std::process::id().to_string());
        assert!(SyncLock::acquire(&path).is_none(), "this process is running");
        drop(held);
        assert!(!path.exists());
        assert!(SyncLock::acquire(&path).is_some());
    }

    #[test]
    fn a_crashed_holder_is_replaced_and_an_unclear_one_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("my-work.lock");
        fs::write(&path, "2147483646").unwrap();
        assert!(SyncLock::acquire(&path).is_some());
        for unclear in ["", "0", "not a pid"] {
            fs::write(&path, unclear).unwrap();
            assert!(SyncLock::acquire(&path).is_none(), "{unclear:?}");
        }
    }

    /// A `.git` with `locks` (path and age; a negative age is a file time
    /// in the future) and some files that are no git locks.
    fn mirror_with(locks: &[(&str, i64)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let git = dir.path().join(".git");
        fs::create_dir_all(git.join("refs/heads/feature")).unwrap();
        fs::create_dir_all(git.join("objects")).unwrap();
        for name in ["index", "coc-copy-back-pending", "objects/pack.lock", "refs/heads/main"] {
            fs::write(git.join(name), "kept").unwrap();
        }
        for &(name, age_ms) in locks {
            let now = SystemTime::now();
            let time = if age_ms >= 0 {
                now - Duration::from_millis(age_ms as u64)
            } else {
                now + Duration::from_millis(age_ms.unsigned_abs())
            };
            fs::write(git.join(name), "").unwrap();
            let file = fs::File::options().write(true).open(git.join(name)).unwrap();
            file.set_modified(time).unwrap();
        }
        dir
    }

    fn removed(dir: &Path, wait: Duration) -> (Vec<String>, Duration) {
        let started = Instant::now();
        let mut removed = remove_git_locks_older_than(dir, wait);
        removed.sort();
        (removed, started.elapsed())
    }

    #[test]
    fn git_locks_a_minute_old_are_removed_at_once_and_nothing_else() {
        let minute = GIT_LOCK_WAIT.as_millis() as i64;
        let names =
            ["HEAD.lock", "index.lock", "refs/heads/feature/x.lock", "refs/heads/main.lock"];
        let locks: Vec<_> = names.iter().map(|&name| (name, minute + 1000)).collect();
        let dir = mirror_with(&locks);

        let (removed, took) = removed(dir.path(), GIT_LOCK_WAIT);

        assert_eq!(removed, names);
        assert!(took < Duration::from_secs(5), "{took:?}");
        for name in ["index", "coc-copy-back-pending", "objects/pack.lock", "refs/heads/main"] {
            assert!(dir.path().join(".git").join(name).exists(), "{name}");
        }
        assert!(remove_left_git_locks(dir.path()).is_empty());
        assert!(remove_left_git_locks(&dir.path().join("no mirror")).is_empty());
    }

    /// Waited for until it is a minute old by its file time, not a minute
    /// from now.
    #[test]
    fn a_younger_git_lock_is_removed_once_it_is_a_minute_old() {
        let almost = GIT_LOCK_WAIT.as_millis() as i64 - 300;
        let dir = mirror_with(&[("index.lock", almost)]);

        let (removed, took) = removed(dir.path(), GIT_LOCK_WAIT);

        assert_eq!(removed, ["index.lock"]);
        assert!(took >= Duration::from_millis(200), "{took:?}");
        assert!(took < Duration::from_secs(10), "{took:?}");
    }

    /// A git that still runs lets go of its lock: nothing is removed.
    #[test]
    fn a_git_lock_that_goes_away_is_left_to_its_git() {
        let dir = mirror_with(&[("index.lock", 0)]);
        let lock = dir.path().join(".git/index.lock");
        let git = std::thread::spawn({
            let lock = lock.clone();
            move || {
                std::thread::sleep(Duration::from_millis(300));
                fs::remove_file(lock).unwrap();
            }
        });

        let (removed, took) = removed(dir.path(), GIT_LOCK_WAIT);

        git.join().unwrap();
        assert!(removed.is_empty(), "{removed:?}");
        assert!(took < Duration::from_secs(10), "{took:?}");
    }

    /// File times in the future: all waits together end after the wait.
    #[test]
    fn locks_from_the_future_are_waited_for_once_in_total() {
        let dir = mirror_with(&[("index.lock", -3_600_000), ("HEAD.lock", -3_600_000)]);
        let wait = Duration::from_millis(600);

        let (removed, took) = removed(dir.path(), wait);

        assert_eq!(removed, ["HEAD.lock", "index.lock"]);
        assert!(took >= Duration::from_millis(500), "{took:?}");
        assert!(took < wait * 2, "waited for each lock: {took:?}");
    }
}
