//! Spawning and tree-killing `devtunnel` children.
//!
//! On Unix each child leads its own process group, so a kill reaches anything
//! it started (a wrapper script's `devtunnel`, say) and no orphan keeps the
//! output pipes open. On Windows the window is hidden (`CREATE_NO_WINDOW`) and
//! a kill is `taskkill /T /F`, the whole tree, as the TypeScript did; a `.cmd`
//! or `.bat` path runs through `cmd.exe`, which Rust's `Command` handles (with
//! its argument escaping) where Node's `execFile` refuses.

use std::io;
use std::path::Path;
use std::process::{Child, Command, Stdio};

/// A command for `cli` with stdin closed and both outputs piped.
pub fn command(cli: &Path, args: &[String]) -> Command {
    let mut command = Command::new(cli);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
}

/// Node's `code` for a spawn failure.
pub fn spawn_error_code(error: &io::Error) -> Option<String> {
    Some(
        match error.kind() {
            io::ErrorKind::NotFound => "ENOENT",
            io::ErrorKind::PermissionDenied => "EACCES",
            _ => return None,
        }
        .to_owned(),
    )
}

/// Signal the child's whole tree: `signal` to its process group on Unix,
/// `taskkill /T /F` on Windows. Best-effort; the caller must hold the
/// not-yet-reaped `child`, so its pid cannot have been reused.
pub fn kill_tree(child: &mut Child, #[allow(unused_variables)] signal: i32) {
    #[cfg(unix)]
    {
        // SAFETY: `kill(2)` has no memory effects; the group id is our
        // child's pid, which stays ours until it is reaped.
        let pgid = -(child.id() as libc::pid_t);
        if unsafe { libc::kill(pgid, signal) } == 0 {
            return;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let status = Command::new("taskkill")
            .args(["/pid", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();
        if matches!(status, Ok(status) if status.success()) {
            return;
        }
    }
    let _ = child.kill();
}

/// `SIGTERM`, what Node's `execFile` timeout sends.
#[cfg(unix)]
pub const SIGTERM: i32 = libc::SIGTERM;
#[cfg(not(unix))]
pub const SIGTERM: i32 = 15;
/// `SIGKILL`, what the host teardown sends.
#[cfg(unix)]
pub const SIGKILL: i32 = libc::SIGKILL;
#[cfg(not(unix))]
pub const SIGKILL: i32 = 9;

/// Node's name for a terminating signal.
pub fn signal_name(signal: i32) -> String {
    #[cfg(unix)]
    {
        let name = match signal {
            libc::SIGHUP => "SIGHUP",
            libc::SIGINT => "SIGINT",
            libc::SIGQUIT => "SIGQUIT",
            libc::SIGILL => "SIGILL",
            libc::SIGABRT => "SIGABRT",
            libc::SIGFPE => "SIGFPE",
            libc::SIGKILL => "SIGKILL",
            libc::SIGSEGV => "SIGSEGV",
            libc::SIGPIPE => "SIGPIPE",
            libc::SIGALRM => "SIGALRM",
            libc::SIGTERM => "SIGTERM",
            libc::SIGUSR1 => "SIGUSR1",
            libc::SIGUSR2 => "SIGUSR2",
            _ => return format!("SIG{signal}"),
        };
        name.to_owned()
    }
    #[cfg(not(unix))]
    {
        format!("SIG{signal}")
    }
}

/// The terminating signal of an exit status, on Unix.
pub fn exit_signal(status: &std::process::ExitStatus) -> Option<i32> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        status.signal()
    }
    #[cfg(not(unix))]
    {
        let _ = status;
        None
    }
}
