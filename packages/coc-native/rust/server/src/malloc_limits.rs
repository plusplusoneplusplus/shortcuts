//! Keeps memory that was freed after a busy period from staying in the process.
//!
//! glibc raises its "mmap threshold" each time a big block is freed, up to
//! 32 MB, and serves blocks below it from a heap. Reads of large chats and
//! searches run on many blocking threads, so such blocks end up in many
//! per-thread heaps, where free memory is not returned to the system while
//! anything small still lives above it: 50 searches took the server from 72 MB
//! to 830 MB resident. A fixed threshold makes big blocks come straight from
//! `mmap` and go back on free.

use std::ffi::OsStr;

pub fn limit_arenas() {
    if should_limit_arenas(
        std::env::var_os("MALLOC_ARENA_MAX").as_deref(),
        std::env::var_os("GLIBC_TUNABLES").as_deref(),
    ) {
        // Fewer retained glibc arenas lowered measured RSS from 180 MB to 123–126 MB.
        set_arena_limit();
    }
}

fn should_limit_arenas(arena_max: Option<&OsStr>, tunables: Option<&OsStr>) -> bool {
    arena_max.is_none()
        && !tunables.is_some_and(|value| {
            value
                .as_encoded_bytes()
                .split(|byte| *byte == b':')
                .any(|entry| entry.starts_with(b"glibc.malloc.arena_max="))
        })
}

fn set_arena_limit() -> libc::c_int {
    // SAFETY: `mallopt` takes integer allocator parameters and no pointers.
    unsafe { libc::mallopt(libc::M_ARENA_MAX, 2) }
}

/// Blocks of this size and up are mapped on their own and returned when freed.
const MMAP_THRESHOLD: i32 = 128 * 1024;

/// Call once at start. A `MALLOC_MMAP_THRESHOLD_` the user set wins.
pub fn apply() {
    if std::env::var_os("MALLOC_MMAP_THRESHOLD_").is_some() {
        return;
    }
    // SAFETY: `mallopt` only sets an allocator parameter; a refusal returns 0
    // and leaves the default.
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, MMAP_THRESHOLD);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arena_limit_succeeds_on_glibc() {
        assert_eq!(set_arena_limit(), 1);
    }

    #[test]
    fn arena_limit_defaults_and_user_overrides() {
        let cases = [
            (None, None, true),
            (None, Some(""), true),
            (Some("4"), None, false),
            (Some(""), None, false),
            (Some("invalid"), None, false),
            (None, Some("glibc.malloc.arena_max=4"), false),
            (None, Some("glibc.malloc.arena_max="), false),
            (
                None,
                Some("glibc.malloc.trim_threshold=1024:glibc.malloc.arena_max=4:glibc.malloc.check=1"),
                false,
            ),
            (Some("4"), Some("glibc.malloc.arena_max=8"), false),
            (None, Some("glibc.malloc.arena_test=4"), true),
            (None, Some("other.glibc.malloc.arena_max=4"), true),
            (None, Some("glibc.malloc.arena_max_extra=4"), true),
            (None, Some("other=glibc.malloc.arena_max=4"), true),
            (None, Some("glibc.malloc.arena_max"), true),
        ];
        for (arena_max, tunables, expected) in cases {
            assert_eq!(
                should_limit_arenas(arena_max.map(OsStr::new), tunables.map(OsStr::new)),
                expected,
                "MALLOC_ARENA_MAX={arena_max:?}, GLIBC_TUNABLES={tunables:?}"
            );
        }
    }
}
