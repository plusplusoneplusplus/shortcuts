//! N-API binding for PTY processes (the web terminal's shells).
//!
//! The constructor spawns; output and the exit come back through one
//! threadsafe function, in order, with the exit last. That function is
//! referenced, like `node-pty`'s socket, so a running shell keeps the event
//! loop alive; the core drops it with the exit event, which unreferences it.
//! `write` only queues input, so a child that stops reading never blocks Node.

use std::collections::HashMap;
use std::path::PathBuf;

use coc_native_core::pty::{PtyEvent, PtyProcess, PtySpawnOptions};
use napi::bindgen_prelude::Function;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// Bounded so a flood of output applies backpressure to the reader thread
/// instead of growing without limit while Node is busy.
const EVENT_QUEUE: usize = 1024;

#[napi(object)]
pub struct NativePtySpawnOptions {
    pub file: String,
    pub args: Vec<String>,
    /// Working directory; the current directory when absent.
    pub cwd: Option<String>,
    /// The child's whole environment; this process's when absent.
    pub env: Option<HashMap<String, String>>,
    pub cols: u32,
    pub rows: u32,
}

/// One PTY event. `kind` is `"data"` (with `data`) or `"exit"` (with
/// `exitCode`, and `signal` on Unix, `0` for a normal exit).
#[napi(object)]
pub struct NativePtyEvent {
    pub kind: String,
    pub data: Option<String>,
    pub exit_code: Option<i64>,
    pub signal: Option<i32>,
}

impl From<PtyEvent> for NativePtyEvent {
    fn from(event: PtyEvent) -> Self {
        match event {
            PtyEvent::Data(data) => {
                Self { kind: "data".into(), data: Some(data), exit_code: None, signal: None }
            }
            PtyEvent::Exit(exit) => Self {
                kind: "exit".into(),
                data: None,
                exit_code: Some(exit.exit_code),
                signal: exit.signal,
            },
        }
    }
}

#[napi]
pub struct NativePty {
    process: PtyProcess,
}

#[napi]
impl NativePty {
    /// Spawn `options.file` on a new PTY. Throws when the PTY cannot be
    /// opened or the program cannot be started.
    #[napi(constructor)]
    pub fn new(
        options: NativePtySpawnOptions,
        on_event: Function<'_, NativePtyEvent, ()>,
    ) -> Result<Self> {
        let deliver = on_event
            .build_threadsafe_function::<NativePtyEvent>()
            .callee_handled::<false>()
            .max_queue_size::<EVENT_QUEUE>()
            .build()?;
        let options = PtySpawnOptions {
            file: options.file,
            args: options.args,
            cwd: options.cwd.map(PathBuf::from),
            env: options.env.map(|env| env.into_iter().collect()),
            cols: dimension(options.cols)?,
            rows: dimension(options.rows)?,
        };
        let process = PtyProcess::spawn(options, move |event| {
            // Blocking: a full queue waits for Node to catch up rather than
            // dropping output. `Closing` during teardown is ignored.
            deliver.call(event.into(), ThreadsafeFunctionCallMode::Blocking);
        })
        .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))?;
        Ok(Self { process })
    }

    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.process.pid()
    }

    /// Queue UTF-8 input for the child; dropped once it has exited.
    #[napi]
    pub fn write(&self, data: String) -> Result<()> {
        self.process.write(data.as_bytes()).map_err(pty_error)
    }

    #[napi]
    pub fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        self.process.resize(dimension(cols)?, dimension(rows)?).map_err(pty_error)
    }

    /// Signal the child (`SIGHUP` by default) on Unix; terminate it on
    /// Windows, where `signal` is ignored. A no-op after the exit.
    #[napi]
    pub fn kill(&self, signal: Option<i32>) -> Result<()> {
        self.process.kill(signal).map_err(pty_error)
    }
}

fn dimension(value: u32) -> Result<u16> {
    match u16::try_from(value) {
        Ok(value) if value > 0 => Ok(value),
        _ => Err(Error::new(
            Status::InvalidArg,
            format!("PTY dimensions must be between 1 and 65535, got {value}"),
        )),
    }
}

fn pty_error(error: coc_native_core::pty::PtyError) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}
