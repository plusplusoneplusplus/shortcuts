//! Keeps memory that was freed after a busy period from staying in the process.
//!
//! glibc raises its "mmap threshold" each time a big block is freed, up to
//! 32 MB, and serves blocks below it from a heap. Reads of large chats and
//! searches run on many blocking threads, so such blocks end up in many
//! per-thread heaps, where free memory is not returned to the system while
//! anything small still lives above it: 50 searches took the server from 72 MB
//! to 830 MB resident. A fixed threshold makes big blocks come straight from
//! `mmap` and go back on free.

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
