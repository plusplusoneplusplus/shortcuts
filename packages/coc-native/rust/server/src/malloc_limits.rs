//! Keeps memory that was freed after a busy period from staying in the process.
//!
//! glibc grows its "mmap threshold" each time a big block is freed, up to
//! 32 MB, and serves blocks below it from a heap. Reads of large chats and
//! searches run on many blocking threads, so such blocks end up in many
//! per-thread heaps, where free memory is not returned to the system while
//! anything small still lives above it: 50 searches took the server from 72 MB
//! to 830 MB resident, and `malloc_trim(0)` gave back most of it. A fixed
//! threshold makes big blocks come straight from `mmap` and go back on free;
//! two arenas keep the small blocks in fewer places. Other systems are
//! unchanged.

use std::ffi::OsString;

/// Blocks of this size and up are mapped on their own and returned when freed.
const MMAP_THRESHOLD: i32 = 128 * 1024;
/// Per-thread heaps; the machines this runs on have few cores.
const ARENAS: i32 = 2;

/// Which of the two settings to apply: not one the user set with
/// `MALLOC_MMAP_THRESHOLD_` or `MALLOC_ARENA_MAX`.
fn wanted(env: impl Fn(&str) -> Option<OsString>) -> (bool, bool) {
    let free = |key: &str| env(key).is_none();
    (free("MALLOC_MMAP_THRESHOLD_"), free("MALLOC_ARENA_MAX"))
}

/// Call once at start, before the runtime starts its threads.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn apply() {
    let (threshold, arenas) = wanted(|key| std::env::var_os(key));
    // SAFETY: `mallopt` only sets allocator parameters; a refusal returns 0
    // and leaves the defaults.
    unsafe {
        if threshold {
            libc::mallopt(libc::M_MMAP_THRESHOLD, MMAP_THRESHOLD);
        }
        if arenas {
            libc::mallopt(libc::M_ARENA_MAX, ARENAS);
        }
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn apply() {
    let _ = (wanted(|_| None), MMAP_THRESHOLD, ARENAS);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_setting_the_user_made_is_left_alone() {
        let set = |name: &'static str| move |key: &str| (key == name).then(|| OsString::from("1"));
        assert_eq!(wanted(|_| None), (true, true));
        assert_eq!(wanted(set("MALLOC_ARENA_MAX")), (true, false));
        assert_eq!(wanted(set("MALLOC_MMAP_THRESHOLD_")), (false, true));
    }
}
