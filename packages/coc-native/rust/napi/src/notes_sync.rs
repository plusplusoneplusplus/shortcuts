//! N-API bindings for the notes sync engine's native kernels.
//!
//! The planners and text helpers are synchronous: pure CPU over inputs
//! TypeScript already holds. Marker files, tree reads, the merge write-back,
//! git and whole syncs ([`SyncRun`]) run on a blocking worker. Failures reject with the core's text
//! (Node-style `fs` messages, `git <args> failed: <stderr>`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};

use coc_native_core::dreams::now_millis;
use coc_native_core::notes_sync::conflict;
use coc_native_core::notes_sync::git::{
    run_request, MirrorRunner, SyncGitRequest, SyncGitResponse,
};
use coc_native_core::notes_sync::reconcile::{
    self, FlaggedBinary, MergeWrite, ReconcileMarker, ReconcileSummary, ResolutionReport,
    ResolutionStrategy, ResolvedFile,
};
use coc_native_core::notes_sync::run::{
    run_sync, AiAnswer, LogLevel, SyncHost, SyncJob, EARLIER_GIT_WAIT,
};
use coc_native_core::notes_sync::{
    self as core, MergeEntry, MergeOutcome, MergePlan, MirrorOp, MirrorOptions, NameFolding,
    TreeEntry,
};
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Buffer, Error, Result, Status};
use napi::tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use napi::tokio::sync::Mutex;
use napi_derive::napi;

use crate::forge_git_repo::with_repo;

fn failure(message: impl ToString) -> Error {
    Error::new(Status::GenericFailure, message.to_string())
}

/// Run blocking filesystem work off the event loop.
async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> std::result::Result<T, String> + Send + 'static,
) -> Result<T> {
    napi::tokio::task::spawn_blocking(job).await.map_err(failure)?.map_err(failure)
}

/// How one volume compares names.
#[napi(object)]
#[derive(Clone, Copy)]
pub struct SyncNameFolding {
    /// `Note.md` and `note.md` are the same entry (Windows, default macOS).
    pub case_insensitive: bool,
    /// NFC and NFD spellings are the same entry (macOS).
    pub normalize_unicode: bool,
}

impl From<SyncNameFolding> for NameFolding {
    fn from(f: SyncNameFolding) -> Self {
        NameFolding { case_insensitive: f.case_insensitive, normalize_unicode: f.normalize_unicode }
    }
}

/// One directory entry of a snapshot, in readdir order.
#[napi(object)]
pub struct SyncTreeEntry {
    pub name: String,
    /// The `Dirent`'s directory bit.
    pub is_dir: bool,
    /// `fs.stat` size, absent when the stat failed or was not taken.
    pub size: Option<f64>,
    /// `fs.stat` mtime in ms, absent when the stat failed or was not taken.
    pub mtime_ms: Option<f64>,
    /// A directory's entries; absent when unreadable or not descended into.
    pub children: Option<Vec<SyncTreeEntry>>,
}

fn to_core(entries: Vec<SyncTreeEntry>) -> Vec<TreeEntry> {
    entries
        .into_iter()
        .map(|e| TreeEntry {
            name: e.name,
            is_dir: e.is_dir,
            size: e.size,
            mtime_ms: e.mtime_ms,
            children: e.children.map(to_core),
        })
        .collect()
}

/// What to mirror, and how.
#[napi(object)]
pub struct SyncMirrorPlanInput {
    /// The source root's entries; absent when it does not exist.
    pub src: Option<Vec<SyncTreeEntry>>,
    /// The destination root's entries; absent when it does not exist.
    pub dest: Option<Vec<SyncTreeEntry>>,
    /// Basenames never copied nor deleted, compared exactly at every depth.
    pub ignore: Vec<String>,
    /// Whether destination entries the source lacks are deleted.
    pub mirror_deletes: bool,
    /// Destination-only entries with an mtime at or after this are kept.
    pub preserve_newer_than_ms: Option<f64>,
    pub src_names: SyncNameFolding,
    pub dest_names: SyncNameFolding,
}

/// One step of a mirror plan. Paths are root-relative, `/`-separated, and
/// empty for the root.
#[napi(object)]
pub struct SyncMirrorOp {
    /// `mkdir` (recursive), `remove`, or `copy`.
    pub kind: String,
    /// The destination path.
    pub path: String,
    /// `copy`: the source path.
    pub src: Option<String>,
    /// `remove`: a directory, removed recursively; otherwise unlinked.
    pub recursive: Option<bool>,
    /// `copy`: sizes matched, mtimes did not — compare bytes first, and only
    /// realign the mtime when they are identical.
    pub compare: Option<bool>,
}

/// Plan a mirror copy of one tree over another: the old `copyDirContents`
/// decisions, in the order it made them.
#[napi]
pub fn plan_sync_mirror(input: SyncMirrorPlanInput) -> Vec<SyncMirrorOp> {
    let src = input.src.map(to_core);
    let options = MirrorOptions {
        ignore: input.ignore,
        mirror_deletes: input.mirror_deletes,
        preserve_newer_than_ms: input.preserve_newer_than_ms,
        src_names: input.src_names.into(),
        dest_names: input.dest_names.into(),
    };
    core::plan_mirror(src.as_deref(), input.dest.map(to_core), &options)
        .into_iter()
        .map(|op| match op {
            MirrorOp::Mkdir { path } => SyncMirrorOp {
                kind: "mkdir".into(),
                path,
                src: None,
                recursive: None,
                compare: None,
            },
            MirrorOp::Remove { path, recursive } => SyncMirrorOp {
                kind: "remove".into(),
                path,
                src: None,
                recursive: Some(recursive),
                compare: None,
            },
            MirrorOp::Copy { src, dest, compare } => SyncMirrorOp {
                kind: "copy".into(),
                path: dest,
                src: Some(src),
                recursive: None,
                compare: Some(compare),
            },
        })
        .collect()
}

/// One file of a tree, by repo-relative POSIX path.
#[napi(object)]
pub struct SyncTreeFile {
    pub path: String,
    pub bytes: Buffer,
}

/// The union merge's decision for one path.
#[napi(object)]
pub struct SyncMergeEntry {
    pub path: String,
    /// `identical`, `addedFromLocal`, `keptFromRemote`, `combined` or
    /// `keptBothBinary`.
    pub outcome: String,
    /// `keptBothBinary` only: where the local version is parked.
    pub local_variant_path: Option<String>,
}

/// How many paths landed in each outcome.
#[napi(object)]
pub struct SyncMergeCounts {
    pub identical: u32,
    pub added_from_local: u32,
    pub kept_from_remote: u32,
    pub combined: u32,
    pub kept_both_binary: u32,
}

/// Every path's decision, in JavaScript sort order, plus the report lists.
#[napi(object)]
pub struct SyncMergePlan {
    pub entries: Vec<SyncMergeEntry>,
    pub counts: SyncMergeCounts,
    /// Paths for the conflict resolver.
    pub combined: Vec<String>,
    /// Paths where both binaries were kept.
    pub flagged: Vec<String>,
}

/// Decide the reconcile's union merge of two trees. Paths are unique per side.
#[napi]
pub fn plan_sync_union_merge(local: Vec<SyncTreeFile>, remote: Vec<SyncTreeFile>) -> SyncMergePlan {
    fn refs(files: &[SyncTreeFile]) -> Vec<(String, &[u8])> {
        files.iter().map(|f| (f.path.clone(), f.bytes.as_ref())).collect()
    }
    let plan = core::plan_union_merge(&refs(&local), &refs(&remote));
    let count = |outcome| plan.count(outcome) as u32;
    SyncMergePlan {
        counts: SyncMergeCounts {
            identical: count(MergeOutcome::Identical),
            added_from_local: count(MergeOutcome::AddedFromLocal),
            kept_from_remote: count(MergeOutcome::KeptFromRemote),
            combined: count(MergeOutcome::Combined),
            kept_both_binary: count(MergeOutcome::KeptBothBinary),
        },
        entries: plan
            .entries
            .into_iter()
            .map(|e| SyncMergeEntry {
                path: e.path,
                outcome: e.outcome.as_str().to_owned(),
                local_variant_path: e.local_variant_path,
            })
            .collect(),
        combined: plan.combined,
        flagged: plan.flagged,
    }
}

// ── Reconcile: markers ──────────────────────────────────────────────────────

/// Read the reconcile marker: its validated JSON text (`{ version,
/// mergedCommit, reconciledAt, report? }`, the report's lists passed through
/// as stored), or `null` when absent, unreadable or untrustworthy.
#[napi]
pub async fn sync_read_reconcile_marker(sync_repo_dir: String) -> Result<Option<String>> {
    blocking(move || {
        Ok(reconcile::read_reconcile_marker(&PathBuf::from(sync_repo_dir)).map(|m| m.stringify()))
    })
    .await
}

/// Per-outcome numbers of a stored summary.
#[napi(object)]
pub struct SyncSummaryCounts {
    pub identical: f64,
    pub added_from_local: f64,
    pub kept_from_remote: f64,
    pub combined: f64,
    pub kept_both_binary: f64,
}

#[napi(object)]
pub struct SyncFlaggedBinary {
    pub path: String,
    pub local_variant_path: String,
}

/// What the union merge did, as reported.
#[napi(object)]
pub struct SyncReconcileSummary {
    pub counts: SyncSummaryCounts,
    pub total: f64,
    pub combined: Vec<String>,
    pub flagged: Vec<SyncFlaggedBinary>,
    /// Absent (`null`) when nothing was pushed.
    pub backup_tag: Option<String>,
}

/// A reconcile marker to write.
#[napi(object)]
pub struct SyncReconcileMarker {
    pub version: f64,
    pub merged_commit: String,
    pub reconciled_at: String,
    pub report: Option<SyncReconcileSummary>,
}

impl From<SyncReconcileSummary> for ReconcileSummary {
    fn from(s: SyncReconcileSummary) -> Self {
        let c = s.counts;
        ReconcileSummary {
            counts: [
                c.identical,
                c.added_from_local,
                c.kept_from_remote,
                c.combined,
                c.kept_both_binary,
            ],
            total: s.total,
            combined: s.combined,
            flagged: s
                .flagged
                .into_iter()
                .map(|f| FlaggedBinary { path: f.path, local_variant_path: f.local_variant_path })
                .collect(),
            backup_tag: s.backup_tag,
        }
    }
}

impl From<ReconcileSummary> for SyncReconcileSummary {
    fn from(s: ReconcileSummary) -> Self {
        let [identical, added_from_local, kept_from_remote, combined, kept_both_binary] = s.counts;
        SyncReconcileSummary {
            counts: SyncSummaryCounts {
                identical,
                added_from_local,
                kept_from_remote,
                combined,
                kept_both_binary,
            },
            total: s.total,
            combined: s.combined,
            flagged: s
                .flagged
                .into_iter()
                .map(|f| SyncFlaggedBinary {
                    path: f.path,
                    local_variant_path: f.local_variant_path,
                })
                .collect(),
            backup_tag: s.backup_tag,
        }
    }
}

/// Write the reconcile marker (temp file + rename, `.git` created).
#[napi]
pub async fn sync_write_reconcile_marker(
    sync_repo_dir: String,
    marker: SyncReconcileMarker,
) -> Result<()> {
    let marker = ReconcileMarker {
        version: marker.version,
        merged_commit: marker.merged_commit,
        reconciled_at: marker.reconciled_at,
        report: marker.report.map(ReconcileSummary::from),
    };
    blocking(move || reconcile::write_reconcile_marker(&PathBuf::from(sync_repo_dir), &marker))
        .await
}

/// One conflicted note and how it was resolved: `ai`, `simple` or
/// `keptRemoteFallback`.
#[napi(object)]
pub struct SyncResolvedFile {
    pub path: String,
    pub strategy: String,
}

/// A steady-state tick's resolution record.
#[napi(object)]
pub struct SyncResolutionReport {
    pub resolved_at: String,
    pub files: Vec<SyncResolvedFile>,
    pub commit: String,
}

fn resolved_files(files: Vec<SyncResolvedFile>) -> Result<Vec<ResolvedFile>> {
    files
        .into_iter()
        .map(|f| {
            let strategy = ResolutionStrategy::parse(&f.strategy)
                .ok_or_else(|| failure(format!("unknown resolution strategy: {}", f.strategy)))?;
            Ok(ResolvedFile { path: f.path, strategy })
        })
        .collect()
}

/// Read the last-resolution marker, or `null`.
#[napi]
pub async fn sync_read_resolution_marker(
    sync_repo_dir: String,
) -> Result<Option<SyncResolutionReport>> {
    blocking(move || {
        Ok(reconcile::read_resolution_marker(&PathBuf::from(sync_repo_dir)).map(|r| {
            SyncResolutionReport {
                resolved_at: r.resolved_at,
                files: r
                    .files
                    .into_iter()
                    .map(|f| SyncResolvedFile {
                        path: f.path,
                        strategy: f.strategy.as_str().to_owned(),
                    })
                    .collect(),
                commit: r.commit,
            }
        }))
    })
    .await
}

/// Write the last-resolution marker (temp file + rename, `.git` created).
#[napi]
pub async fn sync_write_resolution_marker(
    sync_repo_dir: String,
    report: SyncResolutionReport,
) -> Result<()> {
    let report = ResolutionReport {
        resolved_at: report.resolved_at,
        files: resolved_files(report.files)?,
        commit: report.commit,
    };
    blocking(move || reconcile::write_resolution_marker(&PathBuf::from(sync_repo_dir), &report))
        .await
}

// ── Reconcile: decisions and texts ──────────────────────────────────────────

/// Whether a failed pull is git refusing to merge unrelated histories.
#[napi]
pub fn sync_is_unrelated_histories_error(message: String) -> bool {
    reconcile::is_unrelated_histories_error(&message)
}

/// Whether a tick enters reconcile instead of the copy/stage/push flow.
#[napi]
pub fn sync_should_reconcile(
    marker_present: bool,
    local_tree_non_empty: bool,
    remote_has_commits: bool,
) -> bool {
    reconcile::should_reconcile(marker_present, local_tree_non_empty, remote_has_commits)
}

fn merge_plan(plan: SyncMergePlan) -> Result<MergePlan> {
    let entries = plan
        .entries
        .into_iter()
        .map(|e| {
            let outcome = MergeOutcome::ALL
                .into_iter()
                .find(|o| o.as_str() == e.outcome)
                .ok_or_else(|| failure(format!("unknown merge outcome: {}", e.outcome)))?;
            Ok(MergeEntry { path: e.path, outcome, local_variant_path: e.local_variant_path })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(MergePlan { entries, combined: plan.combined, flagged: plan.flagged })
}

/// The message for the reconcile's squashed commit.
#[napi]
pub fn sync_reconcile_commit_message(
    local_count: f64,
    remote_count: f64,
    plan: SyncMergePlan,
) -> Result<String> {
    Ok(reconcile::reconcile_commit_message(local_count, remote_count, &merge_plan(plan)?))
}

/// Boil a plan down to what gets reported.
#[napi]
pub fn sync_summarize_merge_plan(
    plan: SyncMergePlan,
    backup_tag: Option<String>,
) -> Result<SyncReconcileSummary> {
    Ok(reconcile::summarize_merge_plan(&merge_plan(plan)?, backup_tag).into())
}

/// The steady-state resolution commit's message.
#[napi]
pub fn sync_resolution_commit_message(files: Vec<SyncResolvedFile>) -> Result<String> {
    Ok(reconcile::resolution_commit_message(&resolved_files(files)?))
}

/// How a strategy reads in the commit body and the UI.
#[napi]
pub fn sync_resolution_strategy_label(strategy: String) -> Result<String> {
    let parsed = ResolutionStrategy::parse(&strategy)
        .ok_or_else(|| failure(format!("unknown resolution strategy: {strategy}")))?;
    Ok(parsed.label().to_owned())
}

/// Wrap two versions of a text in add/add conflict markers.
#[napi]
pub fn sync_build_conflict_blob(local_text: String, remote_text: String) -> String {
    reconcile::build_conflict_blob(&local_text, &remote_text)
}

// ── Reconcile: trees ────────────────────────────────────────────────────────

/// Whether `dir` holds a non-ignored, non-directory entry at any depth.
#[napi]
pub async fn sync_is_notes_tree_non_empty(dir: String, ignore: Vec<String>) -> Result<bool> {
    blocking(move || Ok(reconcile::is_notes_tree_non_empty(&PathBuf::from(dir), &ignore))).await
}

/// Every regular file under `dir`, `/`-keyed, ignored names skipped.
#[napi]
pub async fn sync_scan_tree(dir: String, ignore: Vec<String>) -> Result<Vec<SyncTreeFile>> {
    blocking(move || reconcile::scan_tree(&PathBuf::from(dir), &ignore)).await.map(|files| {
        files.into_iter().map(|(path, bytes)| SyncTreeFile { path, bytes: bytes.into() }).collect()
    })
}

/// The resolved text of one `combined` path.
#[napi(object)]
pub struct SyncResolvedText {
    pub path: String,
    pub text: String,
}

/// Write plan entries into `destDir` (never deleting); the paths written,
/// sorted.
#[napi]
pub async fn sync_write_merge_plan(
    dest_dir: String,
    entries: Vec<SyncMergeEntry>,
    local: Vec<SyncTreeFile>,
    remote: Vec<SyncTreeFile>,
    resolved: Vec<SyncResolvedText>,
) -> Result<Vec<String>> {
    let plan = merge_plan(SyncMergePlan {
        entries,
        counts: SyncMergeCounts {
            identical: 0,
            added_from_local: 0,
            kept_from_remote: 0,
            combined: 0,
            kept_both_binary: 0,
        },
        combined: Vec::new(),
        flagged: Vec::new(),
    })?;
    let owned = |files: Vec<SyncTreeFile>| -> HashMap<String, Vec<u8>> {
        files.into_iter().map(|f| (f.path, f.bytes.to_vec())).collect()
    };
    let local = owned(local);
    let remote = owned(remote);
    let resolved: HashMap<String, String> =
        resolved.into_iter().map(|r| (r.path, r.text)).collect();
    blocking(move || {
        let sources = MergeWrite { local: &local, remote: &remote, resolved: &resolved };
        reconcile::write_merge_plan(&PathBuf::from(dest_dir), &plan.entries, &sources)
    })
    .await
}

// ── Conflicts ───────────────────────────────────────────────────────────────

/// Keep both sides of every conflict region.
#[napi]
pub fn sync_resolve_conflict_simple(content: String) -> String {
    conflict::resolve_conflict_simple(&content)
}

/// The prompt the AI resolver is sent for one file.
#[napi]
pub fn sync_conflict_prompt(file_name: String, content: String) -> String {
    conflict::conflict_resolution_prompt(&file_name, &content)
}

/// An AI answer checked: the resolved text, or the error to throw.
#[napi(object)]
pub struct SyncAiResolution {
    pub resolved: Option<String>,
    pub error: Option<String>,
}

#[napi]
pub fn sync_finish_ai_resolution(
    success: bool,
    response: Option<String>,
    error: Option<String>,
) -> SyncAiResolution {
    match conflict::finish_ai_resolution(success, response.as_deref(), error.as_deref()) {
        Ok(resolved) => SyncAiResolution { resolved: Some(resolved), error: None },
        Err(error) => SyncAiResolution { resolved: None, error: Some(error) },
    }
}

// ── Git ─────────────────────────────────────────────────────────────────────

/// One sync git operation. `op` names it (`isUsable`, `ensureRemote`,
/// `clone`, `hasRemoteCommits`, `hasRemoteChanges`, `stageAll`, `commit`,
/// `pull`, `push`, `pushTag`, `tag`, `headSha`, `fetchHeadSha`, `readTree`,
/// `defaultBranch`, `setHeadToBranch`, `resetMixed`, `conflictedFiles`,
/// `add`, `checkoutTheirs`); the other fields are its arguments.
#[napi(object)]
pub struct SyncGitOp {
    pub op: String,
    pub remote: Option<String>,
    pub message: Option<String>,
    pub name: Option<String>,
    pub rev: Option<String>,
    pub branch: Option<String>,
    pub file: Option<String>,
    pub ignore: Option<Vec<String>>,
}

/// What a sync git operation answered; only its field is set.
#[napi(object)]
pub struct SyncGitAnswer {
    pub flag: Option<bool>,
    pub text: Option<String>,
    /// `ensureRemote`: `unchanged`, `updated` or `added`.
    pub remote_change: Option<String>,
    pub files: Option<Vec<String>>,
    pub tree: Option<Vec<SyncTreeFile>>,
}

fn sync_git_request(op: SyncGitOp) -> Result<SyncGitRequest> {
    fn need(value: Option<String>, field: &str, op: &str) -> Result<String> {
        value.ok_or_else(|| failure(format!("sync git {op}: missing {field}")))
    }
    let name = op.op.as_str();
    Ok(match name {
        "isUsable" => SyncGitRequest::IsUsable,
        "ensureRemote" => SyncGitRequest::EnsureRemote { remote: need(op.remote, "remote", name)? },
        "clone" => SyncGitRequest::Clone { remote: need(op.remote, "remote", name)? },
        "hasRemoteCommits" => SyncGitRequest::HasRemoteCommits,
        "hasRemoteChanges" => SyncGitRequest::HasRemoteChanges,
        "stageAll" => SyncGitRequest::StageAll { ignore: op.ignore.unwrap_or_default() },
        "commit" => SyncGitRequest::Commit { message: need(op.message, "message", name)? },
        "pull" => SyncGitRequest::Pull,
        "push" => SyncGitRequest::Push,
        "pushTag" => SyncGitRequest::PushTag { tag: need(op.name, "name", name)? },
        "tag" => SyncGitRequest::Tag {
            name: need(op.name, "name", name)?,
            rev: need(op.rev, "rev", name)?,
        },
        "headSha" => SyncGitRequest::HeadSha,
        "fetchHeadSha" => SyncGitRequest::FetchHeadSha,
        "readTree" => SyncGitRequest::ReadTree {
            rev: need(op.rev, "rev", name)?,
            ignore: op.ignore.unwrap_or_default(),
        },
        "defaultBranch" => SyncGitRequest::DefaultBranch,
        "setHeadToBranch" => {
            SyncGitRequest::SetHeadToBranch { branch: need(op.branch, "branch", name)? }
        }
        "resetMixed" => SyncGitRequest::ResetMixed { rev: need(op.rev, "rev", name)? },
        "conflictedFiles" => SyncGitRequest::ConflictedFiles,
        "add" => SyncGitRequest::Add { file: need(op.file, "file", name)? },
        "checkoutTheirs" => SyncGitRequest::CheckoutTheirs { file: need(op.file, "file", name)? },
        other => return Err(failure(format!("unknown sync git op: {other}"))),
    })
}

fn answer(response: SyncGitResponse) -> SyncGitAnswer {
    let mut out =
        SyncGitAnswer { flag: None, text: None, remote_change: None, files: None, tree: None };
    match response {
        SyncGitResponse::Done => {}
        SyncGitResponse::Flag(flag) => out.flag = Some(flag),
        SyncGitResponse::Text(text) => out.text = text,
        SyncGitResponse::Remote(change) => out.remote_change = Some(change.as_str().to_owned()),
        SyncGitResponse::Files(files) => out.files = Some(files),
        SyncGitResponse::Tree(tree) => {
            out.tree = Some(
                tree.into_iter()
                    .map(|(path, bytes)| SyncTreeFile { path, bytes: bytes.into() })
                    .collect(),
            )
        }
    }
    out
}

/// Run one sync git operation in the mirror at `dir`.
#[napi]
pub async fn sync_git_run(dir: String, op: SyncGitOp) -> Result<SyncGitAnswer> {
    let request = sync_git_request(op)?;
    with_repo(dir, move |repo| {
        run_request(&mut MirrorRunner::new(repo), &request).map(answer).map_err(failure)
    })
    .await
}

// ── A whole sync ────────────────────────────────────────────────────────────

/// What one sync works on.
#[napi(object)]
pub struct SyncRunOptions {
    pub sync_repo_dir: String,
    pub local_dir: String,
    pub lock_path: String,
    pub git_remote: String,
    /// This device's name, for the commit message.
    pub hostname: String,
    /// Whether the previous sync's push failed.
    pub push_pending: bool,
    /// Whether `resolve` steps can be answered.
    pub has_ai: bool,
}

/// Something the sync tells or asks its caller.
#[napi(object)]
#[derive(Default)]
pub struct SyncRunStep {
    /// `log`, `status`, `resolve` (answer it before asking for the next
    /// step) or `done`.
    pub kind: String,
    /// `log`: `info`, `warn` or `error`.
    pub level: Option<String>,
    /// `log`: the line.
    pub message: Option<String>,
    /// `status`: the `SyncStatus` fields that changed, as JSON.
    pub status: Option<String>,
    /// `resolve`: what to send to the AI resolver.
    pub prompt: Option<String>,
}

/// The AI resolver's answer to a `resolve` step.
#[napi(object)]
pub struct SyncRunAnswer {
    pub success: bool,
    pub response: Option<String>,
    pub error: Option<String>,
    /// The call itself failed, with this error (`String(err)`).
    pub thrown: Option<String>,
}

type AiReply = std::result::Result<AiAnswer, String>;

/// The sync's side of the channel, on its blocking worker.
struct ChannelHost {
    steps: UnboundedSender<SyncRunStep>,
    answers: Option<Receiver<AiReply>>,
}

impl SyncHost for ChannelHost {
    fn log(&mut self, level: LogLevel, message: String) {
        let _ = self.steps.send(SyncRunStep {
            kind: "log".into(),
            level: Some(level.as_str().to_owned()),
            message: Some(message),
            ..Default::default()
        });
    }

    fn status(&mut self, changes: Vec<(&'static str, Json)>) {
        let changes = changes.into_iter().map(|(key, value)| (key.to_owned(), value)).collect();
        let _ = self.steps.send(SyncRunStep {
            kind: "status".into(),
            status: Some(Json::Obj(changes).stringify()),
            ..Default::default()
        });
    }

    fn ask_ai(&mut self, prompt: String) -> Option<AiReply> {
        let answers = self.answers.as_ref()?;
        let gone = || Err("Error: the AI resolver went away".to_owned());
        let step =
            SyncRunStep { kind: "resolve".into(), prompt: Some(prompt), ..Default::default() };
        if self.steps.send(step).is_err() {
            return Some(gone());
        }
        Some(answers.recv().unwrap_or_else(|_| gone()))
    }

    fn now_ms(&mut self) -> i64 {
        now_millis()
    }
}

/// One running sync. Call `next` until it returns a `done` step.
#[napi]
pub struct SyncRun {
    steps: Mutex<UnboundedReceiver<SyncRunStep>>,
    answers: Sender<AiReply>,
}

/// Start a sync on a blocking worker.
#[napi]
pub async fn sync_run_start(options: SyncRunOptions) -> SyncRun {
    let (steps, step_receiver) = unbounded_channel();
    let (answers, answer_receiver) = channel();
    let mut host =
        ChannelHost { steps: steps.clone(), answers: options.has_ai.then_some(answer_receiver) };
    let job = SyncJob {
        sync_repo_dir: options.sync_repo_dir.clone().into(),
        local_dir: options.local_dir.into(),
        lock_path: options.lock_path.into(),
        git_remote: options.git_remote,
        hostname: options.hostname,
        push_pending: options.push_pending,
        earlier_git_wait: EARLIER_GIT_WAIT,
    };
    napi::tokio::spawn(with_repo(options.sync_repo_dir, move |repo| {
        run_sync(&mut MirrorRunner::new(repo), &mut host, &job);
        let _ = steps.send(SyncRunStep { kind: "done".into(), ..Default::default() });
        Ok(())
    }));
    SyncRun { steps: Mutex::new(step_receiver), answers }
}

#[napi]
impl SyncRun {
    /// The next step, in order. Rejects if the sync ended without finishing.
    #[napi]
    pub async fn next(&self) -> Result<SyncRunStep> {
        let step = self.steps.lock().await.recv().await;
        step.ok_or_else(|| failure("the sync stopped unexpectedly"))
    }

    /// Answer the `resolve` step returned last.
    #[napi]
    pub fn answer(&self, answer: SyncRunAnswer) {
        let reply = match answer.thrown {
            Some(error) => Err(error),
            None => Ok(AiAnswer {
                success: answer.success,
                response: answer.response,
                error: answer.error,
            }),
        };
        let _ = self.answers.send(reply);
    }
}
