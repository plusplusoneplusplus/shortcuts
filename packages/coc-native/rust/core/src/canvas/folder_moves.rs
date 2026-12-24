//! Moves of artifacts folders that run in the background: start one, see how
//! far it is, cancel it. How a move works is in [`super::location`].

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex, MutexGuard, PoisonError};

use serde::Serialize;

use super::fsx::{exists, join, Failure};
use super::location::{self, Step, MOVE_CANCELLED};

/// A move this process runs, or how the last one ended if it needs saying.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Move {
    /// Where to; empty for the data directory.
    pub folder: String,
    pub copied_files: usize,
    pub total_files: usize,
    pub running: bool,
    /// Why it failed, or what it left behind.
    pub error: String,
}

/// The settings page's view of a project's artifacts folder.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSettings {
    /// The chosen folder; empty for the default.
    pub folder: String,
    pub default_folder: String,
    /// Why the chosen folder can't be used now; empty when it can.
    pub missing: String,
    pub artifacts: usize,
    pub bytes: u64,
    #[serde(rename = "move", skip_serializing_if = "Option::is_none")]
    pub current_move: Option<Move>,
}

struct Job {
    state: Move,
    cancelled: Arc<AtomicBool>,
}

/// By data directory and project.
static JOBS: LazyLock<Mutex<HashMap<(String, String), Job>>> = LazyLock::new(Mutex::default);

fn jobs() -> MutexGuard<'static, HashMap<(String, String), Job>> {
    JOBS.lock().unwrap_or_else(PoisonError::into_inner)
}

fn key(data_dir: &str, project: &str) -> (String, String) {
    (data_dir.to_owned(), project.to_owned())
}

/// Makes the project's sandboxes of this computer follow it. Those made since
/// this setting exists do already.
fn follow(data_dir: &str, project: &str, sandboxes: &[String]) -> Result<(), Failure> {
    // A sandbox whose chats were deleted has no folder, and gets none here.
    let kept = |ws: &&String| exists(&join(&[data_dir, "repos", ws]));
    sandboxes.iter().filter(kept).try_for_each(|ws| location::follow_project(data_dir, ws, project))
}

/// What the settings show. `sandboxes` are the workspaces of the project's
/// sandboxes on this computer.
pub fn settings(
    data_dir: &str,
    project: &str,
    sandboxes: &[String],
) -> Result<FolderSettings, Failure> {
    follow(data_dir, project, sandboxes)?;
    // Old files that still can't be deleted harm nothing; the next look retries.
    let _ = location::recover(data_dir, project);
    let status = location::status(data_dir, project)?;
    Ok(FolderSettings {
        folder: status.folder.unwrap_or_default(),
        default_folder: join(&[data_dir, "repos"]),
        missing: status.missing.unwrap_or_default(),
        artifacts: status.artifacts,
        bytes: status.bytes,
        current_move: jobs().get(&key(data_dir, project)).map(|job| job.state.clone()),
    })
}

/// Starts moving a project's artifacts to `folder` (empty: the default). A
/// move that can't be done fails here, before anything is copied. See
/// [`location::move_to`] for `leave_missing`.
pub fn start(
    data_dir: &str,
    project: &str,
    sandboxes: &[String],
    folder: &str,
    leave_missing: bool,
) -> Result<(), Failure> {
    follow(data_dir, project, sandboxes)?;
    let (data_dir, project, folder) = (data_dir.to_owned(), project.to_owned(), folder.to_owned());
    let (started, begun) = mpsc::channel::<Result<(), Failure>>();
    let run = move || {
        let cancelled = Arc::new(AtomicBool::new(false));
        let id = key(&data_dir, &project);
        let step = |step: Step| {
            let (copied_files, total_files) = match step {
                Step::Copied(done, total) => (done, total),
                Step::Switching | Step::Switched => return Ok(()),
            };
            if cancelled.load(Ordering::SeqCst) {
                return Err(Failure {
                    code: Some(MOVE_CANCELLED.into()),
                    ..Failure::error("The move was cancelled")
                });
            }
            let state = Move {
                folder: folder.clone(),
                copied_files,
                total_files,
                running: true,
                ..Default::default()
            };
            jobs().insert(id.clone(), Job { state, cancelled: cancelled.clone() });
            let _ = started.send(Ok(()));
            Ok(())
        };
        let to = (!folder.is_empty()).then_some(&*folder);
        let done = location::move_to(&data_dir, &project, to, leave_missing, &step);
        let error = match &done {
            Ok(moved) => moved.not_deleted.as_ref().map(|why| {
                format!("The artifacts moved, but the old files couldn't be deleted yet: {why}")
            }),
            Err(error) if error.code.as_deref() == Some(MOVE_CANCELLED) => None,
            Err(error) if error.code.as_deref() == Some("ENOSPC") => {
                Some(format!("There isn't enough space for the artifacts in {folder}"))
            }
            Err(error) => Some(error.message.clone()),
        };
        // An error before the first copy is the answer of `start`.
        let copying = jobs().get(&id).is_some_and(|job| Arc::ptr_eq(&job.cancelled, &cancelled));
        match error.filter(|_| copying || done.is_ok()) {
            Some(error) => {
                let state = Move { folder: folder.clone(), error, ..Default::default() };
                jobs().insert(id, Job { state, cancelled });
            }
            None if copying || done.is_ok() => {
                jobs().remove(&id);
            }
            None => {}
        }
        let _ = started.send(done.map(|_| ()));
    };
    std::thread::Builder::new()
        .name("artifacts-move".into())
        .spawn(run)
        .map_err(|e| Failure::error(format!("Can't start the move: {e}")))?;
    begun.recv().unwrap_or_else(|_| Err(Failure::error("The move stopped unexpectedly")))
}

/// Stops the running move; the artifacts stay where they were. Too late once
/// the new folder is in use.
pub fn cancel(data_dir: &str, project: &str) {
    if let Some(job) = jobs().get(&key(data_dir, project)) {
        job.cancelled.store(true, Ordering::SeqCst);
    }
}
