//! One sync of a notes folder with its Git remote, start to finish.
//!
//! Replaces `SyncTransactionRunner`, `SyncConflictResolver` and the guarded
//! part of `SyncEngine` in `packages/coc/src/server/sync/`. What matters here
//! is the order:
//!
//! - the baseline is checked before the first copy, because that copy may
//!   delete notes from the mirror;
//! - a merge with the remote's notes is pushed before the marker that ends
//!   the merge phase is written;
//! - a push that failed never writes a baseline.
//!
//! Git goes through a [`SyncGitRunner`]. Logging, status changes and the AI
//! call go through a [`SyncHost`], so the caller sees them as they happen.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use super::conflict::{conflict_resolution_prompt, finish_ai_resolution, resolve_conflict_simple};
use super::files::{copy_tree, ignore_names, Deletes};
use super::git::{RemoteChange, SyncGit, SyncGitRunner};
use super::lock::SyncLock;
use super::reconcile::{
    build_conflict_blob, is_notes_tree_non_empty, is_unrelated_histories_error,
    read_reconcile_marker, reconcile_commit_message, resolution_commit_message, scan_tree,
    should_reconcile, summarize_merge_plan, write_merge_plan, write_reconcile_marker,
    write_resolution_marker, MergeWrite, ReconcileMarker, ResolutionReport, ResolutionStrategy,
    ResolvedFile, RECONCILE_MARKER_VERSION,
};
use super::union_merge::{plan_union_merge, MergeOutcome};
use crate::dreams::iso_from_millis;
use crate::forge_skills::node_fs::{self, node_error};
use crate::transcripts::json::Json;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

impl LogLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            LogLevel::Info => "info",
            LogLevel::Warn => "warn",
            LogLevel::Error => "error",
        }
    }
}

/// What the AI resolver answered.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AiAnswer {
    pub success: bool,
    pub response: Option<String>,
    pub error: Option<String>,
}

/// The caller's side of a sync.
pub trait SyncHost {
    fn log(&mut self, level: LogLevel, message: String);
    /// Status fields that changed, by their `SyncStatus` names.
    fn status(&mut self, changes: Vec<(&'static str, Json)>);
    /// Send a prompt to the AI resolver: `None` when there is none, `Err`
    /// with the error's text (`String(err)`) when the call itself failed.
    fn ask_ai(&mut self, prompt: String) -> Option<Result<AiAnswer, String>>;
    fn now_ms(&mut self) -> i64;
}

/// Where a sync runs.
#[derive(Debug, Clone)]
pub struct SyncJob {
    /// The mirror: a clone of the remote, holding nothing that exists only
    /// there.
    pub sync_repo_dir: PathBuf,
    /// The notes folder.
    pub local_dir: PathBuf,
    /// Beside the mirror, never inside it, so it is not committed and a
    /// rebuilt mirror does not lose it.
    pub lock_path: PathBuf,
    pub git_remote: String,
    /// This device's name, for the commit message.
    pub hostname: String,
    /// Whether the previous sync's push failed.
    pub push_pending: bool,
}

/// Run one sync. Its outcome is in the status changes: a failure becomes
/// `lastError`, and a mirror another process holds is skipped.
pub fn run_sync<R: SyncGitRunner, H: SyncHost>(runner: &mut R, host: &mut H, job: &SyncJob) {
    let Some(lock) = SyncLock::acquire(&job.lock_path) else {
        host.log(LogLevel::Warn, "Could not acquire sync lock, skipping".to_owned());
        return;
    };
    host.status(vec![("inProgress", Json::Bool(true)), ("lastError", Json::Null)]);
    let mut sync = Sync { git: SyncGit::new(runner), host, job, ignore: ignore_names() };
    if let Err(message) = sync.tick() {
        host.log(LogLevel::Error, format!("Sync failed: {message}"));
        host.status(vec![("lastError", Json::Str(message))]);
    }
    host.status(vec![("inProgress", Json::Bool(false))]);
    drop(lock);
}

struct Sync<'a, R: SyncGitRunner, H: SyncHost> {
    git: SyncGit<'a, R>,
    host: &'a mut H,
    job: &'a SyncJob,
    ignore: Vec<String>,
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

impl<R: SyncGitRunner, H: SyncHost> Sync<'_, R, H> {
    fn info(&mut self, message: impl Into<String>) {
        self.host.log(LogLevel::Info, message.into());
    }

    fn warn(&mut self, message: impl Into<String>) {
        self.host.log(LogLevel::Warn, message.into());
    }

    fn now_iso(&mut self) -> String {
        iso_from_millis(self.host.now_ms())
    }

    /// Record a finished sync; returns its time.
    fn finished(&mut self) -> String {
        let at = self.now_iso();
        self.host.status(vec![("lastSyncTime", Json::Str(at.clone())), ("lastError", Json::Null)]);
        at
    }

    fn tick(&mut self) -> Result<(), String> {
        // Taken before any copy: a note written after this is missing from
        // the mirror without having been deleted.
        let started_ms = self.host.now_ms() as f64;

        self.ensure_repo()?;

        // Read once: two reads could disagree on whether deleting the
        // remote's notes is allowed.
        let has_baseline = read_reconcile_marker(&self.job.sync_repo_dir).is_some();
        if should_reconcile(
            has_baseline,
            is_notes_tree_non_empty(&self.job.local_dir, &self.ignore),
            self.git.has_remote_commits(),
        ) {
            return self.run_reconcile("first sync with a remote that already has notes");
        }

        self.copy_out(has_baseline)?;
        let has_local_changes = self.git.stage_all(&self.ignore)?;
        let has_remote_changes = self.git.has_remote_changes();
        if !has_local_changes && !has_remote_changes {
            // The mirror can still hold notes this device never had on disk:
            // cloned by an earlier sync, or a notes folder restored empty.
            self.copy_back(has_baseline, started_ms)?;
            self.finished();
            self.info("Sync idle — no local or remote changes");
            return Ok(());
        }

        if has_local_changes {
            let at = self.now_iso();
            self.git.commit(&format!("sync from {} at {at}", self.job.hostname))?;
            self.info("Committed local changes");
        }

        match self.git.pull() {
            Ok(false) => {}
            Ok(true) => {
                self.warn("Merge conflicts detected");
                if let Some(report) = self.resolve_conflicts()? {
                    self.host.status(vec![("lastResolution", report.to_json())]);
                }
            }
            // A mirror from before the merge phase existed has no marker to
            // detect it by; without this it would fail every sync forever.
            Err(message) if is_unrelated_histories_error(&message) => {
                return self.run_reconcile("remote history is unrelated to this mirror");
            }
            Err(message) => return Err(message),
        }

        let pushed = self.push();
        self.copy_back(has_baseline, started_ms)?;
        if pushed {
            // The mirror and the remote now share history, which is what the
            // baseline means. Without it the next sync would try to merge
            // these notes with the copies it just pushed.
            self.record_baseline()?;
        }
        let at = self.finished();
        self.info(format!("Sync completed successfully at {at}"));
        Ok(())
    }

    /// Verify the mirror, or rebuild it from the remote. A failed clone fails
    /// the sync: starting an empty repository instead would leave a history
    /// the remote can never merge.
    fn ensure_repo(&mut self) -> Result<(), String> {
        let remote = &self.job.git_remote;
        if self.git.is_usable() {
            if self.git.ensure_remote(remote)? == RemoteChange::Updated {
                self.info("Updated sync repo remote URL");
            }
            return Ok(());
        }
        let dir = &self.job.sync_repo_dir;
        // `git clone .` refuses a folder that is not empty.
        if dir.exists() {
            node_fs::remove_all(&text(dir))?;
            self.warn("Sync repo unusable — rebuilding it from the remote");
        }
        fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", Some(&text(dir)), None))?;
        self.git.clone_remote(remote)?;
        self.info("Cloned sync repo");
        Ok(())
    }

    /// Notes folder to mirror. Only a baseline makes a missing note a deleted
    /// one; without it an empty notes folder would delete the remote's notes.
    fn copy_out(&mut self, has_baseline: bool) -> Result<(), String> {
        let deletes = if has_baseline {
            Deletes::Mirror { preserve_newer_than_ms: None }
        } else {
            Deletes::None
        };
        self.copy(&self.job.local_dir, &self.job.sync_repo_dir, deletes)
    }

    /// Mirror to notes folder, so a deletion pulled from the remote reaches
    /// this device. Notes written since the sync started are kept.
    fn copy_back(&mut self, has_baseline: bool, started_ms: f64) -> Result<(), String> {
        let deletes = if has_baseline {
            Deletes::Mirror { preserve_newer_than_ms: Some(started_ms) }
        } else {
            Deletes::None
        };
        self.copy(&self.job.sync_repo_dir, &self.job.local_dir, deletes)
    }

    fn copy(&self, from: &Path, to: &Path, deletes: Deletes) -> Result<(), String> {
        if from.exists() {
            copy_tree(from, to, &self.ignore, deletes, &mut |_| {})?;
        }
        Ok(())
    }

    /// Push and report whether it landed. A failure is retried by the next
    /// sync, so it is `pushPending`, not `lastError`.
    fn push(&mut self) -> bool {
        match self.git.push() {
            Ok(()) => {
                self.info("Pushed to remote");
                self.host.status(vec![
                    ("pushPending", Json::Bool(false)),
                    ("lastPushError", Json::Null),
                ]);
                true
            }
            Err(message) => {
                if self.job.push_pending {
                    self.host.log(
                        LogLevel::Error,
                        format!("Push still failing (commit stuck, will keep retrying): {message}"),
                    );
                } else {
                    self.warn(format!("Push failed (will retry next cycle): {message}"));
                }
                self.host.status(vec![
                    ("pushPending", Json::Bool(true)),
                    ("lastPushError", Json::Str(message)),
                ]);
                false
            }
        }
    }

    fn record_baseline(&mut self) -> Result<(), String> {
        if read_reconcile_marker(&self.job.sync_repo_dir).is_some() {
            return Ok(());
        }
        let marker = ReconcileMarker {
            version: RECONCILE_MARKER_VERSION,
            merged_commit: self.git.head_sha()?,
            reconciled_at: self.now_iso(),
            report: None,
        };
        write_reconcile_marker(&self.job.sync_repo_dir, &marker)
    }

    // ── Conflicts ───────────────────────────────────────────────────────────

    /// Resolve every conflicted path a pull left, commit, and record how each
    /// was resolved. `None` when nothing was resolved or committed.
    fn resolve_conflicts(&mut self) -> Result<Option<ResolutionReport>, String> {
        let conflicted = self.git.conflicted_files()?;
        if conflicted.is_empty() {
            return Ok(None);
        }
        self.info(format!("Resolving {} conflicted file(s)", conflicted.len()));
        let mut files = Vec::new();
        for path in conflicted {
            let strategy = match self.resolve_path(&path) {
                Ok(strategy) => strategy,
                Err(message) => {
                    self.host.log(
                        LogLevel::Error,
                        format!("Failed to resolve conflict in {path}: Error: {message}"),
                    );
                    // Drops this device's edit, which is why it is recorded.
                    if self.git.checkout_theirs(&path).is_err() {
                        continue;
                    }
                    ResolutionStrategy::KeptRemoteFallback
                }
            };
            files.push(ResolvedFile { path, strategy });
        }

        if self.git.commit(&resolution_commit_message(&files)).is_err() {
            return Ok(None);
        }
        self.info("Committed conflict resolution");
        if files.is_empty() {
            return Ok(None);
        }
        let resolved_at = self.now_iso();
        let Ok(commit) = self.git.head_sha() else {
            return Ok(None);
        };
        let report = ResolutionReport { resolved_at, files, commit };
        Ok(write_resolution_marker(&self.job.sync_repo_dir, &report).is_ok().then_some(report))
    }

    fn resolve_path(&mut self, path: &str) -> Result<ResolutionStrategy, String> {
        let target = self.job.sync_repo_dir.join(path);
        let failed = |e| node_error(&e, "open", Some(&text(&target)), None);
        let bytes = fs::read(&target).map_err(failed)?;
        let (content, strategy) = self.resolve_text(path, &String::from_utf8_lossy(&bytes));
        fs::write(&target, content).map_err(failed)?;
        self.git.add(path)?;
        Ok(strategy)
    }

    /// Resolve one text: by AI when there is one, else by keeping both sides.
    fn resolve_text(&mut self, path: &str, content: &str) -> (String, ResolutionStrategy) {
        let answer = self.host.ask_ai(conflict_resolution_prompt(path, content));
        let checked = match answer {
            None => return (resolve_conflict_simple(content), ResolutionStrategy::Simple),
            Some(Err(error)) => Err(error),
            Some(Ok(answer)) => finish_ai_resolution(
                answer.success,
                answer.response.as_deref(),
                answer.error.as_deref(),
            )
            .map_err(|message| format!("Error: {message}")),
        };
        match checked {
            Ok(resolved) => {
                self.info(format!("AI resolved conflict in {path}"));
                (resolved, ResolutionStrategy::Ai)
            }
            Err(error) => {
                self.warn(format!(
                    "AI conflict resolution failed for {path}, falling back to simple merge: {error}"
                ));
                (resolve_conflict_simple(content), ResolutionStrategy::Simple)
            }
        }
    }

    // ── First merge with a remote that already has notes ────────────────────

    /// Merge, push and copy back; the sync is finished by it.
    fn run_reconcile(&mut self, reason: &str) -> Result<(), String> {
        self.info(format!("Initial reconcile — {reason}"));
        self.host.status(vec![("reconcileInProgress", Json::Bool(true))]);
        let merged = self.reconcile();
        // A failed merge leaves the last report alone: the marker still holds
        // it, and running the merge again is safe.
        if let Ok(report) = &merged {
            self.host.status(vec![("reconcileReport", report.clone())]);
        }
        self.host.status(vec![("reconcileInProgress", Json::Bool(false))]);
        merged?;
        let at = self.finished();
        self.info(format!("Initial reconcile completed at {at}"));
        Ok(())
    }

    /// Union-merge the notes folder with the remote's tree. Nothing on either
    /// side is deleted. The result is one commit on top of the remote's
    /// history, so every later sync has a common ancestor to merge from.
    /// Returns the report the status and the marker carry.
    fn reconcile(&mut self) -> Result<Json, String> {
        // From git objects, not the working tree: after a refused pull the
        // tree on disk is this device's own notes.
        let remote_head = self.git.fetch_head_sha()?;
        let local = scan_tree(&self.job.local_dir, &self.ignore)?;
        let remote = self.git.read_tree(&remote_head, &self.ignore)?;

        fn refs(tree: &[(String, Vec<u8>)]) -> Vec<(String, &[u8])> {
            tree.iter().map(|(path, bytes)| (path.clone(), bytes.as_slice())).collect()
        }
        let plan = plan_union_merge(&refs(&local), &refs(&remote));
        self.info(format!(
            "Reconciling {} local + {} remote note(s): {} to combine, {} binary conflict(s)",
            local.len(),
            remote.len(),
            plan.count(MergeOutcome::Combined),
            plan.count(MergeOutcome::KeptBothBinary),
        ));

        // Move onto the remote's branch without touching the working tree;
        // the merged tree is then the difference staged on top.
        if let Some(branch) = self.git.default_branch() {
            self.git.set_head_to_branch(&branch)?;
        }
        self.git.reset_mixed(&remote_head)?;

        let (local_count, remote_count) = (local.len() as f64, remote.len() as f64);
        let local: HashMap<String, Vec<u8>> = local.into_iter().collect();
        let remote: HashMap<String, Vec<u8>> = remote.into_iter().collect();
        let side = |tree: &HashMap<String, Vec<u8>>, path: &str| {
            String::from_utf8_lossy(tree.get(path).map_or(&[][..], Vec::as_slice)).into_owned()
        };
        let mut resolved = HashMap::new();
        for path in &plan.combined {
            let blob = build_conflict_blob(&side(&local, path), &side(&remote, path));
            resolved.insert(path.clone(), self.resolve_text(path, &blob).0);
        }
        write_merge_plan(
            &self.job.sync_repo_dir,
            &plan.entries,
            &MergeWrite { local: &local, remote: &remote, resolved: &resolved },
        )?;

        let mut merged_commit = remote_head.clone();
        let mut backup_tag = None;
        if self.git.stage_all(&self.ignore)? {
            // The tag holding the remote's old tip lands before its branch
            // moves, so the merge can be undone even if this device dies now.
            let tag = format!("sync-backup/{}", backup_stamp(&self.now_iso()));
            self.git.tag(&tag, &remote_head)?;
            self.git.push_tag(&tag)?;
            self.git.commit(&reconcile_commit_message(local_count, remote_count, &plan))?;
            merged_commit = self.git.head_sha()?;
            // Unlike `push`, a failure here must stop before the marker.
            self.git.push()?;
            let short: String = merged_commit.chars().take(8).collect();
            self.info(format!("Reconcile pushed {short} (backup tag {tag})"));
            backup_tag = Some(tag);
        } else {
            self.info("Reconcile: local and remote already agree, nothing to push");
        }

        self.copy_back(false, 0.0)?;

        let marker = ReconcileMarker {
            version: RECONCILE_MARKER_VERSION,
            merged_commit,
            reconciled_at: self.now_iso(),
            report: Some(summarize_merge_plan(&plan, backup_tag)),
        };
        write_reconcile_marker(&self.job.sync_repo_dir, &marker)?;
        Ok(marker.status_report())
    }
}

/// An ISO time as a tag name can hold it: git allows no colon there.
pub fn backup_stamp(iso: &str) -> String {
    iso.replace([':', '.'], "-")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_stamps_are_valid_in_a_ref_name() {
        assert_eq!(backup_stamp("2026-07-19T20:15:03.123Z"), "2026-07-19T20-15-03-123Z");
    }
}
