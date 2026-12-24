//! N-API bindings for the notes folder's git repository
//! (`coc_native_core::notes_git`).
//!
//! Each call resolves `execGitAsync`'s route and `safe.directory` entry for
//! the notes folder and its parent (where `clone` runs), then runs on a
//! blocking worker. A refusal with a status rejects as `[notes-git:<code>]
//! <message>`; any other failure rejects with its own message.

use coc_native_core::notes_git::{self, NotesGit, NotesGitError};
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;

fn failure(message: impl ToString) -> Error {
    Error::new(Status::GenericFailure, message.to_string())
}

fn refusal(error: NotesGitError) -> Error {
    match error.status {
        Some(code) => failure(format!("[notes-git:{code}] {}", error.message)),
        None => failure(error.message),
    }
}

/// Run `job` against the notes repository at `notes_dir`.
async fn with_notes_git<T: Send + 'static>(
    notes_dir: String,
    job: impl FnOnce(&mut NotesGit) -> std::result::Result<T, NotesGitError> + Send + 'static,
) -> Result<T> {
    notes_git::with_notes_git(notes_dir, job).await.map_err(failure)?.map_err(refusal)
}

/// `NotesGitStatus`.
#[napi(object)]
pub struct NotesGitStatusResult {
    pub initialized: bool,
    pub branch: String,
    pub clean: bool,
    pub staged: Vec<String>,
    pub unstaged: Vec<String>,
    pub untracked: Vec<String>,
    pub total_changes: u32,
    pub has_upstream: bool,
    pub ahead: Option<f64>,
    pub behind: Option<f64>,
}

/// `NotesGitLogEntry`.
#[napi(object)]
pub struct NotesGitLogItem {
    pub hash: String,
    pub short_hash: String,
    pub message: String,
    pub date: String,
    pub files_changed: f64,
}

/// `NoteFileVersion`.
#[napi(object)]
pub struct NotesGitFileVersion {
    pub hash: String,
    pub short_hash: String,
    pub message: String,
    pub date: String,
    pub is_named_checkpoint: bool,
}

/// `NotesGitDiffFile`.
#[napi(object)]
pub struct NotesGitDiffEntry {
    pub path: String,
    pub status: String,
    pub diff: String,
}

/// `NotesGitSyncResult`.
#[napi(object)]
pub struct NotesGitSyncOutcome {
    pub branch: String,
    pub committed: bool,
    pub pulled: bool,
    pub pushed: bool,
}

/// What a commit did; `hash` and `message` only when it committed.
#[napi(object)]
pub struct NotesGitCommitOutcome {
    pub committed: bool,
    pub hash: Option<String>,
    pub message: Option<String>,
}

/// Working-tree status; a missing folder or repo is `initialized: false`.
#[napi]
pub async fn notes_git_status(notes_dir: String) -> Result<NotesGitStatusResult> {
    with_notes_git(notes_dir, |g| {
        let s = g.status()?;
        Ok(NotesGitStatusResult {
            initialized: s.initialized,
            branch: s.branch,
            clean: s.clean,
            staged: s.staged,
            unstaged: s.unstaged,
            untracked: s.untracked,
            total_changes: s.total_changes as u32,
            has_upstream: s.has_upstream,
            ahead: s.ahead,
            behind: s.behind,
        })
    })
    .await
}

/// One page of history (`limit` 1–100, 0 or NaN: 20); failures are `[]`.
#[napi]
pub async fn notes_git_log(
    notes_dir: String,
    limit: f64,
    offset: f64,
) -> Result<Vec<NotesGitLogItem>> {
    with_notes_git(notes_dir, move |g| {
        Ok(g.log(limit, offset)
            .into_iter()
            .map(|e| NotesGitLogItem {
                hash: e.hash,
                short_hash: e.short_hash,
                message: e.message,
                date: e.date,
                files_changed: e.files_changed,
            })
            .collect())
    })
    .await
}

/// Commits that touched one file (`limit` 1–200).
#[napi]
pub async fn notes_git_file_log(
    notes_dir: String,
    rel_path: String,
    limit: f64,
) -> Result<Vec<NotesGitFileVersion>> {
    with_notes_git(notes_dir, move |g| {
        Ok(g.file_log(&rel_path, limit)?
            .into_iter()
            .map(|e| NotesGitFileVersion {
                hash: e.hash,
                short_hash: e.short_hash,
                message: e.message,
                date: e.date,
                is_named_checkpoint: e.is_named_checkpoint,
            })
            .collect())
    })
    .await
}

/// The working tree's changes, or one commit's.
#[napi]
pub async fn notes_git_diff(
    notes_dir: String,
    hash: Option<String>,
) -> Result<Vec<NotesGitDiffEntry>> {
    with_notes_git(notes_dir, move |g| {
        Ok(g.diff(hash.as_deref())?
            .into_iter()
            .map(|f| NotesGitDiffEntry { path: f.path, status: f.status, diff: f.diff })
            .collect())
    })
    .await
}

/// A file's text at a revision.
#[napi]
pub async fn notes_git_read_revision(
    notes_dir: String,
    hash: String,
    rel_path: String,
) -> Result<String> {
    with_notes_git(notes_dir, move |g| g.read_revision(&hash, &rel_path)).await
}

/// Create the folder and initialize the repo (idempotent).
#[napi]
pub async fn notes_git_init(notes_dir: String) -> Result<()> {
    with_notes_git(notes_dir, |g| g.init()).await
}

/// Remove the repo's `.git`; the notes stay.
#[napi]
pub async fn notes_git_deinit(notes_dir: String) -> Result<()> {
    with_notes_git(notes_dir, |g| g.deinit()).await
}

/// Commit, rebase onto `origin/<branch>` and push.
#[napi]
pub async fn notes_git_sync(
    notes_dir: String,
    remote_url: String,
    branch: Option<String>,
) -> Result<NotesGitSyncOutcome> {
    with_notes_git(notes_dir, move |g| {
        let r = g.sync(&remote_url, branch.as_deref())?;
        Ok(NotesGitSyncOutcome {
            branch: r.branch,
            committed: r.committed,
            pulled: r.pulled,
            pushed: r.pushed,
        })
    })
    .await
}

/// Wipe the notes folder and clone the origin into it; answers the branch.
#[napi]
pub async fn notes_git_reset_from_origin(
    notes_dir: String,
    remote_url: String,
    branch: Option<String>,
) -> Result<String> {
    with_notes_git(notes_dir, move |g| g.reset_from_origin(&remote_url, branch.as_deref())).await
}

/// Commit everything, or only `paths` as a named checkpoint.
#[napi]
pub async fn notes_git_commit(
    notes_dir: String,
    message: Option<String>,
    paths: Option<Vec<String>>,
) -> Result<NotesGitCommitOutcome> {
    with_notes_git(notes_dir, move |g| {
        let r = g.commit(message.as_deref(), paths.as_deref())?;
        Ok(NotesGitCommitOutcome { committed: r.committed, hash: r.hash, message: r.message })
    })
    .await
}

/// Overwrite a file with its text at a revision; answers its `mtimeMs`.
#[napi]
pub async fn notes_git_restore_file(
    notes_dir: String,
    rel_path: String,
    hash: String,
) -> Result<f64> {
    with_notes_git(notes_dir, move |g| g.restore_file(&rel_path, &hash)).await
}
