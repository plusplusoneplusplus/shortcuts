//! Run one `devtunnel` management command (`create`, `port list`, `show`, …)
//! and capture its result, never failing: a missing binary, a timeout, a
//! signal or a non-zero exit all come back as [`CliResult`] data, as Node's
//! `execFile` callback reported them.
//!
//! - Output decodes as UTF-8 (lossily), each stream capped at 1 MiB; past the
//!   cap the child is killed and the result is Node's `maxBuffer` error.
//! - A call that outlives `timeout` gets `SIGTERM` (its whole tree, see
//!   [`crate::child_process`]) and `"\ndevtunnel <cmd> timed out after <n>s"` on
//!   stderr.
//! - After the child exits, output still held open by a grandchild is waited
//!   for at most [`DRAIN_GRACE`].

use std::io::Read;
use std::path::Path;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use super::cli::{CliResult, SpawnError};
use super::js::number_string;
use crate::child_process::{self as process, exit_signal, signal_name, spawn_error_code};

/// Node's default `maxBuffer`, per stream.
pub const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
/// How long output is drained after the child exits.
pub const DRAIN_GRACE: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(10);

struct Captured {
    bytes: Vec<u8>,
    overflowed: bool,
}

fn read_capped(mut stream: impl Read) -> Captured {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Captured { bytes, overflowed: false },
            Ok(read) => {
                if bytes.len() + read > MAX_OUTPUT_BYTES {
                    let room = MAX_OUTPUT_BYTES - bytes.len();
                    bytes.extend_from_slice(&chunk[..room]);
                    return Captured { bytes, overflowed: true };
                }
                bytes.extend_from_slice(&chunk[..read]);
            }
        }
    }
}

/// Run `cli args…` with a `timeout_ms` limit.
pub fn run_cli(cli: &Path, args: &[String], timeout_ms: f64) -> CliResult {
    let mut child = match process::command(cli, args, std::process::Stdio::null()).spawn() {
        Ok(child) => child,
        Err(error) => {
            return CliResult {
                exit_code: -1.0,
                stdout: String::new(),
                stderr: String::new(),
                spawn_error: Some(SpawnError {
                    code: spawn_error_code(&error),
                    message: format!("spawn {} {}", cli.display(), error),
                }),
            };
        }
    };
    let (sender, receiver) = mpsc::channel::<(bool, Captured)>();
    for (is_stdout, stream) in [
        (true, child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>)),
        (false, child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)),
    ] {
        let sender = sender.clone();
        if let Some(stream) = stream {
            thread::spawn(move || {
                let _ = sender.send((is_stdout, read_capped(stream)));
            });
        }
    }
    drop(sender);

    let timeout = Duration::from_secs_f64((timeout_ms.max(0.0)) / 1000.0);
    let started = Instant::now();
    let mut stdout = None;
    let mut stderr = None;
    let mut timed_out = false;
    let mut overflowed = false;
    let mut status = None;
    let mut exited_at: Option<Instant> = None;
    loop {
        match receiver.recv_timeout(POLL) {
            Ok((is_stdout, captured)) => {
                if captured.overflowed && !overflowed {
                    overflowed = true;
                    if status.is_none() {
                        process::kill_tree(&mut child, process::SIGTERM);
                    }
                }
                if is_stdout {
                    stdout = Some(captured.bytes);
                } else {
                    stderr = Some(captured.bytes);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) if status.is_some() => break,
            Err(_) => {}
        }
        if status.is_none() {
            if let Ok(Some(exit)) = child.try_wait() {
                status = Some(exit);
                exited_at = Some(Instant::now());
            } else if started.elapsed() >= timeout && !timed_out {
                timed_out = true;
                process::kill_tree(&mut child, process::SIGTERM);
            }
        }
        if stdout.is_some() && stderr.is_some() && status.is_some() {
            break;
        }
        if exited_at.is_some_and(|at| at.elapsed() >= DRAIN_GRACE) {
            break;
        }
    }
    let status = status.expect("the loop ends only after the child exits");

    let text =
        |bytes: Option<Vec<u8>>| String::from_utf8_lossy(&bytes.unwrap_or_default()).into_owned();
    let mut result =
        CliResult { exit_code: 0.0, stdout: text(stdout), stderr: text(stderr), spawn_error: None };
    if overflowed {
        result.exit_code = -1.0;
        result.spawn_error = Some(SpawnError {
            code: Some("ERR_CHILD_PROCESS_STDIO_MAXBUFFER".into()),
            message: "stdout maxBuffer length exceeded".into(),
        });
    } else if timed_out || status.code().is_none() {
        result.exit_code = -1.0;
        let signal = exit_signal(&status).map_or_else(|| "killed".to_owned(), signal_name);
        result.spawn_error = Some(SpawnError {
            code: None,
            message: format!("Command failed: {} ({signal})", cli.display()),
        });
    } else if let Some(code) = status.code() {
        result.exit_code = f64::from(code);
    }
    if timed_out {
        result.stderr.push_str(&format!(
            "\ndevtunnel {} timed out after {}s",
            args.first().map(String::as_str).unwrap_or_default(),
            number_string(timeout_ms / 1000.0)
        ));
    }
    result
}
