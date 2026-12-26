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

/// How long a git lock file must be old before a sync takes it for one a
/// killed sync left.
pub const GIT_LOCK_GRACE: Duration = Duration::from_secs(2);

/// Remove the lock files git left in the mirror's `.git` (`index.lock`,
/// `HEAD.lock`, `refs/**/*.lock`, ...) when the sync running it was killed.
/// Git refuses to run while one is there, so without this every later sync
/// would fail. Call it only while holding the [`SyncLock`]: only a sync runs
/// git in the mirror, so a lock found then belongs to a sync that is gone.
/// Its git can still run for a moment (git runs in a process group of its
/// own and outlives a killed parent), and git holds these files only while
/// it writes one, so a lock younger than `grace` gets until it is that old
/// to go away. Answers the names removed, relative to `.git`.
pub fn remove_left_git_locks(mirror: &Path, grace: Duration) -> Vec<String> {
    let git = mirror.join(".git");
    let mut locks = Vec::new();
    lock_files(&git, false, &mut locks);
    lock_files(&git.join("refs"), true, &mut locks);
    let mut removed = Vec::new();
    for lock in locks {
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline && age(&lock).is_some_and(|age| age < grace) {
            std::thread::sleep(Duration::from_millis(50));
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

    #[test]
    fn git_locks_a_killed_sync_left_are_removed_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let git = dir.path().join(".git");
        fs::create_dir_all(git.join("refs/heads/feature")).unwrap();
        fs::create_dir_all(git.join("objects")).unwrap();
        let old = SystemTime::now() - Duration::from_secs(60);
        for name in ["index.lock", "HEAD.lock", "refs/heads/main.lock", "refs/heads/feature/x.lock"]
        {
            fs::write(git.join(name), "").unwrap();
            fs::File::options()
                .write(true)
                .open(git.join(name))
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        for name in ["index", "coc-copy-back-pending", "objects/pack.lock", "refs/heads/main"] {
            fs::write(git.join(name), "kept").unwrap();
        }
        // Young: removed only once it is as old as the grace.
        fs::write(git.join("config.lock"), "").unwrap();

        let started = Instant::now();
        let mut removed = remove_left_git_locks(dir.path(), Duration::from_millis(300));
        removed.sort();

        assert!(started.elapsed() >= Duration::from_millis(200), "{:?}", started.elapsed());
        assert_eq!(
            removed,
            [
                "HEAD.lock",
                "config.lock",
                "index.lock",
                "refs/heads/feature/x.lock",
                "refs/heads/main.lock"
            ]
        );
        for name in ["index", "coc-copy-back-pending", "objects/pack.lock", "refs/heads/main"] {
            assert!(git.join(name).exists(), "{name}");
        }
        assert!(remove_left_git_locks(dir.path(), GIT_LOCK_GRACE).is_empty());
        assert!(remove_left_git_locks(&dir.path().join("no mirror"), GIT_LOCK_GRACE).is_empty());
    }
}
