//! Per-record write lock shared with other processes (a second server, a
//! CLI): a `mkdir`'d `<locksDir>/<canvasId>.lock` directory, because `mkdir`
//! is atomically exclusive everywhere. Waiting is bounded (past the deadline
//! the caller proceeds, as before the lock existed) and a lock older than
//! [`STALE_LOCK_AGE`] is taken over. A nested section on a record this store
//! already holds runs inline.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use super::fsx::join;

/// How long to wait for another process's lock before proceeding.
pub const LOCK_WAIT_TIMEOUT: Duration = Duration::from_millis(2000);
/// A lock this old belongs to a process that died holding it.
pub const STALE_LOCK_AGE: Duration = Duration::from_secs(30);
const LOCK_RETRY: Duration = Duration::from_millis(5);

#[derive(Default)]
pub struct WriteQueue {
    held: Mutex<HashSet<String>>,
}

fn key_for(workspace_id: &str, canvas_id: &str) -> String {
    format!("{workspace_id}\u{0}{canvas_id}")
}

impl WriteQueue {
    /// Run `f` with exclusive access to one record in `locks_dir`.
    pub fn run_exclusive<T>(
        &self,
        locks_dir: &str,
        workspace_id: &str,
        canvas_id: &str,
        f: impl FnOnce() -> T,
    ) -> T {
        let key = key_for(workspace_id, canvas_id);
        {
            let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
            if held.contains(&key) {
                drop(held);
                return f();
            }
            held.insert(key.clone());
        }
        let lock_path = acquire(locks_dir, canvas_id);
        struct Release<'a> {
            queue: &'a WriteQueue,
            key: String,
            lock_path: Option<String>,
        }
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                self.queue.held.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.key);
                if let Some(path) = &self.lock_path {
                    let _ = fs::remove_dir(path);
                }
            }
        }
        let _release = Release { queue: self, key, lock_path };
        f()
    }

    /// True while this store is inside the section for a record.
    pub fn is_held(&self, workspace_id: &str, canvas_id: &str) -> bool {
        self.held
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&key_for(workspace_id, canvas_id))
    }
}

/// Take the on-disk lock, or `None` when it could not be taken in time.
fn acquire(locks_dir: &str, canvas_id: &str) -> Option<String> {
    let lock_path = join(&[locks_dir, &format!("{canvas_id}.lock")]);
    fs::create_dir_all(locks_dir).ok()?;
    let deadline = Instant::now() + LOCK_WAIT_TIMEOUT;
    loop {
        match fs::create_dir(&lock_path) {
            Ok(()) => return Some(lock_path),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                if reclaim_if_stale(&lock_path) {
                    continue;
                }
                if Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(LOCK_RETRY);
            }
            Err(_) => return None,
        }
    }
}

fn reclaim_if_stale(lock_path: &str) -> bool {
    let Ok(modified) = fs::metadata(lock_path).and_then(|m| m.modified()) else { return false };
    let age = SystemTime::now().duration_since(modified).unwrap_or_default();
    age >= STALE_LOCK_AGE && fs::remove_dir(lock_path).is_ok()
}
