//! The lock that keeps two syncs, or two servers, off one mirror.
//!
//! Replaces `packages/coc/src/server/sync/sync-lock.ts`: a file created
//! exclusively that holds the owner's process id. A lock whose process is gone
//! was left by a crash and is taken over.
//!
//! A sync that was killed can also leave a git running in the mirror, and
//! git's own lock files ([`settle_earlier_gits`]).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::git::running::RunningRecord;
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

/// Where the mirror's runner enters each git while it runs
/// (`git::running`): `<mirror>.git-running`, beside the mirror like the sync
/// lock, so the mirror's git never sees it.
pub(super) fn running_gits(mirror: &Path) -> RunningRecord {
    let mut dir = mirror.as_os_str().to_owned();
    dir.push(".git-running");
    RunningRecord::new(PathBuf::from(dir))
}

/// What [`settle_earlier_gits`] did.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Settled {
    /// How long it waited for a git an earlier sync started, if it did.
    pub waited: Option<Duration>,
    /// The git lock files removed, relative to `.git`.
    pub removed: Vec<String>,
}

/// Make sure no git an earlier sync started still works in the mirror, then
/// remove the git lock files that sync left (`index.lock`, `HEAD.lock`,
/// `refs/**/*.lock`, ...), whatever their age. Git refuses to run while one
/// is there, so without this every later sync would fail.
///
/// A killed CoC leaves its gits running: each has a process group of its
/// own, and `git pull` holds `index.lock` for as long as it writes the
/// notes. The mirror's runner enters every git it starts ([`running_gits`]),
/// so such a git is known, not guessed from a file's age. One that still
/// runs is waited for, up to `wait` in total; if it still runs then, this
/// answers an error and changes nothing (no lock removed, and the sync stops
/// before its reset or copy out). So does a record that can't be read or a
/// process list that can't be had.
///
/// Only for CoC's own notes mirror (`<data>/sync/my-work`), never for a
/// person's repository: there every git is entered and nothing but the sync
/// runs git. Only the sync calls it, with its mirror, at its start, while
/// holding the [`SyncLock`]: before it touches git or a note, holding no
/// note's lock. A stopping coc-server does not wait for it
/// (`shutdown_background`).
pub(super) fn settle_earlier_gits(mirror: &Path, wait: Duration) -> Result<Settled, String> {
    let record = running_gits(mirror);
    let started = Instant::now();
    let mut waited = None;
    loop {
        let running = record.still_running().map_err(|error| {
            format!(
                "Could not tell whether a git an earlier sync started still runs in the \
                 mirror, so nothing was changed: {error}"
            )
        })?;
        if running.is_empty() {
            break;
        }
        let elapsed = started.elapsed();
        if elapsed >= wait {
            let gits: Vec<String> =
                running.iter().map(|git| format!("{} (process {})", git.name, git.pid)).collect();
            return Err(format!(
                "A git an earlier sync started still runs in the mirror after waiting {} s: \
                 {}. Nothing was changed; the next sync tries again.",
                wait.as_secs(),
                gits.join(", ")
            ));
        }
        waited = Some(elapsed);
        std::thread::sleep(Duration::from_millis(100).min(wait - elapsed));
    }
    let waited = waited.map(|_| started.elapsed());
    Ok(Settled { waited, removed: remove_git_lock_files(mirror) })
}

/// Remove the lock files in the mirror's `.git`; answers their names.
fn remove_git_lock_files(mirror: &Path) -> Vec<String> {
    let git = mirror.join(".git");
    let mut locks = Vec::new();
    lock_files(&git, false, &mut locks);
    lock_files(&git.join("refs"), true, &mut locks);
    let mut removed = Vec::new();
    for lock in locks {
        if fs::remove_file(&lock).is_ok() {
            let name = lock.strip_prefix(&git).unwrap_or(&lock);
            removed.push(name.to_string_lossy().replace('\\', "/"));
        }
    }
    removed.sort();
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

    fn sleeper() -> std::process::Child {
        let mut command = if cfg!(windows) {
            let mut command = std::process::Command::new("powershell");
            command.args(["-NoProfile", "-Command", "Start-Sleep -Seconds 30"]);
            command
        } else {
            let mut command = std::process::Command::new("sleep");
            command.arg("30");
            command
        };
        command.spawn().unwrap()
    }

    fn sleeper_program() -> &'static Path {
        Path::new(if cfg!(windows) { "powershell.exe" } else { "sleep" })
    }

    /// A mirror with git lock files (one fresh) and files that are no git
    /// locks.
    fn mirror() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let mirror = dir.path().join("my-work");
        let git = mirror.join(".git");
        fs::create_dir_all(git.join("refs/heads/feature")).unwrap();
        fs::create_dir_all(git.join("objects")).unwrap();
        for name in ["index", "coc-copy-back-pending", "objects/pack.lock", "refs/heads/main"] {
            fs::write(git.join(name), "kept").unwrap();
        }
        for name in ["index.lock", "HEAD.lock", "refs/heads/main.lock", "refs/heads/feature/x.lock"]
        {
            fs::write(git.join(name), "").unwrap();
        }
        dir
    }

    const LOCKS: [&str; 4] =
        ["HEAD.lock", "index.lock", "refs/heads/feature/x.lock", "refs/heads/main.lock"];

    #[test]
    fn with_no_earlier_git_running_the_locks_go_at_once_and_nothing_else() {
        let dir = mirror();
        let mirror = dir.path().join("my-work");
        // A git whose CoC was killed, ended since.
        let mut ended = sleeper();
        let entry = running_gits(&mirror).add(ended.id(), sleeper_program()).unwrap();
        ended.kill().unwrap();
        ended.wait().unwrap();

        let started = Instant::now();
        let settled = settle_earlier_gits(&mirror, Duration::from_secs(60)).unwrap();

        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        assert_eq!(settled, Settled { waited: None, removed: LOCKS.map(String::from).to_vec() });
        assert!(!entry.exists());
        for name in ["index", "coc-copy-back-pending", "objects/pack.lock", "refs/heads/main"] {
            assert!(mirror.join(".git").join(name).exists(), "{name}");
        }
        assert_eq!(settle_earlier_gits(&mirror, Duration::ZERO), Ok(Settled::default()));
        let elsewhere = dir.path().join("no mirror");
        assert_eq!(settle_earlier_gits(&elsewhere, Duration::ZERO), Ok(Settled::default()));
    }

    /// A git still running stops the sync after the wait, with every lock
    /// in place; once it has ended, the next try goes on.
    #[test]
    fn an_earlier_git_still_running_changes_nothing() {
        let dir = mirror();
        let mirror = dir.path().join("my-work");
        let mut living = sleeper();
        let entry = running_gits(&mirror).add(living.id(), sleeper_program()).unwrap();

        let error = settle_earlier_gits(&mirror, Duration::from_millis(300)).unwrap_err();

        assert!(error.contains("still runs in the mirror after waiting"), "{error}");
        assert!(error.contains(&format!("(process {})", living.id())), "{error}");
        assert!(entry.exists());
        for name in LOCKS {
            assert!(mirror.join(".git").join(name).exists(), "{name}");
        }

        living.kill().unwrap();
        living.wait().unwrap();
        let settled = settle_earlier_gits(&mirror, Duration::from_millis(300)).unwrap();
        assert_eq!(settled.removed, LOCKS);
    }

    #[test]
    fn a_git_that_ends_during_the_wait_is_waited_for() {
        let dir = mirror();
        let mirror = dir.path().join("my-work");
        let mut living = sleeper();
        running_gits(&mirror).add(living.id(), sleeper_program()).unwrap();
        let ends = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            living.kill().unwrap();
            living.wait().unwrap();
        });

        let settled = settle_earlier_gits(&mirror, Duration::from_secs(60)).unwrap();

        ends.join().unwrap();
        let waited = settled.waited.expect("waited");
        assert!(waited >= Duration::from_millis(400), "{waited:?}");
        assert!(waited < Duration::from_secs(30), "{waited:?}");
        assert_eq!(settled.removed, LOCKS);
    }

    /// The process id now belongs to another program: not waited for.
    #[test]
    fn a_reused_process_id_does_not_block() {
        let dir = mirror();
        let mirror = dir.path().join("my-work");
        let mut other = sleeper();
        let record = running_gits(&mirror);
        fs::create_dir_all(record.dir()).unwrap();
        fs::write(record.dir().join(format!("{}_1_git", other.id())), "").unwrap();

        let settled = settle_earlier_gits(&mirror, Duration::from_secs(60));

        other.kill().unwrap();
        other.wait().unwrap();
        assert_eq!(settled.unwrap().removed, LOCKS);
    }

    #[test]
    fn an_unreadable_record_changes_nothing() {
        let dir = mirror();
        let mirror = dir.path().join("my-work");
        let record = running_gits(&mirror);
        fs::create_dir_all(record.dir()).unwrap();
        fs::write(record.dir().join("half a name"), "").unwrap();

        let error = settle_earlier_gits(&mirror, Duration::from_secs(60)).unwrap_err();

        assert!(error.contains("Could not tell whether a git"), "{error}");
        assert!(error.contains("half a name"), "{error}");
        for name in LOCKS {
            assert!(mirror.join(".git").join(name).exists(), "{name}");
        }
    }
}
