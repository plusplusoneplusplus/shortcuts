//! Running `git` from Rust, on a worker thread instead of a Node child process.
//!
//! This is the foundation every other git capability sits on: read paths will
//! grow `gix`-backed implementations beside it, but mutating and network
//! operations (`push`, `pull`, `fetch`, `clone`, merge, rebase) always come
//! through here, so credential helpers, SSH agents and 2FA keep working exactly
//! as they do when a human runs git.
//!
//! The runner is a faithful port of what `execGitAsync` did in TypeScript:
//! `git -C <repo_root> <args>` with no shell, the same 30 s timeout and 50 MiB
//! output cap, one trailing newline stripped, and failures rendered as
//! `git <args> failed: <stderr>` — routes and the UI show that string to users
//! verbatim, so the shape is part of the contract rather than an implementation
//! detail.
//!
//! WSL is deliberately absent. When a repo lives inside a WSL distro the
//! TypeScript caller routes through `wsl.exe` itself and never reaches this
//! module; Rust only ever runs git on the native host.

pub mod blob;
pub mod branch;
pub mod commit;
pub mod config;
pub mod diff;
pub mod log;
pub mod patch;
pub mod patch_store;
pub mod range;
pub mod remote;
pub mod remote_patch;
pub mod repo;
pub mod running;
pub mod status;

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{atomic::AtomicBool, atomic::Ordering, mpsc, Arc};
use std::time::{Duration, Instant};

/// Timeout applied when the caller does not pick one.
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;

/// Cap on captured stdout/stderr when the caller does not pick one.
pub const DEFAULT_MAX_BUFFER_BYTES: usize = 50 * 1024 * 1024;

/// Per-call overrides for one git invocation.
#[derive(Debug, Clone)]
pub struct GitCommandOptions {
    /// Milliseconds before the child is killed. Zero means "no limit".
    pub timeout_ms: u64,
    /// Bytes of stdout (and of stderr) kept before the call fails.
    pub max_buffer_bytes: usize,
    /// Working directory for the child. `-C` already points git at the repo,
    /// so this only matters for the few commands that resolve paths relative
    /// to the process's own directory.
    pub cwd: Option<PathBuf>,
    /// Environment overrides layered on top of the inherited environment,
    /// applied in order so a later entry wins.
    ///
    /// Layered rather than replacing, because the interesting variables are
    /// the ones nobody names here: `PATH`, `HOME`, `SSH_AUTH_SOCK` and the
    /// credential helper's own configuration are what let `push`, `pull` and
    /// `fetch` reach the user's agent and 2FA prompt exactly as they do when
    /// a human runs git. Callers set `GIT_TERMINAL_PROMPT`, `GIT_EDITOR` and
    /// `GIT_SEQUENCE_EDITOR` here.
    pub env: Vec<(String, String)>,
    /// Exit codes to accept as success in addition to zero. Empty by default,
    /// so every command keeps the "non-zero is a failure" rule it has always
    /// had.
    ///
    /// Deliberately not exposed to JavaScript: which codes mean success is a
    /// property of the command, not of the call site. `git diff --no-index`
    /// exits 1 to say "the files differ", which is its ordinary answer rather
    /// than an error, so `diff::diff_no_index` sets this itself.
    pub success_exit_codes: Vec<i32>,
    /// Generation and individual request revocation; either stops the child.
    pub cancellation: Vec<Arc<AtomicBool>>,
    /// Enter the child here while it runs ([`running`]), for a caller that
    /// must later know whether a git it started outlived it.
    pub running: Option<running::RunningRecord>,
}

impl Default for GitCommandOptions {
    fn default() -> Self {
        Self {
            timeout_ms: DEFAULT_TIMEOUT_MS,
            max_buffer_bytes: DEFAULT_MAX_BUFFER_BYTES,
            cwd: None,
            env: Vec::new(),
            success_exit_codes: Vec::new(),
            cancellation: Vec::new(),
            running: None,
        }
    }
}

/// Why a git invocation did not produce output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitErrorKind {
    /// The child ran and exited non-zero. Carries the exit code when the
    /// platform reports one (a signal death leaves it `None`).
    Exit(Option<i32>),
    /// The child outlived `timeout_ms` and was killed.
    Timeout,
    /// The owning patch scope or individual request was revoked.
    Cancelled,
    /// Output passed `max_buffer_bytes`.
    MaxBuffer,
    /// A raw blob read exceeded its inclusive byte cap.
    BlobTooLarge,
    /// The child never started — no `git` on PATH, a `cwd` that is gone, or
    /// the temp files a `--no-index` diff needs could not be written.
    Spawn,
    /// No child was involved: a `gix`-backed read path could not open the
    /// repository or decode an object.
    Repository,
}

/// A failed git invocation, rendered the way the UI already expects.
#[derive(Debug, Clone)]
pub struct GitError {
    pub kind: GitErrorKind,
    /// The sub-command and arguments, without the `-C <repo_root>` prefix —
    /// the error text has always shown what the caller asked for, not how the
    /// repository was addressed.
    pub args: Vec<String>,
    /// Trimmed stderr. Empty for a spawn failure, matching what Node's
    /// `execFile` left on an `ENOENT` error object.
    pub stderr: String,
    /// What an exiting command printed, for callers that need it; not part
    /// of the message.
    pub stdout: String,
}

impl std::fmt::Display for GitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "git {} failed: {}", self.args.join(" "), self.stderr)
    }
}

impl std::error::Error for GitError {}

impl GitError {
    /// Build an error for a failure that did not come from a child process.
    ///
    /// The `gix` read paths use this so their failures reach routes and the UI
    /// wearing the same `git <args> failed: <stderr>` text as a CLI failure —
    /// which backend produced the message is not something a caller should have
    /// to care about.
    pub fn from_parts(kind: GitErrorKind, args: &[String], stderr: impl Into<String>) -> Self {
        Self::new(kind, args, stderr)
    }

    fn new(kind: GitErrorKind, args: &[String], stderr: impl Into<String>) -> Self {
        Self {
            kind,
            args: args.to_vec(),
            stderr: stderr.into().trim().to_string(),
            stdout: String::new(),
        }
    }
}

/// Strip exactly one trailing line ending, as `String.replace(/\r?\n$/, '')` does.
///
/// One, not all: `git log` separators and `git show` bodies can legitimately
/// end in a blank line, and trimming greedily would silently reshape them.
fn strip_one_trailing_newline(text: &str) -> &str {
    let text = text.strip_suffix('\n').unwrap_or(text);
    text.strip_suffix('\r').unwrap_or(text)
}

/// One captured stream: the bytes kept, and whether the cap was hit.
struct Captured {
    bytes: Vec<u8>,
    overflowed: bool,
}

/// Keep at most `cap` bytes. Blob reads stop after the first excess byte so
/// the owner can kill the child immediately; text commands drain both pipes.
fn read_capped(mut stream: impl Read, cap: usize, stop_on_overflow: bool) -> Captured {
    let mut bytes = Vec::new();
    let mut overflowed = false;
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let read_limit = if stop_on_overflow {
            cap.saturating_sub(bytes.len()).saturating_add(1).min(chunk.len())
        } else {
            chunk.len()
        };
        match stream.read(&mut chunk[..read_limit]) {
            Ok(0) => break,
            Ok(read) => {
                if bytes.len() + read > cap {
                    overflowed = true;
                    let room = cap.saturating_sub(bytes.len());
                    bytes.extend_from_slice(&chunk[..room]);
                    if stop_on_overflow {
                        break;
                    }
                } else {
                    bytes.extend_from_slice(&chunk[..read]);
                }
            }
            Err(_) => break,
        }
    }
    Captured { bytes, overflowed }
}

enum StreamResult {
    Stdout(Captured),
    Stderr(Captured),
}

/// Wait for both pipes to close, killing the child if `timeout` elapses first.
///
/// Blocking on the readers rather than polling `try_wait` is what keeps a fast
/// command fast: the pipes close when git exits, so a 10 ms `git status`
/// returns in 10 ms rather than at the next poll tick.
fn drain_with_timeout(
    child: &mut Child,
    started: &Started,
    rx: mpsc::Receiver<StreamResult>,
    timeout: Option<Duration>,
    cancellation: &[Arc<AtomicBool>],
    stop_on_overflow: bool,
) -> (Captured, Captured, Option<GitErrorKind>) {
    let deadline = timeout.map(|t| Instant::now() + t);
    let mut stdout = None;
    let mut stderr = None;
    let stopped = loop {
        let stopped = if cancellation.iter().any(|token| token.load(Ordering::Acquire)) {
            Some(GitErrorKind::Cancelled)
        } else if deadline.is_some_and(|d| Instant::now() >= d) {
            Some(GitErrorKind::Timeout)
        } else {
            None
        };
        if let Some(kind) = &stopped {
            if *kind == GitErrorKind::Cancelled {
                started.stop(child);
            } else {
                // A timeout can end a call that changes the repository; the
                // child alone is killed, as before, so Git's own children
                // (on Windows the real Git) finish what they began.
                let _ = child.kill();
            }
            break stopped;
        }
        if stdout.is_some() && stderr.is_some() {
            // A child can close both pipes before exiting. Cancellable requests
            // must keep checking revocation rather than block in child.wait().
            if cancellation.is_empty() || !matches!(child.try_wait(), Ok(None)) {
                break None;
            }
            std::thread::sleep(Duration::from_millis(10));
            continue;
        }
        let remaining = deadline.map(|d| d.saturating_duration_since(Instant::now()));
        let wait = if !cancellation.is_empty() {
            Some(remaining.unwrap_or(Duration::from_millis(10)).min(Duration::from_millis(10)))
        } else {
            remaining
        };
        let received = match wait {
            Some(wait) => rx.recv_timeout(wait),
            None => rx.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected),
        };
        match received {
            Ok(StreamResult::Stdout(captured)) => {
                let overflowed = captured.overflowed;
                stdout = Some(captured);
                if stop_on_overflow && overflowed {
                    started.stop(child);
                    break Some(GitErrorKind::BlobTooLarge);
                }
            }
            Ok(StreamResult::Stderr(captured)) => stderr = Some(captured),
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break None,
        }
    };

    let empty = || Captured { bytes: Vec::new(), overflowed: false };
    (stdout.unwrap_or_else(empty), stderr.unwrap_or_else(empty), stopped)
}

/// What a call's child starts, so that stopping the call ends all of it and
/// nothing else. Only for reads: cancellation tokens are passed by reads alone
/// (patches, ranges), and the output cap only stops reads of bytes. A write
/// cut off halfway could leave a lock file or a half-applied change. On Windows `git.exe` is a launcher that starts the real Git,
/// which starts helpers and shells, so ending the launcher alone leaves the
/// work running. The processes are held, never found again by PID or name.
struct Started {
    /// Windows: a job holding the child and all it starts from then on.
    #[cfg(windows)]
    job: Option<crate::process_job::Job>,
}

impl Started {
    #[cfg(windows)]
    fn of(child: &Child) -> Self {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: the child is not yet waited on, so its handle is open.
        let job = unsafe { crate::process_job::Job::of(child.as_raw_handle()) };
        let job = job
            .inspect_err(|error| eprintln!("[git] a Git call has no job to stop it by: {error}"))
            .ok();
        Self { job }
    }

    #[cfg(not(windows))]
    fn of(_child: &Child) -> Self {
        Self {}
    }

    /// End the child and what it started. Unix: its process group (the child
    /// leads its own, see [`own_group`]). Windows: its job, or else its process
    /// tree when the job could not be made.
    fn stop(&self, child: &mut Child) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            match job.end() {
                Ok(()) => return,
                Err(error) => eprintln!("[git] could not end a Git call's job: {error}"),
            }
        }
        crate::child_process::kill_tree(child, crate::child_process::SIGKILL);
    }
}

/// Start the child in a process group of its own, so a stop reaches the
/// processes it starts (hooks, helpers, `sh` for aliases) and only those.
#[cfg(unix)]
fn own_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

#[cfg(not(unix))]
fn own_group(_command: &mut Command) {}

#[cfg(windows)]
fn hide_window(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    // CREATE_NO_WINDOW — the equivalent of Node's `windowsHide: true`.
    command.creation_flags(0x0800_0000);
}

#[cfg(not(windows))]
fn hide_window(_command: &mut Command) {}

/// Run `git -C <repo_root> <args>` and return its trimmed stdout.
///
/// No shell is involved, so arguments holding spaces — repository paths above
/// all — need no quoting and cannot be re-split.
pub fn run_git(
    repo_root: &Path,
    args: &[String],
    options: &GitCommandOptions,
) -> Result<String, GitError> {
    let mut command = Command::new("git");
    command.arg("-C").arg(repo_root).args(args);
    run_command(command, args, options)
}

/// Patch lines may end in CR; remove only Git's final LF, not file content.
pub fn run_git_patch(
    repo_root: &Path,
    args: &[String],
    options: &GitCommandOptions,
) -> Result<String, GitError> {
    let mut command = Command::new("git");
    command.arg("-C").arg(repo_root).args(args);
    run_command_patch(command, args, options)
}

/// `options` plus `GIT_OPTIONAL_LOCKS=0`, the environment form of
/// `--no-optional-locks`. `git status` and `git diff` otherwise refresh and
/// rewrite `.git/index` (through `index.lock`) while only reading, which stirs
/// every file watcher on the repository. The environment form keeps the
/// `git <args> failed` text callers match on unchanged.
pub(crate) fn read_only(options: &GitCommandOptions) -> GitCommandOptions {
    let mut options = options.clone();
    options.env.push(("GIT_OPTIONAL_LOCKS".into(), "0".into()));
    options
}

/// Run `git <args>` with no repository attached, and return its trimmed stdout.
///
/// The `-C <repo_root>` prefix is the whole difference from `run_git`. A
/// `--global` configuration read has no repository to point git at, and naming
/// one would change which files git consults — a repository-local
/// `safe.directory` is not the entry Git for Windows checks before it agrees to
/// open the repository in the first place.
///
/// Everything else is shared: the timeout, the output cap, and the
/// `git <args> failed: <stderr>` text a caller reads off the rejection.
pub fn run_git_global(args: &[String], options: &GitCommandOptions) -> Result<String, GitError> {
    let mut command = Command::new("git");
    command.args(args);
    run_command(command, args, options)
}

/// Run `program argv` and return its trimmed stdout, failing as
/// `git <error_args> failed: <stderr>`.
///
/// For git reached through another program — `wsl.exe` running git inside a
/// distro — where the command line differs from what the error should name.
pub fn run_program(
    program: &str,
    argv: &[String],
    error_args: &[String],
    options: &GitCommandOptions,
) -> Result<String, GitError> {
    let mut command = Command::new(program);
    command.args(argv);
    run_command(command, error_args, options)
}

pub fn run_program_patch(
    program: &str,
    argv: &[String],
    error_args: &[String],
    options: &GitCommandOptions,
) -> Result<String, GitError> {
    let mut command = Command::new(program);
    command.args(argv);
    run_command_patch(command, error_args, options)
}

/// Spawn a prepared `git` command, drain both pipes, and render the outcome.
///
/// `args` is carried separately from the command because it is what the error
/// text shows — the caller asked for `config --global --get-all safe.directory`
/// and should read that back, not the `-C <path>` prefix that addressed the
/// repository. `git::diff` leans on the same split for a different reason: it
/// passes two temp-file paths as `OsStr` so a non-UTF-8 `TMPDIR` still names
/// the right files, and only the error text renders them lossily.
/// `git -C <repo_root> <args>` with raw stdout, stopped past the byte cap
/// like [`run_program_bytes`].
pub fn run_git_bytes(
    repo_root: &Path,
    args: &[String],
    options: &GitCommandOptions,
) -> Result<Vec<u8>, GitError> {
    let mut command = Command::new("git");
    command.arg("-C").arg(repo_root).args(args);
    run_command_bytes(command, args, options, true)
}

/// Run `program argv` and return its raw stdout, stopping the child as soon
/// as stdout passes `options.max_buffer_bytes` (a `BlobTooLarge` failure).
pub fn run_program_bytes(
    program: &str,
    argv: &[String],
    error_args: &[String],
    options: &GitCommandOptions,
) -> Result<Vec<u8>, GitError> {
    let mut command = Command::new(program);
    command.args(argv);
    run_command_bytes(command, error_args, options, true)
}

fn run_command(
    command: Command,
    args: &[String],
    options: &GitCommandOptions,
) -> Result<String, GitError> {
    let bytes = run_command_bytes(command, args, options, false)?;
    Ok(strip_one_trailing_newline(&String::from_utf8_lossy(&bytes)).to_string())
}

fn run_command_patch(
    command: Command,
    args: &[String],
    options: &GitCommandOptions,
) -> Result<String, GitError> {
    let bytes = run_command_bytes(command, args, options, false)?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.strip_suffix('\n').unwrap_or(&text).to_owned())
}

fn run_command_bytes(
    mut command: Command,
    args: &[String],
    options: &GitCommandOptions,
    stop_on_overflow: bool,
) -> Result<Vec<u8>, GitError> {
    if options.cancellation.iter().any(|token| token.load(Ordering::Acquire)) {
        return Err(GitError::new(GitErrorKind::Cancelled, args, "patch scope cancelled"));
    }
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(cwd) = &options.cwd {
        command.current_dir(cwd);
    }
    for (key, value) in &options.env {
        command.env(key, value);
    }
    hide_window(&mut command);
    own_group(&mut command);

    let program = PathBuf::from(command.get_program());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(_) => return Err(GitError::new(GitErrorKind::Spawn, args, "")),
    };
    let started = Started::of(&child);
    let entry = match options.running.as_ref().map(|record| record.add(child.id(), &program)) {
        Some(Err(error)) => {
            // Unrecorded, it could later run beside its caller's next work.
            started.stop(&mut child);
            let _ = child.wait();
            let message = format!("could not record the running git: {error}");
            return Err(GitError::new(GitErrorKind::Spawn, args, message));
        }
        Some(Ok(entry)) => Some(entry),
        None => None,
    };

    let (tx, rx) = mpsc::channel();
    let cap = options.max_buffer_bytes;
    if let Some(stream) = child.stdout.take() {
        let tx = tx.clone();
        std::thread::spawn(move || {
            tx.send(StreamResult::Stdout(read_capped(stream, cap, stop_on_overflow)))
        });
    }
    if let Some(stream) = child.stderr.take() {
        let tx = tx.clone();
        std::thread::spawn(move || {
            tx.send(StreamResult::Stderr(read_capped(
                stream,
                if stop_on_overflow { DEFAULT_MAX_BUFFER_BYTES } else { cap },
                false,
            )))
        });
    }
    drop(tx);

    let timeout = (options.timeout_ms > 0).then(|| Duration::from_millis(options.timeout_ms));
    let (stdout, stderr, stopped) = drain_with_timeout(
        &mut child,
        &started,
        rx,
        timeout,
        &options.cancellation,
        stop_on_overflow,
    );
    let status = child.wait();
    if let Some(entry) = entry {
        let _ = std::fs::remove_file(entry);
    }

    let stderr_text = String::from_utf8_lossy(&stderr.bytes).into_owned();

    if let Some(kind) = stopped {
        let message =
            if kind == GitErrorKind::Cancelled { "patch scope cancelled" } else { &stderr_text };
        return Err(GitError::new(kind, args, message));
    }
    if stdout.overflowed || stderr.overflowed {
        return Err(GitError::new(GitErrorKind::MaxBuffer, args, stderr_text));
    }
    match status {
        Ok(status)
            if status.success()
                || status.code().is_some_and(|code| options.success_exit_codes.contains(&code)) =>
        {
            Ok(stdout.bytes)
        }
        Ok(status) => {
            let mut error = GitError::new(GitErrorKind::Exit(status.code()), args, stderr_text);
            error.stdout = String::from_utf8_lossy(&stdout.bytes).into_owned();
            Err(error)
        }
        Err(_) => Err(GitError::new(GitErrorKind::Spawn, args, stderr_text)),
    }
}
