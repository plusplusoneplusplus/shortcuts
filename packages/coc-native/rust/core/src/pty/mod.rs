//! Pseudo-terminal processes for the CoC web terminal.
//!
//! One [`PtyProcess`] is one shell attached to a PTY (a Unix pty pair, or
//! ConPTY on Windows, both through `portable-pty`). Output and the exit status
//! arrive through one event sink, always in order: every [`PtyEvent::Data`]
//! the reader saw before the child exited is delivered before the single
//! [`PtyEvent::Exit`], and nothing is delivered after it.
//!
//! Three threads per process: a reader that decodes output into UTF-8 chunks
//! (never splitting a character), a writer that drains queued input so a
//! child that stops reading cannot block the caller, and a waiter that reaps
//! the child and emits the exit.

mod utf8;

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use portable_pty::{
    native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize, SlavePty,
};

pub use utf8::Utf8StreamDecoder;

/// How long the waiter lets the reader drain output after the child exits
/// before it reports the exit anyway. A grandchild that inherited the PTY can
/// keep it open indefinitely; that must not hold the exit back.
const EXIT_DRAIN_TIMEOUT: Duration = Duration::from_millis(1_000);

/// Read buffer size. Large enough that a burst of output arrives in a few
/// events, small enough that interactive echo is not delayed.
const READ_CHUNK: usize = 64 * 1024;

/// What to run and how the terminal starts out.
#[derive(Debug, Clone)]
pub struct PtySpawnOptions {
    /// Program to run; resolved against the child environment's `PATH`.
    pub file: String,
    pub args: Vec<String>,
    /// Working directory. `None` inherits the current directory.
    pub cwd: Option<PathBuf>,
    /// The child's whole environment. `None` inherits this process's.
    pub env: Option<Vec<(String, String)>>,
    pub cols: u16,
    pub rows: u16,
}

/// How the child ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PtyExit {
    /// Exit code; `0` when the child was killed by a signal (as `node-pty`).
    /// Windows codes are unsigned 32-bit and are kept whole.
    pub exit_code: i64,
    /// Terminating signal number on Unix, `Some(0)` for a normal exit; always
    /// `None` on Windows, which has no signals.
    pub signal: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PtyEvent {
    Data(String),
    Exit(PtyExit),
}

#[derive(Debug)]
pub struct PtyError(String);

impl std::fmt::Display for PtyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PtyError {}

impl PtyError {
    fn new(context: &str, error: impl std::fmt::Display) -> Self {
        Self(format!("{context}: {error}"))
    }
}

type Sink = Box<dyn FnMut(PtyEvent) + Send>;
type SharedSink = Arc<Mutex<Option<Sink>>>;

/// The PTY ends that must stay open while the child runs and be dropped after
/// it exits (on Windows, dropping both is what closes the pseudoconsole and
/// ends the reader).
struct Ends {
    master: Box<dyn MasterPty + Send>,
    /// Held only so it is dropped with the master.
    _slave: Option<Box<dyn SlavePty + Send>>,
}

/// A running (or exited) child attached to a PTY.
pub struct PtyProcess {
    pid: u32,
    ends: Arc<Mutex<Option<Ends>>>,
    input: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    /// Windows only: Unix kills by pid so it can send any signal.
    #[cfg_attr(unix, allow(dead_code))]
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    exited: Arc<AtomicBool>,
}

impl PtyProcess {
    /// Spawn `options.file` on a new PTY. `sink` receives every event, on the
    /// reader and waiter threads, never concurrently.
    pub fn spawn(
        options: PtySpawnOptions,
        sink: impl FnMut(PtyEvent) + Send + 'static,
    ) -> Result<Self, PtyError> {
        let size =
            PtySize { rows: options.rows, cols: options.cols, pixel_width: 0, pixel_height: 0 };
        let pair = native_pty_system().openpty(size).map_err(|e| PtyError::new("openpty", e))?;

        let mut command = CommandBuilder::new(&options.file);
        command.args(&options.args);
        if let Some(cwd) = &options.cwd {
            command.cwd(cwd);
        }
        if let Some(env) = &options.env {
            command.env_clear();
            for (key, value) in env {
                command.env(key, value);
            }
        }

        let reader = pair.master.try_clone_reader().map_err(|e| PtyError::new("pty reader", e))?;
        let writer = pair.master.take_writer().map_err(|e| PtyError::new("pty writer", e))?;
        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(|e| PtyError::new(&format!("spawn {}", options.file), e))?;
        let pid = child.process_id().unwrap_or(0);
        let killer = child.clone_killer();

        // Unix: the parent's slave fd must close, or the reader never sees
        // the end of output. Windows: the slave shares the pseudoconsole with
        // the master and is dropped with it after the exit.
        let slave = if cfg!(windows) { Some(pair.slave) } else { None };
        let ends = Arc::new(Mutex::new(Some(Ends { master: pair.master, _slave: slave })));

        let sink: SharedSink = Arc::new(Mutex::new(Some(Box::new(sink))));
        let exited = Arc::new(AtomicBool::new(false));

        let (done_tx, done_rx) = mpsc::channel::<()>();
        let input = spawn_writer(writer)?;
        spawn_reader(reader, Arc::clone(&sink), done_tx, input.clone())?;

        let waiter_ends = Arc::clone(&ends);
        let waiter_exited = Arc::clone(&exited);
        std::thread::Builder::new()
            .name("coc-pty-wait".into())
            .spawn(move || {
                let exit = wait_child(&mut child);
                waiter_exited.store(true, Ordering::SeqCst);
                if cfg!(windows) {
                    // ConPTY keeps the output pipe open until the
                    // pseudoconsole closes; closing it flushes the tail.
                    waiter_ends.lock().unwrap().take();
                }
                let _ = done_rx.recv_timeout(EXIT_DRAIN_TIMEOUT);
                waiter_ends.lock().unwrap().take();
                let mut slot = sink.lock().unwrap();
                if let Some(mut deliver) = slot.take() {
                    deliver(PtyEvent::Exit(exit));
                }
            })
            .map_err(|e| PtyError::new("pty wait thread", e))?;

        Ok(Self { pid, ends, input: Mutex::new(Some(input)), killer: Mutex::new(killer), exited })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Whether the waiter has reaped the child.
    pub fn has_exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    /// Queue input for the child. Never blocks on the child reading it.
    /// Input to an exited child is dropped silently.
    pub fn write(&self, data: &[u8]) -> Result<(), PtyError> {
        if data.is_empty() {
            return Ok(());
        }
        if let Some(input) = self.input.lock().unwrap().as_ref() {
            // A send error means the writer thread stopped because the PTY
            // closed, which is the same as writing to an exited child.
            let _ = input.send(data.to_vec());
        }
        Ok(())
    }

    /// Resize the terminal. A no-op once the PTY has closed.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), PtyError> {
        if let Some(ends) = self.ends.lock().unwrap().as_ref() {
            ends.master
                .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                .map_err(|e| PtyError::new("resize", e))?;
        }
        Ok(())
    }

    /// Signal the child: `signal` (default `SIGHUP`) on Unix; Windows
    /// terminates the process and ignores `signal`. A no-op after the exit,
    /// so a recycled pid is never signalled.
    pub fn kill(&self, signal: Option<i32>) -> Result<(), PtyError> {
        if self.has_exited() {
            return Ok(());
        }
        #[cfg(unix)]
        {
            let signal = signal.unwrap_or(libc::SIGHUP);
            // SAFETY: plain syscall on the child's pid, which this process
            // has not reaped yet (checked above), so it cannot be recycled.
            if unsafe { libc::kill(self.pid as libc::pid_t, signal) } != 0 {
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::ESRCH) {
                    return Err(PtyError::new("kill", error));
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = signal;
            self.killer.lock().unwrap().kill().map_err(|e| PtyError::new("kill", e))?;
        }
        Ok(())
    }

    /// Stop accepting input. The writer thread ends once its queue drains.
    pub fn close_input(&self) {
        self.input.lock().unwrap().take();
    }
}

impl Drop for PtyProcess {
    fn drop(&mut self) {
        self.close_input();
    }
}

/// The cursor position query ConPTY sends once at startup when it inherits
/// the cursor (portable-pty opens it with `PSEUDOCONSOLE_INHERIT_CURSOR`).
/// The child does not run until it gets an answer.
const CURSOR_QUERY: &[u8] = b"\x1b[6n";
/// The answer: row 1, column 1, which is where a fresh terminal starts.
const CURSOR_REPLY: &[u8] = b"\x1b[1;1R";

/// Answers and removes the first cursor position query in `chunk`. Only the
/// startup query is ours; later ones belong to the terminal in the browser.
fn answer_startup_cursor_query(chunk: &[u8], input: &mpsc::Sender<Vec<u8>>) -> Option<Vec<u8>> {
    let at = chunk.windows(CURSOR_QUERY.len()).position(|w| w == CURSOR_QUERY)?;
    let _ = input.send(CURSOR_REPLY.to_vec());
    let mut rest = Vec::with_capacity(chunk.len() - CURSOR_QUERY.len());
    rest.extend_from_slice(&chunk[..at]);
    rest.extend_from_slice(&chunk[at + CURSOR_QUERY.len()..]);
    Some(rest)
}

fn spawn_reader(
    mut reader: Box<dyn Read + Send>,
    sink: SharedSink,
    done: mpsc::Sender<()>,
    input: mpsc::Sender<Vec<u8>>,
) -> Result<(), PtyError> {
    std::thread::Builder::new()
        .name("coc-pty-read".into())
        .spawn(move || {
            let mut awaiting_cursor_query = cfg!(windows);
            let mut decoder = Utf8StreamDecoder::new();
            let mut buf = vec![0u8; READ_CHUNK];
            let deliver = |text: String| {
                if text.is_empty() {
                    return;
                }
                if let Some(deliver) = sink.lock().unwrap().as_mut() {
                    deliver(PtyEvent::Data(text));
                }
            };
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) if awaiting_cursor_query => {
                        match answer_startup_cursor_query(&buf[..n], &input) {
                            Some(rest) => {
                                awaiting_cursor_query = false;
                                deliver(decoder.decode(&rest));
                            }
                            None => deliver(decoder.decode(&buf[..n])),
                        }
                    }
                    Ok(n) => deliver(decoder.decode(&buf[..n])),
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    // Linux reports EIO once the last slave fd closes.
                    Err(_) => break,
                }
            }
            deliver(decoder.finish());
            let _ = done.send(());
        })
        .map(|_| ())
        .map_err(|e| PtyError::new("pty read thread", e))
}

fn spawn_writer(mut writer: Box<dyn Write + Send>) -> Result<mpsc::Sender<Vec<u8>>, PtyError> {
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::Builder::new()
        .name("coc-pty-write".into())
        .spawn(move || {
            for chunk in rx {
                if writer.write_all(&chunk).and_then(|()| writer.flush()).is_err() {
                    break;
                }
            }
        })
        .map_err(|e| PtyError::new("pty write thread", e))?;
    Ok(tx)
}

fn wait_child(child: &mut Box<dyn Child + Send + Sync>) -> PtyExit {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        let any: &mut dyn Child = child.as_mut();
        if let Some(child) = any.downcast_mut::<std::process::Child>() {
            return match child.wait() {
                Ok(status) => match status.signal() {
                    Some(signal) => PtyExit { exit_code: 0, signal: Some(signal) },
                    None => {
                        PtyExit { exit_code: status.code().unwrap_or(0).into(), signal: Some(0) }
                    }
                },
                Err(_) => PtyExit { exit_code: 1, signal: Some(0) },
            };
        }
    }
    let signal = if cfg!(unix) { Some(0) } else { None };
    match child.wait() {
        Ok(status) => PtyExit { exit_code: status.exit_code().into(), signal },
        Err(_) => PtyExit { exit_code: 1, signal },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_and_strips_the_startup_cursor_query() {
        let (tx, rx) = mpsc::channel();
        let rest = answer_startup_cursor_query(b"a\x1b[6nb", &tx).unwrap();
        assert_eq!(rest, b"ab");
        assert_eq!(rx.try_recv().unwrap(), CURSOR_REPLY);
    }

    #[test]
    fn leaves_output_without_a_query_alone() {
        let (tx, rx) = mpsc::channel();
        assert!(answer_startup_cursor_query(b"hello", &tx).is_none());
        assert!(rx.try_recv().is_err());
    }
}
