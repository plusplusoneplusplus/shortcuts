//! `coc.v1.GitService` on the history of a repo's notes (`notes = true`) and My
//! Work's copy on a Git remote (`notes_mirror`), while this front owns both
//! ([`NotesSync`]); without that they are Node's. The Node implementation is in
//! coc's `server/rpc/git-service.ts`, over the same `coc_native_core::notes_git`.

use coc_api::v1::diff_request::Source;
use coc_api::v1::run_request::Op;
use coc_api::v1::{
    ChangeStage, Commit, DiffRequest, DiffResponse, DiffSide, FileChange, FileDiff, FileStatus,
    GetStatusResponse, ListCommitsRequest, ListCommitsResponse, NotesAutoCommitStatus, NotesMirror,
    NotesMirrorFlaggedBinary, NotesMirrorReconcile, NotesMirrorResolution,
    NotesMirrorResolvedFile, RunResponse,
};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::notes_git::{NotesGit, NotesGitError, NotesGitResult};
use serde_json::Value;

use super::git_run::op_name;
use super::git_service::{continue_page, invalid, page_limit, required, time};
use super::work_item_service::MY_WORK;
use super::{failed, page_offset, Answer, Code, ConnectError};
use crate::notes_sync::{commit_settings, on_notes, NotesSync};
use crate::rpc::{self, repo_root, Upstream};

/// The notes of the repos, for the Git service.
#[derive(Clone)]
pub struct Notes {
    pub sync: NotesSync,
    pub node: Upstream,
}

fn refusal(error: NotesGitError) -> Answer {
    let code = match error.status {
        Some(400) => Code::InvalidArgument,
        Some(403) => Code::PermissionDenied,
        Some(404) => Code::NotFound,
        Some(409) => Code::FailedPrecondition,
        _ => return failed("the notes' history", error.message),
    };
    ConnectError::new(code, error.message).into()
}

impl Notes {
    /// The data directory, once the repo is known to exist.
    async fn data_dir(&self, repo: &str) -> Result<String, Answer> {
        required(repo, "repo_id")?;
        repo_root(self.node.addr, repo).await?;
        let place = rpc::query(&self.node, "data-dir", &serde_json::json!({})).await;
        let place = place.map_err(|error| failed("finding the notes", error))?;
        let dir = place["dataDir"].as_str().map(str::to_owned);
        dir.ok_or_else(|| failed("finding the notes", "no data directory"))
    }

    async fn read<T: Send + 'static>(
        &self,
        repo: &str,
        job: impl FnOnce(&mut NotesGit) -> NotesGitResult<T> + Send + 'static,
    ) -> Result<T, Answer> {
        on_notes(&self.data_dir(repo).await?, repo, job).await.map_err(refusal)
    }

    pub async fn status(&self, repo: &str) -> Result<GetStatusResponse, Answer> {
        let data_dir = self.data_dir(repo).await?;
        let status = on_notes(&data_dir, repo, |git| git.status()).await.map_err(refusal)?;
        let (enabled, interval_ms) = commit_settings(&data_dir, repo);
        let last = self.sync.last_commit(repo);
        let rows = |paths: Vec<String>, stage: ChangeStage, status: FileStatus| {
            paths.into_iter().map(move |path| FileChange {
                path,
                stage: stage.into(),
                status: status.into(),
                ..Default::default()
            })
        };
        let changes = rows(status.staged, ChangeStage::Staged, FileStatus::Modified)
            .chain(rows(status.unstaged, ChangeStage::Unstaged, FileStatus::Modified))
            .chain(rows(status.untracked, ChangeStage::Untracked, FileStatus::Untracked));
        let followed = status.has_upstream && !status.branch.is_empty();
        Ok(GetStatusResponse {
            upstream: if followed { format!("origin/{}", status.branch) } else { String::new() },
            branch: status.branch,
            ahead: status.ahead.unwrap_or_default() as i32,
            behind: status.behind.unwrap_or_default() as i32,
            changes: changes.collect(),
            uninitialized: !status.initialized,
            auto_commit: Some(NotesAutoCommitStatus {
                enabled,
                interval_ms: interval_ms as i64,
                last_committed_at: last.committed_at.as_deref().and_then(time),
                error: last.error.unwrap_or_default(),
                git_initialized: status.initialized,
            }),
            ..Default::default()
        })
    }

    pub async fn diff(&self, req: DiffRequest) -> Result<DiffResponse, Answer> {
        let sha = match req.source {
            Some(Source::CommitSha(sha)) => Some(sha),
            _ => None,
        };
        if req.sides {
            let sha = sha.ok_or_else(|| invalid("notes sides need commit_sha"))?;
            let path = required(&req.path, "path")?.to_owned();
            let at = sha.clone();
            let content =
                self.read(&req.repo_id, move |git| git.read_revision(&at, &path)).await?;
            return Ok(DiffResponse {
                head: Some(DiffSide { content, r#ref: sha, exists: true }),
                ..Default::default()
            });
        }
        let files = self.read(&req.repo_id, move |git| git.diff(sha.as_deref())).await?;
        if !req.path.is_empty() {
            let file = files.into_iter().find(|file| file.path == req.path);
            let diff = file.map(|file| file.diff).unwrap_or_default();
            return Ok(DiffResponse { diff, ..Default::default() });
        }
        let files = files.into_iter().map(|file| {
            let status = match file.status.as_str() {
                "A" => FileStatus::Added,
                "D" => FileStatus::Deleted,
                "R" => FileStatus::Renamed,
                "C" => FileStatus::Copied,
                "U" => FileStatus::Conflicted,
                "?" => FileStatus::Untracked,
                _ => FileStatus::Modified,
            };
            FileDiff { path: file.path, status: status.into(), diff: file.diff }
        });
        Ok(DiffResponse { files: files.collect(), ..Default::default() })
    }

    pub async fn commits(&self, req: ListCommitsRequest) -> Result<ListCommitsResponse, Answer> {
        let limit = page_limit(req.page_size, 50, 200);
        if !req.path.is_empty() {
            let path = req.path;
            let versions =
                self.read(&req.repo_id, move |git| git.file_log(&path, f64::from(limit))).await?;
            let commits = versions.into_iter().map(|version| Commit {
                sha: version.hash,
                short_sha: version.short_hash,
                subject: version.message,
                committed_at: time(&version.date),
                checkpoint: version.is_named_checkpoint,
                ..Default::default()
            });
            return Ok(ListCommitsResponse { commits: commits.collect(), ..Default::default() });
        }
        let limit = limit.min(100);
        let offset = page_offset(&req.page_token)?;
        let log = move |git: &mut NotesGit| Ok(git.log(f64::from(limit + 1), offset as f64));
        let entries = self.read(&req.repo_id, log).await?;
        let more = entries.len() > limit as usize;
        let commits = entries.into_iter().take(limit as usize).map(|entry| Commit {
            sha: entry.hash,
            short_sha: entry.short_hash,
            subject: entry.message,
            committed_at: time(&entry.date),
            files_changed: entry.files_changed as i32,
            ..Default::default()
        });
        let commits: Vec<Commit> = commits.collect();
        let next_page_token = continue_page(offset, commits.len() as u64, more);
        Ok(ListCommitsResponse { commits, next_page_token, ..Default::default() })
    }

    pub async fn run(&self, repo: &str, op: Option<Op>) -> Result<RunResponse, Answer> {
        let done = RunResponse { success: true, ..Default::default() };
        match op {
            Some(Op::Init(_)) => {
                self.read(repo, |git| git.init()).await?;
                Ok(done)
            }
            Some(Op::Commit(op)) => {
                let message = Some(op.message).filter(|message| !js_trim(message).is_empty());
                let paths = op.paths;
                let commit = move |git: &mut NotesGit| git.commit(message.as_deref(), Some(&paths));
                let commit = self.read(repo, commit).await?;
                Ok(RunResponse {
                    committed: commit.committed,
                    sha: commit.hash.unwrap_or_default(),
                    message: commit.message.unwrap_or_default(),
                    ..done
                })
            }
            Some(Op::RestoreFile(op)) => {
                let restore = move |git: &mut NotesGit| git.restore_file(&op.path, &op.sha);
                Ok(RunResponse { mtime_ms: self.read(repo, restore).await?, ..done })
            }
            Some(Op::Deinit(_)) => {
                self.data_dir(repo).await?;
                self.sync.deinit(repo).await.map_err(refusal)?;
                Ok(done)
            }
            Some(Op::Sync(_)) => {
                self.data_dir(repo).await?;
                let synced = self.sync.sync(repo).await.map_err(refusal)?;
                Ok(RunResponse {
                    branch: synced.branch,
                    committed: synced.committed,
                    pulled: synced.pulled,
                    pushed: synced.pushed,
                    ..done
                })
            }
            Some(Op::ResetFromOrigin(_)) => {
                self.data_dir(repo).await?;
                let branch = self.sync.reset(repo).await.map_err(refusal)?;
                Ok(RunResponse { branch, ..done })
            }
            op => {
                let name = op.as_ref().map_or_else(|| "op".to_owned(), op_name);
                Err(invalid(&format!("{name} is not supported on notes")))
            }
        }
    }

    pub fn mirror(&self, repo: &str) -> Result<NotesMirror, Answer> {
        required(repo, "repo_id")?;
        if repo != MY_WORK {
            let message = "Sync not available for this workspace";
            return Err(ConnectError::new(Code::NotFound, message).into());
        }
        Ok(mirror_of(&self.sync.mirror()))
    }

    pub async fn sync_mirror(&self, repo: &str) -> Result<RunResponse, Answer> {
        self.mirror(repo)?;
        let synced = self.sync.sync_mirror().await;
        let refused = |error: String| ConnectError::new(Code::FailedPrecondition, error);
        let notes_mirror = Some(mirror_of(&synced.map_err(refused)?));
        Ok(RunResponse { success: true, notes_mirror, ..Default::default() })
    }
}

fn mirror_of(status: &Value) -> NotesMirror {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let at = |value: &Value| value.as_str().and_then(time);
    let on = |key: &str| status[key] == true;
    let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let merged = Some(&status["reconcileReport"]).filter(|report| report.is_object());
    let resolved = Some(&status["lastResolution"]).filter(|report| report.is_object());
    let number = |value: &Value| value.as_f64().unwrap_or_default() as i32;
    NotesMirror {
        enabled: on("enabled"),
        in_progress: on("inProgress"),
        last_sync_time: at(&status["lastSyncTime"]),
        last_error: text(&status["lastError"]),
        reconcile_in_progress: on("reconcileInProgress"),
        push_pending: on("pushPending"),
        last_push_error: text(&status["lastPushError"]),
        reconcile_report: merged.map(|report| NotesMirrorReconcile {
            counts: (report["counts"].as_object().into_iter().flatten())
                .map(|(outcome, count)| (outcome.clone(), number(count)))
                .collect(),
            total: number(&report["total"]),
            combined: list(&report["combined"]).iter().map(text).collect(),
            flagged: (list(&report["flagged"]).iter())
                .map(|file| NotesMirrorFlaggedBinary {
                    path: text(&file["path"]),
                    local_variant_path: text(&file["localVariantPath"]),
                })
                .collect(),
            backup_tag: text(&report["backupTag"]),
            merged_commit: text(&report["mergedCommit"]),
            reconciled_at: at(&report["reconciledAt"]),
        }),
        last_resolution: resolved.map(|report| NotesMirrorResolution {
            resolved_at: at(&report["resolvedAt"]),
            files: (list(&report["files"]).iter())
                .map(|file| NotesMirrorResolvedFile {
                    path: text(&file["path"]),
                    strategy: text(&file["strategy"]),
                })
                .collect(),
            commit: text(&report["commit"]),
        }),
    }
}
