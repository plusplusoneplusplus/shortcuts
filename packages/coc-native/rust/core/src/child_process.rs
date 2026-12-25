//! Spawning, supervising and tree-killing CLI children (`devtunnel`, ACP
//! agents, `codex app-server`).
//!
//! On Unix each child leads its own process group, so a kill reaches anything
//! it started (a wrapper script's real binary, an agent's MCP servers) and no
//! orphan keeps the output pipes open. On Windows the window is hidden
//! (`CREATE_NO_WINDOW`) and a kill ends the whole tree at once; a `.cmd` or
//! `.bat` path runs through `cmd.exe`, which Rust's `Command`
//! handles (with its argument escaping) where Node's `execFile` refuses.

use std::ffi::OsStr;
use std::io;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use coc_base::store_owner::is_rust_switch;

/// Whether a variable is one of CoC's own Rust switches, which no child gets.
pub fn is_switch(name: &OsStr) -> bool {
    name.to_str().is_some_and(is_rust_switch)
}

/// This process's environment, for a child: without CoC's own Rust switches.
pub fn inherited_env() -> Vec<(String, String)> {
    std::env::vars_os()
        .filter(|(key, _)| !is_switch(key))
        .map(|(key, value)| {
            (key.to_string_lossy().into_owned(), value.to_string_lossy().into_owned())
        })
        .collect()
}

const WAIT_POLL: Duration = Duration::from_millis(25);

/// A command for `program` with both outputs piped, stdin as given, in its own
/// process group (Unix) or without a console window (Windows).
pub fn command(program: impl AsRef<OsStr>, args: &[String], stdin: Stdio) -> Command {
    let mut command = Command::new(program);
    command.args(args).stdin(stdin).stdout(Stdio::piped()).stderr(Stdio::piped());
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
            // Windows' own error for a missing working folder.
            io::ErrorKind::NotADirectory if cfg!(windows) => "ENOENT",
            io::ErrorKind::PermissionDenied => "EACCES",
            _ => return None,
        }
        .to_owned(),
    )
}

/// Node's `err.message` for a spawn failure: `spawn <file> ENOENT`.
pub fn spawn_error_message(program: &str, error: &io::Error) -> String {
    match spawn_error_code(error) {
        Some(code) => format!("spawn {program} {code}"),
        None => format!("spawn {program} {error}"),
    }
}

/// Signal the child's whole tree: `signal` to its process group on Unix,
/// the end of each of its processes on Windows. Best-effort; the caller must hold the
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
    if crate::process_tree::end_tree_of(child.id(), None) {
        return;
    }
    let _ = child.kill();
}

/// `SIGTERM`, what Node's `child.kill()` and `execFile` timeout send.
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
pub fn exit_signal(status: &ExitStatus) -> Option<i32> {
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

/// Node's `exit` arguments for a status: the code, or the signal that ended it.
pub fn exit_code_and_signal(status: Option<ExitStatus>) -> (Option<i32>, Option<String>) {
    match status {
        Some(status) => (status.code(), exit_signal(&status).map(signal_name)),
        None => (None, None),
    }
}

/// Run `program` with stdin and stderr closed and return its stdout as text,
/// killing its tree (`SIGKILL`) after `timeout`. A non-zero exit is an error.
pub fn output_text(program: &str, args: &[String], timeout: Duration) -> io::Result<String> {
    let mut child = command(program, args, Stdio::null()).stderr(Stdio::null()).spawn()?;
    let mut stdout = child.stdout.take().ok_or_else(|| io::Error::other("no stdout"))?;
    let reader = thread::spawn(move || {
        let mut text = String::new();
        io::Read::read_to_string(&mut stdout, &mut text).map(|_| text)
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            kill_tree(&mut child, SIGKILL);
            let _ = child.wait();
            return Err(io::Error::new(io::ErrorKind::TimedOut, format!("{program} timed out")));
        }
        thread::sleep(WAIT_POLL);
    };
    let text = reader.join().map_err(|_| io::Error::other("output reader panicked"))??;
    if status.success() {
        Ok(text)
    } else {
        Err(io::Error::other(format!("{program} exited with {status}")))
    }
}

/// `spawnSync(program, args, { cwd, env, timeout, encoding: 'utf8' })` for a
/// short probe: stdin and stderr closed, stdout decoded as lossy UTF-8. `env`
/// replaces the inherited environment when given. `None` when the spawn
/// fails, the deadline passes (the tree is killed) or the exit is non-zero.
pub fn probe_stdout(
    program: &str,
    args: &[String],
    cwd: &str,
    env: Option<&[(String, String)]>,
    timeout: Duration,
) -> Option<String> {
    let mut command = command(program, args, Stdio::null());
    command.stderr(Stdio::null()).current_dir(cwd);
    if let Some(env) = env {
        command.env_clear().envs(env.iter().map(|(key, value)| (key, value)));
    }
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        io::Read::read_to_end(&mut stdout, &mut bytes).map(|_| bytes)
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(_) => return None,
        }
        if Instant::now() >= deadline {
            kill_tree(&mut child, SIGKILL);
            let _ = child.wait();
            return None;
        }
        thread::sleep(WAIT_POLL);
    };
    let bytes = reader.join().ok()?.ok()?;
    status.success().then(|| String::from_utf8_lossy(&bytes).into_owned())
}

/// A spawned child watched by a waiter thread: [`Supervised::kill`] reaches
/// its whole tree until the waiter reaps it, and is a no-op afterwards.
pub struct Supervised {
    pid: u32,
    child: Arc<Mutex<Option<Child>>>,
}

impl Supervised {
    /// Watch `child` (its pipes already taken) on a thread named `name`. Once
    /// it exits, wait up to `drain_grace` for `readers` signals on
    /// `readers_done` (one per output reader that finished), then call
    /// `on_exit` with the status (`None` if it could not be read).
    pub fn watch(
        child: Child,
        name: &str,
        readers_done: Receiver<()>,
        readers: usize,
        drain_grace: Duration,
        on_exit: impl FnOnce(Option<ExitStatus>) + Send + 'static,
    ) -> io::Result<Self> {
        let pid = child.id();
        let child = Arc::new(Mutex::new(Some(child)));
        let waited = Arc::clone(&child);
        thread::Builder::new().name(name.into()).spawn(move || {
            let status = loop {
                {
                    let mut guard = waited.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(child) = guard.as_mut() else { break None };
                    match child.try_wait() {
                        Ok(Some(status)) => {
                            guard.take();
                            break Some(status);
                        }
                        Ok(None) => {}
                        Err(_) => {
                            guard.take();
                            break None;
                        }
                    }
                }
                thread::sleep(WAIT_POLL);
            };
            let deadline = Instant::now() + drain_grace;
            for _ in 0..readers {
                let left = deadline.saturating_duration_since(Instant::now());
                if readers_done.recv_timeout(left).is_err() {
                    break;
                }
            }
            on_exit(status);
        })?;
        Ok(Self { pid, child })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Whether the child has not been reaped yet.
    pub fn running(&self) -> bool {
        self.child.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    /// Kill the child's whole tree with `signal` (see [`kill_tree`]), off the
    /// caller's thread on Windows, where all processes are listed for it.
    /// Best-effort; a no-op after the exit.
    pub fn kill(&self, signal: i32) {
        let child = Arc::clone(&self.child);
        let kill = move || {
            if let Some(child) = child.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                kill_tree(child, signal);
            }
        };
        if cfg!(windows) {
            let _ = thread::Builder::new().name("child-tree-kill".into()).spawn(kill);
        } else {
            kill();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The child is a shell that waits for another one, which waits for input.
    #[cfg(windows)]
    #[test]
    fn a_kill_ends_what_the_child_started() {
        use std::io::{BufRead, BufReader};

        let args = ["/c", "cmd", "/c", "echo started & pause"].map(String::from);
        let mut child = command("cmd", &args, Stdio::piped()).spawn().unwrap();
        // Both shells have it open: it only ends with the last of them.
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "started");
        kill_tree(&mut child, SIGKILL);
        assert_eq!(child.wait().unwrap().code(), Some(1));
        while output.read_line(&mut line).unwrap() > 0 {}
    }

    #[test]
    fn a_missing_program_or_folder_is_enoent() {
        let missing = Command::new("coc-no-such-program").spawn().unwrap_err();
        assert_eq!(spawn_error_message("node", &missing), "spawn node ENOENT");

        let folder = std::env::temp_dir().join("coc-no-such-folder");
        let program = std::env::current_exe().unwrap();
        let missing = Command::new(program).current_dir(folder).spawn().unwrap_err();
        assert_eq!(spawn_error_message("node", &missing), "spawn node ENOENT");
    }
}
