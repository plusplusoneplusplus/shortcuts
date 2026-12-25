//! The serve loop (`scripts/coc-serve-loop.sh`) that a restart asks to build
//! first: coc's `server/admin/serve-loop-pid.ts` for this process.
//!
//! `coc serve` names the loop's pid after it checked that the loop is its own
//! parent (`commands/serve-front.ts`). Without that script the loop is this
//! process's own parent and named by [`LOOP_ENV`]. Each variable is read once at startup
//! and removed, so that no shell, chat or test server started from here can
//! signal the real loop; only the Node server gets it again.

use std::sync::OnceLock;

/// The loop's pid, checked by `coc serve`.
pub const PID_ENV: &str = "COC_SERVE_LOOP_PID_VIA_FRONT";
/// The loop's pid, set by the loop itself for all it starts.
const LOOP_ENV: &str = "COC_SERVE_LOOP_PID";

#[derive(Clone, Copy)]
struct Loop {
    pid: i32,
    /// This process's parent when the loop was named: `coc serve`, or the loop.
    parent: u32,
}

static LOOP: OnceLock<Option<Loop>> = OnceLock::new();

/// Read the pid and remove the variables. Call it before any thread starts.
pub fn take() {
    LOOP.get_or_init(|| {
        let taken = |name| {
            let pid = std::env::var(name).ok();
            std::env::remove_var(name);
            pid.and_then(|pid| loop_pid(&pid))
        };
        let (checked, own) = (taken(PID_ENV), taken(LOOP_ENV));
        let parent = parent()?;
        let own = own.filter(|pid| u32::try_from(*pid) == Ok(parent));
        Some(Loop { pid: checked.or(own)?, parent })
    });
}

/// None on Windows, which has no signal to ask with.
fn parent() -> Option<u32> {
    #[cfg(unix)]
    return Some(std::os::unix::process::parent_id());
    #[cfg(not(unix))]
    None
}

/// The pid to hand on to the Node server.
pub fn pid() -> Option<i32> {
    LOOP.get().copied().flatten().map(|found| found.pid)
}

/// Ask the loop to build and then restart the server, while `coc serve` is
/// still this process's parent. False without a loop that takes it.
pub fn ask_to_update() -> bool {
    let Some(found) = LOOP.get().copied().flatten() else { return false };
    if parent() != Some(found.parent) {
        return false;
    }
    #[cfg(unix)]
    // SAFETY: kill(2) has no memory effects.
    return unsafe { libc::kill(found.pid, libc::SIGUSR1) } == 0;
    #[cfg(not(unix))]
    false
}

/// A pid to signal: never 0 or a negative one (a process group), nor 1.
fn loop_pid(text: &str) -> Option<i32> {
    text.trim().parse().ok().filter(|pid| *pid > 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_single_process_is_signalled() {
        assert_eq!(loop_pid("4242"), Some(4242));
        for text in ["", "0", "1", "-4242", "4242x", "99999999999"] {
            assert_eq!(loop_pid(text), None, "{text}");
        }
    }
}
