//! The managed `devtunnel host <id>` child.
//!
//! One reader thread per output stream and one waiter. Output arrives as
//! [`HostEvent::Output`] chunks of streaming-decoded UTF-8 (a character is
//! never split across chunks), stdout and stderr merged. [`HostEvent::Exit`]
//! comes last and once, after the readers finish or [`DRAIN_GRACE`] passes;
//! the callback is dropped with it. [`HostProcess::kill`] kills the whole tree
//! and is a no-op once the child has exited.
//!
//! The lifecycle around it (URL wait, reconnect backoff, periodic re-host,
//! liveness) is the caller's.

use std::io::{self, Read};
use std::path::Path;
use std::process::Child;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::process::{self, exit_signal, signal_name};
use crate::pty::Utf8StreamDecoder;

/// How long output is drained after the child exits.
pub const DRAIN_GRACE: Duration = Duration::from_secs(1);
const POLL: Duration = Duration::from_millis(25);

/// One event from a host child.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostEvent {
    Output(String),
    /// Node's `exit` arguments: the code, or the signal that ended it.
    Exit {
        code: Option<i32>,
        signal: Option<String>,
    },
}

type Callback = Box<dyn Fn(HostEvent) + Send + Sync>;

struct Shared {
    callback: Mutex<Option<Callback>>,
}

impl Shared {
    fn emit(&self, event: HostEvent) {
        if let Some(callback) = self.callback.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            callback(event);
        }
    }
}

/// A running `devtunnel host` (or any long-lived CLI) child.
pub struct HostProcess {
    pid: u32,
    child: Arc<Mutex<Option<Child>>>,
}

impl HostProcess {
    /// Spawn `cli args…` and report its output and exit to `on_event`.
    pub fn spawn(
        cli: &Path,
        args: &[String],
        on_event: impl Fn(HostEvent) + Send + Sync + 'static,
    ) -> io::Result<Self> {
        let mut child = process::command(cli, args).spawn()?;
        let pid = child.id();
        let shared = Arc::new(Shared { callback: Mutex::new(Some(Box::new(on_event))) });
        let (done_sender, done_receiver) = std::sync::mpsc::channel::<()>();
        let mut readers = 0;
        for stream in [
            child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
            child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
        ]
        .into_iter()
        .flatten()
        {
            readers += 1;
            let shared = Arc::clone(&shared);
            let done = done_sender.clone();
            thread::Builder::new().name("devtunnel-host-reader".into()).spawn(move || {
                read_stream(stream, &shared);
                let _ = done.send(());
            })?;
        }
        drop(done_sender);
        let child = Arc::new(Mutex::new(Some(child)));
        let waited = Arc::clone(&child);
        thread::Builder::new().name("devtunnel-host-waiter".into()).spawn(move || {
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
                thread::sleep(POLL);
            };
            let deadline = Instant::now() + DRAIN_GRACE;
            for _ in 0..readers {
                let left = deadline.saturating_duration_since(Instant::now());
                if done_receiver.recv_timeout(left).is_err() {
                    break;
                }
            }
            let (code, signal) = match status {
                Some(status) => (status.code(), exit_signal(&status).map(signal_name)),
                None => (None, None),
            };
            shared.emit(HostEvent::Exit { code, signal });
            // Nothing follows the exit; release the callback (and whatever
            // keeps the caller alive through it).
            shared.callback.lock().unwrap_or_else(|e| e.into_inner()).take();
        })?;
        Ok(Self { pid, child })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Kill the child's whole tree (`SIGKILL` to its process group on Unix,
    /// `taskkill /T /F` on Windows, off the caller's thread). Best-effort; a
    /// no-op after the exit.
    pub fn kill(&self) {
        let child = Arc::clone(&self.child);
        let kill = move || {
            if let Some(child) = child.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                process::kill_tree(child, process::SIGKILL);
            }
        };
        if cfg!(windows) {
            // `taskkill` takes a while to start; never block the event loop on it.
            let _ = thread::Builder::new().name("devtunnel-host-kill".into()).spawn(kill);
        } else {
            kill();
        }
    }
}

fn read_stream(mut stream: Box<dyn Read + Send>, shared: &Shared) {
    let mut decoder = Utf8StreamDecoder::new();
    let mut chunk = [0u8; 8192];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                let text = decoder.decode(&chunk[..read]);
                if !text.is_empty() {
                    shared.emit(HostEvent::Output(text));
                }
            }
        }
    }
    let rest = decoder.finish();
    if !rest.is_empty() {
        shared.emit(HostEvent::Output(rest));
    }
}
