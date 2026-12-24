//! N-API binding for process-tree cleanup (`coc_native_core::process_tree`).
//!
//! `captureProcessTree` snapshots a provider CLI and its descendants while it
//! is alive; `terminateProcessTree` later ends what is left of that set.
//! `processBirths` reads when processes started, to tell a PID that another
//! program got meanwhile. All list or read processes and may sleep, so they run
//! on a blocking worker.

use std::collections::HashMap;
use std::time::Duration;

use coc_native_core::process_tree::{self, ProcessRow, Snapshot, SystemHost, DEFAULT_GRACE};
use coc_native_core::processes::background_commands::CommandHost;
use napi::{Error, Result};
use napi_derive::napi;

/// One process as listed.
#[napi(object)]
pub struct ProcessTreeRow {
    pub pid: u32,
    pub ppid: u32,
    /// Process group id (POSIX only).
    pub pgid: Option<u32>,
    /// Executable name, used to detect a recycled PID.
    pub name: String,
}

/// A frozen set of processes that belonged to one root when captured.
#[napi(object)]
pub struct ProcessTreeSnapshot {
    pub root_pid: u32,
    pub members: Vec<ProcessTreeRow>,
}

/// What `terminateProcessTree` did.
#[napi(object)]
pub struct ProcessTreeTermination {
    /// PIDs that were signalled.
    pub signalled: Vec<u32>,
    /// PIDs still alive after the forced kill.
    pub survivors: Vec<u32>,
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    napi::tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| Error::from_reason(format!("Process tree worker failed: {error}")))
}

/// Snapshot `rootPid` and its descendants. Empty when the root is gone, is
/// this process or one of its ancestors, or the listing fails.
#[napi]
pub async fn capture_process_tree(root_pid: u32) -> Result<ProcessTreeSnapshot> {
    let snapshot = blocking(move || process_tree::capture(root_pid, &SystemHost)).await?;
    Ok(ProcessTreeSnapshot {
        root_pid: snapshot.root_pid,
        members: snapshot
            .members
            .into_iter()
            .map(|row| ProcessTreeRow {
                pid: row.pid,
                ppid: row.ppid,
                pgid: row.pgid,
                name: row.name,
            })
            .collect(),
    })
}

/// End what is left of a snapshot: SIGTERM, wait `graceMs` (default 1500),
/// then SIGKILL the rest (Windows: `taskkill /T /F`). Never signals this
/// process, its ancestors or its process group, nor a PID whose name changed.
#[napi]
pub async fn terminate_process_tree(
    snapshot: ProcessTreeSnapshot,
    grace_ms: Option<u32>,
) -> Result<ProcessTreeTermination> {
    let snapshot = Snapshot {
        root_pid: snapshot.root_pid,
        members: snapshot
            .members
            .into_iter()
            .map(|row| ProcessRow { pid: row.pid, ppid: row.ppid, pgid: row.pgid, name: row.name })
            .collect(),
    };
    let grace = grace_ms.map_or(DEFAULT_GRACE, |ms| Duration::from_millis(u64::from(ms)));
    let result = blocking(move || process_tree::terminate(&snapshot, grace, &SystemHost)).await?;
    Ok(ProcessTreeTermination { signalled: result.signalled, survivors: result.survivors })
}

/// When each of these processes started, as text to compare, keyed by PID.
/// Ended processes are left out. Windows asks the process itself
/// (`GetProcessTimes`), which answers at once; elsewhere `ps -o lstart`. The
/// same reading coc-server uses for the commands a chat left running.
#[napi]
pub async fn process_births(pids: Vec<u32>) -> Result<HashMap<String, String>> {
    let births = blocking(move || SystemHost.births(&pids)).await?.map_err(|error| {
        Error::from_reason(format!("Could not read when the processes started: {error}"))
    })?;
    Ok(births.into_iter().map(|(pid, birth)| (pid.to_string(), birth)).collect())
}
