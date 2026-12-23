//! The lock that keeps two syncs, or two servers, off one mirror.
//!
//! Replaces `packages/coc/src/server/sync/sync-lock.ts`: a file created
//! exclusively that holds the owner's process id. A lock whose process is gone
//! was left by a crash and is taken over.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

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

#[cfg(unix)]
fn is_running(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: signal 0 only checks that the process exists.
    let sent = unsafe { libc::kill(pid, 0) } == 0;
    // Another user's process refuses the signal, but it is running.
    sent || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(windows)]
fn is_running(pid: u32) -> bool {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, millis: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const ERROR_ACCESS_DENIED: i32 = 5;
    const WAIT_TIMEOUT: u32 = 258;
    // SAFETY: the handle is checked before use and closed exactly once.
    unsafe {
        let handle = OpenProcess(SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED);
        }
        // A process that has ended is signalled at once.
        let running = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
        CloseHandle(handle);
        running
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
}
