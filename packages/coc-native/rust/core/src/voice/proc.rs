//! Running the voice engine's helper programs (whisper-cli, tar, brew,
//! foundry) to completion with a time limit, through `child_process`.

use std::io::Read;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::child_process::{self, kill_tree, SIGTERM};

/// How a run ended.
pub enum RunOutcome {
    /// Exited on its own; `code` is none when a signal ended it.
    Exited { code: Option<i32>, stdout: String, stderr: String },
    /// Killed at the time limit, with what it wrote until then.
    TimedOut { stdout: String },
    /// Could not start: Node's `spawn <file> ENOENT` message.
    SpawnFailed(String),
}

/// Keeps the last `limit` chars (UTF-16 units, like `.slice(-limit)`) of
/// everything written to it; `limit` 0 keeps all.
#[derive(Clone, Default)]
pub struct Tail(Arc<Mutex<String>>, usize);

impl Tail {
    pub fn new(limit: usize) -> Self {
        Self(Arc::default(), limit)
    }

    pub fn push(&self, chunk: &str) {
        let mut text = self.0.lock().unwrap_or_else(|e| e.into_inner());
        text.push_str(chunk);
        if self.1 > 0 {
            let tail = super::js::tail16(&text, self.1).to_owned();
            *text = tail;
        }
    }

    pub fn text(&self) -> String {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

/// Read `pipe` into `tail` chunk by chunk, decoding UTF-8 across chunk ends.
pub fn pump(mut pipe: impl Read + Send + 'static, tail: Tail) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let valid = match std::str::from_utf8(&pending) {
                        Ok(_) => pending.len(),
                        Err(e) if e.error_len().is_none() => e.valid_up_to(),
                        Err(_) => pending.len(),
                    };
                    let chunk: Vec<u8> = pending.drain(..valid).collect();
                    tail.push(&String::from_utf8_lossy(&chunk));
                }
            }
        }
        if !pending.is_empty() {
            tail.push(&String::from_utf8_lossy(&pending));
        }
    })
}

/// Run `program args` with stdin closed, collecting both outputs (stdout in
/// full, stderr's last `stderr_limit` chars; 0 keeps all, and `merged` sends
/// stderr into the stdout tail), killing the tree with `SIGTERM` at `timeout`.
pub fn run(
    program: &str,
    args: &[String],
    env: Option<&[(String, String)]>,
    timeout: Duration,
    out: Tail,
    err: Tail,
) -> RunOutcome {
    let mut command = child_process::command(program, args, Stdio::null());
    if let Some(env) = env {
        command.envs(env.iter().map(|(k, v)| (k, v)));
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return RunOutcome::SpawnFailed(child_process::spawn_error_message(program, &error))
        }
    };
    let readers = [
        child.stdout.take().map(|p| pump(p, out.clone())),
        child.stderr.take().map(|p| pump(p, err.clone())),
    ];
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if Instant::now() >= deadline {
            kill_tree(&mut child, SIGTERM);
            let _ = child.wait();
            for reader in readers.into_iter().flatten() {
                let _ = reader.join();
            }
            return RunOutcome::TimedOut { stdout: out.text() };
        }
        thread::sleep(Duration::from_millis(20));
    };
    for reader in readers.into_iter().flatten() {
        let _ = reader.join();
    }
    RunOutcome::Exited {
        code: status.and_then(|s| s.code()),
        stdout: out.text(),
        stderr: err.text(),
    }
}

/// The last `n` non-empty-trimmed lines of `text` joined by spaces, as
/// `text.trim().split(/\r?\n/).slice(-n).join(' ')`.
pub fn last_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> =
        super::js::trim(text).split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    lines[lines.len().saturating_sub(n)..].join(" ")
}

/// Node's `${code}` for an exit code that may be null.
pub fn code_text(code: Option<i32>) -> String {
    code.map_or_else(|| "null".into(), |c| c.to_string())
}

/// A blocking HTTP runtime for one request sequence.
pub fn runtime() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())
}

/// What Node's `fetch` rejects with on a transport error.
pub const FETCH_FAILED: &str = "fetch failed";

/// An HTTP client; `loopback` ones never go through a proxy.
pub fn http_client(loopback: bool, timeout: Option<Duration>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder();
    if loopback {
        builder = builder.no_proxy();
    }
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    builder.build().map_err(|e| e.to_string())
}

/// A `multipart/form-data` body, as `FormData` sends it.
pub struct Multipart {
    boundary: String,
    body: Vec<u8>,
}

impl Multipart {
    pub fn new() -> Self {
        Self {
            boundary: format!("----coc-voice-{}", uuid::Uuid::new_v4().simple()),
            body: Vec::new(),
        }
    }

    pub fn text(mut self, name: &str, value: &str) -> Self {
        self.body.extend_from_slice(
            format!(
                "--{}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n",
                self.boundary
            )
            .as_bytes(),
        );
        self
    }

    pub fn file(mut self, name: &str, filename: &str, content_type: &str, bytes: &[u8]) -> Self {
        self.body.extend_from_slice(
            format!(
                "--{}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n",
                self.boundary
            )
            .as_bytes(),
        );
        self.body.extend_from_slice(bytes);
        self.body.extend_from_slice(b"\r\n");
        self
    }

    /// The content type and the finished body.
    pub fn finish(mut self) -> (String, Vec<u8>) {
        self.body.extend_from_slice(format!("--{}--\r\n", self.boundary).as_bytes());
        (format!("multipart/form-data; boundary={}", self.boundary), self.body)
    }
}

impl Default for Multipart {
    fn default() -> Self {
        Self::new()
    }
}
